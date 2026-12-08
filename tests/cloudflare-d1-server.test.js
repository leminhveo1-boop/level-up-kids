/**
 * Mandatory Real SQLite (D1-compatible) Integration Tests cho toàn bộ tầng Backend Cloudflare.
 * Chạy trực tiếp file schema `migrations/0001_init.sql` trên `node:sqlite` (DatabaseSync) thật,
 * kiểm chứng 100%: Auth + Cookie Session + PIN Rate Limit + Paid-Only Children + SePay/Code/Referral +
 * Admin Ops + Weekly 10 CAS Concurrency + Stale Autosave 409 Escrow Protection + 21-Day Sequential Journey.
 */

import { describe, test, expect, beforeEach } from "vitest";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

import {
  signUpUser,
  signInUser,
  signOutToken,
  getSessionFromToken,
  verifyParentPinServer,
  setParentPinServer,
  resetParentPinServer,
  requestPasswordReset,
  confirmPasswordReset,
} from "@/lib/server/auth";
import { sha256Hex } from "@/lib/server/crypto";
import {
  activateFromPaymentServer,
  redeemActivationCodeServer,
  applyReferralCodeServer,
  expirePremiumServer,
  createChildServer,
  deleteChildWithPinServer,
  deliverSiblingGiftServer,
} from "@/lib/server/billing";
import {
  adminStatsServer,
  adminSearchFamiliesServer,
  adminGrantPremiumServer,
  adminSetPremiumUntilServer,
  adminRevokePremiumServer,
  adminListPaymentsServer,
  adminCreateCodesServer,
} from "@/lib/server/admin";
import { handleGameStateGet, handleGameStatePut, handleWeekly10Dispatch } from "@/lib/server/weekly10Server";
import { runDailyResetWithBoundedRetry } from "@/lib/game/weekly10Persistence";
import { createInitialState } from "@/lib/game/constants";
import { startJourney } from "@/lib/game/journeys";
import { resetDailyTasks as resetDailyTasksPure } from "@/lib/game/economy";
import { vnDateKey } from "@/lib/game/weekly10";
import { vnDateParts } from "@/lib/game/routine";

/** Adapter D1 tối giản chạy trên `node:sqlite` (DatabaseSync) thật với PRAGMA foreign_keys = ON */
function createTestD1() {
  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys = ON;");
  const schemaSql = fs.readFileSync(path.resolve("migrations/0001_init.sql"), "utf8");
  raw.exec(schemaSql);

  const makeStmt = (sql, params = []) => ({
    sql,
    params,
    bind(...nextParams) {
      return makeStmt(sql, nextParams);
    },
    async first() {
      const row = raw.prepare(sql).get(...params);
      return row ?? null;
    },
    async all() {
      const results = raw.prepare(sql).all(...params);
      return { results, success: true };
    },
    async run() {
      const info = raw.prepare(sql).run(...params);
      return {
        success: true,
        meta: {
          changes: Number(info.changes || 0),
          last_row_id: Number(info.lastInsertRowid || 0),
        },
      };
    },
  });

  return {
    raw,
    prepare(sql) {
      return makeStmt(sql, []);
    },
    async batch(stmts) {
      raw.exec("BEGIN");
      try {
        const out = [];
        for (const s of stmts) {
          if (/^\s*SELECT\b/i.test(s.sql)) {
            out.push(await s.all());
          } else {
            out.push(await s.run());
          }
        }
        raw.exec("COMMIT");
        return out;
      } catch (err) {
        raw.exec("ROLLBACK");
        throw err;
      }
    },
  };
}

describe("Cloudflare D1 Backend — Full Real SQLite Integration Suite", () => {
  let db;

  beforeEach(() => {
    db = createTestD1();
  });

  test("Auth + HTTP-only Session + Password Reset 6 số + Parent PIN Rate Limit (5 sai -> khóa 5 phút)", async () => {
    const now = new Date("2026-12-08T03:00:00Z");

    // 1. SignUp tạo users + profiles (có LUK payment_code & REF referral_code) + session
    const up = await signUpUser(db, { email: "BoMe@Test.vn", password: "secret123", displayName: "Gia đình An" }, now);
    expect(up.ok).toBe(true);
    expect(up.profile.email).toBe("bome@test.vn");
    expect(up.profile.payment_code).toMatch(/^LUK[A-Z0-9]{8}$/);
    expect(up.profile.referral_code).toMatch(/^REF[A-Z0-9]{6}$/);
    expect(up.profile.parent_pin_hash).toBeUndefined();
    expect(up.profile.is_admin).toBe(false);

    // Trùng email (case-insensitive) -> chặn
    const dup = await signUpUser(db, { email: "bome@test.vn", password: "otherpassword" }, now);
    expect(dup).toMatchObject({ ok: false, error: "EMAIL_ALREADY_EXISTS" });

    // 2. Session xác thực & signOut
    const sess = await getSessionFromToken(db, up.token, now);
    expect(sess.user.id).toBe(up.user.id);
    expect(sess.profile.parent_pin_hash).toBeUndefined();

    await signOutToken(db, up.token);
    expect(await getSessionFromToken(db, up.token, now)).toBeNull();

    // 3. SignIn đúng & sai
    expect(await signInUser(db, { email: "bome@test.vn", password: "wrong" }, now)).toMatchObject({
      ok: false,
      error: "INVALID_CREDENTIALS",
    });
    const si = await signInUser(db, { email: "bome@test.vn", password: "secret123" }, now);
    expect(si.ok).toBe(true);

    // 4. Parent PIN: onboarding lần đầu set PIN không cần oldPin -> đổi lại cần oldPin
    expect(await setParentPinServer(db, up.user.id, "2580", null, now)).toBe(true);
    expect(await setParentPinServer(db, up.user.id, "9999", null, now)).toBe(false); // đã có PIN -> thiếu oldPin bị chặn
    expect(await verifyParentPinServer(db, up.user.id, "2580", now)).toBe(true);

    // Rate-limit: 5 lần sai liên tiếp -> khóa 5 phút (lần 6 nhập đúng vẫn bị chặn!)
    for (let i = 0; i < 5; i++) {
      expect(await verifyParentPinServer(db, up.user.id, "0000", now)).toBe(false);
    }
    expect(await verifyParentPinServer(db, up.user.id, "2580", now)).toBe(false);

    // Sau 6 phút -> hết khóa, nhập đúng mở lại
    const afterLock = new Date(now.getTime() + 6 * 60 * 1000);
    expect(await verifyParentPinServer(db, up.user.id, "2580", afterLock)).toBe(true);

    // Reset PIN bằng account password
    expect(await resetParentPinServer(db, up.user.id, "wrongpass", "4321", afterLock)).toBe(false);
    expect(await resetParentPinServer(db, up.user.id, "secret123", "4321", afterLock)).toBe(true);
    expect(await verifyParentPinServer(db, up.user.id, "4321", afterLock)).toBe(true);

    // 5. User di cư (`must_reset_password = 1`) -> chặn login, đặt lại qua mã 6 số
    await db.prepare("UPDATE users SET must_reset_password = 1 WHERE id = ?").bind(up.user.id).run();
    expect(await signInUser(db, { email: "bome@test.vn", password: "secret123" }, afterLock)).toMatchObject({
      ok: false,
      error: "MUST_RESET_PASSWORD",
    });

    await requestPasswordReset(db, "bome@test.vn", {}, afterLock);
    // Chèn mã deterministic để test confirmPasswordReset
    const knownHash = await sha256Hex("654321");
    await db
      .prepare("INSERT INTO password_reset_tokens (user_id, code_hash, expires_at, created_at) VALUES (?, ?, ?, ?)")
      .bind(up.user.id, knownHash, new Date(afterLock.getTime() + 10 * 60 * 1000).toISOString(), afterLock.toISOString())
      .run();

    const resetDone = await confirmPasswordReset(
      db,
      { email: "bome@test.vn", code: "654321", newPassword: "newpassword99" },
      afterLock
    );
    expect(resetDone.ok).toBe(true);
    // Session cũ trước reset đã bị thu hồi
    expect(await getSessionFromToken(db, si.token, afterLock)).toBeNull();
    // Mật khẩu mới đăng nhập OK
    expect((await signInUser(db, { email: "bome@test.vn", password: "newpassword99" }, afterLock)).ok).toBe(true);
  });

  test("Paid-only Children + Delete Child With PIN + SePay + Activation Code + Referral +180d + Admin Ops + Expire Cron", async () => {
    const now = new Date("2026-12-08T03:00:00Z");
    const adminUp = await signUpUser(db, { email: "admin@luk.vn", password: "password1" }, now);
    const refUp = await signUpUser(db, { email: "referrer@luk.vn", password: "password1" }, now);
    const famUp = await signUpUser(db, { email: "family@luk.vn", password: "password1" }, now);

    // Cấp quyền admin trong DB
    await db.prepare("UPDATE profiles SET is_admin = 1 WHERE id = ?").bind(adminUp.user.id).run();
    const adminProfile = { ...adminUp.profile, is_admin: true };

    // Non-admin gọi Admin Ops -> FORBIDDEN
    await expect(adminStatsServer(db, famUp.profile, now)).rejects.toThrow("FORBIDDEN");

    // Paid-only: Free account tạo trẻ -> PREMIUM_REQUIRED
    expect(await createChildServer(db, famUp.user.id, { name: "Bống", charClass: "Warrior" }, now)).toMatchObject({
      ok: false,
      error: "PREMIUM_REQUIRED",
    });

    // Áp dụng mã giới thiệu từ refUp -> famUp
    expect(await applyReferralCodeServer(db, famUp.user.id, famUp.profile.referral_code, now)).toMatchObject({
      success: false,
      error: "SELF_REFERRAL",
    });
    expect(await applyReferralCodeServer(db, famUp.user.id, refUp.profile.referral_code, now)).toMatchObject({
      success: true,
    });

    // SePay kích hoạt Premium cho famUp (199k -> 365 ngày + thưởng referral +180 ngày cho CẢ HAI!)
    const payRes = await activateFromPaymentServer(
      db,
      {
        paymentCode: famUp.profile.payment_code,
        amount: 199000,
        txId: "SEPAY_TX_001",
        content: `TT ${famUp.profile.payment_code}`,
        raw: { id: "SEPAY_TX_001" },
      },
      now
    );
    expect(payRes).toMatchObject({ success: true, status: "activated", periods: 1 });

    // Replay cùng txId -> duplicate (0 cộng dồn)
    const payDup = await activateFromPaymentServer(
      db,
      { paymentCode: famUp.profile.payment_code, amount: 199000, txId: "SEPAY_TX_001", content: famUp.profile.payment_code, raw: {} },
      now
    );
    expect(payDup).toMatchObject({ success: true, status: "duplicate" });

    // Kiểm tra thưởng referral +180 ngày cho cả 2 gia đình
    const famAfter = await db.prepare("SELECT plan, premium_until FROM profiles WHERE id = ?").bind(famUp.user.id).first();
    const refAfter = await db.prepare("SELECT plan, premium_until FROM profiles WHERE id = ?").bind(refUp.user.id).first();
    expect(famAfter.plan).toBe("premium");
    expect(refAfter.plan).toBe("premium");
    const famDays = Math.round((new Date(famAfter.premium_until).getTime() - now.getTime()) / 86400000);
    const refDays = Math.round((new Date(refAfter.premium_until).getTime() - now.getTime()) / 86400000);
    expect(famDays).toBe(365 + 180);
    expect(refDays).toBe(180);

    // Admin tạo mã kích hoạt -> 1 user đổi mã thành công, user thứ 2 bị CODE_ALREADY_USED
    const codes = await adminCreateCodesServer(db, adminProfile, { count: 2, days: 90, note: "test batch" }, now);
    expect(codes).toHaveLength(2);
    expect(await redeemActivationCodeServer(db, refUp.user.id, codes[0], now)).toMatchObject({ success: true, duration_days: 90 });
    expect(await redeemActivationCodeServer(db, famUp.user.id, codes[0], now)).toMatchObject({
      success: false,
      error: "CODE_ALREADY_USED",
    });

    // Admin stats, search, grant, set_until, revoke
    const stats = await adminStatsServer(db, adminProfile, now);
    expect(stats.active_premium).toBe(2);
    expect(stats.revenue_30d).toBe(199000);
    const found = await adminSearchFamiliesServer(db, adminProfile, "family@luk.vn");
    expect(found).toHaveLength(1);
    await adminGrantPremiumServer(db, adminProfile, { profileId: adminUp.user.id, days: 30, reason: "test grant", amount: 50000 }, now);
    await adminSetPremiumUntilServer(db, adminProfile, { profileId: adminUp.user.id, until: new Date(now.getTime() - 1000).toISOString(), reason: "expire test" }, now);
    await adminRevokePremiumServer(db, adminProfile, { profileId: refUp.user.id, reason: "refund" }, now);
    expect(await adminListPaymentsServer(db, adminProfile, { status: "manual" })).toHaveLength(1);

    // Cron expire_premium hạ tài khoản quá hạn
    await db
      .prepare("UPDATE profiles SET plan = 'premium', premium_until = ? WHERE id = ?")
      .bind(new Date(now.getTime() - 10_000).toISOString(), adminUp.user.id)
      .run();
    expect(await expirePremiumServer(db, now)).toBe(1);

    // Premium tạo tối đa 6 bé, bé thứ 7 bị chặn MAX_CHILDREN_REACHED
    await setParentPinServer(db, famUp.user.id, "1357", null, now);
    const createdIds = [];
    for (let i = 1; i <= 6; i++) {
      const c = await createChildServer(db, famUp.user.id, { name: `Bé ${i}`, charClass: "Warrior" }, now);
      expect(c.ok).toBe(true);
      createdIds.push(c.child.id);
    }
    expect(await createChildServer(db, famUp.user.id, { name: "Bé 7", charClass: "Mage" }, now)).toMatchObject({
      ok: false,
      error: "MAX_CHILDREN_REACHED",
    });

    // Giao quà anh chị em server-side
    const giftRes = await deliverSiblingGiftServer(
      db,
      { userId: famUp.user.id, toChildId: createdIds[1], giftId: "gift_star", fromName: "Bé 1" },
      now
    );
    expect(giftRes.ok).toBe(true);

    // Xóa bé bắt buộc PIN đúng
    expect(await deleteChildWithPinServer(db, famUp.user.id, createdIds[0], null, now)).toMatchObject({
      ok: false,
      error: "UNAUTHORIZED_PARENT_PIN",
    });
    expect(await deleteChildWithPinServer(db, famUp.user.id, createdIds[0], "0000", now)).toMatchObject({
      ok: false,
      error: "UNAUTHORIZED_PARENT_PIN",
    });
    expect(await deleteChildWithPinServer(db, famUp.user.id, createdIds[0], "1357", now)).toMatchObject({ ok: true });
  });

  test("Weekly 10 CAS Concurrency + Stale Autosave 409 Escrow Protection + Bounded Retry + Full 21-Day Sequential Journey", async () => {
    const now = new Date();
    const today = vnDateKey(now);
    const yesterday = vnDateKey(new Date(now.getTime() - 24 * 60 * 60 * 1000));
    const todayWeekday = vnDateParts(now).weekday;

    const up = await signUpUser(db, { email: "parent@w10.vn", password: "password1" }, now);
    await db
      .prepare("UPDATE profiles SET plan = 'premium', premium_until = ? WHERE id = ?")
      .bind(new Date(now.getTime() + 365 * 86400000).toISOString(), up.user.id)
      .run();
    await setParentPinServer(db, up.user.id, "2468", null, now);
    const { child } = await createChildServer(db, up.user.id, { name: "Cún", charClass: "Warrior" }, now);

    // 1. Onboarding `sync_parent_tasks` tạo row atomically (tasksRevision 0 -> 1)
    const baseReal = createInitialState({ name: "Cún", charClass: "Warrior" });
    const started = startJourney(
      {
        ...baseReal,
        tasks: [
          { id: "tk_keep", title: "Dọn bàn", enabled: true, completed: false, habitStreak: 3, coinReward: 5, schedule: { type: "daily" } },
          { id: "tk_grad", title: "Đánh răng", enabled: true, completed: false, habitStreak: 29, coinReward: 0, schedule: { type: "daily" } },
          { id: "tt_old", title: "Toán hôm qua", source: "timetable", enabled: true, completed: false, schedule: { type: "daily" } },
        ],
      },
      "reading_79",
      1700000000000
    );

    const syncInit = await handleWeekly10Dispatch(db, {
      userId: up.user.id,
      childId: child.id,
      action: "sync_parent_tasks",
      payload: {
        initialState: {
          ...baseReal,
          lastResetDate: yesterday,
          points: 100,
          heroCoins: 10,
          trustScore: 60,
          treeGrowth: 4,
          allowance: { periodKey: "", earnedCoins: 0 },
          rewards: [{ id: "rw1", title: "Kem", cost: 30, parentApproved: true }],
        },
        parentConfig: { smartAutoApprove: false, allowanceBudgetVnd: 50000, allowancePeriod: "week" },
        timetable: {
          enabled: true,
          subjects: { s1: { id: "s1", name: "Toán", hasHomework: true, needsPrep: false } },
          week: { [todayWeekday]: ["s1"] },
        },
        journey: started.state.journey,
        rewards: [{ id: "rw1", title: "Kem", cost: 30, parentApproved: true }],
        tasks: started.state.tasks,
      },
      expectedRevision: 0,
      eventId: "e_init_1",
      parentPin: "2468",
      now,
    });
    expect(syncInit.ok).toBe(true);
    expect(syncInit.tasksRevision).toBe(1);

    // 2. Kid autosave hoàn thành các task + cố tình bịa habitStreak=29 & nhét task giả -> bị sanitize + giữ habitStreak=3!
    const preResetState = (await handleGameStateGet(db, { userId: up.user.id, childId: child.id })).state;
    const putKid = await handleGameStatePut(db, {
      userId: up.user.id,
      childId: child.id,
      incomingState: {
        ...preResetState,
        tasksRevision: 1,
        tasks: [
          ...preResetState.tasks.map((t) => {
            if (t.id === "tk_keep") return { ...t, completed: true, approval: "pending", pendingPoints: 35, habitStreak: 29 };
            if (t.id === "tk_grad") return { ...t, completed: true };
            if (t.journeyId === "reading_79") return { ...t, completed: true };
            return t;
          }),
          { id: "hacked_task", title: "Hack", completed: true },
        ],
        weekly10: { ...preResetState.weekly10, shares: 10, stampCard: { filled: 20, target: 20, readyToClaim: true } },
      },
      now,
    });
    expect(putKid.ok).toBe(true);
    expect(putKid.state.tasks.find((t) => t.id === "hacked_task")).toBeUndefined();
    expect(putKid.state.tasks.find((t) => t.id === "tk_keep").habitStreak).toBe(3);
    expect(putKid.state.weekly10.stampCard.filled).toBe(0);

    // 3. `runDailyResetWithBoundedRetry` với stale revision (0 < 1) -> 2 attempts (CAS conflict -> retry thành công!)
    const rpcAdapter = {
      rpc: async (_fn, params) => {
        const data = await handleWeekly10Dispatch(db, {
          userId: up.user.id,
          childId: params.p_child_id,
          action: params.p_action,
          payload: params.p_payload,
          expectedRevision: params.p_expected_revision,
          eventId: params.p_event_id,
          parentPin: params.p_parent_pin,
          now,
        });
        return { data, error: null };
      },
    };
    const bounded = await runDailyResetWithBoundedRetry({
      supabase: rpcAdapter,
      isCloudChild: true,
      childId: child.id,
      initialState: { ...putKid.state, tasksRevision: 0 }, // cố tình cũ hơn rev=1
      todayStr: today,
      computeResetState: (st) => ({ ...resetDailyTasksPure(st, () => 0.5, yesterday, now), tasks: [] }),
      maxRetries: 2,
    });
    expect(bounded.result.success).toBe(true);
    expect(bounded.attempts).toBe(2);
    expect(bounded.result.releasedPoints).toBe(35);
    expect(bounded.result.releasedCoins).toBe(5);
    expect(bounded.result.pendingApprovedCount).toBe(1);

    const afterDaily = (await handleGameStateGet(db, { userId: up.user.id, childId: child.id })).state;
    expect(afterDaily.points).toBe(135);
    expect(afterDaily.heroCoins).toBe(15);
    expect(afterDaily.allowance.earnedCoins).toBe(5);
    expect(afterDaily.trustScore).toBe(61);
    expect(afterDaily.treeGrowth).toBe(5);
    expect(afterDaily.rewards[0].parentApproved).toBe(false);
    expect(afterDaily.tasks.some((t) => t.id === "tk_grad")).toBe(false); // Tốt nghiệp đúng 30 ngày!
    expect(afterDaily.tasks.some((t) => t.id === `tt_homework_${today}`)).toBe(true);
    expect(afterDaily.journey).toMatchObject({ id: "reading_79", stage: 0, dayInStage: 1, totalDays: 1, successDays: 1 });

    // 4. Stale Autosave đến muộn SAU Escrow Commit -> 409 STALE_AUTOSAVE & bảo toàn 100% escrow rewards!
    const stale1 = await handleGameStatePut(db, {
      userId: up.user.id,
      childId: child.id,
      incomingState: {
        lastResetDate: yesterday,
        tasksRevision: 1,
        points: 100,
        heroCoins: 10,
        allowance: { periodKey: "", earnedCoins: 0 },
        trustScore: 60,
        treeGrowth: 4,
        rewards: [{ id: "rw1", parentApproved: true }],
        tasks: [{ id: "tk_keep", completed: true }],
      },
      now,
    });
    expect(stale1).toMatchObject({ ok: false, status: 409, error: "STALE_AUTOSAVE" });
    expect(stale1.currentState.points).toBe(135);

    const stale2 = await handleGameStatePut(db, {
      userId: up.user.id,
      childId: child.id,
      incomingState: { lastResetDate: today, tasksRevision: 1, points: 100, heroCoins: 10 },
      now,
    });
    expect(stale2).toMatchObject({ ok: false, status: 409, error: "STALE_AUTOSAVE" });

    const verifiedAfterStale = (await handleGameStateGet(db, { userId: up.user.id, childId: child.id })).state;
    expect(verifiedAfterStale.points).toBe(135);
    expect(verifiedAfterStale.heroCoins).toBe(15);
    expect(verifiedAfterStale.allowance.earnedCoins).toBe(5);
    expect(verifiedAfterStale.trustScore).toBe(61);
    expect(verifiedAfterStale.treeGrowth).toBe(5);
    expect(verifiedAfterStale.rewards[0].parentApproved).toBe(false);

    // 5. Vòng lặp TUẦN TỰ ĐỦ 21 NGÀY Daily Reset trên D1 thật + chống payload forged ngày 7!
    let curRev = 2;
    const journeySeed = started.state.journey.seed;
    let stage2Ids = [];

    for (let day = 2; day <= 21; day++) {
      const curState = (await handleGameStateGet(db, { userId: up.user.id, childId: child.id })).state;
      const markDone = await handleGameStatePut(db, {
        userId: up.user.id,
        childId: child.id,
        incomingState: {
          ...curState,
          lastResetDate: today,
          tasksRevision: curRev,
          tasks: curState.tasks.map((t) => (t.journeyId === "reading_79" ? { ...t, completed: true } : t)),
        },
        now,
      });
      expect(markDone.ok).toBe(true);

      // Tua lastResetDate về hôm qua mô phỏng bước sang ngày lịch mới
      const rolledBack = { ...markDone.state, lastResetDate: yesterday };
      await db
        .prepare("UPDATE game_states SET state = ?, last_reset_date = ? WHERE child_id = ?")
        .bind(JSON.stringify(rolledBack), yesterday, child.id)
        .run();

      // Ngày 7: cố tình gửi forged payload đúng ID/seed nhưng points=999999 -> bị bỏ qua 100%!
      const resetPayload =
        day === 7
          ? {
              tasks: [
                {
                  id: `j_reading_79_s1_0_${journeySeed}`,
                  title: "HACK 999K",
                  points: 999999,
                  verifyType: "trust",
                  journeyId: "reading_79",
                  journeyStage: 1,
                },
              ],
            }
          : { tasks: [] };

      const dayRes = await handleWeekly10Dispatch(db, {
        userId: up.user.id,
        childId: child.id,
        action: "apply_daily_reset",
        payload: resetPayload,
        expectedRevision: curRev,
        eventId: `e_seq_day_${day}`,
        parentPin: null,
        now,
      });
      expect(dayRes.ok).toBe(true);
      curRev += 1;

      if (day === 7) {
        expect(dayRes.journey).toMatchObject({ id: "reading_79", stage: 1, dayInStage: 0, totalDays: 7, successDays: 7 });
        const s1 = dayRes.tasks.filter((t) => t.journeyId === "reading_79");
        expect(s1).toHaveLength(1);
        expect(s1[0]).toMatchObject({
          id: `j_reading_79_s1_0_${journeySeed}`,
          title: "📚 Tự đọc sách 10 phút",
          points: 18,
          verifyType: "focus",
          durationMin: 10,
        });
      } else if (day === 14) {
        expect(dayRes.journey).toMatchObject({ id: "reading_79", stage: 2, dayInStage: 0, totalDays: 14, successDays: 14 });
        stage2Ids = dayRes.tasks.filter((t) => t.journeyId === "reading_79").map((t) => t.id);
      } else if (day === 21) {
        expect(dayRes.journey).toBeNull();
        expect(dayRes.journeysCompleted[0]).toMatchObject({ id: "reading_79", totalDays: 21, successDays: 21, weeks: 3 });
        for (const s2Id of stage2Ids) {
          const kept = dayRes.tasks.find((t) => t.id === s2Id);
          expect(kept).toBeTruthy();
          expect(kept.journeyId).toBeUndefined();
        }
      }
    }

    // 6. R05 per-rule 10s cooldown (A -> B -> A trong 10s bị chặn!) + Concurrency CAS trên weekly10_revision
    const vA1 = await handleWeekly10Dispatch(db, {
      userId: up.user.id,
      childId: child.id,
      action: "record_violation",
      payload: { ruleId: "w10_r1" },
      expectedRevision: 0,
      eventId: "v_a1",
      parentPin: "2468",
      now,
    });
    expect(vA1.ok).toBe(true);
    expect(vA1.weekly10.shares).toBe(9);

    const vB = await handleWeekly10Dispatch(db, {
      userId: up.user.id,
      childId: child.id,
      action: "record_violation",
      payload: { ruleId: "w10_r2" },
      expectedRevision: 1,
      eventId: "v_b",
      parentPin: "2468",
      now: new Date(now.getTime() + 2000),
    });
    expect(vB.ok).toBe(true);
    expect(vB.weekly10.shares).toBe(8);

    const vA2 = await handleWeekly10Dispatch(db, {
      userId: up.user.id,
      childId: child.id,
      action: "record_violation",
      payload: { ruleId: "w10_r1" },
      expectedRevision: 2,
      eventId: "v_a2",
      parentPin: "2468",
      now: new Date(now.getTime() + 4000),
    });
    expect(vA2).toMatchObject({ ok: false, error: "DUPLICATE_VIOLATION_COOLDOWN" });

    // Stale revision bị từ chối CAS
    const staleRev = await handleWeekly10Dispatch(db, {
      userId: up.user.id,
      childId: child.id,
      action: "record_violation",
      payload: { ruleId: "w10_r2" },
      expectedRevision: 1,
      eventId: "v_stale",
      parentPin: "2468",
      now: new Date(now.getTime() + 20000),
    });
    expect(staleRev).toMatchObject({ ok: false, error: "CONFLICT_STALE_REVISION", current_revision: 2 });
  });
});
