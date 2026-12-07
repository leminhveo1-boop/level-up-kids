-- ============================================================
-- Level Up Kids — Weekly 10 PA3 Server-Authoritative Atomic Engine
-- Closes ALL Gate 4 Candidate 2, 3 & 4 Blockers:
--   P0-01 (C4): Fix `.upsert()` (`INSERT ... ON CONFLICT DO UPDATE`): BEFORE INSERT
--               only resets tasks/weekly10 when row does NOT yet exist, so EXCLUDED.state
--               passes untouched to BEFORE UPDATE where `w10_sanitize_kid_tasks` preserves
--               parent task config AND stamps server VN `completedDate` on `completed=true`.
--   P0-02 (C3): Revoke direct DELETE on `public.children` (blocks ON DELETE CASCADE bypass)
--               + PIN-gated `delete_child_with_pin(...)`; lock `profiles` PIN columns.
--   P1-01 (C4): Versioned `tasksRevision` CAS + `processedTaskEventIds` idempotency on
--               PIN-gated `sync_parent_tasks` (supports onboarding/journey/preset/timetable
--               with `CONFLICT_STALE_TASKS_REVISION` recovery).
--   P1-02 (C4): Preserve ALL participated unsettled weeks in `unsettledWeeks[]` (multi-week
--               missed-Sunday safe, zero minted rewards for skipped weeks) and defer/lock
--               stampCard changes while any `stamp_card` week remains unsettled.
--   P1-03 (C4): Per-rule 10-second R05 dedup via `lastViolationAtByRule` separated from
--               `lastEvent` (Undo), blocking A -> B -> A within 10s regardless of eventId.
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
    'unsettledWeeks', '[]'::jsonb,
    'unsettledPreviousWeek', null,
    'rules', jsonb_build_array(
      jsonb_build_object('id', 'w10_r1', 'title', 'Tắt màn hình đúng giờ quy định', 'familiarized', true, 'enabled', true),
      jsonb_build_object('id', 'w10_r2', 'title', 'Ngồi vào bàn học đúng giờ đã chốt', 'familiarized', true, 'enabled', true),
      jsonb_build_object('id', 'w10_r3', 'title', 'Tự dọn góc học tập & đồ chơi sau khi dùng', 'familiarized', false, 'enabled', true)
    ),
    'openSlips', '[]'::jsonb,
    'lastRecoveredDate', '',
    'pendingRepair', null,
    'lastEvent', null,
    'lastViolationAtByRule', '{}'::jsonb,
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

-- Helper: normalize unsettledWeeks array (migrates legacy singular unsettledPreviousWeek cleanly)
create or replace function public.w10_get_unsettled_weeks(p_cur jsonb, p_settled_keys jsonb)
returns jsonb
language plpgsql
immutable
as $$
declare
  v_arr jsonb := '[]'::jsonb;
  v_elem jsonb;
  v_wk text;
  v_seen text[] := array[]::text[];
  v_legacy jsonb;
begin
  if p_cur ? 'unsettledWeeks' and jsonb_typeof(p_cur -> 'unsettledWeeks') = 'array' then
    for v_elem in select value from jsonb_array_elements(p_cur -> 'unsettledWeeks') loop
      if jsonb_typeof(v_elem) = 'object' then
        v_wk := coalesce(v_elem ->> 'weekKey', '');
        if v_wk <> '' and not (v_wk = any(v_seen)) and not (coalesce(p_settled_keys, '[]'::jsonb) @> to_jsonb(v_wk)) then
          v_seen := array_append(v_seen, v_wk);
          v_arr := v_arr || jsonb_build_array(v_elem);
        end if;
      end if;
    end loop;
  end if;

  v_legacy := case when p_cur -> 'unsettledPreviousWeek' is null or p_cur -> 'unsettledPreviousWeek' = 'null'::jsonb then null else p_cur -> 'unsettledPreviousWeek' end;
  if v_legacy is not null and jsonb_typeof(v_legacy) = 'object' then
    v_wk := coalesce(v_legacy ->> 'weekKey', '');
    if v_wk <> '' and not (v_wk = any(v_seen)) and not (coalesce(p_settled_keys, '[]'::jsonb) @> to_jsonb(v_wk)) then
      v_arr := v_arr || jsonb_build_array(v_legacy);
    end if;
  end if;

  return v_arr;
end;
$$;

-- Helper: returns true if any unsettled week committed to stamp_card mode
create or replace function public.w10_has_unsettled_stamp_week(p_unsettled jsonb)
returns boolean
language sql
immutable
as $$
  select exists (
    select 1
    from jsonb_array_elements(coalesce(p_unsettled, '[]'::jsonb)) elem
    where coalesce(elem ->> 'rewardMode', 'stamp_card') = 'stamp_card'
  );
$$;

-- P1-03 Helper: force initial INSERT tasks to be uncompleted with empty completedDate
create or replace function public.w10_reset_inserted_tasks(p_tasks jsonb)
returns jsonb
language sql
immutable
as $$
  select case
    when p_tasks is null or jsonb_typeof(p_tasks) <> 'array' then '[]'::jsonb
    else coalesce(
      (
        select jsonb_agg(
          case
            when jsonb_typeof(elem) = 'object' then
              elem || jsonb_build_object('completed', false, 'completedDate', '')
            else elem
          end
          order by ord
        )
        from jsonb_array_elements(p_tasks) with ordinality as t(elem, ord)
      ),
      '[]'::jsonb
    )
  end;
$$;

-- P0-01 (C6) Helper: Server-authoritative timetable task generator from DB `state.timetable` (Asia/Ho_Chi_Minh)
-- Mirrors src/lib/game/timetable.js `generateTimetableTasks(timetable, now)` so Daily Reset NEVER trusts client timetable tasks.
create or replace function public.w10_generate_timetable_tasks(p_timetable jsonb, p_now timestamptz)
returns jsonb
language plpgsql
immutable
as $$
declare
  v_tasks jsonb := '[]'::jsonb;
  v_subjects jsonb;
  v_week jsonb;
  v_today_key text := public.vn_weekday_key(p_now);
  v_tomorrow_key text := public.vn_weekday_key(p_now + interval '1 day');
  v_stamp text := public.vn_date_key(p_now);
  v_defaults jsonb;
  v_exp int;
  v_points int;
  v_energy int;
  v_hw_names text[] := array[]::text[];
  v_hw_ids jsonb := '[]'::jsonb;
  v_prep_names text[] := array[]::text[];
  v_prep_ids jsonb := '[]'::jsonb;
  v_sid text;
  v_subj jsonb;
begin
  if p_timetable is null or jsonb_typeof(p_timetable) <> 'object' then
    return '[]'::jsonb;
  end if;
  if coalesce((p_timetable ->> 'enabled')::boolean, false) = false then
    return '[]'::jsonb;
  end if;

  v_subjects := coalesce(p_timetable -> 'subjects', '{}'::jsonb);
  v_week := coalesce(p_timetable -> 'week', '{}'::jsonb);
  v_defaults := coalesce(p_timetable -> 'taskDefaults', '{}'::jsonb);
  v_exp := greatest(0, coalesce((v_defaults ->> 'exp')::int, 15));
  v_points := greatest(0, coalesce((v_defaults ->> 'points')::int, 15));
  v_energy := greatest(0, coalesce((v_defaults ->> 'energy')::int, 15));

  -- Today's homework subjects
  if jsonb_typeof(v_week -> v_today_key) = 'array' then
    for v_sid in select value from jsonb_array_elements_text(v_week -> v_today_key) loop
      v_subj := v_subjects -> v_sid;
      if v_subj is not null and jsonb_typeof(v_subj) = 'object' and coalesce((v_subj ->> 'hasHomework')::boolean, true) then
        v_hw_names := array_append(v_hw_names, coalesce(v_subj ->> 'name', v_sid));
        v_hw_ids := v_hw_ids || jsonb_build_array(to_jsonb(v_sid));
      end if;
    end loop;
  end if;

  if array_length(v_hw_names, 1) > 0 then
    v_tasks := v_tasks || jsonb_build_array(jsonb_build_object(
      'id', 'tt_homework_' || v_stamp,
      'title', '📚 Làm bài tập về nhà: ' || array_to_string(v_hw_names, ', '),
      'exp', v_exp,
      'points', v_points,
      'energy', v_energy,
      'category', 'intellect',
      'completed', false,
      'completedDate', '',
      'statKey', 'intellect',
      'statVal', 2,
      'custom', true,
      'isMandatory', false,
      'verifyType', 'parent',
      'source', 'timetable',
      'kind', 'homework',
      'subjectIds', v_hw_ids,
      'missStreak', -1
    ));
  end if;

  -- Tomorrow's prep subjects
  if jsonb_typeof(v_week -> v_tomorrow_key) = 'array' then
    for v_sid in select value from jsonb_array_elements_text(v_week -> v_tomorrow_key) loop
      v_subj := v_subjects -> v_sid;
      if v_subj is not null and jsonb_typeof(v_subj) = 'object' and coalesce((v_subj ->> 'needsPrep')::boolean, true) then
        v_prep_names := array_append(v_prep_names, coalesce(v_subj ->> 'name', v_sid));
        v_prep_ids := v_prep_ids || jsonb_build_array(to_jsonb(v_sid));
      end if;
    end loop;
  end if;

  if array_length(v_prep_names, 1) > 0 then
    v_tasks := v_tasks || jsonb_build_array(jsonb_build_object(
      'id', 'tt_prep_' || v_stamp,
      'title', '🎒 Soạn sách vở + xem bài mai: ' || array_to_string(v_prep_names, ', '),
      'exp', v_exp,
      'points', v_points,
      'energy', v_energy,
      'category', 'intellect',
      'completed', false,
      'completedDate', '',
      'statKey', 'intellect',
      'statVal', 2,
      'custom', true,
      'isMandatory', false,
      'verifyType', 'trust',
      'source', 'timetable',
      'kind', 'prep',
      'subjectIds', v_prep_ids,
      'missStreak', -1
    ));
  end if;

  return v_tasks;
end;
$$;

-- P0-01 (C8) Helper: Server-authoritative journey stage task builder mirroring ALL 12/12 journeys
-- in `src/lib/game/journeys.js` (`JOURNEY_CATALOG`). Used by `apply_daily_reset` when advancing
-- journey stages so the server NEVER trusts client-supplied journey task content (title/points/verifyType).
create or replace function public.w10_build_journey_stage_tasks(p_journey_id text, p_stage int, p_seed text)
returns jsonb
language plpgsql
immutable
as $$
declare
  v_catalog jsonb := '{
    "brush_teeth_46": [
      [{"title":"🦷 Đánh răng tối cùng bố mẹ","category":"discipline","exp":10,"points":10,"energy":8,"verifyType":"parent"}],
      [{"title":"🦷 Đánh răng buổi sáng","category":"discipline","exp":10,"points":10,"energy":8,"verifyType":"parent"},{"title":"🌙 Đánh răng buổi tối","category":"discipline","exp":10,"points":10,"energy":8,"verifyType":"parent"}],
      [{"title":"🦷 Tự đánh răng sáng & tối không cần ai nhắc","category":"discipline","exp":15,"points":15,"energy":10,"verifyType":"trust"}]
    ],
    "tidy_toys_46": [
      [{"title":"🧸 Cất 3 món đồ chơi vào đúng chỗ","category":"help","exp":10,"points":10,"energy":8,"verifyType":"parent"}],
      [{"title":"🧸 Cất hết đồ chơi sau mỗi lần chơi","category":"help","exp":12,"points":12,"energy":10,"verifyType":"parent"}],
      [{"title":"🧸 Tự cất đồ chơi không cần nhắc","category":"help","exp":15,"points":15,"energy":10,"verifyType":"trust"}]
    ],
    "morning_dress_46": [
      [{"title":"👕 Tự mặc 1 món (áo hoặc quần)","category":"discipline","exp":10,"points":10,"energy":8,"verifyType":"parent"}],
      [{"title":"👕 Tự mặc cả bộ quần áo","category":"discipline","exp":12,"points":12,"energy":10,"verifyType":"parent"}],
      [{"title":"👕 Tự chọn và mặc đồ không cần nhắc","category":"discipline","exp":15,"points":15,"energy":10,"verifyType":"trust"}]
    ],
    "school_bag_79": [
      [{"title":"🎒 Soạn cặp theo thời khoá biểu cùng bố mẹ","category":"discipline","exp":15,"points":15,"energy":10,"verifyType":"parent"}],
      [{"title":"🎒 Tự soạn cặp, bố mẹ kiểm tra lại","category":"discipline","exp":18,"points":18,"energy":12,"verifyType":"parent"}],
      [{"title":"🎒 Tự soạn cặp không cần kiểm tra","category":"discipline","exp":20,"points":20,"energy":15,"verifyType":"trust"}]
    ],
    "reading_79": [
      [{"title":"📖 Đọc sách 5 phút cùng bố mẹ","category":"intellect","exp":15,"points":15,"energy":10,"verifyType":"parent"}],
      [{"title":"📚 Tự đọc sách 10 phút","category":"intellect","exp":18,"points":18,"energy":12,"verifyType":"focus","durationMin":10}],
      [{"title":"📚 Tự đọc sách 15 phút","category":"intellect","exp":20,"points":20,"energy":15,"verifyType":"focus","durationMin":15}]
    ],
    "morning_79": [
      [{"title":"⏰ Dậy sau tiếng chuông đầu tiên","category":"discipline","exp":15,"points":15,"energy":10,"verifyType":"parent"}],
      [{"title":"⏰ Dậy đúng giờ","category":"discipline","exp":15,"points":15,"energy":10,"verifyType":"parent"},{"title":"🛏️ Gấp chăn màn ngay khi dậy","category":"discipline","exp":12,"points":12,"energy":8,"verifyType":"trust"}],
      [{"title":"🌅 Tự hoàn thành buổi sáng (dậy + chăn + vệ sinh) không cần nhắc","category":"discipline","exp":20,"points":20,"energy":15,"verifyType":"trust"}]
    ],
    "homework_1012": [
      [{"title":"✍️ Ngồi vào bàn học đúng giờ đã hẹn (25 phút)","category":"intellect","exp":20,"points":20,"energy":15,"verifyType":"focus","durationMin":25}],
      [{"title":"✍️ Hoàn thành bài tập trước giờ chơi tối","category":"intellect","exp":25,"points":25,"energy":18,"verifyType":"focus","durationMin":30}],
      [{"title":"✍️ Tự hoàn thành bài + tự kiểm tra lại trước khi cất","category":"intellect","exp":25,"points":25,"energy":18,"verifyType":"trust"}]
    ],
    "chores_1012": [
      [{"title":"🍽️ Làm việc nhà của mình (con tự chọn: rửa bát / quét nhà / phơi đồ...)","category":"help","exp":20,"points":20,"energy":15,"verifyType":"parent"}],
      [{"title":"🍽️ Làm việc nhà của mình đúng giờ, đúng chuẩn đã thống nhất","category":"help","exp":22,"points":22,"energy":16,"verifyType":"trust"}],
      [{"title":"🍽️ Tự làm việc nhà của mình không cần nhắc","category":"help","exp":25,"points":25,"energy":18,"verifyType":"trust"}]
    ],
    "sleep_1012": [
      [{"title":"😴 Lên giường đúng giờ đã hẹn","category":"discipline","exp":20,"points":20,"energy":15,"verifyType":"parent"}],
      [{"title":"😴 Lên giường đúng giờ","category":"discipline","exp":20,"points":20,"energy":15,"verifyType":"trust"},{"title":"🌙 Nghi thức trước ngủ: vệ sinh + soạn đồ mai + vài trang sách","category":"discipline","exp":15,"points":15,"energy":10,"verifyType":"trust"}],
      [{"title":"😴 Tự lên giường đúng giờ không cần nhắc","category":"discipline","exp":25,"points":25,"energy":18,"verifyType":"trust"}]
    ],
    "money_1315": [
      [{"title":"💰 Ghi lại mọi khoản chi trong ngày (30 giây)","category":"discipline","exp":20,"points":20,"energy":15,"verifyType":"trust"}],
      [{"title":"💰 Chia tiền tuần: Tiêu – Để dành – Chia sẻ, và ghi chép chi","category":"discipline","exp":22,"points":22,"energy":16,"verifyType":"trust"}],
      [{"title":"💰 Chi theo kế hoạch + chốt sổ mỗi tối (1 phút)","category":"discipline","exp":25,"points":25,"energy":18,"verifyType":"trust"}]
    ],
    "screen_1315": [
      [{"title":"📱 Xem & ghi lại tổng giờ màn hình hôm nay","category":"discipline","exp":20,"points":20,"energy":15,"verifyType":"trust"}],
      [{"title":"📱 Giữ trong hạn mức tự đặt + không màn hình sau giờ ngủ","category":"discipline","exp":22,"points":22,"energy":16,"verifyType":"trust"}],
      [{"title":"📱 Giữ hạn mức + máy ra khỏi phòng trước giờ ngủ","category":"discipline","exp":25,"points":25,"energy":18,"verifyType":"trust"}]
    ],
    "fitness_1315": [
      [{"title":"💪 Vận động 10 phút (môn tự chọn)","category":"strength","exp":20,"points":20,"energy":15,"verifyType":"focus","durationMin":10}],
      [{"title":"💪 Vận động 20 phút","category":"strength","exp":25,"points":25,"energy":18,"verifyType":"focus","durationMin":20}],
      [{"title":"💪 Vận động 20 phút theo lịch tự xếp","category":"strength","exp":25,"points":25,"energy":18,"verifyType":"focus","durationMin":20}]
    ]
  }'::jsonb;
  v_stages jsonb;
  v_specs jsonb;
  v_spec jsonb;
  v_idx int := 0;
  v_cat text;
  v_stat_key text;
  v_task jsonb;
  v_out jsonb := '[]'::jsonb;
begin
  if p_journey_id is null or p_stage is null or p_stage < 0 or p_stage > 2 then
    return '[]'::jsonb;
  end if;
  v_stages := v_catalog -> p_journey_id;
  if v_stages is null or jsonb_typeof(v_stages) <> 'array' then
    return '[]'::jsonb;
  end if;
  v_specs := v_stages -> p_stage;
  if v_specs is null or jsonb_typeof(v_specs) <> 'array' then
    return '[]'::jsonb;
  end if;

  for v_spec in select value from jsonb_array_elements(v_specs) loop
    v_cat := coalesce(v_spec ->> 'category', 'discipline');
    v_stat_key := case v_cat
      when 'strength' then 'strength'
      when 'intellect' then 'intellect'
      when 'creative' then 'creative'
      when 'help' then 'help'
      when 'connection' then 'help'
      else 'discipline'
    end;

    v_task := jsonb_build_object(
      'id', 'j_' || p_journey_id || '_s' || p_stage::text || '_' || v_idx::text || '_' || coalesce(p_seed, ''),
      'title', v_spec ->> 'title',
      'exp', (v_spec ->> 'exp')::int,
      'points', (v_spec ->> 'points')::int,
      'energy', (v_spec ->> 'energy')::int,
      'category', v_cat,
      'completed', false,
      'completedDate', '',
      'pendingPoints', 0,
      'earnedPoints', 0,
      'earnedCoinReward', 0,
      'earnedEnergy', 0,
      'statKey', v_stat_key,
      'statVal', 2,
      'custom', true,
      'isMandatory', false,
      'verifyType', v_spec ->> 'verifyType',
      'journeyId', p_journey_id,
      'journeyStage', p_stage,
      'missStreak', 0
    );

    if (v_spec ->> 'verifyType') = 'focus' and (v_spec ? 'durationMin') then
      v_task := jsonb_set(v_task, '{durationMin}', v_spec -> 'durationMin', true);
    end if;

    v_out := v_out || jsonb_build_array(v_task);
    v_idx := v_idx + 1;
  end loop;

  return v_out;
end;
$$;

-- P1-03 + P0-01 (C6) Helper: on direct client UPDATE, preserve parent-defined task catalog/config
-- AND server-owned `habitStreak` (cannot forge habitStreak=13 to delete parent tasks at daily reset).
create or replace function public.w10_sanitize_kid_tasks(p_old_tasks jsonb, p_new_tasks jsonb, p_today text)
returns jsonb
language plpgsql
immutable
as $$
declare
  v_result jsonb := '[]'::jsonb;
  v_old jsonb;
  v_new jsonb;
  v_old_done boolean;
  v_new_done boolean;
  v_completed_date text;
  v_merged jsonb;
  v_k text;
  v_runtime_keys text[] := array[
    'approval', 'pendingPoints', 'earnedPoints', 'earnedCoinReward', 'earnedEnergy',
    'wasApprovedToday', 'completedAt', 'wasRejected', 'rejectReason', 'focusEarnedToday',
    'missStreak', 'deferCount', 'deferredTo', 'deferSlot', 'helpRequested', 'dropReason'
  ];
begin
  if p_old_tasks is null or jsonb_typeof(p_old_tasks) <> 'array' then
    return '[]'::jsonb;
  end if;

  for v_old in select value from jsonb_array_elements(p_old_tasks) loop
    if jsonb_typeof(v_old) <> 'object' then
      continue;
    end if;

    v_new := null;
    if p_new_tasks is not null and jsonb_typeof(p_new_tasks) = 'array' and (v_old ? 'id') then
      select elem into v_new
      from jsonb_array_elements(p_new_tasks) elem
      where jsonb_typeof(elem) = 'object' and elem ->> 'id' = v_old ->> 'id'
      limit 1;
    end if;

    if v_new is null then
      v_result := v_result || jsonb_build_array(v_old);
      continue;
    end if;

    v_old_done := coalesce((v_old ->> 'completed')::boolean, false);
    v_new_done := coalesce((v_new ->> 'completed')::boolean, false);

    if not v_new_done then
      v_completed_date := '';
    elsif not v_old_done and v_new_done then
      -- Transition false -> true: stamp with server VN today
      v_completed_date := p_today;
    else
      -- Already completed previously: keep original completedDate (blocks forging yesterday's task as today)
      v_completed_date := coalesce(v_old ->> 'completedDate', '');
    end if;

    v_merged := v_old || jsonb_build_object(
      'completed', v_new_done,
      'completedDate', v_completed_date
    );

    -- Copy only safe runtime progress/rescue fields
    foreach v_k in array v_runtime_keys loop
      if v_new ? v_k then
        v_merged := jsonb_set(v_merged, array[v_k], v_new -> v_k, true);
      elsif v_merged ? v_k then
        v_merged := v_merged - v_k;
      end if;
    end loop;

    v_result := v_result || jsonb_build_array(v_merged);
  end loop;

  return v_result;
end;
$$;

-- ============================================================
-- P0-01: Lockdown direct privileges on profiles PIN columns & game_states DELETE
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

revoke delete on public.game_states from anon, authenticated;

-- ============================================================
-- P0-02: Lockdown direct DELETE on public.children (prevents ON DELETE CASCADE bypass)
-- ============================================================
drop policy if exists "children_all_own" on public.children;
drop policy if exists "children_select_own" on public.children;
drop policy if exists "children_insert_own" on public.children;
drop policy if exists "children_update_own" on public.children;

create policy "children_select_own" on public.children
  for select using (auth.uid() = parent_id);

create policy "children_insert_own" on public.children
  for insert with check (auth.uid() = parent_id);

create policy "children_update_own" on public.children
  for update using (auth.uid() = parent_id) with check (auth.uid() = parent_id);

revoke delete on public.children from anon, authenticated;

create or replace function public.delete_child_with_pin(p_child_id uuid, p_parent_pin text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if auth.uid() is null then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED');
  end if;
  if p_parent_pin is null or not public.verify_parent_pin(p_parent_pin) then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHORIZED_PARENT_PIN');
  end if;
  delete from public.children where id = p_child_id and parent_id = auth.uid();
  if not found then
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN_CHILD');
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.delete_child_with_pin(uuid, text) from public, anon;
grant execute on function public.delete_child_with_pin(uuid, text) to authenticated;

-- ============================================================
-- P0-01 (C4) + P1-03: Trigger locking weekly10, tasksRevision & parent-configured tasks
-- CRITICAL FIX for PostgreSQL `.upsert()` (`INSERT ... ON CONFLICT DO UPDATE`):
-- PostgreSQL fires BEFORE INSERT BEFORE checking unique conflict, and passes the
-- modified tuple as EXCLUDED into ON CONFLICT DO UPDATE. Therefore BEFORE INSERT
-- MUST check whether the child_id row already exists:
--   - Brand-new row (NOT EXISTS): sanitize weekly10 & force initial tasks uncompleted.
--   - Existing row (EXISTS -> upsert conflict path): leave NEW untouched so EXCLUDED
--     reaches BEFORE UPDATE cleanly, where w10_sanitize_kid_tasks enforces config lock
--     and stamps completedDate = VN today on completed=true transitions!
-- ============================================================
create or replace function public.protect_weekly10_parent_fields()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_today text := public.vn_date_key(now());
  v_old_reset_date text;
  v_new_reset_date text;
  v_old_tasks_rev int;
  v_new_tasks_rev int;
begin
  -- Authorized server RPC transaction or service-role maintenance bypasses
  if current_setting('app.weekly10_rpc', true) = '1' then
    return new;
  end if;
  if current_setting('request.jwt.claims', true) is null then
    return new;
  end if;

  if tg_op = 'INSERT' then
    -- Upsert conflict path: let EXCLUDED flow intact into BEFORE UPDATE trigger
    if exists (select 1 from public.game_states gs where gs.child_id = new.child_id) then
      return new;
    end if;

    -- Brand-new row INSERT: never accept client-forged weekly10, tasksRevision, or pre-completed tasks
    new.state := jsonb_set(coalesce(new.state, '{}'::jsonb), '{weekly10}', public.default_weekly10_jsonb(now()), true);
    new.state := jsonb_set(new.state, '{tasksRevision}', '0'::jsonb, true);
    new.state := jsonb_set(new.state, '{processedTaskEventIds}', '[]'::jsonb, true);
    if new.state ? 'tasks' then
      new.state := jsonb_set(new.state, '{tasks}', public.w10_reset_inserted_tasks(new.state -> 'tasks'), true);
    end if;
    return new;
  end if;

  if tg_op = 'UPDATE' then
    -- Detect stale autosave from a previous calendar day or older tasksRevision (P0-02 C6/C8):
    -- Rejects the ENTIRE stale snapshot (`return null`) so ZERO committed server fields
    -- (points, heroCoins, allowance, trustScore, treeGrowth, rewards, tasks, journey, updated_at)
    -- can EVER be clobbered by a delayed client autosave arriving after Daily Reset or Parent Sync!
    v_old_reset_date := coalesce(old.state ->> 'lastResetDate', '');
    v_new_reset_date := coalesce(new.state ->> 'lastResetDate', '');
    v_old_tasks_rev := coalesce((old.state ->> 'tasksRevision')::int, 0);
    v_new_tasks_rev := case
      when new.state ? 'tasksRevision' and jsonb_typeof(new.state -> 'tasksRevision') = 'number'
        then floor((new.state ->> 'tasksRevision')::numeric)::int
      else -1
    end;

    if (v_old_reset_date <> '' and v_new_reset_date <> '' and v_new_reset_date < v_old_reset_date)
       or (v_old_reset_date <> '' and v_new_reset_date = '' and v_old_reset_date = v_today)
       or (v_old_tasks_rev > 0 and v_new_tasks_rev < v_old_tasks_rev) then
      return null;
    end if;

    -- 1. weekly10 completely immutable via direct PostgREST upsert/update
    if old.state ? 'weekly10' then
      new.state := jsonb_set(coalesce(new.state, '{}'::jsonb), '{weekly10}', old.state -> 'weekly10', true);
    else
      new.state := jsonb_set(coalesce(new.state, '{}'::jsonb), '{weekly10}', public.default_weekly10_jsonb(now()), true);
    end if;

    -- 2. P0-02 (C5/C6): Protect ALL server/parent-owned planning config fields from direct client overwrite
    new.state := jsonb_set(new.state, '{tasksRevision}', coalesce(old.state -> 'tasksRevision', '0'::jsonb), true);
    new.state := jsonb_set(new.state, '{processedTaskEventIds}', coalesce(old.state -> 'processedTaskEventIds', '[]'::jsonb), true);
    if old.state ? 'timetable' then
      new.state := jsonb_set(new.state, '{timetable}', coalesce(old.state -> 'timetable', 'null'::jsonb), true);
    end if;
    if old.state ? 'journey' then
      new.state := jsonb_set(new.state, '{journey}', coalesce(old.state -> 'journey', 'null'::jsonb), true);
    end if;
    if old.state ? 'parentConfig' then
      new.state := jsonb_set(new.state, '{parentConfig}', coalesce(old.state -> 'parentConfig', '{}'::jsonb), true);
    end if;
    if v_old_reset_date <> '' then
      new.state := jsonb_set(new.state, '{lastResetDate}', old.state -> 'lastResetDate', true);
    end if;

    -- 3. P1-03 + P0-02 (C6): Preserve parent-configured task structure + server-owned habitStreak + VN completedDate.
    if old.state ? 'tasks' and jsonb_typeof(old.state -> 'tasks') = 'array' then
      new.state := jsonb_set(
        new.state,
        '{tasks}',
        public.w10_sanitize_kid_tasks(old.state -> 'tasks', new.state -> 'tasks', v_today),
        true
      );
    elsif new.state ? 'tasks' then
      new.state := jsonb_set(new.state, '{tasks}', public.w10_reset_inserted_tasks(new.state -> 'tasks'), true);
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
-- Server-Authoritative Action RPC (`weekly10_dispatch`)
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
  v_now_ms bigint := floor(extract(epoch from v_now) * 1000)::bigint;
  v_today text := public.vn_date_key(v_now);
  v_now_week text := public.vn_week_key(v_now);
  v_isodow int := public.vn_isodow(v_now);
  v_weekday text := public.vn_weekday_key(v_now);
  v_state jsonb;
  v_row_existed boolean := true;
  v_cur jsonb;
  v_next jsonb;
  v_cur_rev int;
  v_cur_tasks_rev int;
  v_task_event_ids jsonb;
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
  v_last_by_rule jsonb;
  v_card jsonb;
  v_pending_cfg jsonb;
  v_unsettled_weeks jsonb;
  v_has_unsettled_stamp boolean := false;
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
  v_old_task jsonb;
  v_sanitized_tasks jsonb;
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
  v_has_card_change boolean := false;
  v_has_reward_change boolean := false;
  v_settle_prev boolean := false;
  v_target_unsettled jsonb;
  v_remaining_unsettled jsonb;
  v_settle_wk text;
  v_settle_shares int;
  v_settle_mode text;
  v_settle_money int;
  v_settle_mins int;
  v_log_entry text;
  v_rule_last_ms bigint;
  v_remaining_pending jsonb;
  v_old_journey jsonb;
  v_new_journey jsonb;
  v_old_j_id text;
  v_old_j_stage int;
  v_old_j_seed text;
  v_j_day int;
  v_j_total int;
  v_j_success int;
  v_j_stage_success int;
  v_j_stage_due int := 0;
  v_j_stage_done int := 0;
  v_j_all_done boolean := false;
  v_next_stage int;
  v_j_record jsonb;
  v_next_habit_streak int;
  v_tt_generated jsonb;
  v_j_next_tasks jsonb;
  v_released_points int := 0;
  v_released_coins int := 0;
  v_pending_approved int := 0;
  v_budget_vnd int := 0;
  v_budget_coins int := 0;
  v_earned_coins int := 0;
  v_allowance_period text := 'week';
  v_allowance_key text := '';
  v_allowance jsonb;
  v_task_coin int := 0;
  v_grant_coin int := 0;
  v_next_rewards jsonb;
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
    'ensure_week', 'request_repair', 'record_independent_day', 'apply_daily_reset',
    'record_violation', 'undo_last_event', 'approve_repair', 'reject_repair',
    'settle_week', 'claim_stamp_card', 'update_config', 'sync_parent_tasks'
  ) then
    return jsonb_build_object('ok', false, 'error', 'INVALID_ACTION');
  end if;

  if p_action in (
    'record_violation', 'undo_last_event', 'approve_repair', 'reject_repair',
    'settle_week', 'claim_stamp_card', 'update_config', 'sync_parent_tasks'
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
    if p_action = 'sync_parent_tasks' and p_payload ? 'initialState' and jsonb_typeof(p_payload -> 'initialState') = 'object' then
      -- First-time onboarding before autosave created the row
      v_row_existed := false;
      v_state := (p_payload -> 'initialState') || jsonb_build_object(
        'weekly10', public.default_weekly10_jsonb(v_now),
        'tasksRevision', 0,
        'processedTaskEventIds', '[]'::jsonb
      );
    else
      return jsonb_build_object('ok', false, 'error', 'STATE_NOT_FOUND');
    end if;
  end if;

  -- ============================================================
  -- P1-01: Versioned & Idempotent Parent Task Configuration Sync
  -- Supports Planner (preset/add/edit/delete/timetable), Journey & Onboarding
  -- with FOR UPDATE + tasksRevision CAS + processedTaskEventIds idempotency.
  -- ============================================================
  if p_action = 'sync_parent_tasks' then
    if not (p_payload ? 'tasks') or jsonb_typeof(p_payload -> 'tasks') <> 'array' then
      return jsonb_build_object('ok', false, 'error', 'INVALID_TASKS_PAYLOAD');
    end if;

    v_cur_tasks_rev := coalesce((v_state ->> 'tasksRevision')::int, 0);
    v_task_event_ids := coalesce(v_state -> 'processedTaskEventIds', '[]'::jsonb);

    if v_task_event_ids @> to_jsonb(p_event_id) then
      return jsonb_build_object(
        'ok', false,
        'error', 'DUPLICATE_EVENT',
        'current_tasks_revision', v_cur_tasks_rev,
        'current_tasks', coalesce(v_state -> 'tasks', '[]'::jsonb)
      );
    end if;

    if v_cur_tasks_rev <> coalesce(p_expected_revision, -1) then
      return jsonb_build_object(
        'ok', false,
        'error', 'CONFLICT_STALE_TASKS_REVISION',
        'current_tasks_revision', v_cur_tasks_rev,
        'current_tasks', coalesce(v_state -> 'tasks', '[]'::jsonb),
        'current_timetable', v_state -> 'timetable',
        'current_journey', v_state -> 'journey'
      );
    end if;

    v_sanitized_tasks := '[]'::jsonb;
    for v_task in select value from jsonb_array_elements(p_payload -> 'tasks') loop
      if jsonb_typeof(v_task) <> 'object' then
        continue;
      end if;
      if coalesce((v_task ->> 'completed')::boolean, false) then
        select elem into v_old_task
        from jsonb_array_elements(coalesce(v_state -> 'tasks', '[]'::jsonb)) elem
        where jsonb_typeof(elem) = 'object' and elem ->> 'id' = v_task ->> 'id'
        limit 1;
        if v_old_task is not null and coalesce((v_old_task ->> 'completed')::boolean, false) then
          v_task := jsonb_set(v_task, '{completedDate}', to_jsonb(coalesce(v_old_task ->> 'completedDate', '')), true);
        else
          v_task := jsonb_set(v_task, '{completedDate}', to_jsonb(v_today), true);
        end if;
      else
        v_task := jsonb_set(v_task, '{completedDate}', '""'::jsonb, true);
      end if;
      v_sanitized_tasks := v_sanitized_tasks || jsonb_build_array(v_task);
    end loop;

    v_state := jsonb_set(v_state, '{tasks}', v_sanitized_tasks, true);
    v_state := jsonb_set(v_state, '{tasksRevision}', to_jsonb(v_cur_tasks_rev + 1), true);
    v_state := jsonb_set(v_state, '{processedTaskEventIds}', public.w10_append_event(v_task_event_ids, p_event_id), true);

    if p_payload ? 'timetable' then
      v_state := jsonb_set(v_state, '{timetable}', p_payload -> 'timetable', true);
    end if;
    if p_payload ? 'journey' then
      v_state := jsonb_set(v_state, '{journey}', coalesce(p_payload -> 'journey', 'null'::jsonb), true);
    end if;
    if p_payload ? 'rewards' and jsonb_typeof(p_payload -> 'rewards') = 'array' then
      v_state := jsonb_set(v_state, '{rewards}', p_payload -> 'rewards', true);
    end if;
    if p_payload ? 'parentConfig' and jsonb_typeof(p_payload -> 'parentConfig') = 'object' then
      v_state := jsonb_set(v_state, '{parentConfig}', p_payload -> 'parentConfig', true);
    end if;
    if p_payload ? 'allowance' and jsonb_typeof(p_payload -> 'allowance') = 'object' then
      v_state := jsonb_set(v_state, '{allowance}', p_payload -> 'allowance', true);
    end if;
    if p_payload ? 'onboardingCompleted' then
      v_state := jsonb_set(v_state, '{onboardingCompleted}', p_payload -> 'onboardingCompleted', true);
    end if;
    if p_payload ? 'birthYear' then
      v_state := jsonb_set(v_state, '{birthYear}', p_payload -> 'birthYear', true);
    end if;
    if p_payload ? 'pets' and jsonb_typeof(p_payload -> 'pets') = 'array' then
      v_state := jsonb_set(v_state, '{pets}', p_payload -> 'pets', true);
    end if;
    if p_payload ? 'activePet' then
      v_state := jsonb_set(v_state, '{activePet}', p_payload -> 'activePet', true);
    end if;

    perform set_config('app.weekly10_rpc', '1', true);
    if v_row_existed then
      update public.game_states
      set state = v_state, updated_at = v_now
      where child_id = p_child_id;
    else
      insert into public.game_states (child_id, state, updated_at)
      values (p_child_id, v_state, v_now);
    end if;

    return jsonb_build_object(
      'ok', true,
      'tasks', v_sanitized_tasks,
      'tasksRevision', v_cur_tasks_rev + 1,
      'weekly10', coalesce(v_state -> 'weekly10', public.default_weekly10_jsonb(v_now))
    );
  end if;

  -- ============================================================
  -- P0-01 + P0-02 (C7): Server-Authoritative Daily Reset Transition (no PIN required)
  -- - Enforces CAS on `tasksRevision` (CONFLICT_STALE_TASKS_REVISION).
  -- - Runs at most ONCE per VN calendar day (lastResetDate <> v_today).
  -- - Step 0 (Escrow): Server settles ALL `approval = 'pending'` tasks BEFORE reset,
  --   crediting points, heroCoins (capped by allowanceBudgetVnd), trustScore (+1/task,
  --   max 100), and treeGrowth (+1/task) atomically — zero reward loss & zero double credit.
  -- - Step 1 (Journey): Uses exact `journeys.js` schema (`stage`, `dayInStage`, `successDays`,
  --   `totalDays`, `stageSuccessDays`, `seed`; 3 stages x 7 days):
  --     * dayInStage < 7: keeps existing DB stage tasks intact (even if payload sends empty tasks).
  --     * dayInStage >= 7 & stage < 2: advances stage + 1; server authoritatively generates
  --       next-stage tasks directly from fixed catalog `w10_build_journey_stage_tasks`
  --       (ignores client payload task content completely; fail-closed `UNKNOWN_JOURNEY_ID` if invalid).
  --     * dayInStage >= 7 & stage >= 2: completes journey, keeps final-stage tasks as regular
  --       daily tasks (strips journeyId/journeyStage), and appends to `journeysCompleted`.
  -- - Step 2 (Timetable): Server regenerates next-day timetable tasks directly from DB
  --   `state.timetable` (`w10_generate_timetable_tasks`).
  -- - Never writes `parentConfig` or `weekly10`.
  -- ============================================================
  if p_action = 'apply_daily_reset' then
    v_cur_tasks_rev := coalesce((v_state ->> 'tasksRevision')::int, 0);
    v_task_event_ids := coalesce(v_state -> 'processedTaskEventIds', '[]'::jsonb);

    if coalesce(v_state ->> 'lastResetDate', '') = v_today then
      return jsonb_build_object(
        'ok', true,
        'noop', true,
        'lastResetDate', v_today,
        'tasks', coalesce(v_state -> 'tasks', '[]'::jsonb),
        'tasksRevision', v_cur_tasks_rev,
        'points', v_state -> 'points',
        'heroCoins', v_state -> 'heroCoins',
        'trustScore', v_state -> 'trustScore',
        'treeGrowth', v_state -> 'treeGrowth',
        'allowance', v_state -> 'allowance',
        'rewards', coalesce(v_state -> 'rewards', '[]'::jsonb),
        'journey', coalesce(v_state -> 'journey', 'null'::jsonb),
        'journeysCompleted', coalesce(v_state -> 'journeysCompleted', '[]'::jsonb),
        'lastJourneyCompleted', coalesce(v_state -> 'lastJourneyCompleted', 'null'::jsonb)
      );
    end if;

    if v_task_event_ids @> to_jsonb(p_event_id) then
      return jsonb_build_object(
        'ok', false,
        'error', 'DUPLICATE_EVENT',
        'current_tasks_revision', v_cur_tasks_rev,
        'current_tasks', coalesce(v_state -> 'tasks', '[]'::jsonb),
        'current_last_reset_date', coalesce(v_state ->> 'lastResetDate', '')
      );
    end if;

    -- P0-02: Mandatory CAS on tasksRevision for Daily Reset
    if v_cur_tasks_rev <> coalesce(p_expected_revision, -1) then
      return jsonb_build_object(
        'ok', false,
        'error', 'CONFLICT_STALE_TASKS_REVISION',
        'current_tasks_revision', v_cur_tasks_rev,
        'current_tasks', coalesce(v_state -> 'tasks', '[]'::jsonb),
        'current_timetable', v_state -> 'timetable',
        'current_journey', v_state -> 'journey',
        'current_last_reset_date', coalesce(v_state ->> 'lastResetDate', '')
      );
    end if;

    -- Step 0 (P0-02): Auto-approve pending escrow tasks BEFORE task reset so earned rewards are NEVER lost!
    v_budget_vnd := greatest(0, coalesce((v_state -> 'parentConfig' ->> 'allowanceBudgetVnd')::int, 0));
    v_budget_coins := round(v_budget_vnd::numeric / 1000)::int;
    v_allowance_period := coalesce(v_state -> 'parentConfig' ->> 'allowancePeriod', 'week');
    v_allowance_key := case
      when v_allowance_period = 'month' then to_char(v_now at time zone 'Asia/Ho_Chi_Minh', 'YYYY-MM')
      else v_now_week
    end;
    v_allowance := coalesce(v_state -> 'allowance', jsonb_build_object('periodKey', v_allowance_key, 'earnedCoins', 0));
    if coalesce(v_allowance ->> 'periodKey', '') <> v_allowance_key then
      v_earned_coins := 0;
    else
      v_earned_coins := greatest(0, coalesce((v_allowance ->> 'earnedCoins')::int, 0));
    end if;

    for v_old_task in select value from jsonb_array_elements(coalesce(v_state -> 'tasks', '[]'::jsonb)) loop
      if jsonb_typeof(v_old_task) = 'object' and coalesce(v_old_task ->> 'approval', '') = 'pending' then
        v_pending_approved := v_pending_approved + 1;
        v_released_points := v_released_points + greatest(0, coalesce((v_old_task ->> 'pendingPoints')::int, 0));
        v_task_coin := greatest(0, coalesce((v_old_task ->> 'coinReward')::int, 0));
        if v_budget_coins > 0 and v_task_coin > 0 then
          v_grant_coin := greatest(0, least(v_task_coin, v_budget_coins - v_earned_coins));
          v_released_coins := v_released_coins + v_grant_coin;
          v_earned_coins := v_earned_coins + v_grant_coin;
        end if;
      end if;
    end loop;

    v_allowance := jsonb_build_object('periodKey', v_allowance_key, 'earnedCoins', v_earned_coins);

    -- Step 1 (P0-01): Evaluate active journey using exact `journeys.js` schema (`stage`, `dayInStage`, `successDays`, `totalDays`, `stageSuccessDays`)
    v_old_journey := case when v_state -> 'journey' is null or v_state -> 'journey' = 'null'::jsonb then null else v_state -> 'journey' end;
    v_old_j_id := coalesce(v_old_journey ->> 'id', '');
    v_old_j_stage := greatest(0, coalesce((v_old_journey ->> 'stage')::int, 0));
    v_old_j_seed := coalesce(v_old_journey ->> 'seed', '');
    v_new_journey := v_old_journey;

    if v_old_j_id <> '' then
      for v_old_task in select value from jsonb_array_elements(coalesce(v_state -> 'tasks', '[]'::jsonb)) loop
        if jsonb_typeof(v_old_task) = 'object'
           and coalesce(v_old_task ->> 'journeyId', '') = v_old_j_id
           and coalesce((v_old_task ->> 'journeyStage')::int, -1) = v_old_j_stage then
          v_j_stage_due := v_j_stage_due + 1;
          if coalesce((v_old_task ->> 'completed')::boolean, false) then
            v_j_stage_done := v_j_stage_done + 1;
          end if;
        end if;
      end loop;

      v_j_all_done := (v_j_stage_due > 0 and v_j_stage_done = v_j_stage_due);
      v_j_day := coalesce((v_old_journey ->> 'dayInStage')::int, 0) + 1;
      v_j_total := coalesce((v_old_journey ->> 'totalDays')::int, 0) + 1;
      v_j_success := coalesce((v_old_journey ->> 'successDays')::int, 0) + (case when v_j_all_done then 1 else 0 end);
      v_j_stage_success := coalesce((v_old_journey ->> 'stageSuccessDays')::int, 0) + (case when v_j_all_done then 1 else 0 end);

      if v_j_day < 7 then
        v_new_journey := v_old_journey || jsonb_build_object(
          'dayInStage', v_j_day,
          'totalDays', v_j_total,
          'successDays', v_j_success,
          'stageSuccessDays', v_j_stage_success
        );
      elsif v_old_j_stage < 2 then
        v_next_stage := v_old_j_stage + 1;
        v_new_journey := v_old_journey || jsonb_build_object(
          'stage', v_next_stage,
          'dayInStage', 0,
          'stageSuccessDays', 0,
          'totalDays', v_j_total,
          'successDays', v_j_success
        );
      else
        -- Stage 2 (week 3) day 7 complete -> finish journey; final-stage tasks become regular daily tasks!
        v_new_journey := null;
        v_j_record := jsonb_build_object(
          'id', v_old_j_id,
          'title', coalesce(v_old_journey ->> 'title', ''),
          'icon', coalesce(v_old_journey ->> 'icon', '🛤️'),
          'completedAt', v_now_ms,
          'successDays', v_j_success,
          'totalDays', v_j_total,
          'weeks', 3
        );
      end if;
    end if;

    v_sanitized_tasks := '[]'::jsonb;
    v_seen_ids := array[]::text[];

    -- Step 2: Roll over existing DB tasks authoritatively
    for v_old_task in select value from jsonb_array_elements(coalesce(v_state -> 'tasks', '[]'::jsonb)) loop
      if jsonb_typeof(v_old_task) <> 'object' then
        continue;
      end if;
      -- Old timetable tasks are regenerated authoritatively from DB `state.timetable` below
      if coalesce(v_old_task ->> 'source', '') = 'timetable' then
        continue;
      end if;

      -- Journey tasks handling matching `journeys.js` exact lifecycle:
      if v_old_j_id <> '' and coalesce(v_old_task ->> 'journeyId', '') = v_old_j_id then
        if v_j_day >= 7 and v_old_j_stage < 2 then
          -- Advancing to next stage: old stage tasks are replaced by next-stage tasks below
          continue;
        elsif v_j_day >= 7 and v_old_j_stage >= 2 then
          -- Completing final stage: keep tasks as regular daily tasks (strip journeyId & journeyStage)
          v_old_task := v_old_task - 'journeyId' - 'journeyStage';
        end if;
        -- Otherwise (v_j_day < 7): KEEP existing stage tasks from DB intact!
      end if;

      v_rid := coalesce(v_old_task ->> 'id', '');
      v_next_habit_streak := case
        when coalesce((v_old_task ->> 'completed')::boolean, false) then coalesce((v_old_task ->> 'habitStreak')::int, 0) + 1
        else 0
      end;

      -- Graduation ONLY when server-owned habitStreak reaches >= 30 (GRADUATION_DAYS = 30 in constants.js; never allow dropReason to delete parent tasks)
      if v_next_habit_streak >= 30 then
        continue;
      end if;

      v_old_task := (v_old_task - 'approval' - 'wasApprovedToday' - 'deferredTo' - 'deferSlot' - 'helpRequested' - 'dropReason')
        || jsonb_build_object(
          'completed', false,
          'completedDate', '',
          'pendingPoints', 0,
          'earnedPoints', 0,
          'earnedCoinReward', 0,
          'earnedEnergy', 0,
          'wasRejected', false,
          'rejectReason', null,
          'focusEarnedToday', false,
          'habitStreak', v_next_habit_streak,
          'missStreak', case
            when coalesce((v_old_task ->> 'completed')::boolean, false) then 0
            when coalesce(v_old_task ->> 'deferredTo', '') <> '' or coalesce((v_old_task ->> 'helpRequested')::boolean, false) or coalesce(v_old_task ->> 'dropReason', '') <> ''
              then coalesce((v_old_task ->> 'missStreak')::int, 0)
            else coalesce((v_old_task ->> 'missStreak')::int, 0) + 1
          end
        );
      v_seen_ids := array_append(v_seen_ids, v_rid);
      v_sanitized_tasks := v_sanitized_tasks || jsonb_build_array(v_old_task);
    end loop;

    -- Step 3 (P0-01 C8): Server-authoritatively generates next-stage journey tasks directly from
    -- fixed catalog `w10_build_journey_stage_tasks` (ZERO trust in client-supplied payload tasks!).
    -- Even if client sends forged points/title/verifyType under valid IDs, payload is completely ignored.
    if v_old_j_id <> '' and v_j_day >= 7 and v_old_j_stage < 2 then
      v_j_next_tasks := public.w10_build_journey_stage_tasks(v_old_j_id, v_next_stage, v_old_j_seed);
      if jsonb_array_length(v_j_next_tasks) = 0 then
        return jsonb_build_object('ok', false, 'error', 'UNKNOWN_JOURNEY_ID');
      end if;
      for v_task in select value from jsonb_array_elements(v_j_next_tasks) loop
        v_rid := coalesce(v_task ->> 'id', '');
        if v_rid <> '' and not (v_rid = any(v_seen_ids)) then
          v_seen_ids := array_append(v_seen_ids, v_rid);
          v_sanitized_tasks := v_sanitized_tasks || jsonb_build_array(v_task);
        end if;
      end loop;
    end if;

    -- Step 4: Server-authoritatively generate next-day timetable tasks directly from DB `state.timetable`
    v_tt_generated := public.w10_generate_timetable_tasks(v_state -> 'timetable', v_now);
    for v_task in select value from jsonb_array_elements(v_tt_generated) loop
      v_rid := coalesce(v_task ->> 'id', '');
      if v_rid <> '' and not (v_rid = any(v_seen_ids)) then
        v_seen_ids := array_append(v_seen_ids, v_rid);
        v_sanitized_tasks := v_sanitized_tasks || jsonb_build_array(v_task);
      end if;
    end loop;

    -- Step 5: Reset daily parentApproved flag on rewards (matching economy.resetDailyTasks L873)
    select coalesce(
      jsonb_agg(
        case when jsonb_typeof(r) = 'object' then r || '{"parentApproved": false}'::jsonb else r end
      ),
      '[]'::jsonb
    ) into v_next_rewards
    from jsonb_array_elements(coalesce(v_state -> 'rewards', '[]'::jsonb)) r;

    -- Commit all server-computed escrow credits, journey progression, and reset state atomically
    v_state := jsonb_set(v_state, '{tasks}', v_sanitized_tasks, true);
    v_state := jsonb_set(v_state, '{lastResetDate}', to_jsonb(v_today), true);
    v_state := jsonb_set(v_state, '{tasksRevision}', to_jsonb(v_cur_tasks_rev + 1), true);
    v_state := jsonb_set(v_state, '{processedTaskEventIds}', public.w10_append_event(v_task_event_ids, p_event_id), true);
    v_state := jsonb_set(v_state, '{points}', to_jsonb(coalesce((v_state ->> 'points')::int, 0) + v_released_points), true);
    v_state := jsonb_set(v_state, '{heroCoins}', to_jsonb(coalesce((v_state ->> 'heroCoins')::int, 0) + v_released_coins), true);
    v_state := jsonb_set(v_state, '{trustScore}', to_jsonb(least(100, coalesce((v_state ->> 'trustScore')::int, 50) + v_pending_approved)), true);
    v_state := jsonb_set(v_state, '{treeGrowth}', to_jsonb(coalesce((v_state ->> 'treeGrowth')::int, 0) + v_pending_approved), true);
    v_state := jsonb_set(v_state, '{allowance}', v_allowance, true);
    v_state := jsonb_set(v_state, '{rewards}', v_next_rewards, true);

    if v_old_j_id <> '' then
      v_state := jsonb_set(v_state, '{journey}', coalesce(v_new_journey, 'null'::jsonb), true);
      if v_j_record is not null then
        v_state := jsonb_set(
          v_state,
          '{journeysCompleted}',
          coalesce(v_state -> 'journeysCompleted', '[]'::jsonb) || jsonb_build_array(v_j_record),
          true
        );
        v_state := jsonb_set(v_state, '{lastJourneyCompleted}', v_j_record, true);
      end if;
    end if;

    -- Apply ONLY non-privileged runtime daily rollover fields (NEVER writes parentConfig or weekly10!)
    if p_payload ? 'streak' and jsonb_typeof(p_payload -> 'streak') = 'number' then v_state := jsonb_set(v_state, '{streak}', p_payload -> 'streak', true); end if;
    if p_payload ? 'streakFreezes' and jsonb_typeof(p_payload -> 'streakFreezes') = 'number' then v_state := jsonb_set(v_state, '{streakFreezes}', p_payload -> 'streakFreezes', true); end if;
    if p_payload ? 'lastFreezeUsed' then v_state := jsonb_set(v_state, '{lastFreezeUsed}', p_payload -> 'lastFreezeUsed', true); end if;
    if p_payload ? 'history' and jsonb_typeof(p_payload -> 'history') = 'array' then v_state := jsonb_set(v_state, '{history}', p_payload -> 'history', true); end if;
    if p_payload ? 'graduatedHabits' and jsonb_typeof(p_payload -> 'graduatedHabits') = 'array' then v_state := jsonb_set(v_state, '{graduatedHabits}', p_payload -> 'graduatedHabits', true); end if;
    if p_payload ? 'lastGraduation' then v_state := jsonb_set(v_state, '{lastGraduation}', coalesce(p_payload -> 'lastGraduation', 'null'::jsonb), true); end if;
    if p_payload ? 'energy' and jsonb_typeof(p_payload -> 'energy') = 'number' then v_state := jsonb_set(v_state, '{energy}', p_payload -> 'energy', true); end if;
    if p_payload ? 'pets' and jsonb_typeof(p_payload -> 'pets') = 'array' then v_state := jsonb_set(v_state, '{pets}', p_payload -> 'pets', true); end if;
    if p_payload ? 'bossHp' and jsonb_typeof(p_payload -> 'bossHp') = 'number' then v_state := jsonb_set(v_state, '{bossHp}', p_payload -> 'bossHp', true); end if;
    if p_payload ? 'bossDefeated' and jsonb_typeof(p_payload -> 'bossDefeated') = 'boolean' then v_state := jsonb_set(v_state, '{bossDefeated}', p_payload -> 'bossDefeated', true); end if;

    v_state := v_state || jsonb_build_object(
      'approvalNudges', '[]'::jsonb,
      'screenMinutesUsedToday', 0,
      'remindersToday', 0,
      'todayReview', null
    );

    perform set_config('app.weekly10_rpc', '1', true);
    update public.game_states
    set state = v_state, updated_at = v_now
    where child_id = p_child_id;

    return jsonb_build_object(
      'ok', true,
      'lastResetDate', v_today,
      'tasks', v_sanitized_tasks,
      'tasksRevision', v_cur_tasks_rev + 1,
      'points', v_state -> 'points',
      'heroCoins', v_state -> 'heroCoins',
      'trustScore', v_state -> 'trustScore',
      'treeGrowth', v_state -> 'treeGrowth',
      'allowance', v_allowance,
      'rewards', v_next_rewards,
      'releasedPoints', v_released_points,
      'releasedCoins', v_released_coins,
      'pendingApprovedCount', v_pending_approved,
      'journey', coalesce(v_state -> 'journey', 'null'::jsonb),
      'journeysCompleted', coalesce(v_state -> 'journeysCompleted', '[]'::jsonb),
      'lastJourneyCompleted', coalesce(v_state -> 'lastJourneyCompleted', 'null'::jsonb),
      'streak', v_state -> 'streak',
      'streakFreezes', v_state -> 'streakFreezes',
      'history', coalesce(v_state -> 'history', '[]'::jsonb),
      'graduatedHabits', coalesce(v_state -> 'graduatedHabits', '[]'::jsonb),
      'lastGraduation', coalesce(v_state -> 'lastGraduation', 'null'::jsonb),
      'energy', v_state -> 'energy',
      'pets', coalesce(v_state -> 'pets', '[]'::jsonb),
      'bossHp', v_state -> 'bossHp',
      'bossDefeated', v_state -> 'bossDefeated'
    );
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
  v_last_by_rule := case when v_cur ? 'lastViolationAtByRule' and jsonb_typeof(v_cur -> 'lastViolationAtByRule') = 'object' then v_cur -> 'lastViolationAtByRule' else '{}'::jsonb end;
  v_card := coalesce(v_cur -> 'stampCard', public.default_weekly10_jsonb(v_now) -> 'stampCard');
  v_pending_cfg := case when v_cur -> 'pendingConfig' is null or v_cur -> 'pendingConfig' = 'null'::jsonb then null else v_cur -> 'pendingConfig' end;
  v_unsettled_weeks := public.w10_get_unsettled_weeks(v_cur, v_settled_keys);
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

    -- P1-02 (C4): Append current participated week if unsettled (preserving ALL prior unsettled weeks!),
    -- without ever minting rewards for skipped interim weeks.
    if v_cur_week < v_now_week
       and not v_settled
       and not (v_settled_keys @> to_jsonb(v_cur_week))
       and not exists (select 1 from jsonb_array_elements(v_unsettled_weeks) e where e ->> 'weekKey' = v_cur_week) then
      v_unsettled_weeks := v_unsettled_weeks || jsonb_build_array(jsonb_build_object(
        'weekKey', v_cur_week,
        'shares', v_shares,
        'rewardMode', v_mode,
        'moneyMaxVnd', v_money_max,
        'minutesMax', v_min_max
      ));
    end if;

    v_has_unsettled_stamp := public.w10_has_unsettled_stamp_week(v_unsettled_weeks);

    -- Apply deferred pendingConfig on new week rollover (R08), EXCEPT stampCard changes
    -- must wait until all unsettled stamp_card weeks have been settled into the committed card!
    v_remaining_pending := null;
    if v_pending_cfg is not null then
      if (v_pending_cfg ->> 'rewardMode') in ('stamp_card', 'money', 'minutes') then
        v_mode := v_pending_cfg ->> 'rewardMode';
      end if;
      if (v_pending_cfg ? 'moneyMaxVnd') and jsonb_typeof(v_pending_cfg -> 'moneyMaxVnd') = 'number' then
        v_money_max := greatest(0, floor((v_pending_cfg ->> 'moneyMaxVnd')::numeric)::int);
      end if;
      if (v_pending_cfg ? 'minutesMax') and jsonb_typeof(v_pending_cfg -> 'minutesMax') = 'number' then
        v_min_max := greatest(0, floor((v_pending_cfg ->> 'minutesMax')::numeric)::int);
      end if;

      v_filled := coalesce((v_card ->> 'filled')::int, 0);
      v_ready := coalesce((v_card ->> 'readyToClaim')::boolean, false);
      if v_has_unsettled_stamp then
        -- Keep stampCard pending changes deferred until prior stamp_card weeks are settled
        v_remaining_pending := '{}'::jsonb;
        if v_pending_cfg ? 'stampTarget' then v_remaining_pending := v_remaining_pending || jsonb_build_object('stampTarget', v_pending_cfg -> 'stampTarget'); end if;
        if v_pending_cfg ? 'stampTitle' then v_remaining_pending := v_remaining_pending || jsonb_build_object('stampTitle', v_pending_cfg -> 'stampTitle'); end if;
        if v_pending_cfg ? 'stampIcon' then v_remaining_pending := v_remaining_pending || jsonb_build_object('stampIcon', v_pending_cfg -> 'stampIcon'); end if;
        if v_remaining_pending = '{}'::jsonb then v_remaining_pending := null; end if;
      elsif v_filled = 0 and not v_ready then
        if (v_pending_cfg ? 'stampTarget') and jsonb_typeof(v_pending_cfg -> 'stampTarget') = 'number'
           and floor((v_pending_cfg ->> 'stampTarget')::numeric)::int in (10, 20, 30) then
          v_card := jsonb_set(v_card, '{target}', to_jsonb(floor((v_pending_cfg ->> 'stampTarget')::numeric)::int), true);
        end if;
        if (v_pending_cfg ? 'stampTitle') and length(trim(coalesce(v_pending_cfg ->> 'stampTitle', ''))) > 0 then
          v_card := jsonb_set(v_card, '{title}', to_jsonb(left(trim(v_pending_cfg ->> 'stampTitle'), 80)), true);
        end if;
        if (v_pending_cfg ? 'stampIcon') and length(coalesce(v_pending_cfg ->> 'stampIcon', '')) > 0 then
          v_card := jsonb_set(v_card, '{icon}', to_jsonb(left(v_pending_cfg ->> 'stampIcon', 8)), true);
        end if;
      end if;
    end if;

    v_next := v_cur || jsonb_build_object(
      'weekKey', v_now_week,
      'revision', v_cur_rev + 1,
      'shares', 10,
      'rewardMode', v_mode,
      'moneyMaxVnd', v_money_max,
      'minutesMax', v_min_max,
      'stampCard', v_card,
      'pendingConfig', coalesce(v_remaining_pending, 'null'::jsonb),
      'unsettledWeeks', v_unsettled_weeks,
      'unsettledPreviousWeek', coalesce(v_unsettled_weeks -> 0, 'null'::jsonb),
      'openSlips', '[]'::jsonb,
      'lastRecoveredDate', '',
      'pendingRepair', null,
      'lastEvent', null,
      'lastViolationAtByRule', '{}'::jsonb,
      'settled', (v_settled_keys @> to_jsonb(v_now_week)),
      'processedEventIds', public.w10_append_event(v_event_ids, p_event_id),
      'logs', public.w10_prepend_log(v_cur -> 'logs', v_today || ': Tuần mới ' || v_now_week || ' bắt đầu (10/10 phần quà)')
    );

  elsif p_action = 'record_independent_day' then
    if coalesce(v_cur ->> 'lastIndependentDate', '') = v_today then
      return jsonb_build_object('ok', true, 'noop', true, 'weekly10', v_cur);
    end if;

    -- P1-03: Verify directly against DB tasks array AND confirm completedDate = server VN today
    for v_task in
      select value from jsonb_array_elements(coalesce(v_state -> 'tasks', '[]'::jsonb))
    loop
      if public.task_applies_vn_today(v_task, v_today, v_weekday) then
        v_due_count := v_due_count + 1;
        if coalesce((v_task ->> 'completed')::boolean, false)
           and coalesce(v_task ->> 'completedDate', '') = v_today then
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
    -- P1-01/P1-02: App left open across week boundary -> rollover cleanly preserving ALL unsettledWeeks
    if v_cur_week < v_now_week then
      if not v_settled
         and not (v_settled_keys @> to_jsonb(v_cur_week))
         and not exists (select 1 from jsonb_array_elements(v_unsettled_weeks) e where e ->> 'weekKey' = v_cur_week) then
        v_unsettled_weeks := v_unsettled_weeks || jsonb_build_array(jsonb_build_object(
          'weekKey', v_cur_week,
          'shares', v_shares,
          'rewardMode', v_mode,
          'moneyMaxVnd', v_money_max,
          'minutesMax', v_min_max
        ));
      end if;

      v_has_unsettled_stamp := public.w10_has_unsettled_stamp_week(v_unsettled_weeks);
      v_remaining_pending := null;

      if v_pending_cfg is not null then
        if (v_pending_cfg ->> 'rewardMode') in ('stamp_card', 'money', 'minutes') then
          v_mode := v_pending_cfg ->> 'rewardMode';
        end if;
        if (v_pending_cfg ? 'moneyMaxVnd') and jsonb_typeof(v_pending_cfg -> 'moneyMaxVnd') = 'number' then
          v_money_max := greatest(0, floor((v_pending_cfg ->> 'moneyMaxVnd')::numeric)::int);
        end if;
        if (v_pending_cfg ? 'minutesMax') and jsonb_typeof(v_pending_cfg -> 'minutesMax') = 'number' then
          v_min_max := greatest(0, floor((v_pending_cfg ->> 'minutesMax')::numeric)::int);
        end if;
        v_filled := coalesce((v_card ->> 'filled')::int, 0);
        v_ready := coalesce((v_card ->> 'readyToClaim')::boolean, false);
        if v_has_unsettled_stamp then
          v_remaining_pending := '{}'::jsonb;
          if v_pending_cfg ? 'stampTarget' then v_remaining_pending := v_remaining_pending || jsonb_build_object('stampTarget', v_pending_cfg -> 'stampTarget'); end if;
          if v_pending_cfg ? 'stampTitle' then v_remaining_pending := v_remaining_pending || jsonb_build_object('stampTitle', v_pending_cfg -> 'stampTitle'); end if;
          if v_pending_cfg ? 'stampIcon' then v_remaining_pending := v_remaining_pending || jsonb_build_object('stampIcon', v_pending_cfg -> 'stampIcon'); end if;
          if v_remaining_pending = '{}'::jsonb then v_remaining_pending := null; end if;
        elsif v_filled = 0 and not v_ready then
          if (v_pending_cfg ? 'stampTarget') and jsonb_typeof(v_pending_cfg -> 'stampTarget') = 'number'
             and floor((v_pending_cfg ->> 'stampTarget')::numeric)::int in (10, 20, 30) then
            v_card := jsonb_set(v_card, '{target}', to_jsonb(floor((v_pending_cfg ->> 'stampTarget')::numeric)::int), true);
          end if;
          if (v_pending_cfg ? 'stampTitle') and length(trim(coalesce(v_pending_cfg ->> 'stampTitle', ''))) > 0 then
            v_card := jsonb_set(v_card, '{title}', to_jsonb(left(trim(v_pending_cfg ->> 'stampTitle'), 80)), true);
          end if;
          if (v_pending_cfg ? 'stampIcon') and length(coalesce(v_pending_cfg ->> 'stampIcon', '')) > 0 then
            v_card := jsonb_set(v_card, '{icon}', to_jsonb(left(v_pending_cfg ->> 'stampIcon', 8)), true);
          end if;
        end if;
      end if;

      v_cur_week := v_now_week;
      v_shares := 10;
      v_slips := '[]'::jsonb;
      v_pending_repair := null;
      v_last_event := null;
      v_last_by_rule := '{}'::jsonb;
      v_settled := (v_settled_keys @> to_jsonb(v_now_week));
      v_cur := v_cur || jsonb_build_object(
        'weekKey', v_now_week,
        'shares', 10,
        'rewardMode', v_mode,
        'moneyMaxVnd', v_money_max,
        'minutesMax', v_min_max,
        'stampCard', v_card,
        'pendingConfig', coalesce(v_remaining_pending, 'null'::jsonb),
        'unsettledWeeks', v_unsettled_weeks,
        'unsettledPreviousWeek', coalesce(v_unsettled_weeks -> 0, 'null'::jsonb),
        'openSlips', '[]'::jsonb,
        'lastRecoveredDate', '',
        'pendingRepair', null,
        'lastEvent', null,
        'lastViolationAtByRule', '{}'::jsonb,
        'settled', v_settled
      );
    end if;

    if v_settled then
      return jsonb_build_object('ok', false, 'error', 'WEEK_ALREADY_SETTLED', 'current_weekly10', v_cur);
    end if;

    v_target_rule_id := coalesce(p_payload ->> 'ruleId', '');
    select elem into v_rule
    from jsonb_array_elements(v_rules) elem
    where elem ->> 'id' = v_target_rule_id and coalesce((elem ->> 'enabled')::boolean, true) = true
    limit 1;

    if v_rule is null then
      return jsonb_build_object('ok', false, 'error', 'RULE_NOT_FOUND', 'current_weekly10', v_cur);
    end if;

    -- P1-03 (C4) / R05: Per-rule 10-second dedup via lastViolationAtByRule (blocks A -> B -> A within 10s!)
    v_rule_last_ms := coalesce((v_last_by_rule ->> v_target_rule_id)::bigint, 0);
    if v_rule_last_ms > 0 and v_now_ms >= v_rule_last_ms and (v_now_ms - v_rule_last_ms) < 10000 then
      return jsonb_build_object('ok', false, 'error', 'DUPLICATE_VIOLATION_COOLDOWN', 'current_weekly10', v_cur);
    end if;

    v_last_by_rule := v_last_by_rule || jsonb_build_object(v_target_rule_id, v_now_ms);

    -- R03: First slip on new rule familiarizes (0 deduction)
    if coalesce((v_rule ->> 'familiarized')::boolean, false) = false then
      select jsonb_agg(
        case when elem ->> 'id' = v_target_rule_id then elem || '{"familiarized": true}'::jsonb else elem end
      ) into v_new_rules
      from jsonb_array_elements(v_rules) elem;

      v_next := v_cur || jsonb_build_object(
        'revision', v_cur_rev + 1,
        'rules', v_new_rules,
        'lastEvent', jsonb_build_object('type', 'familiarize', 'ruleId', v_target_rule_id, 'weekKey', v_cur_week, 'dateKey', v_today, 'atMs', v_now_ms),
        'lastViolationAtByRule', v_last_by_rule,
        'processedEventIds', public.w10_append_event(v_event_ids, p_event_id),
        'logs', public.w10_prepend_log(v_cur -> 'logs', v_today || ': Nhắc làm quen lần đầu "' || (v_rule ->> 'title') || '" (0 trừ)')
      );
      v_meta := jsonb_build_object('kind', 'familiarized', 'shares', v_shares);

    elsif v_shares <= 0 then
      -- B04: Already 0/10 -> no negative, no recovery slip
      v_next := v_cur || jsonb_build_object(
        'revision', v_cur_rev + 1,
        'lastViolationAtByRule', v_last_by_rule,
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
        'lastEvent', jsonb_build_object('type', 'violation', 'slipId', v_slip_id, 'ruleId', v_target_rule_id, 'weekKey', v_cur_week, 'dateKey', v_today, 'atMs', v_now_ms),
        'lastViolationAtByRule', v_last_by_rule,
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

    v_target_rule_id := coalesce(v_last_event ->> 'ruleId', '');
    if v_target_rule_id <> '' then
      v_last_by_rule := v_last_by_rule - v_target_rule_id;
    end if;

    if (v_last_event ->> 'type') = 'familiarize' then
      select jsonb_agg(
        case when elem ->> 'id' = v_target_rule_id then elem || '{"familiarized": false}'::jsonb else elem end
      ) into v_new_rules
      from jsonb_array_elements(v_rules) elem;

      v_next := v_cur || jsonb_build_object(
        'revision', v_cur_rev + 1,
        'rules', v_new_rules,
        'lastEvent', null,
        'lastViolationAtByRule', v_last_by_rule,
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
        'lastViolationAtByRule', v_last_by_rule,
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
    v_settle_prev := (coalesce(p_payload ->> 'target', '') = 'previous')
      or (
        coalesce(p_payload ->> 'weekKey', '') <> ''
        and exists (select 1 from jsonb_array_elements(v_unsettled_weeks) e where e ->> 'weekKey' = p_payload ->> 'weekKey')
      );

    if v_settle_prev then
      if jsonb_array_length(v_unsettled_weeks) = 0 then
        return jsonb_build_object('ok', false, 'error', 'NO_UNSETTLED_PREVIOUS_WEEK', 'current_weekly10', v_cur);
      end if;

      if coalesce(p_payload ->> 'weekKey', '') <> '' then
        select elem into v_target_unsettled
        from jsonb_array_elements(v_unsettled_weeks) elem
        where elem ->> 'weekKey' = p_payload ->> 'weekKey'
        limit 1;
      else
        v_target_unsettled := v_unsettled_weeks -> 0;
      end if;

      if v_target_unsettled is null then
        return jsonb_build_object('ok', false, 'error', 'NO_UNSETTLED_PREVIOUS_WEEK', 'current_weekly10', v_cur);
      end if;

      v_settle_wk := v_target_unsettled ->> 'weekKey';
      if v_settled_keys @> to_jsonb(v_settle_wk) then
        return jsonb_build_object('ok', false, 'error', 'WEEK_ALREADY_SETTLED', 'current_weekly10', v_cur);
      end if;
      v_settle_shares := greatest(0, least(10, coalesce((v_target_unsettled ->> 'shares')::int, 0)));
      v_settle_mode := coalesce(v_target_unsettled ->> 'rewardMode', 'stamp_card');
      v_settle_money := greatest(0, coalesce((v_target_unsettled ->> 'moneyMaxVnd')::int, 50000));
      v_settle_mins := greatest(0, coalesce((v_target_unsettled ->> 'minutesMax')::int, 50));

      select coalesce(jsonb_agg(elem), '[]'::jsonb) into v_remaining_unsettled
      from jsonb_array_elements(v_unsettled_weeks) elem
      where elem ->> 'weekKey' <> v_settle_wk;
    else
      if v_settled or (v_settled_keys @> to_jsonb(v_cur_week)) then
        return jsonb_build_object('ok', false, 'error', 'WEEK_ALREADY_SETTLED', 'current_weekly10', v_cur);
      end if;
      -- P1-01: Enforce Sunday VN cutoff (or late settlement for a completed past week)
      if v_cur_week > v_now_week or (v_cur_week = v_now_week and v_isodow < 7) then
        return jsonb_build_object('ok', false, 'error', 'SETTLE_BEFORE_SUNDAY_BLOCKED', 'current_weekly10', v_cur);
      end if;
      v_settle_wk := v_cur_week;
      v_settle_shares := v_shares;
      v_settle_mode := v_mode;
      v_settle_money := v_money_max;
      v_settle_mins := v_min_max;
      v_remaining_unsettled := v_unsettled_weeks;
    end if;

    if v_settle_mode = 'money' then
      v_payout := floor((v_settle_money::numeric * v_settle_shares) / 10)::int;
      v_log_entry := v_today || ': Chốt tuần ' || v_settle_wk || ' (' || v_settle_shares || '/10 → ' || v_payout || 'đ)';
    elsif v_settle_mode = 'minutes' then
      v_payout := floor((v_settle_mins::numeric * v_settle_shares) / 10)::int;
      v_log_entry := v_today || ': Chốt tuần ' || v_settle_wk || ' (' || v_settle_shares || '/10 → ' || v_payout || ' phút)';
    else
      v_payout := v_settle_shares;
      v_filled := coalesce((v_card ->> 'filled')::int, 0);
      v_target := coalesce((v_card ->> 'target')::int, 20);
      v_ready := coalesce((v_card ->> 'readyToClaim')::boolean, false);
      if v_ready then
        v_waiting_claim := true;
        v_log_entry := v_today || ': Chốt tuần ' || v_settle_wk || ' (' || v_settle_shares || '/10) — thẻ quà đang đầy chờ trao';
      else
        v_overflow := greatest(0, (v_filled + v_payout) - v_target);
        v_filled := least(v_target, v_filled + v_payout);
        v_ready := (v_filled >= v_target);
        v_card := v_card || jsonb_build_object('filled', v_filled, 'readyToClaim', v_ready);
        v_log_entry := v_today || ': Chốt tuần ' || v_settle_wk || ' (+' || v_payout || ' ô → ' || v_filled || '/' || v_target || ' ô)';
      end if;
    end if;

    -- P1-02: Preserve full settledWeekKeys history (no 52-week truncation conflict)
    v_settled_keys := v_settled_keys || jsonb_build_array(to_jsonb(v_settle_wk));

    if v_settle_prev then
      v_next := v_cur || jsonb_build_object(
        'revision', v_cur_rev + 1,
        'unsettledWeeks', v_remaining_unsettled,
        'unsettledPreviousWeek', coalesce(v_remaining_unsettled -> 0, 'null'::jsonb),
        'settledWeekKeys', v_settled_keys,
        'stampCard', v_card,
        'processedEventIds', public.w10_append_event(v_event_ids, p_event_id),
        'logs', public.w10_prepend_log(v_cur -> 'logs', v_log_entry)
      );
    else
      v_next := v_cur || jsonb_build_object(
        'revision', v_cur_rev + 1,
        'settled', true,
        'unsettledWeeks', v_remaining_unsettled,
        'unsettledPreviousWeek', coalesce(v_remaining_unsettled -> 0, 'null'::jsonb),
        'settledWeekKeys', v_settled_keys,
        'stampCard', v_card,
        'pendingRepair', null,
        'lastEvent', null,
        'processedEventIds', public.w10_append_event(v_event_ids, p_event_id),
        'logs', public.w10_prepend_log(v_cur -> 'logs', v_log_entry)
      );
    end if;

    v_meta := jsonb_build_object(
      'settledWeekKey', v_settle_wk,
      'settledPrevious', v_settle_prev,
      'payout', jsonb_build_object('mode', v_settle_mode, 'shares', v_settle_shares, 'amount', v_payout),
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
    v_has_unsettled_stamp := public.w10_has_unsettled_stamp_week(v_unsettled_weeks);

    if coalesce((p_payload ->> 'clearPendingConfig')::boolean, false) then
      v_pending_cfg := null;
    end if;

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

    v_has_card_change := (
      v_req_target <> v_target
      or v_req_title <> coalesce(v_card ->> 'title', '')
      or v_req_icon <> coalesce(v_card ->> 'icon', '📚')
    );

    -- P1-01/P1-02: Commitment lock when filled > 0, readyToClaim, OR unsettled stamp_card week exists
    if (v_filled > 0 or v_ready or v_has_unsettled_stamp) and v_has_card_change then
      return jsonb_build_object('ok', false, 'error', 'STAMP_CARD_LOCKED_IN_PROGRESS', 'current_weekly10', v_cur);
    end if;

    v_req_mode := case when (p_payload ->> 'rewardMode') in ('stamp_card', 'money', 'minutes') then (p_payload ->> 'rewardMode') else null end;
    v_req_money := case when p_payload ? 'moneyMaxVnd' and jsonb_typeof(p_payload -> 'moneyMaxVnd') = 'number' then greatest(0, floor((p_payload ->> 'moneyMaxVnd')::numeric)::int) else null end;
    v_req_mins := case when p_payload ? 'minutesMax' and jsonb_typeof(p_payload -> 'minutesMax') = 'number' then greatest(0, floor((p_payload ->> 'minutesMax')::numeric)::int) else null end;

    v_has_reward_change := (
      (v_req_mode is not null and v_req_mode <> v_mode)
      or (v_req_money is not null and v_req_money <> v_money_max)
      or (v_req_mins is not null and v_req_mins <> v_min_max)
    );

    if not v_settled or coalesce((p_payload ->> 'deferToNextWeek')::boolean, false) then
      if v_has_reward_change or v_has_card_change or (v_pending_cfg is not null and (p_payload ? 'rewardMode' or p_payload ? 'moneyMaxVnd' or p_payload ? 'minutesMax' or p_payload ? 'stampTarget' or p_payload ? 'stampTitle' or p_payload ? 'stampIcon')) then
        v_pending_cfg := coalesce(v_pending_cfg, '{}'::jsonb);

        if v_req_mode is not null then
          if v_req_mode = v_mode then v_pending_cfg := v_pending_cfg - 'rewardMode';
          else v_pending_cfg := v_pending_cfg || jsonb_build_object('rewardMode', v_req_mode); end if;
        end if;
        if v_req_money is not null then
          if v_req_money = v_money_max then v_pending_cfg := v_pending_cfg - 'moneyMaxVnd';
          else v_pending_cfg := v_pending_cfg || jsonb_build_object('moneyMaxVnd', v_req_money); end if;
        end if;
        if v_req_mins is not null then
          if v_req_mins = v_min_max then v_pending_cfg := v_pending_cfg - 'minutesMax';
          else v_pending_cfg := v_pending_cfg || jsonb_build_object('minutesMax', v_req_mins); end if;
        end if;
        if p_payload ? 'stampTarget' then
          if v_req_target = v_target then v_pending_cfg := v_pending_cfg - 'stampTarget';
          else v_pending_cfg := v_pending_cfg || jsonb_build_object('stampTarget', v_req_target); end if;
        end if;
        if p_payload ? 'stampTitle' then
          if v_req_title = coalesce(v_card ->> 'title', '') then v_pending_cfg := v_pending_cfg - 'stampTitle';
          else v_pending_cfg := v_pending_cfg || jsonb_build_object('stampTitle', v_req_title); end if;
        end if;
        if p_payload ? 'stampIcon' then
          if v_req_icon = coalesce(v_card ->> 'icon', '📚') then v_pending_cfg := v_pending_cfg - 'stampIcon';
          else v_pending_cfg := v_pending_cfg || jsonb_build_object('stampIcon', v_req_icon); end if;
        end if;

        if v_pending_cfg = '{}'::jsonb then
          v_pending_cfg := null;
        else
          v_deferred := true;
        end if;
      end if;
    else
      if v_has_card_change then
        v_card := v_card || jsonb_build_object(
          'target', v_req_target,
          'title', v_req_title,
          'icon', v_req_icon,
          'readyToClaim', (v_filled >= v_req_target)
        );
      end if;
      if v_req_mode is not null then v_mode := v_req_mode; end if;
      if v_req_money is not null then v_money_max := v_req_money; end if;
      if v_req_mins is not null then v_min_max := v_req_mins; end if;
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
      'unsettledWeeks', v_unsettled_weeks,
      'unsettledPreviousWeek', coalesce(v_unsettled_weeks -> 0, 'null'::jsonb),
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
