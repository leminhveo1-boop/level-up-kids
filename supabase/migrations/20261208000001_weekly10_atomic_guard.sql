-- ============================================================
-- Level Up Kids — Weekly 10 PA3 Atomic CAS & Parent Auth Guard
-- Closes Gate 4 Blockers:
--   P0-01: Server-side row lock (FOR UPDATE) + optimistic CAS (expected_revision)
--          + eventId idempotency (prevents dual-device Lost Update / double settle)
--   P0-02: Backend fail-closed authorization via verify_parent_pin() inside RPC
--          + BEFORE UPDATE trigger locking privileged weekly10 fields on direct upsert
--   P1-01: Stamp card commitment lock when filled > 0
-- ============================================================

create or replace function public.apply_weekly10_mutation(
  p_child_id uuid,
  p_parent_pin text,
  p_expected_revision int,
  p_event_id text,
  p_next_weekly10 jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_state jsonb;
  v_cur jsonb;
  v_cur_rev int;
  v_next_rev int;
  v_next_shares int;
  v_old_filled int;
  v_new_filled int;
  v_old_ready boolean;
  v_new_ready boolean;
  v_old_ind int;
  v_new_ind int;
  v_settled_key text;
begin
  -- P0-02: Fail-closed authentication & ownership
  if auth.uid() is null then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED');
  end if;

  if not exists (
    select 1 from public.children c
    where c.id = p_child_id and c.parent_id = auth.uid()
  ) then
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN_CHILD');
  end if;

  -- P0-02: Re-verify parent PIN server-side (rate-limited bcrypt in verify_parent_pin)
  if p_parent_pin is null or not public.verify_parent_pin(p_parent_pin) then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHORIZED_PARENT_PIN');
  end if;

  if p_next_weekly10 is null or jsonb_typeof(p_next_weekly10) <> 'object' then
    return jsonb_build_object('ok', false, 'error', 'INVALID_PAYLOAD');
  end if;

  -- P0-01: Row-level lock preventing concurrent lost updates across devices
  select gs.state into v_state
  from public.game_states gs
  where gs.child_id = p_child_id
  for update;

  if v_state is null then
    return jsonb_build_object('ok', false, 'error', 'STATE_NOT_FOUND');
  end if;

  v_cur := coalesce(v_state -> 'weekly10', '{}'::jsonb);

  -- P0-01: Idempotency check on processedEventIds
  if p_event_id is not null and p_event_id <> '' and (v_cur -> 'processedEventIds') @> to_jsonb(p_event_id) then
    return jsonb_build_object('ok', false, 'error', 'DUPLICATE_EVENT', 'current_weekly10', v_cur);
  end if;

  -- P0-01: Optimistic CAS check on monotonic revision
  v_cur_rev := coalesce((v_cur ->> 'revision')::int, 0);
  if v_cur_rev <> coalesce(p_expected_revision, -1) then
    return jsonb_build_object(
      'ok', false,
      'error', 'CONFLICT_STALE_REVISION',
      'current_revision', v_cur_rev,
      'current_weekly10', v_cur
    );
  end if;

  v_next_rev := coalesce((p_next_weekly10 ->> 'revision')::int, -1);
  if v_next_rev <> v_cur_rev + 1 then
    return jsonb_build_object('ok', false, 'error', 'INVALID_NEXT_REVISION');
  end if;

  -- R01/R02: Shares strictly in 0..10
  v_next_shares := coalesce((p_next_weekly10 ->> 'shares')::int, -1);
  if v_next_shares < 0 or v_next_shares > 10 then
    return jsonb_build_object('ok', false, 'error', 'INVALID_SHARES_RANGE');
  end if;

  -- R10: Non-punitive independentDays never decreases
  v_old_ind := coalesce((v_cur ->> 'independentDays')::int, 0);
  v_new_ind := coalesce((p_next_weekly10 ->> 'independentDays')::int, 0);
  if v_new_ind < v_old_ind then
    return jsonb_build_object('ok', false, 'error', 'INVALID_GROWTH_DECREASE');
  end if;

  -- P1-01: Lock stampCard target/title/icon while filled > 0 (unless completing a valid claim)
  v_old_filled := coalesce((v_cur -> 'stampCard' ->> 'filled')::int, 0);
  v_new_filled := coalesce((p_next_weekly10 -> 'stampCard' ->> 'filled')::int, 0);
  v_old_ready := coalesce((v_cur -> 'stampCard' ->> 'readyToClaim')::boolean, false);
  v_new_ready := coalesce((p_next_weekly10 -> 'stampCard' ->> 'readyToClaim')::boolean, false);

  if v_old_filled > 0 and not (v_old_ready = true and v_new_filled = 0 and v_new_ready = false) then
    if (v_cur -> 'stampCard' ->> 'target') is distinct from (p_next_weekly10 -> 'stampCard' ->> 'target')
       or (v_cur -> 'stampCard' ->> 'title') is distinct from (p_next_weekly10 -> 'stampCard' ->> 'title')
       or (v_cur -> 'stampCard' ->> 'icon') is distinct from (p_next_weekly10 -> 'stampCard' ->> 'icon') then
      return jsonb_build_object('ok', false, 'error', 'STAMP_CARD_LOCKED_IN_PROGRESS', 'current_weekly10', v_cur);
    end if;
    if v_new_filled < v_old_filled then
      return jsonb_build_object('ok', false, 'error', 'STAMP_CARD_PROGRESS_DECREASE', 'current_weekly10', v_cur);
    end if;
  end if;

  -- B02: Never drop previously settled week keys
  for v_settled_key in
    select jsonb_array_elements_text(coalesce(v_cur -> 'settledWeekKeys', '[]'::jsonb))
  loop
    if not (coalesce(p_next_weekly10 -> 'settledWeekKeys', '[]'::jsonb) @> to_jsonb(v_settled_key)) then
      return jsonb_build_object('ok', false, 'error', 'SETTLED_HISTORY_IMMUTABLE', 'current_weekly10', v_cur);
    end if;
  end loop;

  -- Transaction-local bypass marker honored by protect_weekly10_parent_fields()
  perform set_config('app.weekly10_rpc', '1', true);

  update public.game_states
  set state = jsonb_set(v_state, '{weekly10}', p_next_weekly10, true),
      updated_at = now()
  where child_id = p_child_id;

  return jsonb_build_object('ok', true, 'weekly10', p_next_weekly10);
end;
$$;

revoke all on function public.apply_weekly10_mutation(uuid, text, int, text, jsonb) from public, anon;
grant execute on function public.apply_weekly10_mutation(uuid, text, int, text, jsonb) to authenticated;

-- ============================================================
-- Trigger: Protect privileged weekly10 fields on direct client upsert/update
-- Prevents kid session (or stale debounced autosave) from overwriting
-- parent-governed shares/rules/slips/stampCard/settlement directly via PostgREST.
-- ============================================================
create or replace function public.protect_weekly10_parent_fields()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_old jsonb;
  v_new jsonb;
  v_safe jsonb;
  v_old_ind int;
  v_new_ind int;
begin
  -- Authorized server RPC transaction or service-role maintenance bypasses
  if current_setting('app.weekly10_rpc', true) = '1' then
    return new;
  end if;
  if current_setting('request.jwt.claims', true) is null then
    return new;
  end if;

  -- If row already tracks weekly10, lock all parent-owned fields to OLD values
  if old.state ? 'weekly10' then
    v_old := old.state -> 'weekly10';
    v_new := coalesce(new.state -> 'weekly10', '{}'::jsonb);
    v_safe := v_old;

    -- Allow safe kid growth increment (+1 max per write, never decreases)
    v_old_ind := coalesce((v_old ->> 'independentDays')::int, 0);
    v_new_ind := coalesce((v_new ->> 'independentDays')::int, v_old_ind);
    if v_new_ind = v_old_ind + 1
       and (v_new ->> 'lastIndependentDate') is not null
       and (v_new ->> 'lastIndependentDate') is distinct from (v_old ->> 'lastIndependentDate') then
      v_safe := jsonb_set(v_safe, '{independentDays}', to_jsonb(v_new_ind), true);
      v_safe := jsonb_set(v_safe, '{lastIndependentDate}', to_jsonb(v_new ->> 'lastIndependentDate'), true);
    end if;

    -- Allow kid to submit a single pendingRepair when week is open and no repair is pending
    if coalesce((v_old ->> 'settled')::boolean, false) = false
       and (v_old -> 'pendingRepair' is null or v_old -> 'pendingRepair' = 'null'::jsonb)
       and (v_new -> 'pendingRepair' is not null and v_new -> 'pendingRepair' <> 'null'::jsonb) then
      v_safe := jsonb_set(v_safe, '{pendingRepair}', v_new -> 'pendingRepair', true);
    end if;

    new.state := jsonb_set(new.state, '{weekly10}', v_safe, true);
  end if;

  return new;
end;
$$;

drop trigger if exists protect_weekly10_parent_fields_trg on public.game_states;
create trigger protect_weekly10_parent_fields_trg
  before update on public.game_states
  for each row execute function public.protect_weekly10_parent_fields();
