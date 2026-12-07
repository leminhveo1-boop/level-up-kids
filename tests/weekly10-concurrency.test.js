import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDefaultWeekly10, vnDateKey } from "@/lib/game/weekly10";
import { dispatchWeekly10Action, mergeCommittedWeekly10State } from "@/lib/game/weekly10Persistence";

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

describe("P0-01..P1-03 — Mandatory Real PostgreSQL 18 Full Migration Chain Integration Tests", () => {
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

    // Bootstrap Supabase-compatible host schemas/roles/publication inside real PostgreSQL 18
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

    // Apply ALL project migrations in exact chronological order (full migration chain)
    const migrationsDir = path.resolve("supabase/migrations");
    appliedMigrations = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();

    for (const file of appliedMigrations) {
      let sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
      // Vanilla Windows PG 18 does not bundle Supabase-only pg_cron/pg_net extensions; cron.* stub handles schedule calls
      sql = sql
        .replace(/^\s*create\s+extension\s+if\s+not\s+exists\s+pg_cron\s*;\s*$/gim, "")
        .replace(/^\s*create\s+extension\s+if\s+not\s+exists\s+pg_net\s*;\s*$/gim, "");
      runSqlSync(sql);
    }

    // Seed 1 premium family (parent + child + parent PIN hash + game_states row)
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

  test("Full Migration Chain + P0-01 + P0-02: Chặn DELETE game_states & children (cascade), khóa PIN columns trên profiles, và khóa INSERT/UPDATE weekly10 trực tiếp", async () => {
    // 0. Xác nhận đã chạy ĐẦY ĐỦ toàn bộ migration chain (>= 21 files)
    expect(appliedMigrations.length).toBeGreaterThanOrEqual(21);

    // 1. DELETE game_states trực tiếp bằng role authenticated bị từ chối permission denied
    await expect(
      runAsAuthenticated(`delete from public.game_states where child_id = '${CHILD_ID}'::uuid;`)
    ).rejects.toThrow(/permission denied/i);

    // 2. P0-02: DELETE trực tiếp public.children (chống cascade xóa game_states) bị từ chối permission denied
    await expect(
      runAsAuthenticated(`delete from public.children where id = '${CHILD_ID}'::uuid;`)
    ).rejects.toThrow(/permission denied/i);

    // 3. P0-02: delete_child_with_pin không có PIN / PIN sai → UNAUTHORIZED_PARENT_PIN, game_states còn nguyên
    const delNoPin = JSON.parse(await runAsAuthenticated(`select public.delete_child_with_pin('${CHILD_ID}'::uuid, null)::text;`));
    expect(delNoPin).toMatchObject({ ok: false, error: "UNAUTHORIZED_PARENT_PIN" });
    const delBadPin = JSON.parse(await runAsAuthenticated(`select public.delete_child_with_pin('${CHILD_ID}'::uuid, '0000')::text;`));
    expect(delBadPin).toMatchObject({ ok: false, error: "UNAUTHORIZED_PARENT_PIN" });
    expect(runSqlSync(`select count(*) from public.game_states where child_id = '${CHILD_ID}'::uuid;`)).toBe("1");

    // 4. UPDATE & SELECT trực tiếp PIN columns trên profiles bị permission denied; SELECT is_admin vẫn hoạt động
    await expect(
      runAsAuthenticated(`update public.profiles set parent_pin_hash = 'forged' where id = '${PARENT_UID}'::uuid;`)
    ).rejects.toThrow(/permission denied/i);
    await expect(
      runAsAuthenticated(`update public.profiles set pin_fail_count = 0 where id = '${PARENT_UID}'::uuid;`)
    ).rejects.toThrow(/permission denied/i);
    await expect(
      runAsAuthenticated(`select parent_pin_hash from public.profiles where id = '${PARENT_UID}'::uuid;`)
    ).rejects.toThrow(/permission denied/i);
    const isAdminFlag = await runAsAuthenticated(`select is_admin::text from public.profiles where id = '${PARENT_UID}'::uuid;`);
    expect(isAdminFlag).toBe("false");

    // 5. State cũ chưa có weekly10: client cố UPDATE nhét stampCard.filled=20 → Trigger ép về default (filled=0)
    await runAsAuthenticated(`
      update public.game_states
      set state = state || '{"weekly10":{"shares":10,"revision":99,"stampCard":{"icon":"📚","title":"Hack","filled":20,"target":20,"readyToClaim":true}}}'::jsonb
      where child_id = '${CHILD_ID}'::uuid;
    `);
    const afterInit = JSON.parse(
      runSqlSync(`select (state -> 'weekly10')::text from public.game_states where child_id = '${CHILD_ID}'::uuid;`)
    );
    expect(afterInit.stampCard.filled).toBe(0);
    expect(afterInit.revision).toBe(0);

    // 6. Child thứ 2 cố INSERT row mới kèm weekly10 giả (filled=20) + task hoàn thành sẵn → Trigger ép về default & completed=false
    const child2 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    runSqlSync(`insert into public.children (id, parent_id, name, char_class) values ('${child2}'::uuid, '${PARENT_UID}'::uuid, 'Nhím', 'Mage');`);
    await runAsAuthenticated(`
      insert into public.game_states (child_id, state)
      values ('${child2}'::uuid, '{"tasks":[{"id":"t_hack","enabled":true,"completed":true,"completedDate":"2099-01-01","schedule":{"type":"daily"}}],"weekly10":{"shares":10,"stampCard":{"filled":20,"target":20,"readyToClaim":true}}}'::jsonb);
    `);
    const c2State = JSON.parse(
      runSqlSync(`select state::text from public.game_states where child_id = '${child2}'::uuid;`)
    );
    expect(c2State.weekly10.stampCard.filled).toBe(0);
    expect(c2State.weekly10.stampCard.readyToClaim).toBe(false);
    expect(c2State.tasks[0].completed).toBe(false);
    expect(c2State.tasks[0].completedDate).toBe("");

    // 7. P0-02: delete_child_with_pin với PIN đúng → xóa sạch child2 và cascade game_states của child2
    const delOk = JSON.parse(await runAsAuthenticated(`select public.delete_child_with_pin('${child2}'::uuid, '${VALID_PIN}')::text;`));
    expect(delOk).toMatchObject({ ok: true });
    expect(runSqlSync(`select count(*) from public.children where id = '${child2}'::uuid;`)).toBe("0");
    expect(runSqlSync(`select count(*) from public.game_states where child_id = '${child2}'::uuid;`)).toBe("0");
  });

  test("P0-02 + P1-02 + P1-03: R05 dedup 10s tại server, Kid->Parent revision continuity, bảo vệ cấu hình tasks & kiểm chứng completedDate giờ VN", async () => {
    // 1. Con gọi parent-only action không có PIN hoặc PIN sai → UNAUTHORIZED_PARENT_PIN
    const noPin = await dispatchOnRealPg({ action: "record_violation", payload: { ruleId: "w10_r1" }, expectedRevision: 0, eventId: "e_nopin" });
    expect(noPin).toMatchObject({ ok: false, error: "UNAUTHORIZED_PARENT_PIN" });

    // 2. Bố mẹ ghi nhận vi phạm với PIN đúng → revision 0 -> 1, shares 10 -> 9
    const viol = await dispatchOnRealPg({ action: "record_violation", payload: { ruleId: "w10_r1" }, expectedRevision: 0, eventId: "e_v1", pin: VALID_PIN });
    expect(viol.ok).toBe(true);
    expect(viol.weekly10.revision).toBe(1);
    expect(viol.weekly10.shares).toBe(9);
    const slipId = viol.slip.id;

    // 3. P1-02 / R05: Gọi lại cùng quy ước trong vòng 10 giây với eventId KHÁC → bị chặn DUPLICATE_VIOLATION_COOLDOWN!
    const dupFast = await dispatchOnRealPg({ action: "record_violation", payload: { ruleId: "w10_r1" }, expectedRevision: 1, eventId: "e_v2_different_id", pin: VALID_PIN });
    expect(dupFast).toMatchObject({ ok: false, error: "DUPLICATE_VIOLATION_COOLDOWN" });
    expect(dupFast.current_weekly10.shares).toBe(9);

    // 4. Lùi dateKey của slip về hôm qua để test Kid request_repair -> Parent approve_repair nối tiếp không lệch revision
    const yesterday = vnDateKey(new Date(Date.now() - 24 * 60 * 60 * 1000));
    runSqlSync(`
      update public.game_states
      set state = jsonb_set(state, '{weekly10,openSlips,0,dateKey}', '"${yesterday}"'::jsonb, true)
      where child_id = '${CHILD_ID}'::uuid;
    `);
    const reqRep = await dispatchOnRealPg({ action: "request_repair", payload: { slipId }, expectedRevision: 1, eventId: "e_req1" });
    expect(reqRep.ok).toBe(true);
    expect(reqRep.weekly10.revision).toBe(2);

    const appRep = await dispatchOnRealPg({ action: "approve_repair", expectedRevision: 2, eventId: "e_app1", pin: VALID_PIN });
    expect(appRep.ok).toBe(true);
    expect(appRep.weekly10.revision).toBe(3);
    expect(appRep.weekly10.shares).toBe(10);

    // 5. P1-03: Con cố tự thêm task hoàn thành qua direct UPDATE khi tasks rỗng → Trigger KHÓA giữ nguyên []
    await runAsAuthenticated(`
      update public.game_states
      set state = jsonb_set(state, '{tasks}', '[{"id":"fake1","title":"Fake","enabled":true,"completed":true,"completedDate":"${vnDateKey(new Date())}","schedule":{"type":"daily"}}]'::jsonb, true)
      where child_id = '${CHILD_ID}'::uuid;
    `);
    const lockedTasks = JSON.parse(runSqlSync(`select (state -> 'tasks')::text from public.game_states where child_id = '${CHILD_ID}'::uuid;`));
    expect(lockedTasks).toEqual([]);
    expect(await dispatchOnRealPg({ action: "record_independent_day", expectedRevision: 3, eventId: "e_ind_empty" })).toMatchObject({
      ok: false,
      error: "TASKS_NOT_ALL_DONE",
    });

    // 6. P1-03: Bố mẹ thiết lập bổn phận qua sync_parent_tasks (cần PIN), giả lập task đã completed từ HÔM QUA → server TỪ CHỐI cấp ngày trưởng thành hôm nay!
    const syncNoPin = await dispatchOnRealPg({
      action: "sync_parent_tasks",
      payload: { tasks: [{ id: "tk1", title: "Dọn bàn", enabled: true, completed: false, schedule: { type: "daily" } }] },
      expectedRevision: 3,
      eventId: "e_sync_nopin",
    });
    expect(syncNoPin).toMatchObject({ ok: false, error: "UNAUTHORIZED_PARENT_PIN" });

    const syncOk = await dispatchOnRealPg({
      action: "sync_parent_tasks",
      payload: {
        tasks: [
          { id: "tk1", title: "Dọn bàn", enabled: true, completed: false, schedule: { type: "daily" } },
          { id: "tk2", title: "Đọc sách", enabled: true, completed: false, schedule: { type: "daily" } },
        ],
      },
      expectedRevision: 3,
      eventId: "e_sync_ok",
      pin: VALID_PIN,
    });
    expect(syncOk.ok).toBe(true);

    // Giả lập cả 2 task mang dữ liệu hoàn thành từ HÔM QUA (completed=true, completedDate=yesterday)
    runSqlSync(`
      update public.game_states
      set state = jsonb_set(
        state,
        '{tasks}',
        '[{"id":"tk1","title":"Dọn bàn","enabled":true,"completed":true,"completedDate":"${yesterday}","schedule":{"type":"daily"}},{"id":"tk2","title":"Đọc sách","enabled":true,"completed":true,"completedDate":"${yesterday}","schedule":{"type":"daily"}}]'::jsonb,
        true
      )
      where child_id = '${CHILD_ID}'::uuid;
    `);

    // Con cố dùng direct UPDATE sửa completedDate của hôm qua thành hôm nay hoặc xóa bớt tk2 → Trigger KHÓA ĐỨNG!
    const today = vnDateKey(new Date());
    await runAsAuthenticated(`
      update public.game_states
      set state = jsonb_set(
        state,
        '{tasks}',
        '[{"id":"tk1","title":"Dọn bàn","enabled":true,"completed":true,"completedDate":"${today}","schedule":{"type":"daily"}}]'::jsonb,
        true
      )
      where child_id = '${CHILD_ID}'::uuid;
    `);
    const afterTamper = JSON.parse(runSqlSync(`select (state -> 'tasks')::text from public.game_states where child_id = '${CHILD_ID}'::uuid;`));
    expect(afterTamper).toHaveLength(2); // Không xóa được tk2
    expect(afterTamper[0].completedDate).toBe(yesterday); // Không bịa được completedDate hôm nay

    const staleGrowth = await dispatchOnRealPg({ action: "record_independent_day", expectedRevision: 3, eventId: "e_ind_stale" });
    expect(staleGrowth).toMatchObject({ ok: false, error: "TASKS_NOT_ALL_DONE" });

    // Reset đầu ngày về completed=false rồi Con thực sự hoàn thành cả 2 việc HÔM NAY → Trigger tự đóng dấu completedDate = today → PASS!
    await runAsAuthenticated(`
      update public.game_states
      set state = jsonb_set(
        state,
        '{tasks}',
        '[{"id":"tk1","completed":false},{"id":"tk2","completed":false}]'::jsonb,
        true
      )
      where child_id = '${CHILD_ID}'::uuid;
    `);
    await runAsAuthenticated(`
      update public.game_states
      set state = jsonb_set(
        state,
        '{tasks}',
        '[{"id":"tk1","completed":true},{"id":"tk2","completed":true}]'::jsonb,
        true
      )
      where child_id = '${CHILD_ID}'::uuid;
    `);
    const stampedTasks = JSON.parse(runSqlSync(`select (state -> 'tasks')::text from public.game_states where child_id = '${CHILD_ID}'::uuid;`));
    expect(stampedTasks[0].completedDate).toBe(today);
    expect(stampedTasks[1].completedDate).toBe(today);

    const okGrowth = await dispatchOnRealPg({ action: "record_independent_day", expectedRevision: 3, eventId: "e_ind_ok" });
    expect(okGrowth.ok).toBe(true);
    expect(okGrowth.weekly10.independentDays).toBe(1);
    expect(okGrowth.weekly10.revision).toBe(4);
  });

  test("P1-01 + P1-02 + Concurrency: R08 khóa theo chu kỳ tuần (cả stampCard filled=0 & revision=0), sửa/hủy pendingConfig, missed-Sunday rollover, midnight crossing và 2 kết nối PG 18 thật đồng thời", async () => {
    // 1. P1-02 / R08: Reset về revision=0, filled=0, settled=false -> đổi stampCard & rewardMode giữa tuần PHẢI hẹn sang pendingConfig!
    runSqlSync(`
      update public.game_states
      set state = jsonb_set(
        state,
        '{weekly10}',
        (state -> 'weekly10') || '{"revision":0,"settled":false,"pendingConfig":null,"rewardMode":"stamp_card","stampCard":{"icon":"📚","title":"Truyện cũ","filled":0,"target":20,"readyToClaim":false}}'::jsonb,
        true
      )
      where child_id = '${CHILD_ID}'::uuid;
    `);
    const r08Stage = await dispatchOnRealPg({
      action: "update_config",
      payload: { rewardMode: "money", moneyMaxVnd: 100000, stampTarget: 30, stampTitle: "Xe đạp mới" },
      expectedRevision: 0,
      eventId: "e_r08_1",
      pin: VALID_PIN,
    });
    expect(r08Stage.ok).toBe(true);
    expect(r08Stage.deferredToNextWeek).toBe(true);
    expect(r08Stage.weekly10.rewardMode).toBe("stamp_card");
    expect(r08Stage.weekly10.stampCard.target).toBe(20);
    expect(r08Stage.weekly10.stampCard.title).toBe("Truyện cũ");
    expect(r08Stage.weekly10.pendingConfig).toMatchObject({
      rewardMode: "money",
      moneyMaxVnd: 100000,
      stampTarget: 30,
      stampTitle: "Xe đạp mới",
    });

    // Sửa pendingConfig trước khi có hiệu lực
    const r08Edit = await dispatchOnRealPg({
      action: "update_config",
      payload: { moneyMaxVnd: 80000 },
      expectedRevision: 1,
      eventId: "e_r08_edit",
      pin: VALID_PIN,
    });
    expect(r08Edit.weekly10.pendingConfig.moneyMaxVnd).toBe(80000);

    // Hủy pendingConfig trước khi có hiệu lực
    const r08Cancel = await dispatchOnRealPg({
      action: "update_config",
      payload: { clearPendingConfig: true },
      expectedRevision: 2,
      eventId: "e_r08_cancel",
      pin: VALID_PIN,
    });
    expect(r08Cancel.ok).toBe(true);
    expect(r08Cancel.weekly10.pendingConfig).toBeNull();

    // Đặt lại pendingConfig để kiểm chứng áp dụng khi rollover
    const r08SetAgain = await dispatchOnRealPg({
      action: "update_config",
      payload: { rewardMode: "money", moneyMaxVnd: 100000, stampTarget: 10, stampTitle: "Đi ăn kem" },
      expectedRevision: 3,
      eventId: "e_r08_again",
      pin: VALID_PIN,
    });
    expect(r08SetAgain.weekly10.revision).toBe(4);

    // 2. P1-01: Missed-Sunday rollover — Chủ Nhật tuần 2026-W49 còn 9/10 chưa chốt, sang tuần mới ensure_week chạy -> KHÔNG mất 9/10!
    runSqlSync(`
      update public.game_states
      set state = jsonb_set(
        state,
        '{weekly10}',
        (state -> 'weekly10') || '{"weekKey":"2026-W49","shares":9,"settled":false,"unsettledPreviousWeek":null}'::jsonb,
        true
      )
      where child_id = '${CHILD_ID}'::uuid;
    `);
    const rolledMissed = await dispatchOnRealPg({ action: "ensure_week", expectedRevision: 4, eventId: "e_missed_roll" });
    expect(rolledMissed.ok).toBe(true);
    expect(rolledMissed.weekly10.shares).toBe(10); // tuần mới 10/10
    expect(rolledMissed.weekly10.rewardMode).toBe("money"); // pendingConfig đã áp dụng
    expect(rolledMissed.weekly10.moneyMaxVnd).toBe(100000);
    expect(rolledMissed.weekly10.stampCard.target).toBe(10);
    expect(rolledMissed.weekly10.stampCard.title).toBe("Đi ăn kem");
    expect(rolledMissed.weekly10.pendingConfig).toBeNull();
    // Quyền chốt tuần trước 2026-W49 (9/10 theo chế độ stamp_card cũ) được bảo toàn nguyên vẹn!
    expect(rolledMissed.weekly10.unsettledPreviousWeek).toMatchObject({
      weekKey: "2026-W49",
      shares: 9,
      rewardMode: "stamp_card",
    });

    // Chốt bù tuần trước 2026-W49 -> cộng đúng +9 ô lên thẻ 10 ô (0 + 9 = 9/10), tuần hiện tại vẫn chưa chốt!
    const settlePrev = await dispatchOnRealPg({
      action: "settle_week",
      payload: { target: "previous" },
      expectedRevision: rolledMissed.weekly10.revision,
      eventId: "e_settle_prev",
      pin: VALID_PIN,
    });
    expect(settlePrev.ok).toBe(true);
    expect(settlePrev.settledPrevious).toBe(true);
    expect(settlePrev.weekly10.unsettledPreviousWeek).toBeNull();
    expect(settlePrev.weekly10.stampCard.filled).toBe(9);
    expect(settlePrev.weekly10.settled).toBe(false);
    expect(settlePrev.weekly10.settledWeekKeys).toContain("2026-W49");

    // 3. P1-01: App mở liên tục qua ranh giới tuần (2026-W48 chưa chốt, bố mẹ bấm record_violation) -> tự rollover bảo toàn W48 & trừ W50
    runSqlSync(`
      update public.game_states
      set state = jsonb_set(
        state,
        '{weekly10}',
        (state -> 'weekly10') || '{"weekKey":"2026-W48","shares":8,"settled":false,"lastEvent":null,"unsettledPreviousWeek":null}'::jsonb,
        true
      )
      where child_id = '${CHILD_ID}'::uuid;
    `);
    const midnightViol = await dispatchOnRealPg({
      action: "record_violation",
      payload: { ruleId: "w10_r1" },
      expectedRevision: settlePrev.weekly10.revision,
      eventId: "e_midnight_viol",
      pin: VALID_PIN,
    });
    expect(midnightViol.ok).toBe(true);
    expect(midnightViol.weekly10.shares).toBe(9); // tuần mới 10 - 1 = 9
    expect(midnightViol.weekly10.unsettledPreviousWeek).toMatchObject({ weekKey: "2026-W48", shares: 8 });

    // 4. P1-01 + P0-01 + P1-02: Chặn chốt sớm tuần tương lai + 2 tiến trình psql thật chốt tuần thứ 53 đồng thời!
    const past52 = JSON.stringify(Array.from({ length: 52 }, (_, i) => `2025-W${String(i + 1).padStart(2, "0")}`));
    runSqlSync(`
      update public.game_states
      set state = jsonb_set(
        state,
        '{weekly10}',
        (state -> 'weekly10') || jsonb_build_object(
          'weekKey', '2099-W50',
          'revision', 10,
          'shares', 8,
          'rewardMode', 'stamp_card',
          'settled', false,
          'unsettledPreviousWeek', null,
          'settledWeekKeys', '${past52}'::jsonb,
          'stampCard', '{"icon":"📚","title":"Truyện","filled":4,"target":20,"readyToClaim":false}'::jsonb
        ),
        true
      )
      where child_id = '${CHILD_ID}'::uuid;
    `);
    const earlySettle = await dispatchOnRealPg({ action: "settle_week", expectedRevision: 10, eventId: "e_early", pin: VALID_PIN });
    expect(earlySettle).toMatchObject({ ok: false, error: "SETTLE_BEFORE_SUNDAY_BLOCKED" });

    // Đặt về tuần đã kết thúc 2026-W49 để test 2 kết nối PG 18 đồng thời chốt tuần thứ 53
    runSqlSync(`
      update public.game_states
      set state = jsonb_set(state, '{weekly10,weekKey}', '"2026-W49"'::jsonb, true)
      where child_id = '${CHILD_ID}'::uuid;
    `);
    const [rA, rB] = await Promise.all([
      dispatchOnRealPg({ action: "settle_week", expectedRevision: 10, eventId: "e_conc_A", pin: VALID_PIN }),
      dispatchOnRealPg({ action: "settle_week", expectedRevision: 10, eventId: "e_conc_B", pin: VALID_PIN }),
    ]);

    const winners = [rA, rB].filter((x) => x.ok);
    const losers = [rA, rB].filter((x) => !x.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0].error).toBe("CONFLICT_STALE_REVISION");
    expect(losers[0].current_weekly10.revision).toBe(11);

    const finalW = JSON.parse(
      runSqlSync(`select (state -> 'weekly10')::text from public.game_states where child_id = '${CHILD_ID}'::uuid;`)
    );
    expect(finalW.revision).toBe(11);
    expect(finalW.settled).toBe(true);
    expect(finalW.stampCard.filled).toBe(12);
    expect(finalW.settledWeekKeys).toHaveLength(53);

    // Idempotency thật trên PG 18
    const winnerEventId = rA.ok ? "e_conc_A" : "e_conc_B";
    const dup = await dispatchOnRealPg({ action: "settle_week", expectedRevision: 11, eventId: winnerEventId, pin: VALID_PIN });
    expect(dup).toMatchObject({ ok: false, error: "DUPLICATE_EVENT" });
  });
});

describe("P0-01 — Cross-Child Pending RPC Guard & Persistence Adapter", () => {
  test("chuyển từ hồ sơ bé A sang bé B khi RPC bé A đang pending → phản hồi muộn bị hủy, KHÔNG ghi đè state bé B", async () => {
    const childA = "child-A";
    const childB = "child-B";
    let activeChildId = childA;
    let sessionGen = 1;

    let currentState = {
      charName: "Bé A",
      tasks: [{ id: "a1", title: "Việc của A", completed: false }],
      weekly10: { ...createDefaultWeekly10(new Date("2026-12-07T09:00:00+07:00")), revision: 1, shares: 10 },
    };

    // Tạo deferred RPC cho bé A đang pending trên mạng
    let resolveRpcA;
    const fakeSupabase = {
      rpc: () =>
        new Promise((resolve) => {
          resolveRpcA = resolve;
        }),
    };

    const reqChildId = activeChildId;
    const reqGen = sessionGen;
    const pendingRpc = dispatchWeekly10Action({
      supabase: fakeSupabase,
      isCloudChild: true,
      childId: reqChildId,
      action: "record_violation",
      payload: { ruleId: "w10_r1" },
      parentPin: "2468",
      prevState: currentState,
      eventId: "ev_a1",
    });

    // Trong lúc RPC của bé A đang bay, người dùng chuyển sang hồ sơ bé B!
    activeChildId = childB;
    sessionGen += 1;
    const stateB = {
      charName: "Bé B",
      tasks: [{ id: "b1", title: "Việc của B", completed: true }],
      weekly10: { ...createDefaultWeekly10(new Date("2026-12-07T09:00:00+07:00")), revision: 5, shares: 8 },
    };
    currentState = stateB;

    // RPC của bé A mới phản hồi muộn về
    resolveRpcA({
      data: {
        ok: true,
        weekly10: { ...createDefaultWeekly10(new Date("2026-12-07T09:00:00+07:00")), revision: 2, shares: 9 },
      },
      error: null,
    });
    const committedA = await pendingRpc;

    // Merge guard BẮT BUỘC giữ nguyên 100% state của bé B
    const merged = mergeCommittedWeekly10State(currentState, committedA.state.weekly10, {
      expectedChildId: reqChildId,
      currentChildId: activeChildId,
      expectedGen: reqGen,
      currentGen: sessionGen,
    });
    expect(merged).toBe(stateB);
    expect(merged.charName).toBe("Bé B");
    expect(merged.tasks[0].id).toBe("b1");
    expect(merged.weekly10.shares).toBe(8);
    expect(merged.weekly10.revision).toBe(5);
  });

  test("chỉ merge weekly10 (giữ nguyên tasks vừa thay đổi của cùng hồ sơ) và từ chối revision cũ hơn", () => {
    const base = {
      charName: "Bé A",
      tasks: [{ id: "t1", completed: true }],
      weekly10: { ...createDefaultWeekly10(new Date("2026-12-07T09:00:00+07:00")), revision: 4, shares: 9 },
    };

    // Revision cũ hơn (3 < 4) → bị từ chối
    const older = mergeCommittedWeekly10State(
      base,
      { ...base.weekly10, revision: 3, shares: 10 },
      { expectedChildId: "A", currentChildId: "A", expectedGen: 1, currentGen: 1 }
    );
    expect(older).toBe(base);
    expect(older.weekly10.revision).toBe(4);

    // Revision mới hơn (5 > 4) → chỉ merge weekly10, bảo toàn tasks mới nhất
    const newer = mergeCommittedWeekly10State(
      base,
      { ...base.weekly10, revision: 5, shares: 8 },
      { expectedChildId: "A", currentChildId: "A", expectedGen: 1, currentGen: 1 }
    );
    expect(newer.tasks).toBe(base.tasks);
    expect(newer.weekly10.revision).toBe(5);
    expect(newer.weekly10.shares).toBe(8);
  });

  test("từ chối fail-closed khi cloud child gọi parent action mà không có PIN", async () => {
    const prev = { weekly10: createDefaultWeekly10(new Date("2026-12-07T09:00:00+07:00")) };
    const fakeSupabase = { rpc: async () => ({ data: { ok: true }, error: null }) };
    const res = await dispatchWeekly10Action({
      supabase: fakeSupabase,
      isCloudChild: true,
      childId: CHILD_ID,
      action: "settle_week",
      parentPin: "",
      prevState: prev,
      eventId: "ev1",
    });
    expect(res.result).toMatchObject({ success: false, error: "UNAUTHORIZED_PARENT_PIN" });
  });
});
