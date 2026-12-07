-- ============================================================
-- Level Up Kids — Weekly 10 PA3 Server-Authoritative Atomic Engine
-- Closes Gate 4 Candidate 2 Blockers:
--   P0-01: Lockdown INSERT/UPDATE/DELETE on game_states.weekly10 + revoke UPDATE
--          on profiles PIN/lockout columns; all parent mutations require server PIN.
--   P0-02: Server exclusively owns revision, VN time (Asia/Ho_Chi_Minh), and ALL
--          weekly10 state transitions via `weekly10_dispatch(...)` with FOR UPDATE + CAS.
--   P1-01: Enforce Sunday/past-week settle cutoff (VN time), mid-week config deferral (R08),
--          and stampCard commitment lock when filled > 0.
--   P1-02: Validate every state transition in SQL (incl. independentDays verified against
--          DB tasks), preserve full settledWeekKeys history (no 52-week cutoff failure),
--          and record eventId on every write mutation.
-- ============================================================

-- ---------- VN Timezone Helpers (Asia/Ho_Chi_Minh) ----------
create or replace function public.vn_date_key(p_ts timestamptz default now())
returns text
language sql
immutable
as $$
  select to_char(p_ts at time zone 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD');
$$;

create or replace function public.vn_week_key(p_ts timestamptz default now())
returns text
language sql
immutable
as $$
  select to_char(p_ts at time zone 'Asia/Ho_Chi_Minh', 'IYYY-"W"IW');
$$;

create or replace function public.vn_isodow(p_ts timestamptz default now())
returns int
language sql
immutable
as $$
  select extract(isodow from p_ts at time zone 'Asia/Ho_Chi_Minh')::int;
$$;

create or replace function public.vn_weekday_key(p_ts timestamptz default now())
returns text
language sql
immutable
as $$
  select (array['mon','tue','wed','thu','fri','sat','sun'])[extract(isodow from p_ts at time zone 'Asia/Ho_Chi_Minh')::int];
$$;

create or replace function public.default_weekly10_jsonb(p_ts timestamptz default now())
returns jsonb
language sql
stable
as $$
  select jsonb_build_object(
    'weekKey', public.vn_week_key(p_ts),
    'revision', 0,
    'shares', 10,
    'rewardMode', 'stamp_card',
    'moneyMaxVnd', 50000,
    'minutesMax', 50,
    'stampCard', jsonb_build_object(
      'icon', '📚',
      'title', 'Chọn 1 cuốn truyện tranh mới',
      'filled', 0,
      'target', 20,
      'readyToClaim', false
    ),
    'pendingConfig', null,
    'rules', jsonb_build_array(
      jsonb_build_object('id', 'w10_r1', 'title', 'Tắt màn hình đúng giờ quy định', 'familiarized', true, 'enabled', true),
      jsonb_build_object('id', 'w10_r2', 'title', 'Ngồi vào bàn học đúng giờ đã chốt', 'familiarized', true, 'enabled', true),
      jsonb_build_object('id', 'w10_r3', 'title', 'Tự dọn góc học tập & đồ chơi sau khi dùng', 'familiarized', false, 'enabled', true)
    ),
    'openSlips', '[]'::jsonb,
    'lastRecoveredDate', '',
    'pendingRepair', null,
    'lastEvent', null,
    'settled', false,
    'settledWeekKeys', '[]'::jsonb,
    'processedEventIds', '[]'::jsonb,
    'independentDays', 0,
    'lastIndependentDate', '',
    'logs', '[]'::jsonb
  );
$$;

-- Helper: check if a JSONB task applies to today (Asia/Ho_Chi_Minh)
create or replace function public.task_applies_vn_today(p_task jsonb, p_today text, p_weekday text)
returns boolean
language plpgsql
immutable
as $$
declare
  v_type text;
begin
  if p_task is null or jsonb_typeof(p_task) <> 'object' then
    return false;
  end if;
  if coalesce((p_task ->> 'enabled')::boolean, true) = false then
    return false;
  end if;
  v_type := coalesce(p_task -> 'schedule' ->> 'type', 'daily');
  if v_type = 'daily' then
    return true;
  elsif v_type = 'weekdays' then
    return p_weekday in ('mon','tue','wed','thu','fri');
  elsif v_type = 'weekend' then
    return p_weekday in ('sat','sun');
  elsif v_type = 'custom' then
    return coalesce(p_task -> 'schedule' -> 'days', '[]'::jsonb) @> to_jsonb(p_weekday);
  elsif v_type = 'once' then
    return coalesce(p_task -> 'schedule' ->> 'dueDate', '') = p_today;
  end if;
  return true;
end;
$$;

-- Helper: prepend log entry capped to 30 items
create or replace function public.w10_prepend_log(p_logs jsonb, p_entry text)
returns jsonb
language sql
immutable
as $$
  select coalesce(
    (
      select jsonb_agg(val order by ord)
      from (
        select val, ord
        from jsonb_array_elements(jsonb_build_array(to_jsonb(p_entry)) || coalesce(p_logs, '[]'::jsonb)) with ordinality as t(val, ord)
        where ord <= 30
      ) s
    ),
    '[]'::jsonb
  );
$$;

-- Helper: append eventId capped to 60 items
create or replace function public.w10_append_event(p_ids jsonb, p_event_id text)
returns jsonb
language sql
immutable
as $$
  select case
    when p_event_id is null or p_event_id = '' then coalesce(p_ids, '[]'::jsonb)
    else coalesce(
      (
        select jsonb_agg(val order by ord)
        from (
          select val, ord, count(*) over () as total
          from jsonb_array_elements(coalesce(p_ids, '[]'::jsonb) || jsonb_build_array(to_jsonb(p_event_id))) with ordinality as t(val, ord)
        ) s
        where ord > greatest(0, total - 60)
      ),
      '[]'::jsonb
    )
  end;
$$;

-- ============================================================
-- P0-01: Lockdown direct privileges on profiles PIN columns & game_states DELETE
-- Postgres column-level REVOKE is a no-op while table-level UPDATE exists
-- (same lesson as 20260716000001_fix_parent_pin_hash_grant.sql for SELECT).
-- Drop blanket UPDATE on public.profiles and grant ONLY safe user-editable columns.
-- ============================================================
revoke update on public.profiles from anon, authenticated;
grant update (display_name, locale) on public.profiles to authenticated;

drop policy if exists "game_states_all_own" on public.game_states;
drop policy if exists "game_states_select_own" on public.game_states;
drop policy if exists "game_states_insert_own" on public.game_states;
drop policy if exists "game_states_update_own" on public.game_states;

create policy "game_states_select_own" on public.game_states
  for select using (
    exists (select 1 from public.children c where c.id = child_id and c.parent_id = auth.uid())
  );

create policy "game_states_insert_own" on public.game_states
  for insert with check (
    exists (select 1 from public.children c where c.id = child_id and c.parent_id = auth.uid())
  );

create policy "game_states_update_own" on public.game_states
  for update using (
    exists (select 1 from public.children c where c.id = child_id and c.parent_id = auth.uid())
  ) with check (
    exists (select 1 from public.children c where c.id = child_id and c.parent_id = auth.uid())
  );

-- Disallow direct DELETE by authenticated sessions (child deletion still cascades via FK)
revoke delete on public.game_states from anon, authenticated;

-- ============================================================
-- P0-01 + P0-02: Trigger locking weekly10 on ALL direct INSERT/UPDATE
-- All weekly10 mutations (both kid & parent) MUST go through weekly10_dispatch RPC.
-- ============================================================
create or replace function public.protect_weekly10_parent_fields()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- Authorized server RPC transaction or service-role maintenance bypasses
  if current_setting('app.weekly10_rpc', true) = '1' then
    return new;
  end if;
  if current_setting('request.jwt.claims', true) is null then
    return new;
  end if;

  if tg_op = 'INSERT' then
    -- Never accept client-forged weekly10 on INSERT
    new.state := jsonb_set(coalesce(new.state, '{}'::jsonb), '{weekly10}', public.default_weekly10_jsonb(now()), true);
    return new;
  end if;

  if tg_op = 'UPDATE' then
    if old.state ? 'weekly10' then
      -- Completely immutable via direct PostgREST upsert/update (prevents bypass & stale overwrite)
      new.state := jsonb_set(coalesce(new.state, '{}'::jsonb), '{weekly10}', old.state -> 'weekly10', true);
    else
      -- Legacy row initializing weekly10 for the first time: force canonical server default
      new.state := jsonb_set(coalesce(new.state, '{}'::jsonb), '{weekly10}', public.default_weekly10_jsonb(now()), true);
    end if;
    return new;
  end if;

  return new;
end;
$$;

drop trigger if exists protect_weekly10_parent_fields_trg on public.game_states;
create trigger protect_weekly10_parent_fields_trg
  before insert or update on public.game_states
  for each row execute function public.protect_weekly10_parent_fields();

-- ============================================================
-- P0-01 + P0-02 + P1-01 + P1-02: Server-Authoritative Action RPC
-- ============================================================
create or replace function public.weekly10_dispatch(
  p_child_id uuid,
  p_action text,
  p_payload jsonb default '{}'::jsonb,
  p_expected_revision int default 0,
  p_event_id text default '',
  p_parent_pin text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_now timestamptz := now();
  v_today text := public.vn_date_key(v_now);
  v_now_week text := public.vn_week_key(v_now);
  v_isodow int := public.vn_isodow(v_now);
  v_weekday text := public.vn_weekday_key(v_now);
  v_state jsonb;
  v_cur jsonb;
  v_next jsonb;
  v_cur_rev int;
  v_cur_week text;
  v_shares int;
  v_settled boolean;
  v_settled_keys jsonb;
  v_event_ids jsonb;
  v_rules jsonb;
  v_slips jsonb;
  v_rule jsonb;
  v_slip jsonb;
  v_pending_repair jsonb;
  v_last_event jsonb;
  v_card jsonb;
  v_pending_cfg jsonb;
  v_mode text;
  v_money_max int;
  v_min_max int;
  v_payout int;
  v_filled int;
  v_target int;
  v_ready boolean;
  v_overflow int := 0;
  v_waiting_claim boolean := false;
  v_deferred boolean := false;
  v_meta jsonb := '{}'::jsonb;
  v_due_count int := 0;
  v_done_count int := 0;
  v_task jsonb;
  v_new_rules jsonb;
  v_in_rule jsonb;
  v_old_rule jsonb;
  v_seen_ids text[] := array[]::text[];
  v_rid text;
  v_rtitle text;
  v_slip_id text;
  v_target_rule_id text;
  v_req_target int;
  v_req_title text;
  v_req_icon text;
  v_req_mode text;
  v_req_money int;
  v_req_mins int;
  v_log_entry text;
begin
  -- 1. Authentication & ownership
  if auth.uid() is null then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED');
  end if;

  if not exists (
    select 1 from public.children c
    where c.id = p_child_id and c.parent_id = auth.uid()
  ) then
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN_CHILD');
  end if;

  -- 2. Validate action & enforce Parent PIN for privileged actions
  if p_action not in (
    'ensure_week', 'request_repair', 'record_independent_day',
    'record_violation', 'undo_last_event', 'approve_repair', 'reject_repair',
    'settle_week', 'claim_stamp_card', 'update_config'
  ) then
    return jsonb_build_object('ok', false, 'error', 'INVALID_ACTION');
  end if;

  if p_action in (
    'record_violation', 'undo_last_event', 'approve_repair', 'reject_repair',
    'settle_week', 'claim_stamp_card', 'update_config'
  ) then
    if p_parent_pin is null or not public.verify_parent_pin(p_parent_pin) then
      return jsonb_build_object('ok', false, 'error', 'UNAUTHORIZED_PARENT_PIN');
    end if;
  end if;

  if p_action <> 'ensure_week' and (p_event_id is null or length(trim(p_event_id)) = 0) then
    return jsonb_build_object('ok', false, 'error', 'EVENT_ID_REQUIRED');
  end if;

  -- 3. Row-level lock on game_states (P0-01)
  select gs.state into v_state
  from public.game_states gs
  where gs.child_id = p_child_id
  for update;

  if v_state is null then
    return jsonb_build_object('ok', false, 'error', 'STATE_NOT_FOUND');
  end if;

  if v_state ? 'weekly10' and jsonb_typeof(v_state -> 'weekly10') = 'object' then
    v_cur := v_state -> 'weekly10';
  else
    v_cur := public.default_weekly10_jsonb(v_now);
  end if;

  v_cur_rev := coalesce((v_cur ->> 'revision')::int, 0);
  v_cur_week := coalesce(v_cur ->> 'weekKey', v_now_week);
  v_shares := greatest(0, least(10, coalesce((v_cur ->> 'shares')::int, 0)));
  v_settled_keys := coalesce(v_cur -> 'settledWeekKeys', '[]'::jsonb);
  v_settled := coalesce((v_cur ->> 'settled')::boolean, false) or (v_settled_keys @> to_jsonb(v_cur_week));
  v_event_ids := coalesce(v_cur -> 'processedEventIds', '[]'::jsonb);
  v_rules := coalesce(v_cur -> 'rules', public.default_weekly10_jsonb(v_now) -> 'rules');
  v_slips := coalesce(v_cur -> 'openSlips', '[]'::jsonb);
  v_pending_repair := case when v_cur -> 'pendingRepair' is null or v_cur -> 'pendingRepair' = 'null'::jsonb then null else v_cur -> 'pendingRepair' end;
  v_last_event := case when v_cur -> 'lastEvent' is null or v_cur -> 'lastEvent' = 'null'::jsonb then null else v_cur -> 'lastEvent' end;
  v_card := coalesce(v_cur -> 'stampCard', public.default_weekly10_jsonb(v_now) -> 'stampCard');
  v_pending_cfg := case when v_cur -> 'pendingConfig' is null or v_cur -> 'pendingConfig' = 'null'::jsonb then null else v_cur -> 'pendingConfig' end;
  v_mode := coalesce(v_cur ->> 'rewardMode', 'stamp_card');
  v_money_max := greatest(0, coalesce((v_cur ->> 'moneyMaxVnd')::int, 50000));
  v_min_max := greatest(0, coalesce((v_cur ->> 'minutesMax')::int, 50));

  -- 4. Idempotency check
  if p_event_id is not null and p_event_id <> '' and (v_event_ids @> to_jsonb(p_event_id)) then
    return jsonb_build_object('ok', false, 'error', 'DUPLICATE_EVENT', 'current_weekly10', v_cur);
  end if;

  -- 5. Optimistic CAS check (P0-01 & P0-02)
  if p_action <> 'ensure_week' and v_cur_rev <> coalesce(p_expected_revision, -1) then
    return jsonb_build_object(
      'ok', false,
      'error', 'CONFLICT_STALE_REVISION',
      'current_revision', v_cur_rev,
      'current_weekly10', v_cur
    );
  end if;

  v_next := v_cur;

  -- ============================================================
  -- 6. Server-Authoritative State Transitions
  -- ============================================================

  if p_action = 'ensure_week' then
    if v_cur_week >= v_now_week and (v_state ? 'weekly10') then
      return jsonb_build_object('ok', true, 'noop', true, 'weekly10', v_cur);
    end if;

    -- Apply deferred pendingConfig on new week rollover (R08)
    if v_pending_cfg is not null then
      if (v_pending_cfg ->> 'rewardMode') in ('stamp_card', 'money', 'minutes') then
        v_mode := v_pending_cfg ->> 'rewardMode';
      end if;
      if (v_pending_cfg ? 'moneyMaxVnd') then
        v_money_max := greatest(0, (v_pending_cfg ->> 'moneyMaxVnd')::int);
      end if;
      if (v_pending_cfg ? 'minutesMax') then
        v_min_max := greatest(0, (v_pending_cfg ->> 'minutesMax')::int);
      end if;
    end if;

    v_next := v_cur || jsonb_build_object(
      'weekKey', v_now_week,
      'revision', v_cur_rev + 1,
      'shares', 10,
      'rewardMode', v_mode,
      'moneyMaxVnd', v_money_max,
      'minutesMax', v_min_max,
      'pendingConfig', null,
      'openSlips', '[]'::jsonb,
      'lastRecoveredDate', '',
      'pendingRepair', null,
      'lastEvent', null,
      'settled', (v_settled_keys @> to_jsonb(v_now_week)),
      'processedEventIds', public.w10_append_event(v_event_ids, p_event_id),
      'logs', public.w10_prepend_log(v_cur -> 'logs', v_today || ': Tuần mới ' || v_now_week || ' bắt đầu (10/10 phần quà)')
    );

  elsif p_action = 'record_independent_day' then
    if coalesce(v_cur ->> 'lastIndependentDate', '') = v_today then
      return jsonb_build_object('ok', true, 'noop', true, 'weekly10', v_cur);
    end if;

    -- Verify directly against DB tasks array (P1-02)
    for v_task in
      select value from jsonb_array_elements(coalesce(v_state -> 'tasks', '[]'::jsonb))
    loop
      if public.task_applies_vn_today(v_task, v_today, v_weekday) then
        v_due_count := v_due_count + 1;
        if coalesce((v_task ->> 'completed')::boolean, false) then
          v_done_count := v_done_count + 1;
        end if;
      end if;
    end loop;

    if v_due_count = 0 or v_done_count < v_due_count then
      return jsonb_build_object('ok', false, 'error', 'TASKS_NOT_ALL_DONE', 'current_weekly10', v_cur);
    end if;

    v_next := v_cur || jsonb_build_object(
      'revision', v_cur_rev + 1,
      'independentDays', coalesce((v_cur ->> 'independentDays')::int, 0) + 1,
      'lastIndependentDate', v_today,
      'processedEventIds', public.w10_append_event(v_event_ids, p_event_id)
    );

  elsif p_action = 'request_repair' then
    if v_settled then
      return jsonb_build_object('ok', false, 'error', 'WEEK_ALREADY_SETTLED', 'current_weekly10', v_cur);
    end if;
    if v_shares >= 10 then
      return jsonb_build_object('ok', false, 'error', 'ALREADY_FULL', 'current_weekly10', v_cur);
    end if;
    if v_pending_repair is not null then
      return jsonb_build_object('ok', false, 'error', 'REPAIR_ALREADY_PENDING', 'current_weekly10', v_cur);
    end if;
    if coalesce(v_cur ->> 'lastRecoveredDate', '') = v_today then
      return jsonb_build_object('ok', false, 'error', 'DAILY_RECOVERY_LIMIT', 'current_weekly10', v_cur);
    end if;

    v_slip_id := coalesce(p_payload ->> 'slipId', '');
    select elem into v_slip
    from jsonb_array_elements(v_slips) elem
    where elem ->> 'id' = v_slip_id
    limit 1;

    if v_slip is null
       or coalesce(v_slip ->> 'status', '') <> 'open'
       or coalesce((v_slip ->> 'deducted')::boolean, false) = false
       or coalesce(v_slip ->> 'weekKey', '') <> v_cur_week then
      return jsonb_build_object('ok', false, 'error', 'SLIP_NOT_ELIGIBLE', 'current_weekly10', v_cur);
    end if;

    if coalesce(v_slip ->> 'dateKey', '') = '' or (v_slip ->> 'dateKey') >= v_today then
      return jsonb_build_object('ok', false, 'error', 'SAME_DAY_REPAIR_BLOCKED', 'current_weekly10', v_cur);
    end if;

    v_next := v_cur || jsonb_build_object(
      'revision', v_cur_rev + 1,
      'pendingRepair', jsonb_build_object(
        'slipId', v_slip ->> 'id',
        'ruleId', v_slip ->> 'ruleId',
        'ruleTitle', v_slip ->> 'ruleTitle',
        'dateKey', v_today
      ),
      'processedEventIds', public.w10_append_event(v_event_ids, p_event_id)
    );

  elsif p_action = 'record_violation' then
    if v_settled then
      return jsonb_build_object('ok', false, 'error', 'WEEK_ALREADY_SETTLED', 'current_weekly10', v_cur);
    end if;
    if v_cur_week <> v_now_week then
      return jsonb_build_object('ok', false, 'error', 'WEEK_ROLLOVER_REQUIRED', 'current_weekly10', v_cur);
    end if;

    v_target_rule_id := coalesce(p_payload ->> 'ruleId', '');
    select elem into v_rule
    from jsonb_array_elements(v_rules) elem
    where elem ->> 'id' = v_target_rule_id and coalesce((elem ->> 'enabled')::boolean, true) = true
    limit 1;

    if v_rule is null then
      return jsonb_build_object('ok', false, 'error', 'RULE_NOT_FOUND', 'current_weekly10', v_cur);
    end if;

    -- R03: First slip on new rule familiarizes (0 deduction)
    if coalesce((v_rule ->> 'familiarized')::boolean, false) = false then
      select jsonb_agg(
        case when elem ->> 'id' = v_target_rule_id then elem || '{"familiarized": true}'::jsonb else elem end
      ) into v_new_rules
      from jsonb_array_elements(v_rules) elem;

      v_next := v_cur || jsonb_build_object(
        'revision', v_cur_rev + 1,
        'rules', v_new_rules,
        'lastEvent', jsonb_build_object('type', 'familiarize', 'ruleId', v_target_rule_id, 'weekKey', v_cur_week, 'dateKey', v_today),
        'processedEventIds', public.w10_append_event(v_event_ids, p_event_id),
        'logs', public.w10_prepend_log(v_cur -> 'logs', v_today || ': Nhắc làm quen lần đầu "' || (v_rule ->> 'title') || '" (0 trừ)')
      );
      v_meta := jsonb_build_object('kind', 'familiarized', 'shares', v_shares);

    elsif v_shares <= 0 then
      -- B04: Already 0/10 -> no negative, no recovery slip
      v_next := v_cur || jsonb_build_object(
        'revision', v_cur_rev + 1,
        'processedEventIds', public.w10_append_event(v_event_ids, p_event_id),
        'logs', public.w10_prepend_log(v_cur -> 'logs', v_today || ': Ghi nhận "' || (v_rule ->> 'title') || '" (đã 0/10, không trừ âm)')
      );
      v_meta := jsonb_build_object('kind', 'at_zero', 'shares', 0);

    else
      v_slip_id := 'sl_' || p_event_id;
      v_slip := jsonb_build_object(
        'id', v_slip_id,
        'ruleId', v_target_rule_id,
        'ruleTitle', v_rule ->> 'title',
        'weekKey', v_cur_week,
        'dateKey', v_today,
        'deducted', true,
        'status', 'open'
      );
      v_shares := v_shares - 1;
      v_next := v_cur || jsonb_build_object(
        'revision', v_cur_rev + 1,
        'shares', v_shares,
        'openSlips', v_slips || jsonb_build_array(v_slip),
        'lastEvent', jsonb_build_object('type', 'violation', 'slipId', v_slip_id, 'ruleId', v_target_rule_id, 'weekKey', v_cur_week, 'dateKey', v_today),
        'processedEventIds', public.w10_append_event(v_event_ids, p_event_id),
        'logs', public.w10_prepend_log(v_cur -> 'logs', v_today || ': Vi phạm "' || (v_rule ->> 'title') || '" (-1 phần → ' || v_shares || '/10)')
      );
      v_meta := jsonb_build_object('kind', 'deducted', 'shares', v_shares, 'slip', v_slip);
    end if;

  elsif p_action = 'undo_last_event' then
    if v_settled then
      return jsonb_build_object('ok', false, 'error', 'WEEK_ALREADY_SETTLED', 'current_weekly10', v_cur);
    end if;
    if v_last_event is null then
      return jsonb_build_object('ok', false, 'error', 'NOTHING_TO_UNDO', 'current_weekly10', v_cur);
    end if;
    if coalesce(v_last_event ->> 'weekKey', '') <> v_cur_week then
      return jsonb_build_object('ok', false, 'error', 'STALE_UNDO', 'current_weekly10', v_cur);
    end if;

    if (v_last_event ->> 'type') = 'familiarize' then
      v_target_rule_id := v_last_event ->> 'ruleId';
      select jsonb_agg(
        case when elem ->> 'id' = v_target_rule_id then elem || '{"familiarized": false}'::jsonb else elem end
      ) into v_new_rules
      from jsonb_array_elements(v_rules) elem;

      v_next := v_cur || jsonb_build_object(
        'revision', v_cur_rev + 1,
        'rules', v_new_rules,
        'lastEvent', null,
        'processedEventIds', public.w10_append_event(v_event_ids, p_event_id),
        'logs', public.w10_prepend_log(v_cur -> 'logs', v_today || ': Hoàn tác nhắc làm quen nhầm')
      );
      v_meta := jsonb_build_object('undone', 'familiarize');

    elsif (v_last_event ->> 'type') = 'violation' then
      v_slip_id := v_last_event ->> 'slipId';
      select elem into v_slip
      from jsonb_array_elements(v_slips) elem
      where elem ->> 'id' = v_slip_id and elem ->> 'status' = 'open' and coalesce((elem ->> 'deducted')::boolean, false) = true
      limit 1;

      if v_slip is null then
        return jsonb_build_object('ok', false, 'error', 'STALE_UNDO', 'current_weekly10', v_cur);
      end if;

      v_shares := least(10, v_shares + 1);
      select jsonb_agg(
        case when elem ->> 'id' = v_slip_id then elem || '{"status": "undone"}'::jsonb else elem end
      ) into v_slips
      from jsonb_array_elements(v_slips) elem;

      if v_pending_repair is not null and (v_pending_repair ->> 'slipId') = v_slip_id then
        v_pending_repair := null;
      end if;

      v_next := v_cur || jsonb_build_object(
        'revision', v_cur_rev + 1,
        'shares', v_shares,
        'openSlips', v_slips,
        'pendingRepair', coalesce(v_pending_repair, 'null'::jsonb),
        'lastEvent', null,
        'processedEventIds', public.w10_append_event(v_event_ids, p_event_id),
        'logs', public.w10_prepend_log(v_cur -> 'logs', v_today || ': Hoàn tác vi phạm nhầm (+1 → ' || v_shares || '/10)')
      );
      v_meta := jsonb_build_object('undone', 'violation', 'shares', v_shares);
    else
      return jsonb_build_object('ok', false, 'error', 'NOTHING_TO_UNDO', 'current_weekly10', v_cur);
    end if;

  elsif p_action = 'approve_repair' then
    if v_settled then
      return jsonb_build_object('ok', false, 'error', 'WEEK_ALREADY_SETTLED', 'current_weekly10', v_cur);
    end if;
    if v_pending_repair is null then
      return jsonb_build_object('ok', false, 'error', 'NO_PENDING_REPAIR', 'current_weekly10', v_cur);
    end if;
    if coalesce(v_cur ->> 'lastRecoveredDate', '') = v_today then
      return jsonb_build_object('ok', false, 'error', 'DAILY_RECOVERY_LIMIT', 'current_weekly10', v_cur);
    end if;

    v_slip_id := v_pending_repair ->> 'slipId';
    select elem into v_slip
    from jsonb_array_elements(v_slips) elem
    where elem ->> 'id' = v_slip_id
      and elem ->> 'status' = 'open'
      and coalesce((elem ->> 'deducted')::boolean, false) = true
      and elem ->> 'weekKey' = v_cur_week
    limit 1;

    if v_slip is null then
      return jsonb_build_object('ok', false, 'error', 'SLIP_NOT_ELIGIBLE', 'current_weekly10', v_cur);
    end if;
    if coalesce(v_slip ->> 'dateKey', '') = '' or (v_slip ->> 'dateKey') >= v_today then
      return jsonb_build_object('ok', false, 'error', 'SAME_DAY_REPAIR_BLOCKED', 'current_weekly10', v_cur);
    end if;

    v_shares := least(10, v_shares + 1);
    select jsonb_agg(
      case when elem ->> 'id' = v_slip_id then elem || '{"status": "recovered"}'::jsonb else elem end
    ) into v_slips
    from jsonb_array_elements(v_slips) elem;

    v_next := v_cur || jsonb_build_object(
      'revision', v_cur_rev + 1,
      'shares', v_shares,
      'openSlips', v_slips,
      'lastRecoveredDate', v_today,
      'pendingRepair', null,
      'lastEvent', null,
      'processedEventIds', public.w10_append_event(v_event_ids, p_event_id),
      'logs', public.w10_prepend_log(v_cur -> 'logs', v_today || ': Sửa sai thành công "' || (v_slip ->> 'ruleTitle') || '" (+1 → ' || v_shares || '/10)')
    );
    v_meta := jsonb_build_object('shares', v_shares);

  elsif p_action = 'reject_repair' then
    if v_pending_repair is null then
      return jsonb_build_object('ok', false, 'error', 'NO_PENDING_REPAIR', 'current_weekly10', v_cur);
    end if;
    v_next := v_cur || jsonb_build_object(
      'revision', v_cur_rev + 1,
      'pendingRepair', null,
      'processedEventIds', public.w10_append_event(v_event_ids, p_event_id)
    );

  elsif p_action = 'settle_week' then
    if v_settled or (v_settled_keys @> to_jsonb(v_cur_week)) then
      return jsonb_build_object('ok', false, 'error', 'WEEK_ALREADY_SETTLED', 'current_weekly10', v_cur);
    end if;

    -- P1-01: Enforce Sunday VN cutoff (or late settlement for a completed past week)
    if v_cur_week > v_now_week or (v_cur_week = v_now_week and v_isodow < 7) then
      return jsonb_build_object('ok', false, 'error', 'SETTLE_BEFORE_SUNDAY_BLOCKED', 'current_weekly10', v_cur);
    end if;

    if v_mode = 'money' then
      v_payout := floor((v_money_max::numeric * v_shares) / 10)::int;
      v_log_entry := v_today || ': Chốt tuần ' || v_cur_week || ' (' || v_shares || '/10 → ' || v_payout || 'đ)';
    elsif v_mode = 'minutes' then
      v_payout := floor((v_min_max::numeric * v_shares) / 10)::int;
      v_log_entry := v_today || ': Chốt tuần ' || v_cur_week || ' (' || v_shares || '/10 → ' || v_payout || ' phút)';
    else
      v_payout := v_shares;
      v_filled := coalesce((v_card ->> 'filled')::int, 0);
      v_target := coalesce((v_card ->> 'target')::int, 20);
      v_ready := coalesce((v_card ->> 'readyToClaim')::boolean, false);
      if v_ready then
        v_waiting_claim := true;
        v_log_entry := v_today || ': Chốt tuần ' || v_cur_week || ' (' || v_shares || '/10) — thẻ quà đang đầy chờ trao';
      else
        v_overflow := greatest(0, (v_filled + v_payout) - v_target);
        v_filled := least(v_target, v_filled + v_payout);
        v_ready := (v_filled >= v_target);
        v_card := v_card || jsonb_build_object('filled', v_filled, 'readyToClaim', v_ready);
        v_log_entry := v_today || ': Chốt tuần ' || v_cur_week || ' (+' || v_payout || ' ô → ' || v_filled || '/' || v_target || ' ô)';
      end if;
    end if;

    -- P1-02: Preserve full settledWeekKeys history (no 52-week truncation conflict)
    v_settled_keys := v_settled_keys || jsonb_build_array(to_jsonb(v_cur_week));

    v_next := v_cur || jsonb_build_object(
      'revision', v_cur_rev + 1,
      'settled', true,
      'settledWeekKeys', v_settled_keys,
      'stampCard', v_card,
      'pendingRepair', null,
      'lastEvent', null,
      'processedEventIds', public.w10_append_event(v_event_ids, p_event_id),
      'logs', public.w10_prepend_log(v_cur -> 'logs', v_log_entry)
    );
    v_meta := jsonb_build_object(
      'payout', jsonb_build_object('mode', v_mode, 'shares', v_shares, 'amount', v_payout),
      'overflowDiscarded', v_overflow,
      'cardWaitingClaim', v_waiting_claim
    );

  elsif p_action = 'claim_stamp_card' then
    v_ready := coalesce((v_card ->> 'readyToClaim')::boolean, false);
    if not v_ready then
      return jsonb_build_object('ok', false, 'error', 'NOT_READY_TO_CLAIM', 'current_weekly10', v_cur);
    end if;

    v_meta := jsonb_build_object('claimedTitle', coalesce(v_card ->> 'title', ''));
    v_card := v_card || jsonb_build_object('filled', 0, 'readyToClaim', false);
    v_next := v_cur || jsonb_build_object(
      'revision', v_cur_rev + 1,
      'stampCard', v_card,
      'processedEventIds', public.w10_append_event(v_event_ids, p_event_id),
      'logs', public.w10_prepend_log(v_cur -> 'logs', v_today || ': Đã trao quà thẻ "' || coalesce(v_card ->> 'title', '') || '" & mở thẻ mới')
    );

  elsif p_action = 'update_config' then
    v_filled := coalesce((v_card ->> 'filled')::int, 0);
    v_target := coalesce((v_card ->> 'target')::int, 20);
    v_ready := coalesce((v_card ->> 'readyToClaim')::boolean, false);

    if p_payload ? 'stampTarget' then
      if jsonb_typeof(p_payload -> 'stampTarget') <> 'number' then
        return jsonb_build_object('ok', false, 'error', 'INVALID_STAMP_TARGET', 'current_weekly10', v_cur);
      end if;
      v_req_target := floor((p_payload ->> 'stampTarget')::numeric)::int;
      if v_req_target not in (10, 20, 30) then
        return jsonb_build_object('ok', false, 'error', 'INVALID_STAMP_TARGET', 'current_weekly10', v_cur);
      end if;
      if v_req_target < v_filled then
        return jsonb_build_object('ok', false, 'error', 'TARGET_BELOW_FILLED', 'current_weekly10', v_cur);
      end if;
    else
      v_req_target := v_target;
    end if;

    v_req_title := case when p_payload ? 'stampTitle' then left(trim(coalesce(p_payload ->> 'stampTitle', '')), 80) else coalesce(v_card ->> 'title', '') end;
    if v_req_title = '' then v_req_title := coalesce(v_card ->> 'title', ''); end if;
    v_req_icon := case when p_payload ? 'stampIcon' then left(coalesce(p_payload ->> 'stampIcon', ''), 8) else coalesce(v_card ->> 'icon', '📚') end;

    -- P1-01: Commitment lock when filled > 0 or readyToClaim
    if (v_filled > 0 or v_ready) and (
      v_req_target <> v_target
      or v_req_title <> coalesce(v_card ->> 'title', '')
      or v_req_icon <> coalesce(v_card ->> 'icon', '📚')
    ) then
      return jsonb_build_object('ok', false, 'error', 'STAMP_CARD_LOCKED_IN_PROGRESS', 'current_weekly10', v_cur);
    end if;

    v_card := v_card || jsonb_build_object(
      'target', v_req_target,
      'title', v_req_title,
      'icon', v_req_icon,
      'readyToClaim', (v_filled >= v_req_target)
    );

    -- P1-01 / R08: Mid-week reward mode/budget changes MUST defer to next week once week is active (revision > 0 and not settled)
    v_req_mode := case when (p_payload ->> 'rewardMode') in ('stamp_card', 'money', 'minutes') then (p_payload ->> 'rewardMode') else null end;
    v_req_money := case when p_payload ? 'moneyMaxVnd' and jsonb_typeof(p_payload -> 'moneyMaxVnd') = 'number' then greatest(0, floor((p_payload ->> 'moneyMaxVnd')::numeric)::int) else null end;
    v_req_mins := case when p_payload ? 'minutesMax' and jsonb_typeof(p_payload -> 'minutesMax') = 'number' then greatest(0, floor((p_payload ->> 'minutesMax')::numeric)::int) else null end;

    if (
      (v_req_mode is not null and v_req_mode <> v_mode)
      or (v_req_money is not null and v_req_money <> v_money_max)
      or (v_req_mins is not null and v_req_mins <> v_min_max)
    ) then
      if coalesce((p_payload ->> 'deferToNextWeek')::boolean, false) or (not v_settled and v_cur_rev > 0) then
        v_deferred := true;
        v_pending_cfg := coalesce(v_pending_cfg, '{}'::jsonb);
        if v_req_mode is not null then v_pending_cfg := v_pending_cfg || jsonb_build_object('rewardMode', v_req_mode); end if;
        if v_req_money is not null then v_pending_cfg := v_pending_cfg || jsonb_build_object('moneyMaxVnd', v_req_money); end if;
        if v_req_mins is not null then v_pending_cfg := v_pending_cfg || jsonb_build_object('minutesMax', v_req_mins); end if;
      else
        if v_req_mode is not null then v_mode := v_req_mode; end if;
        if v_req_money is not null then v_money_max := v_req_money; end if;
        if v_req_mins is not null then v_min_max := v_req_mins; end if;
      end if;
    end if;

    -- Rules update (never allow resetting familiarized=true back to false)
    if p_payload ? 'rules' and jsonb_typeof(p_payload -> 'rules') = 'array' then
      v_new_rules := '[]'::jsonb;
      for v_in_rule in select value from jsonb_array_elements(p_payload -> 'rules') loop
        v_rid := coalesce(v_in_rule ->> 'id', '');
        v_rtitle := left(trim(coalesce(v_in_rule ->> 'title', '')), 100);
        if v_rid <> '' and v_rtitle <> '' and not (v_rid = any(v_seen_ids)) then
          v_seen_ids := array_append(v_seen_ids, v_rid);
          select elem into v_old_rule from jsonb_array_elements(v_rules) elem where elem ->> 'id' = v_rid limit 1;
          v_new_rules := v_new_rules || jsonb_build_array(jsonb_build_object(
            'id', v_rid,
            'title', v_rtitle,
            'familiarized', coalesce((v_old_rule ->> 'familiarized')::boolean, false) or coalesce((v_in_rule ->> 'familiarized')::boolean, false),
            'enabled', coalesce((v_in_rule ->> 'enabled')::boolean, true)
          ));
        end if;
      end loop;
      if jsonb_array_length(v_new_rules) > 0 then
        v_rules := v_new_rules;
      end if;
    end if;

    v_next := v_cur || jsonb_build_object(
      'revision', v_cur_rev + 1,
      'rewardMode', v_mode,
      'moneyMaxVnd', v_money_max,
      'minutesMax', v_min_max,
      'stampCard', v_card,
      'pendingConfig', coalesce(v_pending_cfg, 'null'::jsonb),
      'rules', v_rules,
      'processedEventIds', public.w10_append_event(v_event_ids, p_event_id)
    );
    v_meta := jsonb_build_object('deferredToNextWeek', v_deferred);
  end if;

  -- 7. Atomic commit inside transaction with local trigger marker
  perform set_config('app.weekly10_rpc', '1', true);

  update public.game_states
  set state = jsonb_set(v_state, '{weekly10}', v_next, true),
      updated_at = v_now
  where child_id = p_child_id;

  return jsonb_build_object('ok', true, 'weekly10', v_next) || v_meta;
end;
$$;

revoke all on function public.weekly10_dispatch(uuid, text, jsonb, int, text, text) from public, anon;
grant execute on function public.weekly10_dispatch(uuid, text, jsonb, int, text, text) to authenticated;
