import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDefaultWeekly10, vnDateKey } from "@/lib/game/weekly10";
import { dispatchWeekly10Action } from "@/lib/game/weekly10Persistence";

function findPostgresBinDir() {
  const candidates = [
    process.env.PG_BIN,
    "C:\\Program Files\\PostgreSQL\\18\\bin",
    "C:\\Program Files\\PostgreSQL\\17\\bin",
    "C:\\Program Files\\PostgreSQL\\16\\bin",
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
const PG_PORT = 55439;
const PARENT_UID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CHILD_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const VALID_PIN = "2468";

const describePg = PG_BIN ? describe : describe.skip;

describePg("P0-01 / P0-02 / P1-01 / P1-02 / P1-03 — Real PostgreSQL 18 Integration Tests", () => {
  let pgDataDir = "";
  let pgLogFile = "";
  const psqlBin = PG_BIN ? path.join(PG_BIN, process.platform === "win32" ? "psql.exe" : "psql") : "";
  const initdbBin = PG_BIN ? path.join(PG_BIN, process.platform === "win32" ? "initdb.exe" : "initdb") : "";
  const pgCtlBin = PG_BIN ? path.join(PG_BIN, process.platform === "win32" ? "pg_ctl.exe" : "pg_ctl") : "";

  const psqlBaseArgs = ["-h", "127.0.0.1", "-p", String(PG_PORT), "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-qAt"];
  const pgEnv = { ...process.env, PGCLIENTENCODING: "UTF8" };

  function runSqlSync(sql) {
    return execFileSync(psqlBin, psqlBaseArgs, { encoding: "utf8", input: sql, env: pgEnv }).trim();
  }

  function runSqlFileSync(filePath) {
    return execFileSync(psqlBin, [...psqlBaseArgs, "-f", filePath], { encoding: "utf8", env: pgEnv }).trim();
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

  async function dispatchOnRealPg({ action, payload = {}, expectedRevision = 0, eventId = "", pin = null }) {
    const payloadJson = JSON.stringify(payload).replace(/'/g, "''");
    const pinSql = pin === null ? "null" : `'${pin.replace(/'/g, "''")}'`;
    const sql = `select public.weekly10_dispatch('${CHILD_ID}'::uuid, '${action}', '${payloadJson}'::jsonb, ${expectedRevision}, '${eventId}', ${pinSql})::text;`;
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

    // Bootstrap Supabase-compatible auth schema + roles inside real PostgreSQL 18
    runSqlSync(`
      create schema if not exists auth;
      create schema if not exists extensions;
      do $$ begin
        if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
        if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
      end $$;
      create table auth.users (
        id uuid primary key,
        email text not null,
        raw_user_meta_data jsonb default '{}'::jsonb
      );
      create or replace function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claims', true)::jsonb ->> 'sub', '')::uuid;
      $$;
      grant usage on schema public, auth, extensions to anon, authenticated;
      grant select, insert, update, delete on all tables in schema public to authenticated;
      alter default privileges in schema public grant select, insert, update, delete on tables to authenticated;
    `);

    // Apply REAL project migrations in exact chronological order
    runSqlFileSync(path.resolve("supabase/migrations/20260702000001_init.sql"));
    runSqlFileSync(path.resolve("supabase/migrations/20260702000005_fix_plan_protect.sql"));
    runSqlFileSync(path.resolve("supabase/migrations/20260703000013_parent_pin_server.sql"));
    runSqlFileSync(path.resolve("supabase/migrations/20260716000002_pin_rate_limit.sql"));
    runSqlFileSync(path.resolve("supabase/migrations/20260716000004_fix_pgcrypto_search_path.sql"));
    runSqlFileSync(path.resolve("supabase/migrations/20261208000001_weekly10_atomic_guard.sql"));

    // Seed 1 family (parent + child + parent PIN hash + game_states row)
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
  }, 45000);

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

  test("P0-01: Real PostgreSQL chặn DELETE game_states, chặn UPDATE PIN columns trên profiles, và khóa INSERT/UPDATE weekly10 trực tiếp", async () => {
    // 1. DELETE game_states trực tiếp bằng role authenticated bị từ chối permission denied
    await expect(
      runAsAuthenticated(`delete from public.game_states where child_id = '${CHILD_ID}'::uuid;`)
    ).rejects.toThrow(/permission denied/i);

    // 2. UPDATE trực tiếp parent_pin_hash và pin_fail_count trên profiles bị từ chối permission denied
    await expect(
      runAsAuthenticated(`update public.profiles set parent_pin_hash = 'forged' where id = '${PARENT_UID}'::uuid;`)
    ).rejects.toThrow(/permission denied/i);
    await expect(
      runAsAuthenticated(`update public.profiles set pin_fail_count = 0 where id = '${PARENT_UID}'::uuid;`)
    ).rejects.toThrow(/permission denied/i);

    // 3. State cũ chưa có weekly10: client cố UPDATE nhét stampCard.filled=20 → Trigger ép về default (filled=0)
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

    // 4. Child thứ 2 cố INSERT row mới kèm weekly10 giả (filled=20) → Trigger ép về default (filled=0)
    const child2 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    runSqlSync(`insert into public.children (id, parent_id, name, char_class) values ('${child2}'::uuid, '${PARENT_UID}'::uuid, 'Nhím', 'Mage');`);
    await runAsAuthenticated(`
      insert into public.game_states (child_id, state)
      values ('${child2}'::uuid, '{"weekly10":{"shares":10,"stampCard":{"filled":20,"target":20,"readyToClaim":true}}}'::jsonb);
    `);
    const c2W10 = JSON.parse(
      runSqlSync(`select (state -> 'weekly10')::text from public.game_states where child_id = '${child2}'::uuid;`)
    );
    expect(c2W10.stampCard.filled).toBe(0);
    expect(c2W10.stampCard.readyToClaim).toBe(false);
  });

  test("P0-02: Server sở hữu 100% revision — Con gửi repair & record_independent_day, Bố mẹ duyệt nối tiếp không lệch revision", async () => {
    // 1. Con gọi parent-only action không có PIN hoặc PIN sai → UNAUTHORIZED_PARENT_PIN
    const noPin = await dispatchOnRealPg({ action: "record_violation", payload: { ruleId: "w10_r1" }, expectedRevision: 0, eventId: "e_nopin" });
    expect(noPin).toMatchObject({ ok: false, error: "UNAUTHORIZED_PARENT_PIN" });
    const badPin = await dispatchOnRealPg({ action: "record_violation", payload: { ruleId: "w10_r1" }, expectedRevision: 0, eventId: "e_badpin", pin: "0000" });
    expect(badPin).toMatchObject({ ok: false, error: "UNAUTHORIZED_PARENT_PIN" });

    // 2. Bố mẹ ghi nhận vi phạm với PIN đúng → revision 0 -> 1, shares 10 -> 9
    const viol = await dispatchOnRealPg({ action: "record_violation", payload: { ruleId: "w10_r1" }, expectedRevision: 0, eventId: "e_v1", pin: VALID_PIN });
    expect(viol.ok).toBe(true);
    expect(viol.weekly10.revision).toBe(1);
    expect(viol.weekly10.shares).toBe(9);
    const slipId = viol.slip.id;

    // 3. Con thử tự sửa shares=10 bằng direct UPDATE → Trigger khóa giữ nguyên shares=9
    await runAsAuthenticated(`
      update public.game_states
      set state = jsonb_set(state, '{weekly10,shares}', '10'::jsonb, true)
      where child_id = '${CHILD_ID}'::uuid;
    `);
    const lockedShares = Number(
      runSqlSync(`select (state -> 'weekly10' ->> 'shares')::int from public.game_states where child_id = '${CHILD_ID}'::uuid;`)
    );
    expect(lockedShares).toBe(9);

    // 4. Lùi dateKey của slip về hôm qua (mô phỏng sang ngày hôm sau) để test flow Kid request_repair -> Parent approve_repair
    const yesterday = vnDateKey(new Date(Date.now() - 24 * 60 * 60 * 1000));
    runSqlSync(`
      update public.game_states
      set state = jsonb_set(state, '{weekly10,openSlips,0,dateKey}', '"${yesterday}"'::jsonb, true)
      where child_id = '${CHILD_ID}'::uuid;
    `);

    // Con gửi request_repair (không cần PIN) → SERVER tăng revision 1 -> 2
    const reqRep = await dispatchOnRealPg({ action: "request_repair", payload: { slipId }, expectedRevision: 1, eventId: "e_req1" });
    expect(reqRep.ok).toBe(true);
    expect(reqRep.weekly10.revision).toBe(2);
    expect(reqRep.weekly10.pendingRepair.slipId).toBe(slipId);

    // Bố mẹ duyệt ngay với expectedRevision=2 → KHÔNG BAO GIỜ lệch revision!
    const appRep = await dispatchOnRealPg({ action: "approve_repair", expectedRevision: 2, eventId: "e_app1", pin: VALID_PIN });
    expect(appRep.ok).toBe(true);
    expect(appRep.weekly10.revision).toBe(3);
    expect(appRep.weekly10.shares).toBe(10);

    // 5. P1-02: record_independent_day xác minh trực tiếp trên DB tasks
    const emptyGrowth = await dispatchOnRealPg({ action: "record_independent_day", expectedRevision: 3, eventId: "e_ind_empty" });
    expect(emptyGrowth).toMatchObject({ ok: false, error: "TASKS_NOT_ALL_DONE" });

    // Con hoàn thành 100% việc hôm nay trong DB tasks → server tăng independentDays 0 -> 1, revision 3 -> 4
    await runAsAuthenticated(`
      update public.game_states
      set state = jsonb_set(state, '{tasks}', '[{"id":"tk1","enabled":true,"completed":true,"schedule":{"type":"daily"}}]'::jsonb, true)
      where child_id = '${CHILD_ID}'::uuid;
    `);
    const okGrowth = await dispatchOnRealPg({ action: "record_independent_day", expectedRevision: 3, eventId: "e_ind_ok" });
    expect(okGrowth.ok).toBe(true);
    expect(okGrowth.weekly10.independentDays).toBe(1);
    expect(okGrowth.weekly10.revision).toBe(4);
  });

  test("P0-01 + P1-01 + P1-02: Hai kết nối PostgreSQL 18 thật chốt tuần đồng thời (FOR UPDATE + CAS), cutoff Chủ Nhật, khóa thẻ 19/20, defer R08 và chốt tuần thứ 53", async () => {
    // 1. P1-01: Chốt sớm cho tuần tương lai (không phải Chủ Nhật) → SETTLE_BEFORE_SUNDAY_BLOCKED
    runSqlSync(`
      update public.game_states
      set state = jsonb_set(state, '{weekly10,weekKey}', '"2099-W50"'::jsonb, true)
      where child_id = '${CHILD_ID}'::uuid;
    `);
    const earlySettle = await dispatchOnRealPg({ action: "settle_week", expectedRevision: 4, eventId: "e_early", pin: VALID_PIN });
    expect(earlySettle).toMatchObject({ ok: false, error: "SETTLE_BEFORE_SUNDAY_BLOCKED" });

    // 2. P1-01 / R08: Đổi ngân sách khi revision > 0 → tự động hẹn áp dụng từ tuần sau (pendingConfig)
    const deferCfg = await dispatchOnRealPg({
      action: "update_config",
      payload: { rewardMode: "money", moneyMaxVnd: 100000 },
      expectedRevision: 4,
      eventId: "e_defer",
      pin: VALID_PIN,
    });
    expect(deferCfg.ok).toBe(true);
    expect(deferCfg.deferredToNextWeek).toBe(true);
    expect(deferCfg.weekly10.rewardMode).toBe("stamp_card");
    expect(deferCfg.weekly10.pendingConfig).toMatchObject({ rewardMode: "money", moneyMaxVnd: 100000 });
    expect(deferCfg.weekly10.revision).toBe(5);

    // 3. P1-01: Khóa cam kết Thẻ Tích Ô 19/20 (cấm tăng lên 30 hoặc đổi tên)
    runSqlSync(`
      update public.game_states
      set state = jsonb_set(state, '{weekly10,stampCard}', '{"icon":"📚","title":"Truyện","filled":19,"target":20,"readyToClaim":false}'::jsonb, true)
      where child_id = '${CHILD_ID}'::uuid;
    `);
    const lockTarget = await dispatchOnRealPg({
      action: "update_config",
      payload: { stampTarget: 30 },
      expectedRevision: 5,
      eventId: "e_lock1",
      pin: VALID_PIN,
    });
    expect(lockTarget).toMatchObject({ ok: false, error: "STAMP_CARD_LOCKED_IN_PROGRESS" });

    // 4. P0-01 + P1-02: Chuẩn bị tuần đã kết thúc (2026-W49) đã có 52 tuần lịch sử + filled=4/20, shares=8, revision=10
    const past52 = JSON.stringify(Array.from({ length: 52 }, (_, i) => `2025-W${String(i + 1).padStart(2, "0")}`));
    runSqlSync(`
      update public.game_states
      set state = jsonb_set(
        state,
        '{weekly10}',
        (state -> 'weekly10') || jsonb_build_object(
          'weekKey', '2026-W49',
          'revision', 10,
          'shares', 8,
          'settled', false,
          'settledWeekKeys', '${past52}'::jsonb,
          'stampCard', '{"icon":"📚","title":"Truyện","filled":4,"target":20,"readyToClaim":false}'::jsonb
        ),
        true
      )
      where child_id = '${CHILD_ID}'::uuid;
    `);

    // Bắn ĐỒNG THỜI 2 tiến trình psql thật trên cùng revision=10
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

    // Xác minh DB thật: chỉ cộng ĐÚNG 1 lần (4 + 8 = 12), và tuần thứ 53 được lưu sạch!
    const finalW = JSON.parse(
      runSqlSync(`select (state -> 'weekly10')::text from public.game_states where child_id = '${CHILD_ID}'::uuid;`)
    );
    expect(finalW.revision).toBe(11);
    expect(finalW.settled).toBe(true);
    expect(finalW.stampCard.filled).toBe(12);
    expect(finalW.settledWeekKeys).toHaveLength(53);

    // 5. Idempotency thật trên PG 18: phát lại đúng eventId của người thắng bị chặn DUPLICATE_EVENT
    const winnerEventId = rA.ok ? "e_conc_A" : "e_conc_B";
    const dup = await dispatchOnRealPg({ action: "settle_week", expectedRevision: 11, eventId: winnerEventId, pin: VALID_PIN });
    expect(dup).toMatchObject({ ok: false, error: "DUPLICATE_EVENT" });

    // 6. R08 Rollover thật trên PG 18: ensure_week chuyển từ 2026-W49 sang tuần hiện tại áp dụng pendingConfig (money 100k)
    const rolled = await dispatchOnRealPg({ action: "ensure_week", expectedRevision: 11, eventId: "e_roll_1" });
    expect(rolled.ok).toBe(true);
    expect(rolled.weekly10.rewardMode).toBe("money");
    expect(rolled.weekly10.moneyMaxVnd).toBe(100000);
    expect(rolled.weekly10.pendingConfig).toBeNull();
    expect(rolled.weekly10.shares).toBe(10);
    expect(rolled.weekly10.settled).toBe(false);
    expect(rolled.weekly10.settledWeekKeys).toHaveLength(53);
  });
});

describe("dispatchWeekly10Action client adapter (unit contract)", () => {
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
