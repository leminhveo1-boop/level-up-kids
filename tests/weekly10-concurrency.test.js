import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDefaultWeekly10, vnDateKey } from "@/lib/game/weekly10";
import {
  dispatchWeekly10Action,
  dispatchParentTasksSync,
  dispatchDailyReset,
  runDailyResetWithBoundedRetry,
  mergeCommittedWeekly10State,
  mergeCommittedTasksPatch,
  mergeRealtimeRemoteState,
} from "@/lib/game/weekly10Persistence";
import { vnDateParts } from "@/lib/game/routine";
import { createInitialState } from "@/lib/game/constants";
import { startJourney } from "@/lib/game/journeys";
import { resetDailyTasks as resetDailyTasksPure } from "@/lib/game/economy";
import { migrateState } from "@/lib/game/migrate";

function findPostgresBinDir() {
  const candidates = [
    process.env.PG_BIN,
    "C:\\Program Files\\PostgreSQL\\18\\bin",
    "C:\\Program Files\\PostgreSQL\\17\\bin",
    "C:\\Program Files\\PostgreSQL\\16\\bin",
    "/usr/lib/postgresql/18/bin",
    "/usr/lib/postgresql/17/bin",
    "/usr/lib/postgresql/16/bin",
  ].filter(Boolean);
  for (const dir of candidates) {
    const exe = path.join(dir, process.platform === "win32" ? "psql.exe" : "psql");
    if (fs.existsSync(exe)) return dir;
  }
  return null;
}

const PG_BIN = findPostgresBinDir();
if (!PG_BIN) {
  throw new Error("Mandatory PostgreSQL binary not found (set PG_BIN or install PostgreSQL 16-18). Skipping DB integration tests is forbidden.");
}

const PG_PORT = 55439;
const PARENT_UID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CHILD_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const VALID_PIN = "2468";

describe("Candidate 5 — Mandatory Real PostgreSQL 18 Full 21-Migration Chain Integration Tests", () => {
  let pgDataDir = "";
  let pgLogFile = "";
  let appliedMigrations = [];
  const psqlBin = path.join(PG_BIN, process.platform === "win32" ? "psql.exe" : "psql");
  const initdbBin = path.join(PG_BIN, process.platform === "win32" ? "initdb.exe" : "initdb");
  const pgCtlBin = path.join(PG_BIN, process.platform === "win32" ? "pg_ctl.exe" : "pg_ctl");

  const psqlBaseArgs = ["-h", "127.0.0.1", "-p", String(PG_PORT), "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-qAt"];
  const pgEnv = { ...process.env, PGCLIENTENCODING: "UTF8" };

  function runSqlSync(sql) {
    return execFileSync(psqlBin, psqlBaseArgs, { encoding: "utf8", input: sql, env: pgEnv }).trim();
  }

  function runAsAuthenticated(sql) {
    const wrapped = [
      "begin;",
      "set local role authenticated;",
      `select set_config('request.jwt.claims', '{"sub":"${PARENT_UID}","role":"authenticated"}', true);`,
      sql,
      "commit;",
    ].join("\n");
    return new Promise((resolve, reject) => {
      const child = spawn(psqlBin, psqlBaseArgs, { env: pgEnv });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) {
          reject(new Error(stderr || stdout || `psql exited with code ${code}`));
          return;
        }
        const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
        resolve(lines[lines.length - 1] || "");
      });
      child.stdin.end(wrapped, "utf8");
    });
  }

  async function dispatchOnRealPg({ action, payload = {}, expectedRevision = 0, eventId = "", pin = null, childId = CHILD_ID }) {
    const payloadJson = JSON.stringify(payload).replace(/'/g, "''");
    const pinSql = pin === null ? "null" : `'${pin.replace(/'/g, "''")}'`;
    const sql = `select public.weekly10_dispatch('${childId}'::uuid, '${action}', '${payloadJson}'::jsonb, ${expectedRevision}, '${eventId}', ${pinSql})::text;`;
    const out = await runAsAuthenticated(sql);
    return JSON.parse(out);
  }

  beforeAll(() => {
    pgDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "luk-pg18-"));
    pgLogFile = path.join(pgDataDir, "pg.log");

    execFileSync(initdbBin, ["-D", pgDataDir, "-U", "postgres", "-A", "trust", "--encoding=UTF8", "--no-locale"], {
      stdio: "pipe",
    });
    execFileSync(
      pgCtlBin,
      ["-D", pgDataDir, "-l", pgLogFile, "-o", `-p ${PG_PORT} -k "${pgDataDir}" -c listen_addresses=127.0.0.1`, "-w", "start"],
      { stdio: "ignore" }
    );

    runSqlSync(`
      create schema if not exists auth;
      create schema if not exists extensions;
      create schema if not exists cron;
      create schema if not exists vault;
      do $$ begin
        if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
        if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
        if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
      end $$;
      create publication supabase_realtime;
      create table auth.users (
        id uuid primary key,
        email text not null,
        encrypted_password text default '',
        raw_user_meta_data jsonb default '{}'::jsonb
      );
      create or replace function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claims', true)::jsonb ->> 'sub', '')::uuid;
      $$;
      create or replace function cron.schedule(p_name text, p_cron text, p_cmd text) returns bigint language sql as $$ select 1::bigint; $$;
      create or replace function cron.unschedule(p_name text) returns boolean language sql as $$ select true; $$;
      create table vault.decrypted_secrets (name text primary key, decrypted_secret text);
      grant usage on schema public, auth, extensions to anon, authenticated, service_role;
      grant select, insert, update, delete on all tables in schema public to anon, authenticated, service_role;
      alter default privileges in schema public grant select, insert, update, delete on tables to anon, authenticated, service_role;
    `);

    const migrationsDir = path.resolve("supabase/migrations");
    appliedMigrations = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();

    for (const file of appliedMigrations) {
      let sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
      sql = sql
        .replace(/^\s*create\s+extension\s+if\s+not\s+exists\s+pg_cron\s*;\s*$/gim, "")
        .replace(/^\s*create\s+extension\s+if\s+not\s+exists\s+pg_net\s*;\s*$/gim, "");
      runSqlSync(sql);
    }

    runSqlSync(`
      insert into auth.users (id, email) values ('${PARENT_UID}'::uuid, 'parent@test.vn');
      update public.profiles
      set plan = 'premium',
          premium_until = now() + interval '365 days',
          parent_pin_hash = crypt('${VALID_PIN}', gen_salt('bf'))
      where id = '${PARENT_UID}'::uuid;
      insert into public.children (id, parent_id, name, char_class) values ('${CHILD_ID}'::uuid, '${PARENT_UID}'::uuid, 'Bống', 'Warrior');
      insert into public.game_states (child_id, state) values ('${CHILD_ID}'::uuid, '{"charName":"Bống","tasks":[]}'::jsonb);
    `);
  }, 60000);

  afterAll(() => {
    if (pgDataDir && fs.existsSync(pgDataDir)) {
      try {
        execFileSync(pgCtlBin, ["-D", pgDataDir, "-m", "immediate", "-w", "stop"], { stdio: "ignore" });
      } catch {
        /* ignore */
      }
      fs.rmSync(pgDataDir, { recursive: true, force: true });
    }
  });

  test("Full 21-Migration Chain + Security Lockdown: Chặn DELETE game_states/children, khóa PIN columns trên profiles, và khóa INSERT/UPDATE weekly10", async () => {
    expect(appliedMigrations.length).toBeGreaterThanOrEqual(21);

    await expect(
      runAsAuthenticated(`delete from public.game_states where child_id = '${CHILD_ID}'::uuid;`)
    ).rejects.toThrow(/permission denied/i);

    await expect(
      runAsAuthenticated(`delete from public.children where id = '${CHILD_ID}'::uuid;`)
    ).rejects.toThrow(/permission denied/i);

    const delNoPin = JSON.parse(await runAsAuthenticated(`select public.delete_child_with_pin('${CHILD_ID}'::uuid, null)::text;`));
    expect(delNoPin).toMatchObject({ ok: false, error: "UNAUTHORIZED_PARENT_PIN" });
    const delBadPin = JSON.parse(await runAsAuthenticated(`select public.delete_child_with_pin('${CHILD_ID}'::uuid, '0000')::text;`));
    expect(delBadPin).toMatchObject({ ok: false, error: "UNAUTHORIZED_PARENT_PIN" });
    expect(runSqlSync(`select count(*) from public.game_states where child_id = '${CHILD_ID}'::uuid;`)).toBe("1");

    await expect(
      runAsAuthenticated(`update public.profiles set parent_pin_hash = 'forged' where id = '${PARENT_UID}'::uuid;`)
    ).rejects.toThrow(/permission denied/i);
    await expect(
      runAsAuthenticated(`update public.profiles set pin_fail_count = 0 where id = '${PARENT_UID}'::uuid;`)
    ).rejects.toThrow(/permission denied/i);
    await expect(
      runAsAuthenticated(`select parent_pin_hash from public.profiles where id = '${PARENT_UID}'::uuid;`)
    ).rejects.toThrow(/permission denied/i);
    expect(await runAsAuthenticated(`select is_admin::text from public.profiles where id = '${PARENT_UID}'::uuid;`)).toBe("false");

    const child2 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    runSqlSync(`insert into public.children (id, parent_id, name, char_class) values ('${child2}'::uuid, '${PARENT_UID}'::uuid, 'Nhím', 'Mage');`);
    await runAsAuthenticated(`
      insert into public.game_states (child_id, state)
      values ('${child2}'::uuid, '{"tasks":[{"id":"t_hack","enabled":true,"completed":true,"completedDate":"2099-01-01","schedule":{"type":"daily"}}],"weekly10":{"shares":10,"stampCard":{"filled":20,"target":20,"readyToClaim":true}}}'::jsonb);
    `);
    const c2State = JSON.parse(runSqlSync(`select state::text from public.game_states where child_id = '${child2}'::uuid;`));
    expect(c2State.weekly10.stampCard.filled).toBe(0);
    expect(c2State.tasks[0].completed).toBe(false);
    expect(c2State.tasks[0].completedDate).toBe("");

    const delOk = JSON.parse(await runAsAuthenticated(`select public.delete_child_with_pin('${child2}'::uuid, '${VALID_PIN}')::text;`));
    expect(delOk).toMatchObject({ ok: true });
    expect(runSqlSync(`select count(*) from public.children where id = '${child2}'::uuid;`)).toBe("0");
    expect(runSqlSync(`select count(*) from public.game_states where child_id = '${child2}'::uuid;`)).toBe("0");
  });

  test("P0-01 (CRITICAL .upsert) + P1-01 (CAS tasksRevision, Onboarding, Journey, Preset/Timetable): INSERT ... ON CONFLICT DO UPDATE giữ nguyên completed=true và tăng independentDays", async () => {
    const today = vnDateKey(new Date());
    const yesterday = vnDateKey(new Date(Date.now() - 24 * 60 * 60 * 1000));

    // 1. P1-01: Onboarding cloud child mới CHƯA CÓ row game_states → sync_parent_tasks tạo row atomically (tasksRevision 0 -> 1)
    const child3 = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    runSqlSync(`insert into public.children (id, parent_id, name, char_class) values ('${child3}'::uuid, '${PARENT_UID}'::uuid, 'Cún', 'Warrior');`);
    const onboard = await dispatchOnRealPg({
      childId: child3,
      action: "sync_parent_tasks",
      payload: {
        initialState: { charName: "Cún", points: 0, tasks: [] },
        tasks: [
          { id: "ob1", title: "Đọc sách 15p", enabled: true, completed: false, schedule: { type: "daily" } },
          { id: "ob2", title: "Dọn bàn học", enabled: true, completed: false, schedule: { type: "daily" } },
        ],
        journey: { id: "j_study", week: 1 },
        onboardingCompleted: true,
      },
      expectedRevision: 0,
      eventId: "e_onboard_1",
      pin: VALID_PIN,
    });
    expect(onboard.ok).toBe(true);
    expect(onboard.tasksRevision).toBe(1);
    expect(onboard.tasks).toHaveLength(2);

    // Idempotency trên sync_parent_tasks
    const onboardDup = await dispatchOnRealPg({
      childId: child3,
      action: "sync_parent_tasks",
      payload: { tasks: onboard.tasks },
      expectedRevision: 1,
      eventId: "e_onboard_1",
      pin: VALID_PIN,
    });
    expect(onboardDup).toMatchObject({ ok: false, error: "DUPLICATE_EVENT" });

    // 2. P1-01: Hai phụ huynh đồng thời sửa Preset vs Timetable cùng expectedRevision=1 → đúng 1 winner & 1 CONFLICT_STALE_TASKS_REVISION
    const [pA, pB] = await Promise.all([
      dispatchOnRealPg({
        childId: child3,
        action: "sync_parent_tasks",
        payload: {
          tasks: [
            { id: "tk1", title: "Dọn bàn", enabled: true, completed: false, schedule: { type: "daily" } },
            { id: "tk2", title: "Đọc sách", enabled: true, completed: false, schedule: { type: "daily" } },
          ],
        },
        expectedRevision: 1,
        eventId: "e_preset_A",
        pin: VALID_PIN,
      }),
      dispatchOnRealPg({
        childId: child3,
        action: "sync_parent_tasks",
        payload: {
          tasks: [{ id: "tt1", title: "Toán T2", enabled: true, completed: false, schedule: { type: "daily" } }],
          timetable: { mon: ["Toán"] },
        },
        expectedRevision: 1,
        eventId: "e_tt_B",
        pin: VALID_PIN,
      }),
    ]);
    const tWinners = [pA, pB].filter((x) => x.ok);
    const tLosers = [pA, pB].filter((x) => !x.ok);
    expect(tWinners).toHaveLength(1);
    expect(tLosers).toHaveLength(1);
    expect(tLosers[0].error).toBe("CONFLICT_STALE_TASKS_REVISION");
    expect(tLosers[0].current_tasks_revision).toBe(2);
    expect(Array.isArray(tLosers[0].current_tasks)).toBe(true);

    // Đặt lại đúng 2 nhiệm vụ hằng ngày (expectedRevision=2 -> 3) để test đường production `.upsert()`
    const syncTwo = await dispatchOnRealPg({
      childId: child3,
      action: "sync_parent_tasks",
      payload: {
        tasks: [
          { id: "tk1", title: "Dọn bàn", enabled: true, completed: false, schedule: { type: "daily" } },
          { id: "tk2", title: "Đọc sách", enabled: true, completed: false, schedule: { type: "daily" } },
        ],
        journey: null,
      },
      expectedRevision: 2,
      eventId: "e_set_two",
      pin: VALID_PIN,
    });
    expect(syncTwo.ok).toBe(true);
    expect(syncTwo.tasksRevision).toBe(3);

    // 3. P0-01 CRITICAL: Chạy ĐÚNG câu lệnh Supabase `.upsert()` = `INSERT ... ON CONFLICT (child_id) DO UPDATE`
    //    khi con hoàn thành cả 2 nhiệm vụ trên đúng tasksRevision=3 hiện tại (đồng thời thử nhét 1 task giả & đổi title/enabled)
    const upsertPayload = JSON.stringify({
      charName: "Cún",
      tasksRevision: 3,
      tasks: [
        { id: "tk1", title: "Bị đổi tên trái phép", enabled: false, completed: true, schedule: { type: "daily" } },
        { id: "tk2", title: "Đọc sách", enabled: true, completed: true, schedule: { type: "daily" } },
        { id: "fake_injected", title: "Task giả", enabled: true, completed: true, schedule: { type: "daily" } },
      ],
    }).replace(/'/g, "''");

    await runAsAuthenticated(`
      insert into public.game_states (child_id, state, updated_at)
      values ('${child3}'::uuid, '${upsertPayload}'::jsonb, now())
      on conflict (child_id) do update
      set state = excluded.state, updated_at = excluded.updated_at;
    `);

    // Xác minh DB thật sau .upsert():
    // - Cả 2 nhiệm vụ PHẢI giữ completed=true và được server đóng dấu completedDate = VN today!
    // - Task giả bị loại bỏ, title & enabled của bố mẹ giữ nguyên, tasksRevision giữ nguyên = 3!
    const afterUpsert = JSON.parse(runSqlSync(`select state::text from public.game_states where child_id = '${child3}'::uuid;`));
    expect(afterUpsert.tasksRevision).toBe(3);
    expect(afterUpsert.tasks).toHaveLength(2);
    expect(afterUpsert.tasks[0]).toMatchObject({ id: "tk1", title: "Dọn bàn", enabled: true, completed: true, completedDate: today });
    expect(afterUpsert.tasks[1]).toMatchObject({ id: "tk2", title: "Đọc sách", enabled: true, completed: true, completedDate: today });

    // Gọi record_independent_day ngay sau .upsert() → PHẢI thành công và tăng independentDays 0 -> 1!
    const growth = await dispatchOnRealPg({ childId: child3, action: "record_independent_day", expectedRevision: 0, eventId: "e_ind_upsert" });
    expect(growth.ok).toBe(true);
    expect(growth.weekly10.independentDays).toBe(1);

    // Kiểm chứng thêm: task hoàn thành từ hôm qua không được cấp ngày trưởng thành hôm nay qua .upsert()
    runSqlSync(`
      update public.game_states
      set state = jsonb_set(
        jsonb_set(state, '{weekly10,lastIndependentDate}', '""'::jsonb, true),
        '{tasks}',
        '[{"id":"tk1","title":"Dọn bàn","enabled":true,"completed":true,"completedDate":"${yesterday}","schedule":{"type":"daily"}}]'::jsonb,
        true
      )
      where child_id = '${child3}'::uuid;
    `);
    await runAsAuthenticated(`
      insert into public.game_states (child_id, state, updated_at)
      values ('${child3}'::uuid, '{"tasks":[{"id":"tk1","completed":true,"completedDate":"${today}"}]}'::jsonb, now())
      on conflict (child_id) do update set state = excluded.state, updated_at = excluded.updated_at;
    `);
    const staleGrowth = await dispatchOnRealPg({ childId: child3, action: "record_independent_day", expectedRevision: 1, eventId: "e_ind_yest" });
    expect(staleGrowth).toMatchObject({ ok: false, error: "TASKS_NOT_ALL_DONE" });

    // 4. P0-01 + P0-02 (C7): Server-Authoritative Daily Reset với SCHEMA THẬT của `startJourney()` & `resetDailyTasks()`:
    //    - Test full vòng đời 3 giai đoạn Lộ Trình (`reading_79` từ `startJourney()` thật) + escrow pending approval
    //      + bounded CAS retry nối thẳng PostgreSQL 18 + server tự sinh TKB + không cấp thưởng 2 lần!
    const todayWeekday = vnDateParts(new Date()).weekday;
    const baseRealState = createInitialState({ name: "Cún", charClass: "Warrior" });
    const startedReal = startJourney(
      {
        ...baseRealState,
        tasks: [
          { id: "tk_keep", title: "Dọn bàn", enabled: true, completed: false, habitStreak: 3, coinReward: 5, schedule: { type: "daily" } },
          { id: "tk_grad", title: "Đánh răng", enabled: true, completed: false, habitStreak: 29, coinReward: 0, schedule: { type: "daily" } },
          { id: "tt_old", title: "Toán hôm qua", source: "timetable", enabled: true, completed: false, schedule: { type: "daily" } },
        ],
      },
      "reading_79",
      1700000000000
    );
    expect(startedReal.result.success).toBe(true);
    expect(startedReal.state.journey).toMatchObject({ id: "reading_79", stage: 0, dayInStage: 0, successDays: 0, totalDays: 0, stageSuccessDays: 0 });

    const syncLifecycle = await dispatchOnRealPg({
      childId: child3,
      action: "sync_parent_tasks",
      payload: {
        parentConfig: { smartAutoApprove: false, allowanceBudgetVnd: 50000, allowancePeriod: "week" },
        timetable: {
          enabled: true,
          subjects: { s1: { id: "s1", name: "Toán", hasHomework: true, needsPrep: false } },
          week: { [todayWeekday]: ["s1"] },
        },
        journey: startedReal.state.journey,
        rewards: [{ id: "rw1", title: "Kem", cost: 30, parentApproved: true }],
        tasks: startedReal.state.tasks,
      },
      expectedRevision: 3,
      eventId: "e_seed_lifecycle",
      pin: VALID_PIN,
    });
    expect(syncLifecycle.ok).toBe(true);
    expect(syncLifecycle.tasksRevision).toBe(4);

    // Con thử dùng direct .upsert() bịa habitStreak=29 & dropReason="skip" trên tk_keep -> Trigger KHÓA habitStreak ở 3!
    await runAsAuthenticated(`
      insert into public.game_states (child_id, state, updated_at)
      values ('${child3}'::uuid, '{"tasksRevision":4,"tasks":[{"id":"tk_keep","completed":false,"habitStreak":29,"dropReason":"skip"}]}'::jsonb, now())
      on conflict (child_id) do update set state = excluded.state, updated_at = excluded.updated_at;
    `);
    const afterStreakTamper = JSON.parse(runSqlSync(`select (state -> 'tasks')::text from public.game_states where child_id = '${child3}'::uuid;`));
    expect(afterStreakTamper.find((t) => t.id === "tk_keep").habitStreak).toBe(3);

    // Seed trạng thái cuối ngày hôm qua đầy đủ theo schema thật của createInitialState():
    // - points=100, heroCoins=10, trustScore=60, treeGrowth=4, rewards[0].parentApproved=true
    // - tk_keep đang ở trạng thái ESCROW PENDING (approval='pending', pendingPoints=35, coinReward=5, completed=true)
    // - tk_grad đã completed hôm qua (29 + 1 = 30 = GRADUATION_DAYS → tốt nghiệp!)
    // - task stage 0 của reading_79 cũng completed hôm qua → successDays 0 -> 1
    const runtimePatch = JSON.stringify({
      lastResetDate: yesterday,
      points: 100,
      heroCoins: 10,
      trustScore: 60,
      treeGrowth: 4,
      energy: baseRealState.energy,
      streak: 1,
      streakFreezes: 1,
      pets: baseRealState.pets,
      activePet: baseRealState.activePet,
      bossHp: baseRealState.bossHp,
      bossDefeated: false,
      history: [],
      graduatedHabits: [],
      journeysCompleted: [],
      rewards: [{ id: "rw1", title: "Kem", cost: 30, parentApproved: true }],
      allowance: { periodKey: "", earnedCoins: 0 },
    }).replace(/'/g, "''");
    runSqlSync(`
      update public.game_states
      set state = state || '${runtimePatch}'::jsonb
      where child_id = '${child3}'::uuid;

      update public.game_states
      set state = jsonb_set(
        state,
        '{tasks}',
        (
          select jsonb_agg(
            case
              when elem ->> 'id' = 'tk_keep' then elem || '{"completed":true,"approval":"pending","pendingPoints":35,"coinReward":5}'::jsonb
              when elem ->> 'id' = 'tk_grad' then elem || '{"completed":true}'::jsonb
              when elem ->> 'journeyId' = 'reading_79' then elem || '{"completed":true}'::jsonb
              else elem
            end
          )
          from jsonb_array_elements(state -> 'tasks') elem
        ),
        true
      )
      where child_id = '${child3}'::uuid;
    `);

    // P0-02: Chạy `runDailyResetWithBoundedRetry` nối THẲNG PostgreSQL 18 thật với initialState mang revision CŨ (3 < 4)!
    // -> Lần 1 gặp CONFLICT_STALE_TASKS_REVISION, đồng bộ rev=4 rồi tự động retry lần 2 THÀNH CÔNG!
    // Đồng thời gửi payload cố tình thiếu task stage 0 (tasks: []) & có parentConfig giả để chứng minh server bảo vệ!
    const pgSupabaseAdapter = {
      rpc: async (fnName, params) => {
        if (fnName !== "weekly10_dispatch") return { data: null, error: { message: "unknown" } };
        const data = await dispatchOnRealPg({
          childId: params.p_child_id,
          action: params.p_action,
          payload: params.p_payload,
          expectedRevision: params.p_expected_revision,
          eventId: params.p_event_id,
          pin: params.p_parent_pin,
        });
        return { data, error: null };
      },
    };

    const staleClientState = {
      ...JSON.parse(runSqlSync(`select state::text from public.game_states where child_id = '${child3}'::uuid;`)),
      tasksRevision: 3, // Cố tình cũ hơn DB (4) để ép CAS conflict & test bounded auto-retry!
    };
    const boundedRes = await runDailyResetWithBoundedRetry({
      supabase: pgSupabaseAdapter,
      isCloudChild: true,
      childId: child3,
      initialState: staleClientState,
      todayStr: today,
      computeResetState: (st) => ({
        ...resetDailyTasksPure(st, () => 0.5, yesterday, new Date()),
        // Cố tình gửi tasks rỗng trong giai đoạn dayInStage < 7 để kiểm chứng server GIỮ NGUYÊN task stage 0!
        tasks: [],
        parentConfig: { smartAutoApprove: true, hacked: true },
      }),
      maxRetries: 2,
    });
    expect(boundedRes.result.success).toBe(true);
    expect(boundedRes.attempts).toBe(2); // Lần 1 CAS conflict -> lần 2 retry thành công!
    expect(boundedRes.result.releasedPoints).toBe(35);
    expect(boundedRes.result.releasedCoins).toBe(5);
    expect(boundedRes.result.pendingApprovedCount).toBe(1);

    const afterDaily = JSON.parse(runSqlSync(`select state::text from public.game_states where child_id = '${child3}'::uuid;`));
    const taskIdsAfterDaily = afterDaily.tasks.map((t) => t.id);
    // Xác minh Escrow Rewards được bảo toàn 100% trên DB thật:
    expect(afterDaily.points).toBe(135); // 100 + 35
    expect(afterDaily.heroCoins).toBe(15); // 10 + 5
    expect(afterDaily.allowance.earnedCoins).toBe(5);
    expect(afterDaily.trustScore).toBe(61); // 60 + 1
    expect(afterDaily.treeGrowth).toBe(5); // 4 + 1
    expect(afterDaily.rewards[0].parentApproved).toBe(false);
    // Xác minh Tasks + Timetable + Journey ngày 1 của stage 0:
    expect(taskIdsAfterDaily).toContain("tk_keep");
    expect(afterDaily.tasks.find((t) => t.id === "tk_keep").habitStreak).toBe(4);
    expect(taskIdsAfterDaily).not.toContain("tk_grad"); // Tốt nghiệp thật (30 ngày = GRADUATION_DAYS)!
    expect(taskIdsAfterDaily).toContain(`tt_homework_${today}`); // Server tự sinh TKB!
    expect(afterDaily.tasks.filter((t) => t.journeyId === "reading_79" && t.journeyStage === 0).length).toBeGreaterThan(0); // Giữ nguyên task stage 0 dù payload rỗng!
    expect(afterDaily.journey).toMatchObject({ id: "reading_79", stage: 0, dayInStage: 1, totalDays: 1, successDays: 1, stageSuccessDays: 1 });
    expect(afterDaily.parentConfig).toMatchObject({ smartAutoApprove: false, allowanceBudgetVnd: 50000 });
    expect(afterDaily.tasks.every((t) => t.completed === false && t.completedDate === "")).toBe(true);

    // Gọi lại apply_daily_reset lần 2 trong cùng ngày -> noop & KHÔNG cấp thưởng 2 lần!
    const dailyReset2 = await dispatchOnRealPg({
      childId: child3,
      action: "apply_daily_reset",
      payload: { tasks: [] },
      expectedRevision: 5,
      eventId: "e_daily_reset_dup_today",
      pin: null,
    });
    expect(dailyReset2).toMatchObject({ ok: true, noop: true, lastResetDate: today });
    const afterDupDaily = JSON.parse(runSqlSync(`select state::text from public.game_states where child_id = '${child3}'::uuid;`));
    expect(afterDupDaily.points).toBe(135);
    expect(afterDupDaily.heroCoins).toBe(15);

    // 5. P0-01 (C7): Chạy tiếp Lộ Trình `reading_79` THẬT qua hết 3 giai đoạn (stage 0 -> stage 1 -> stage 2 -> hoàn thành!)
    //    bằng `resetDailyTasksPure()` thật từ `economy.js` / `journeys.js`:
    // (a) Ngày thứ 7 của stage 0: nếu payload thiếu task stage 1 -> server FAIL-CLOSED `MISSING_JOURNEY_STAGE_TASKS`!
    runSqlSync(`
      update public.game_states
      set state = jsonb_set(
        jsonb_set(state, '{lastResetDate}', '"${yesterday}"'::jsonb, true),
        '{journey}',
        (state -> 'journey') || '{"stage":0,"dayInStage":6,"totalDays":6,"successDays":6,"stageSuccessDays":6}'::jsonb,
        true
      )
      where child_id = '${child3}'::uuid;
    `);
    const missingStage1 = await dispatchOnRealPg({
      childId: child3,
      action: "apply_daily_reset",
      payload: { tasks: [] },
      expectedRevision: 5,
      eventId: "e_j_miss_s1",
      pin: null,
    });
    expect(missingStage1).toMatchObject({ ok: false, error: "MISSING_JOURNEY_STAGE_TASKS" });

    // Chạy bằng `resetDailyTasksPure` thật -> chuyển stage 0 -> 1 trên PostgreSQL 18!
    const stEndS0 = JSON.parse(runSqlSync(`select state::text from public.game_states where child_id = '${child3}'::uuid;`));
    const computedS1 = resetDailyTasksPure(stEndS0, () => 0.5, yesterday, new Date());
    const toStage1 = await dispatchOnRealPg({
      childId: child3,
      action: "apply_daily_reset",
      payload: { tasks: computedS1.tasks, journey: computedS1.journey },
      expectedRevision: 5,
      eventId: "e_j_to_s1",
      pin: null,
    });
    expect(toStage1.ok).toBe(true);
    expect(toStage1.journey).toMatchObject({ id: "reading_79", stage: 1, dayInStage: 0, stageSuccessDays: 0, totalDays: 7 });
    expect(toStage1.tasks.some((t) => t.journeyId === "reading_79" && t.journeyStage === 1)).toBe(true);
    expect(toStage1.tasks.some((t) => t.journeyId === "reading_79" && t.journeyStage === 0)).toBe(false);

    // (b) Ngày thứ 7 của stage 1 -> chuyển stage 1 -> 2 bằng `resetDailyTasksPure` thật!
    runSqlSync(`
      update public.game_states
      set state = jsonb_set(
        jsonb_set(state, '{lastResetDate}', '"${yesterday}"'::jsonb, true),
        '{journey}',
        (state -> 'journey') || '{"stage":1,"dayInStage":6,"totalDays":13,"successDays":13,"stageSuccessDays":6}'::jsonb,
        true
      )
      where child_id = '${child3}'::uuid;
    `);
    const stEndS1 = JSON.parse(runSqlSync(`select state::text from public.game_states where child_id = '${child3}'::uuid;`));
    const computedS2 = resetDailyTasksPure(stEndS1, () => 0.5, yesterday, new Date());
    const toStage2 = await dispatchOnRealPg({
      childId: child3,
      action: "apply_daily_reset",
      payload: { tasks: computedS2.tasks, journey: computedS2.journey },
      expectedRevision: 6,
      eventId: "e_j_to_s2",
      pin: null,
    });
    expect(toStage2.ok).toBe(true);
    expect(toStage2.journey).toMatchObject({ id: "reading_79", stage: 2, dayInStage: 0, totalDays: 14 });
    expect(toStage2.tasks.some((t) => t.journeyId === "reading_79" && t.journeyStage === 2)).toBe(true);
    const stage2TaskIds = toStage2.tasks.filter((t) => t.journeyId === "reading_79").map((t) => t.id);

    // (c) Ngày thứ 7 của stage 2 (ngày 21) -> HOÀN THÀNH LỘ TRÌNH:
    //     journey -> null, journeysCompleted ghi nhận reading_79 (totalDays=21, weeks=3),
    //     và các task giai đoạn cuối Ở LẠI làm bổn phận thường ngày (đã gỡ journeyId/journeyStage)!
    runSqlSync(`
      update public.game_states
      set state = jsonb_set(
        jsonb_set(state, '{lastResetDate}', '"${yesterday}"'::jsonb, true),
        '{journey}',
        (state -> 'journey') || '{"stage":2,"dayInStage":6,"totalDays":20,"successDays":20,"stageSuccessDays":6}'::jsonb,
        true
      )
      where child_id = '${child3}'::uuid;
    `);
    const stEndS2 = JSON.parse(runSqlSync(`select state::text from public.game_states where child_id = '${child3}'::uuid;`));
    const computedDone = resetDailyTasksPure(stEndS2, () => 0.5, yesterday, new Date());
    const journeyDone = await dispatchOnRealPg({
      childId: child3,
      action: "apply_daily_reset",
      payload: { tasks: computedDone.tasks, journey: computedDone.journey },
      expectedRevision: 7,
      eventId: "e_j_complete",
      pin: null,
    });
    expect(journeyDone.ok).toBe(true);
    expect(journeyDone.journey).toBeNull();
    expect(journeyDone.journeysCompleted).toHaveLength(1);
    expect(journeyDone.journeysCompleted[0]).toMatchObject({ id: "reading_79", totalDays: 21, weeks: 3 });
    expect(journeyDone.lastJourneyCompleted).toMatchObject({ id: "reading_79", totalDays: 21 });
    for (const s2Id of stage2TaskIds) {
      const keptTask = journeyDone.tasks.find((t) => t.id === s2Id);
      expect(keptTask).toBeTruthy();
      expect(keptTask.journeyId).toBeUndefined();
      expect(keptTask.journeyStage).toBeUndefined();
    }

    // 6. P0-02 (C6/C7): Stale autosave từ HÔM QUA (`lastResetDate=yesterday`, `tasksRevision=7`, `tk_keep.completed=true`)
    //    bay tới SAU KHI daily reset đã chạy -> Trigger KHÓA ĐỨNG, KHÔNG tái ghi completed=true thành hôm nay!
    await runAsAuthenticated(`
      insert into public.game_states (child_id, state, updated_at)
      values ('${child3}'::uuid, '{"timetable":null,"journey":{"id":"hacked"},"lastResetDate":"${yesterday}","tasksRevision":7,"tasks":[{"id":"tk_keep","completed":true}]}'::jsonb, now())
      on conflict (child_id) do update set state = excluded.state, updated_at = excluded.updated_at;
    `);
    const afterStaleAutosave = JSON.parse(runSqlSync(`select state::text from public.game_states where child_id = '${child3}'::uuid;`));
    expect(afterStaleAutosave.tasksRevision).toBe(8);
    expect(afterStaleAutosave.lastResetDate).toBe(today);
    expect(afterStaleAutosave.timetable).toMatchObject({ enabled: true, subjects: { s1: { name: "Toán" } } });
    expect(afterStaleAutosave.journey).toBeNull();
    expect(afterStaleAutosave.tasks.find((t) => t.id === "tk_keep")).toMatchObject({ completed: false, completedDate: "" });

    // 7. P1-01 (C5/C6): Partial failure onboarding retry
    const retrySetNull = await runAsAuthenticated(`select public.set_parent_pin('${VALID_PIN}', null)::text;`);
    expect(retrySetNull).toBe("false");
    const retryVerify = await runAsAuthenticated(`select public.verify_parent_pin('${VALID_PIN}')::text;`);
    expect(retryVerify).toBe("true");
    const retrySync = await dispatchOnRealPg({
      childId: child3,
      action: "sync_parent_tasks",
      payload: { tasks: afterStaleAutosave.tasks },
      expectedRevision: 8,
      eventId: "e_onboard_retry",
      pin: VALID_PIN,
    });
    expect(retrySync.ok).toBe(true);
    expect(retrySync.tasksRevision).toBe(9);
  });

  test("P1-03 (R05 A -> B -> A trong 10s) + P1-02 (Multi-week unsettledWeeks[] & Khóa Thẻ Tích Ô cam kết tuần cũ) + Concurrency tuần 53", async () => {
    // 1. P1-03 / R05: Chuỗi A (0s) -> B (2s) -> A (4s) trong 10s với eventId khác nhau -> A lần 2 PHẢI bị chặn!
    const vA1 = await dispatchOnRealPg({ action: "record_violation", payload: { ruleId: "w10_r1" }, expectedRevision: 0, eventId: "aba_A1", pin: VALID_PIN });
    expect(vA1.ok).toBe(true);
    expect(vA1.weekly10.shares).toBe(9);

    const vB = await dispatchOnRealPg({ action: "record_violation", payload: { ruleId: "w10_r2" }, expectedRevision: 1, eventId: "aba_B", pin: VALID_PIN });
    expect(vB.ok).toBe(true);
    expect(vB.weekly10.shares).toBe(8);
    expect(vB.weekly10.lastEvent.ruleId).toBe("w10_r2");

    // Bấm nhầm lại A ngay sau B (dù lastEvent đang là B và eventId hoàn toàn mới) → CHẶN DUPLICATE_VIOLATION_COOLDOWN!
    const vA2 = await dispatchOnRealPg({ action: "record_violation", payload: { ruleId: "w10_r1" }, expectedRevision: 2, eventId: "aba_A2_diff", pin: VALID_PIN });
    expect(vA2).toMatchObject({ ok: false, error: "DUPLICATE_VIOLATION_COOLDOWN" });
    expect(vA2.current_weekly10.shares).toBe(8);

    // Undo lastEvent (B) hoạt động độc lập, hoàn tác đúng B từ 8 -> 9
    const undoB = await dispatchOnRealPg({ action: "undo_last_event", expectedRevision: 2, eventId: "aba_undoB", pin: VALID_PIN });
    expect(undoB.ok).toBe(true);
    expect(undoB.weekly10.shares).toBe(9);

    // 2. P1-02: Hai tuần liên tiếp quên chốt (2026-W47 và 2026-W48) + pendingConfig đổi thẻ tích ô
    // Thiết lập W47 (stamp_card, thẻ cam kết 20 ô "Truyện cũ", 8/10) với pendingConfig đổi sang thẻ 10 ô "Thẻ mới"
    runSqlSync(`
      update public.game_states
      set state = jsonb_set(
        state,
        '{weekly10}',
        (state -> 'weekly10') || '{
          "weekKey": "2026-W47",
          "revision": 10,
          "shares": 8,
          "rewardMode": "stamp_card",
          "settled": false,
          "unsettledWeeks": [],
          "unsettledPreviousWeek": null,
          "stampCard": {"icon":"📚","title":"Truyện cũ","filled":0,"target":20,"readyToClaim":false},
          "pendingConfig": {"stampTarget": 10, "stampTitle": "Thẻ mới"}
        }'::jsonb,
        true
      )
      where child_id = '${CHILD_ID}'::uuid;
    `);

    // Rollover 1: W47 chưa chốt -> lưu W47 vào unsettledWeeks[0] VÀ KHÓA thẻ 20 ô "Truyện cũ" (chưa áp dụng Thẻ mới!)
    const roll1 = await dispatchOnRealPg({ action: "ensure_week", expectedRevision: 10, eventId: "e_multi_roll1" });
    expect(roll1.ok).toBe(true);
    expect(roll1.weekly10.unsettledWeeks).toHaveLength(1);
    expect(roll1.weekly10.unsettledWeeks[0]).toMatchObject({ weekKey: "2026-W47", shares: 8, rewardMode: "stamp_card" });
    expect(roll1.weekly10.stampCard).toMatchObject({ title: "Truyện cũ", target: 20, filled: 0 });
    expect(roll1.weekly10.pendingConfig).toMatchObject({ stampTarget: 10, stampTitle: "Thẻ mới" });

    // Không cho sửa trực tiếp thẻ khi đang có tuần stamp_card chưa chốt
    const blockCardEdit = await dispatchOnRealPg({
      action: "update_config",
      payload: { stampTarget: 30, stampTitle: "Đổi bừa" },
      expectedRevision: roll1.weekly10.revision,
      eventId: "e_block_edit",
      pin: VALID_PIN,
    });
    expect(blockCardEdit).toMatchObject({ ok: false, error: "STAMP_CARD_LOCKED_IN_PROGRESS" });

    // Giả lập sang tuần thứ 2 (2026-W48 còn 9/10) cũng quên chốt, rồi rollover lần 2 -> BẢO TOÀN ĐỦ CẢ W47 LẪN W48!
    runSqlSync(`
      update public.game_states
      set state = jsonb_set(
        state,
        '{weekly10}',
        (state -> 'weekly10') || '{"weekKey":"2026-W48","shares":9,"settled":false}'::jsonb,
        true
      )
      where child_id = '${CHILD_ID}'::uuid;
    `);
    const roll2 = await dispatchOnRealPg({ action: "ensure_week", expectedRevision: roll1.weekly10.revision, eventId: "e_multi_roll2" });
    expect(roll2.ok).toBe(true);
    expect(roll2.weekly10.unsettledWeeks).toHaveLength(2);
    expect(roll2.weekly10.unsettledWeeks.map((u) => u.weekKey)).toEqual(["2026-W47", "2026-W48"]);
    expect(roll2.weekly10.stampCard).toMatchObject({ title: "Truyện cũ", target: 20, filled: 0 });

    // Chốt bù tuần 1 (2026-W47: +8 ô vào đúng thẻ 20 ô "Truyện cũ" -> 8/20)
    const sW47 = await dispatchOnRealPg({
      action: "settle_week",
      payload: { target: "previous", weekKey: "2026-W47" },
      expectedRevision: roll2.weekly10.revision,
      eventId: "e_settle_w47",
      pin: VALID_PIN,
    });
    expect(sW47.ok).toBe(true);
    expect(sW47.weekly10.stampCard).toMatchObject({ title: "Truyện cũ", target: 20, filled: 8, readyToClaim: false });
    expect(sW47.weekly10.unsettledWeeks.map((u) => u.weekKey)).toEqual(["2026-W48"]);

    // Chốt bù tuần 2 (2026-W48: +9 ô vào đúng thẻ 20 ô "Truyện cũ" -> 17/20)
    const sW48 = await dispatchOnRealPg({
      action: "settle_week",
      payload: { target: "previous", weekKey: "2026-W48" },
      expectedRevision: sW47.weekly10.revision,
      eventId: "e_settle_w48",
      pin: VALID_PIN,
    });
    expect(sW48.ok).toBe(true);
    expect(sW48.weekly10.stampCard).toMatchObject({ title: "Truyện cũ", target: 20, filled: 17, readyToClaim: false });
    expect(sW48.weekly10.unsettledWeeks).toEqual([]);
    expect(sW48.weekly10.settled).toBe(false); // Tuần hiện tại vẫn nguyên vẹn!

    // 3. Hai kết nối PG 18 thật chốt tuần thứ 53 đồng thời (FOR UPDATE + CAS + Idempotency)
    const past52 = JSON.stringify(Array.from({ length: 52 }, (_, i) => `2025-W${String(i + 1).padStart(2, "0")}`));
    runSqlSync(`
      update public.game_states
      set state = jsonb_set(
        state,
        '{weekly10}',
        (state -> 'weekly10') || jsonb_build_object(
          'weekKey', '2026-W49',
          'revision', 30,
          'shares', 8,
          'rewardMode', 'stamp_card',
          'settled', false,
          'settledWeekKeys', '${past52}'::jsonb,
          'stampCard', '{"icon":"📚","title":"Truyện","filled":4,"target":20,"readyToClaim":false}'::jsonb
        ),
        true
      )
      where child_id = '${CHILD_ID}'::uuid;
    `);
    const [rA, rB] = await Promise.all([
      dispatchOnRealPg({ action: "settle_week", expectedRevision: 30, eventId: "e_conc_A", pin: VALID_PIN }),
      dispatchOnRealPg({ action: "settle_week", expectedRevision: 30, eventId: "e_conc_B", pin: VALID_PIN }),
    ]);
    expect([rA, rB].filter((x) => x.ok)).toHaveLength(1);
    expect([rA, rB].filter((x) => !x.ok)[0].error).toBe("CONFLICT_STALE_REVISION");
    const finalW = JSON.parse(runSqlSync(`select (state -> 'weekly10')::text from public.game_states where child_id = '${CHILD_ID}'::uuid;`));
    expect(finalW.stampCard.filled).toBe(12);
    expect(finalW.settledWeekKeys).toHaveLength(53);
  });
});

describe("P0-01 & P0-02 — Cross-Child RPC Guard, Realtime Guard & Stale Payload Rejection", () => {
  test("P0-01: Chuyển từ hồ sơ bé A sang bé B khi RPC bé A đang pending → phản hồi muộn bị hủy", async () => {
    let activeChildId = "child-A";
    let sessionGen = 1;
    let resolveRpcA;
    const fakeSupabase = {
      rpc: () => new Promise((resolve) => { resolveRpcA = resolve; }),
    };
    const stateA = {
      charName: "Bé A",
      tasks: [{ id: "a1", completed: false }],
      weekly10: { ...createDefaultWeekly10(new Date("2026-12-07T09:00:00+07:00")), revision: 1, shares: 10 },
    };

    const reqChildId = activeChildId;
    const reqGen = sessionGen;
    const pending = dispatchWeekly10Action({
      supabase: fakeSupabase,
      isCloudChild: true,
      childId: reqChildId,
      action: "record_violation",
      payload: { ruleId: "w10_r1" },
      parentPin: "2468",
      prevState: stateA,
      eventId: "ev_a1",
    });

    // Chuyển sang bé B khi RPC của bé A chưa xong
    activeChildId = "child-B";
    sessionGen += 1;
    const stateB = {
      charName: "Bé B",
      tasks: [{ id: "b1", completed: true }],
      weekly10: { ...createDefaultWeekly10(new Date("2026-12-07T09:00:00+07:00")), revision: 5, shares: 8 },
    };

    resolveRpcA({ data: { ok: true, weekly10: { ...stateA.weekly10, revision: 2, shares: 9 } }, error: null });
    const committedA = await pending;

    const merged = mergeCommittedWeekly10State(stateB, committedA.state.weekly10, {
      expectedChildId: reqChildId,
      currentChildId: activeChildId,
      expectedGen: reqGen,
      currentGen: sessionGen,
    });
    expect(merged).toBe(stateB);
    expect(merged.charName).toBe("Bé B");
    expect(merged.weekly10.shares).toBe(8);
  });

  test("P0-02 (Realtime): Event Realtime của bé A đến muộn sau khi chuyển sang bé B bị chặn 100%, và stale revision bị từ chối TOÀN BỘ payload", () => {
    const baseW10 = createDefaultWeekly10(new Date("2026-12-07T09:00:00+07:00"));
    const stateB = {
      charName: "Bé B",
      points: 120,
      tasksRevision: 4,
      tasks: [{ id: "b1", title: "Việc B", completed: true }],
      weekly10: { ...baseW10, revision: 6, shares: 9 },
    };

    // 1. Cross-child Realtime event của bé A đến muộn khi đã chuyển sang bé B (subChildId='A', currentChildId='B')
    const remoteA = {
      charName: "Bé A",
      points: 999,
      savedAt: 5000,
      tasksRevision: 10,
      tasks: [{ id: "a1", title: "Việc A", completed: false }],
      weekly10: { ...baseW10, revision: 10, shares: 5 },
    };
    const crossRes = mergeRealtimeRemoteState(stateB, remoteA, {
      expectedChildId: "child-A",
      currentChildId: "child-B",
      expectedGen: 1,
      currentGen: 2,
      lastSavedAt: 1000,
      migrateFn: migrateState,
    });
    expect(crossRes.applied).toBe(false);
    expect(crossRes.state).toBe(stateB);
    expect(crossRes.state.charName).toBe("Bé B");
    expect(crossRes.state.points).toBe(120);

    // 2. Cùng hồ sơ bé B nhưng remote payload mang weekly10.revision CŨ HƠN (5 < 6) dù savedAt mới hơn → TỪ CHỐI TOÀN BỘ (không ghi đè points/tasks!)
    const staleW10Remote = {
      charName: "Bé B",
      points: 10,
      savedAt: 6000,
      tasksRevision: 4,
      tasks: [{ id: "b1", title: "Việc cũ", completed: false }],
      weekly10: { ...baseW10, revision: 5, shares: 10 },
    };
    const staleW10Res = mergeRealtimeRemoteState(stateB, staleW10Remote, {
      expectedChildId: "child-B",
      currentChildId: "child-B",
      expectedGen: 2,
      currentGen: 2,
      lastSavedAt: 1000,
      migrateFn: migrateState,
    });
    expect(staleW10Res.applied).toBe(false);
    expect(staleW10Res.state).toBe(stateB);
    expect(staleW10Res.state.points).toBe(120);
    expect(staleW10Res.state.tasks[0].title).toBe("Việc B");

    // 3. Cùng hồ sơ bé B nhưng remote payload mang tasksRevision CŨ HƠN (3 < 4) → TỪ CHỐI TOÀN BỘ!
    const staleTasksRes = mergeRealtimeRemoteState(
      stateB,
      { ...staleW10Remote, tasksRevision: 3, weekly10: { ...baseW10, revision: 7, shares: 9 } },
      {
        expectedChildId: "child-B",
        currentChildId: "child-B",
        expectedGen: 2,
        currentGen: 2,
        lastSavedAt: 1000,
        migrateFn: migrateState,
      }
    );
    expect(staleTasksRes.applied).toBe(false);
    expect(staleTasksRes.state).toBe(stateB);

    // 4. Event Realtime hợp lệ mới hơn trên cùng bé B (savedAt > lastSavedAt, rev >= curRev, tasksRev >= curTasksRev) → ĐƯỢC ÁP DỤNG
    const freshRes = mergeRealtimeRemoteState(
      stateB,
      { ...stateB, points: 150, savedAt: 7000, tasksRevision: 5, weekly10: { ...baseW10, revision: 7, shares: 8 } },
      {
        expectedChildId: "child-B",
        currentChildId: "child-B",
        expectedGen: 2,
        currentGen: 2,
        lastSavedAt: 1000,
        migrateFn: migrateState,
      }
    );
    expect(freshRes.applied).toBe(true);
    expect(freshRes.state.points).toBe(150);
    expect(freshRes.state.weekly10.shares).toBe(8);
  });

  test("P1-01: dispatchParentTasksSync fail-closed khi thiếu PIN trên cloud child và trả conflictPatch khi server báo CONFLICT_STALE_TASKS_REVISION", async () => {
    const prev = { tasks: [], tasksRevision: 2 };
    const noPin = await dispatchParentTasksSync({
      supabase: { rpc: async () => ({ data: { ok: true }, error: null }) },
      isCloudChild: true,
      childId: CHILD_ID,
      parentPin: "",
      prevState: prev,
      nextTasks: [{ id: "t1" }],
      eventId: "e1",
    });
    expect(noPin.result).toMatchObject({ success: false, error: "UNAUTHORIZED_PARENT_PIN" });

    const conflict = await dispatchParentTasksSync({
      supabase: {
        rpc: async () => ({
          data: {
            ok: false,
            error: "CONFLICT_STALE_TASKS_REVISION",
            current_tasks_revision: 5,
            current_tasks: [{ id: "server_task" }],
          },
          error: null,
        }),
      },
      isCloudChild: true,
      childId: CHILD_ID,
      parentPin: "2468",
      prevState: prev,
      nextTasks: [{ id: "local_task" }],
      eventId: "e2",
    });
    expect(conflict.syncedFromServer).toBe(true);
    expect(conflict.conflictPatch).toMatchObject({ tasksRevision: 5, tasks: [{ id: "server_task" }] });
    expect(conflict.result.error).toBe("CONFLICT_STALE_TASKS_REVISION");

    // P0-02 (C5): mergeCommittedTasksPatch từ chối patch có tasksRevision cũ hơn & từ chối cross-child
    const curState = { charName: "Bống", tasksRevision: 5, tasks: [{ id: "new" }] };
    const rejectedOldRev = mergeCommittedTasksPatch(
      curState,
      { tasksRevision: 4, tasks: [{ id: "old" }] },
      { expectedChildId: "A", currentChildId: "A", expectedGen: 1, currentGen: 1 }
    );
    expect(rejectedOldRev).toBe(curState);

    const rejectedCrossChild = mergeCommittedTasksPatch(
      curState,
      { tasksRevision: 6, tasks: [{ id: "from_other" }] },
      { expectedChildId: "A", currentChildId: "B", expectedGen: 1, currentGen: 2 }
    );
    expect(rejectedCrossChild).toBe(curState);

    const acceptedNewRev = mergeCommittedTasksPatch(
      curState,
      { tasksRevision: 6, tasks: [{ id: "v6" }], weekly10: { revision: 0, shares: 10 } },
      { expectedChildId: "A", currentChildId: "A", expectedGen: 1, currentGen: 1 }
    );
    expect(acceptedNewRev.tasksRevision).toBe(6);
    expect(acceptedNewRev.tasks[0].id).toBe("v6");
    expect(acceptedNewRev.weekly10).toBeUndefined(); // NEVER overwrite weekly10 via tasks/daily-reset patch!

    // P0-02 (C6): dispatchDailyReset trả CHỈ các field daily reset đã được server xác nhận, bảo toàn weekly10 mới nhất khi RPC đang pending!
    const oldW10 = { ...createDefaultWeekly10(new Date("2026-12-07T09:00:00+07:00")), revision: 2, shares: 10 };
    const newerW10 = { ...oldW10, revision: 5, shares: 8 };
    const dailyRes = await dispatchDailyReset({
      supabase: {
        rpc: async () => ({
          data: { ok: true, lastResetDate: "2026-12-08", tasks: [{ id: "t1", completed: false }], tasksRevision: 6, streak: 3 },
          error: null,
        }),
      },
      isCloudChild: true,
      childId: CHILD_ID,
      prevState: { tasksRevision: 5, weekly10: oldW10, tasks: [] },
      resetState: { lastResetDate: "2026-12-08", weekly10: oldW10, tasks: [{ id: "t1", completed: false }], streak: 3 },
      eventId: "dr_1",
    });
    expect(dailyRes.result.success).toBe(true);
    expect(dailyRes.committedPatch.weekly10).toBeUndefined();

    // Khi state hiện tại đã có weekly10 mới hơn (rev 5, shares 8) lúc RPC đang bay -> merge GIỮ NGUYÊN weekly10 mới nhất!
    const liveState = { charName: "Bống", tasksRevision: 5, weekly10: newerW10, points: 99, tasks: [] };
    const mergedDaily = mergeCommittedTasksPatch(liveState, dailyRes.committedPatch, {
      expectedChildId: CHILD_ID,
      currentChildId: CHILD_ID,
      expectedGen: 1,
      currentGen: 1,
    });
    expect(mergedDaily.lastResetDate).toBe("2026-12-08");
    expect(mergedDaily.tasksRevision).toBe(6);
    expect(mergedDaily.weekly10).toBe(newerW10); // Bảo toàn nguyên vẹn weekly10 (rev 5, shares 8)!
    expect(mergedDaily.points).toBe(99); // Bảo toàn nguyên vẹn các thay đổi mới phát sinh khác!
  });
});
