import { describe, test, expect } from "vitest";
import {
  WEEKLY10_MAX_SHARES,
  vnDateKey,
  vnWeekKey,
  createDefaultWeekly10,
  normalizeWeekly10,
  calculateWeekly10Payout,
  ensureWeekly10Week,
  recordWeekly10Violation,
  undoLastWeekly10Event,
  getEligibleRepairSlips,
  requestWeekly10Repair,
  approveWeekly10Repair,
  rejectWeekly10Repair,
  settleWeekly10,
  claimWeekly10StampCard,
  startNewWeekly10Week,
  updateWeekly10Config,
  recordIndependentDay,
  reconcileWeekly10State,
} from "@/lib/game/weekly10";

const MON = new Date("2026-12-07T09:00:00+07:00"); // 2026-12-07 (Mon, 2026-W50)
const TUE = new Date("2026-12-08T19:00:00+07:00"); // 2026-12-08 (Tue, 2026-W50)
const WED = new Date("2026-12-09T19:00:00+07:00"); // 2026-12-09 (Wed, 2026-W50)
const SUN = new Date("2026-12-13T20:00:00+07:00"); // 2026-12-13 (Sun, 2026-W50)
const NEXT_MON = new Date("2026-12-14T08:00:00+07:00"); // 2026-W51
const THREE_WEEKS_LATER = new Date("2026-12-28T08:00:00+07:00"); // 2026-W53

const makeState = (over = {}) => ({
  weekly10: createDefaultWeekly10(MON),
  ...over,
});

describe("Weekly 10 PA3 — Timezone VN & Payout (B02, B05)", () => {
  test("cố định Asia/Ho_Chi_Minh bất kể mốc UTC gần nửa đêm", () => {
    const utcLate = new Date("2026-12-07T18:30:00Z"); // = 2026-12-08 01:30 GMT+7
    expect(vnDateKey(utcLate)).toBe("2026-12-08");
    expect(vnWeekKey(MON)).toBe("2026-W50");
    expect(vnWeekKey(SUN)).toBe("2026-W50");
    expect(vnWeekKey(NEXT_MON)).toBe("2026-W51");
  });

  test("quy đổi tiền và phút luôn làm tròn xuống (Math.floor) để không vượt ngân sách", () => {
    expect(WEEKLY10_MAX_SHARES).toBe(10);
    expect(calculateWeekly10Payout({ rewardMode: "money", moneyMaxVnd: 50000, shares: 8 })).toMatchObject({
      mode: "money",
      amount: 40000,
    });
    expect(calculateWeekly10Payout({ rewardMode: "money", moneyMaxVnd: 33333, shares: 3 })).toMatchObject({
      mode: "money",
      amount: 9999, // floor(9999.9)
    });
    expect(calculateWeekly10Payout({ rewardMode: "minutes", minutesMax: 50, shares: 7 })).toMatchObject({
      mode: "minutes",
      amount: 35,
    });
    expect(calculateWeekly10Payout({ rewardMode: "minutes", minutesMax: 45, shares: 3 })).toMatchObject({
      mode: "minutes",
      amount: 13, // floor(13.5)
    });
  });
});

describe("B01 — Authorization & Idempotency", () => {
  test("Con gọi trực tiếp mutation của Bố Mẹ bị từ chối UNAUTHORIZED_ACTOR", () => {
    const s = makeState();
    const ruleId = s.weekly10.rules[0].id;
    expect(recordWeekly10Violation(s, { ruleId, actor: "kid" }, MON).result.error).toBe("UNAUTHORIZED_ACTOR");
    expect(settleWeekly10(s, { actor: "kid" }, SUN).result.error).toBe("UNAUTHORIZED_ACTOR");
    expect(claimWeekly10StampCard(s, { actor: "kid" }, SUN).result.error).toBe("UNAUTHORIZED_ACTOR");
    expect(undoLastWeekly10Event(s, { actor: "kid" }, MON).result.error).toBe("UNAUTHORIZED_ACTOR");
    expect(updateWeekly10Config(s, { actor: "kid", patch: { moneyMaxVnd: 100000 } }, MON).result.error).toBe("UNAUTHORIZED_ACTOR");
  });

  test("Hai thiết bị cùng chốt tuần (hoặc replay eventId) → thưởng đúng một lần", () => {
    let s = makeState();
    s = updateWeekly10Config(s, { actor: "parent", patch: { rewardMode: "stamp_card", stampTarget: 20 } }, MON).state;
    const first = settleWeekly10(s, { actor: "parent", eventId: "ev_settle_1" }, SUN);
    expect(first.result.success).toBe(true);
    expect(first.state.weekly10.stampCard.filled).toBe(10);

    // Chốt lần 2 với eventId mới hoặc cùng eventId đều bị từ chối
    const dupSameId = settleWeekly10(first.state, { actor: "parent", eventId: "ev_settle_1" }, SUN);
    expect(dupSameId.result.success).toBe(false);
    expect(dupSameId.state.weekly10.stampCard.filled).toBe(10);

    const dupOtherDevice = settleWeekly10(first.state, { actor: "parent", eventId: "ev_settle_2" }, SUN);
    expect(dupOtherDevice.result.success).toBe(false);
    expect(dupOtherDevice.result.error).toBe("WEEK_ALREADY_SETTLED");
    expect(dupOtherDevice.state.weekly10.stampCard.filled).toBe(10);
  });

  test("reconcileWeekly10State giữ bản ghi mới hơn theo revision và bảo toàn settledWeekKeys", () => {
    const base = makeState().weekly10;
    const settled = settleWeekly10({ weekly10: base }, { actor: "parent", eventId: "s1" }, SUN).state.weekly10;
    const merged = reconcileWeekly10State(base, settled);
    expect(merged.settled).toBe(true);
    expect(merged.settledWeekKeys).toContain("2026-W50");
  });
});

describe("B03 — Stamp Card Lifecycle", () => {
  test("Thẻ 17/20, cuối tuần nhận thêm 8 → 20/20, khóa thẻ (5 ô dư không chuyển tiếp)", () => {
    const s = makeState();
    s.weekly10.rewardMode = "stamp_card";
    s.weekly10.shares = 8;
    s.weekly10.stampCard = { icon: "📚", title: "Truyện mới", filled: 17, target: 20, readyToClaim: false };

    const { state, result } = settleWeekly10(s, { actor: "parent" }, SUN);
    expect(result.success).toBe(true);
    expect(state.weekly10.stampCard.filled).toBe(20);
    expect(state.weekly10.stampCard.readyToClaim).toBe(true);
    expect(result.overflowDiscarded).toBe(5);
  });

  test("Thẻ đã đầy (readyToClaim=true), chốt thêm tuần mới → không cộng thêm, không tự mở thẻ mới", () => {
    const s = makeState();
    s.weekly10.rewardMode = "stamp_card";
    s.weekly10.weekKey = "2026-W50"; // tuần đã kết thúc khi gọi vào NEXT_MON (2026-W51)
    s.weekly10.shares = 9;
    s.weekly10.stampCard = { icon: "📚", title: "Truyện mới", filled: 20, target: 20, readyToClaim: true };

    const { state, result } = settleWeekly10(s, { actor: "parent" }, NEXT_MON);
    expect(result.success).toBe(true);
    expect(result.cardWaitingClaim).toBe(true);
    expect(state.weekly10.stampCard.filled).toBe(20);
    expect(state.weekly10.stampCard.readyToClaim).toBe(true);
  });

  test("Nhấn Claim hai lần → chỉ mở một thẻ mới ở 0 ô", () => {
    const s = makeState();
    s.weekly10.stampCard = { icon: "🍦", title: "Ăn kem", filled: 10, target: 10, readyToClaim: true };

    const c1 = claimWeekly10StampCard(s, { actor: "parent", eventId: "cl1" }, SUN);
    expect(c1.result.success).toBe(true);
    expect(c1.state.weekly10.stampCard.filled).toBe(0);
    expect(c1.state.weekly10.stampCard.readyToClaim).toBe(false);

    const c2 = claimWeekly10StampCard(c1.state, { actor: "parent", eventId: "cl2" }, SUN);
    expect(c2.result.success).toBe(false);
    expect(c2.result.error).toBe("NOT_READY_TO_CLAIM");
  });

  test("P1-01: Khóa mục tiêu và nội dung phần quà khi filled > 0; vẫn cho tạm chuyển chế độ & mở khóa sau khi nhận quà", () => {
    let s = makeState();
    s.weekly10.stampCard = { icon: "📚", title: "Truyện mới", filled: 19, target: 20, readyToClaim: false };

    // Hạ target < filled → chặn
    const lower = updateWeekly10Config(s, { actor: "parent", patch: { stampTarget: 10 } }, MON);
    expect(lower.result.success).toBe(false);
    expect(lower.result.error).toBe("TARGET_BELOW_FILLED");

    // Tăng target 20 -> 30 khi con đang tích 19/20 → chặn STAMP_CARD_LOCKED_IN_PROGRESS
    const raise = updateWeekly10Config(s, { actor: "parent", patch: { stampTarget: 30 } }, MON);
    expect(raise.result.success).toBe(false);
    expect(raise.result.error).toBe("STAMP_CARD_LOCKED_IN_PROGRESS");

    // Đổi tên quà khi đang tích 19/20 → chặn STAMP_CARD_LOCKED_IN_PROGRESS
    const rename = updateWeekly10Config(s, { actor: "parent", patch: { stampTitle: "Món khác rẻ hơn" } }, MON);
    expect(rename.result.success).toBe(false);
    expect(rename.result.error).toBe("STAMP_CARD_LOCKED_IN_PROGRESS");

    // Tạm chuyển sang chế độ tiền thưởng → cho phép và bảo toàn nguyên trạng 19/20 ô
    const switched = updateWeekly10Config(s, { actor: "parent", patch: { rewardMode: "money", moneyMaxVnd: 50000 } }, MON);
    expect(switched.result.success).toBe(true);
    expect(switched.state.weekly10.stampCard).toEqual(s.weekly10.stampCard);

    // Hoàn thành thẻ 20/20 và trao quà về 0 ô → chốt tuần xong mở khóa đổi mục tiêu và tên quà mới
    let readyState = makeState();
    readyState.weekly10.stampCard = { icon: "📚", title: "Truyện mới", filled: 20, target: 20, readyToClaim: true };
    readyState = claimWeekly10StampCard(readyState, { actor: "parent", eventId: "cl_unlock" }, SUN).state;
    readyState = settleWeekly10(readyState, { actor: "parent", eventId: "st_unlock" }, SUN).state;
    readyState.weekly10.stampCard = { icon: "📚", title: "Truyện mới", filled: 0, target: 20, readyToClaim: false };
    const afterClaim = updateWeekly10Config(
      readyState,
      { actor: "parent", patch: { stampTarget: 30, stampTitle: "Bộ Lego mới", stampIcon: "🧱" } },
      SUN
    );
    expect(afterClaim.result.success).toBe(true);
    expect(afterClaim.result.deferredToNextWeek).toBe(false);
    expect(afterClaim.state.weekly10.stampCard).toMatchObject({
      icon: "🧱",
      title: "Bộ Lego mới",
      filled: 0,
      target: 30,
      readyToClaim: false,
    });
  });
});

describe("B04 — Violation, Familiarization (R03), Repair (R07) & Undo (R05)", () => {
  test("Quy ước mới nhắc 1 lần đầu (0 trừ), lần sau vi phạm trừ thẳng -1", () => {
    const s = makeState();
    const newRule = s.weekly10.rules.find((r) => !r.familiarized);
    expect(newRule).toBeTruthy();

    const r1 = recordWeekly10Violation(s, { ruleId: newRule.id, actor: "parent", eventId: "v1" }, MON);
    expect(r1.result.success).toBe(true);
    expect(r1.result.kind).toBe("familiarized");
    expect(r1.state.weekly10.shares).toBe(10);
    expect(r1.state.weekly10.rules.find((r) => r.id === newRule.id).familiarized).toBe(true);

    // P1-02 / R05: Bấm trùng cùng quy ước trong vòng 10 giây (dù eventId khác) → chặn DUPLICATE_VIOLATION_COOLDOWN
    const tooSoon = recordWeekly10Violation(r1.state, { ruleId: newRule.id, actor: "parent", eventId: "v_dup_fast" }, new Date(MON.getTime() + 5000));
    expect(tooSoon.result.success).toBe(false);
    expect(tooSoon.result.error).toBe("DUPLICATE_VIOLATION_COOLDOWN");

    const r2 = recordWeekly10Violation(r1.state, { ruleId: newRule.id, actor: "parent", eventId: "v2" }, new Date(MON.getTime() + 15000));
    expect(r2.result.success).toBe(true);
    expect(r2.result.kind).toBe("deducted");
    expect(r2.state.weekly10.shares).toBe(9);
    expect(r2.state.weekly10.openSlips).toHaveLength(1);

    // P1-03 (C4) / R05: Chuỗi A (0s) -> B (2s) -> A (4s) trong 10 giây vẫn bị chặn theo từng ruleId!
    const ruleA = r2.state.weekly10.rules[0];
    const ruleB = r2.state.weekly10.rules[1];
    const t0 = new Date(MON.getTime() + 60000);
    const stepA1 = recordWeekly10Violation(r2.state, { ruleId: ruleA.id, actor: "parent", eventId: "aba_1" }, t0);
    expect(stepA1.result.success).toBe(true);
    const stepB = recordWeekly10Violation(stepA1.state, { ruleId: ruleB.id, actor: "parent", eventId: "aba_2" }, new Date(t0.getTime() + 2000));
    expect(stepB.result.success).toBe(true);
    const stepA2 = recordWeekly10Violation(stepB.state, { ruleId: ruleA.id, actor: "parent", eventId: "aba_3" }, new Date(t0.getTime() + 4000));
    expect(stepA2.result.success).toBe(false);
    expect(stepA2.result.error).toBe("DUPLICATE_VIOLATION_COOLDOWN");
    expect(stepA2.state.weekly10.shares).toBe(stepB.state.weekly10.shares);
  });

  test("Vi phạm khi shares=0 → không âm, không tạo quyền phục hồi", () => {
    const s = makeState();
    s.weekly10.shares = 0;
    const activeRule = s.weekly10.rules.find((r) => r.familiarized);

    const { state, result } = recordWeekly10Violation(s, { ruleId: activeRule.id, actor: "parent", eventId: "v0" }, MON);
    expect(result.success).toBe(true);
    expect(result.kind).toBe("at_zero");
    expect(state.weekly10.shares).toBe(0);
    expect(state.weekly10.openSlips).toHaveLength(0);
  });

  test("Phục hồi đúng hành vi: chặn cùng ngày, tối đa 1/ngày từ ngày sau, từ chối phục hồi cùng slip 2 lần", () => {
    let s = makeState();
    const activeRule = s.weekly10.rules.find((r) => r.familiarized);

    // Thứ 2 vi phạm 2 lần (cách nhau >10s) → 8/10
    s = recordWeekly10Violation(s, { ruleId: activeRule.id, actor: "parent", eventId: "m1" }, MON).state;
    s = recordWeekly10Violation(s, { ruleId: activeRule.id, actor: "parent", eventId: "m2" }, new Date(MON.getTime() + 20000)).state;
    expect(s.weekly10.shares).toBe(8);
    const [slip1, slip2] = s.weekly10.openSlips;

    // Cùng ngày Thứ 2 → chưa được phục hồi
    expect(getEligibleRepairSlips(s.weekly10, MON)).toHaveLength(0);
    expect(requestWeekly10Repair(s, { slipId: slip1.id }, MON).result.error).toBe("SAME_DAY_REPAIR_BLOCKED");

    // Sang Thứ 3 → được gửi & duyệt 1 lần
    expect(getEligibleRepairSlips(s.weekly10, TUE)).toHaveLength(2);
    const req1 = requestWeekly10Repair(s, { slipId: slip1.id }, TUE);
    expect(req1.result.success).toBe(true);

    const app1 = approveWeekly10Repair(req1.state, { actor: "parent", eventId: "ap1" }, TUE);
    expect(app1.result.success).toBe(true);
    expect(app1.state.weekly10.shares).toBe(9);

    // Gửi phục hồi lần 2 trong cùng ngày Thứ 3 → bị chặn giới hạn 1/ngày
    const reqSameDay = requestWeekly10Repair(app1.state, { slipId: slip2.id }, TUE);
    expect(reqSameDay.result.error).toBe("DAILY_RECOVERY_LIMIT");

    // Sang Thứ 4, cố phục hồi lại slip1 đã phục hồi → bị từ chối
    const reqDupSlip = requestWeekly10Repair(app1.state, { slipId: slip1.id }, WED);
    expect(reqDupSlip.result.success).toBe(false);

    // Phục hồi slip2 vào Thứ 4 → thành công, về lại 10/10
    const req2 = requestWeekly10Repair(app1.state, { slipId: slip2.id }, WED);
    const app2 = approveWeekly10Repair(req2.state, { actor: "parent", eventId: "ap2" }, WED);
    expect(app2.result.success).toBe(true);
    expect(app2.state.weekly10.shares).toBe(10);
  });

  test("Undo đảo toàn bộ trạng thái liên quan và bị từ chối sau khi đã chốt tuần", () => {
    let s = makeState();
    const activeRule = s.weekly10.rules.find((r) => r.familiarized);
    s = recordWeekly10Violation(s, { ruleId: activeRule.id, actor: "parent", eventId: "u1" }, MON).state;
    const slipId = s.weekly10.openSlips[0].id;
    s = requestWeekly10Repair(s, { slipId }, TUE).state;
    expect(s.weekly10.pendingRepair).not.toBeNull();

    const undone = undoLastWeekly10Event(s, { actor: "parent" }, TUE);
    expect(undone.result.success).toBe(true);
    expect(undone.state.weekly10.shares).toBe(10);
    expect(undone.state.weekly10.openSlips.filter((x) => x.status === "open")).toHaveLength(0);
    expect(undone.state.weekly10.pendingRepair).toBeNull();

    // Sau khi chốt tuần → từ chối undo & repair
    let s2 = recordWeekly10Violation(makeState(), { ruleId: activeRule.id, actor: "parent", eventId: "u2" }, MON).state;
    s2 = settleWeekly10(s2, { actor: "parent", eventId: "st1" }, SUN).state;
    expect(undoLastWeekly10Event(s2, { actor: "parent" }, SUN).result.error).toBe("WEEK_ALREADY_SETTLED");
    expect(requestWeekly10Repair(s2, { slipId: s2.weekly10.openSlips[0].id }, NEXT_MON).result.error).toBe("WEEK_ALREADY_SETTLED");
  });
});

describe("B02 & B05 — Roll tuần vắng mặt, Growth (R10) & Corrupt Normalization", () => {
  test("Không mở app trong 3 tuần → không sinh thưởng hồi tố cho các tuần vắng mặt, nhưng bảo toàn quyền chốt tuần đã tham gia (P1-01)", () => {
    let s = makeState();
    const newRule = s.weekly10.rules.find((r) => !r.familiarized);
    s = recordWeekly10Violation(s, { ruleId: newRule.id, actor: "parent", eventId: "f1" }, MON).state;
    s.weekly10.shares = 9;
    s.weekly10.independentDays = 15;
    s.weekly10.stampCard.filled = 4;

    // Missed Sunday + vắng 3 tuần: không tự cộng thưởng, bảo toàn 2026-W50 (9/10) vào unsettledPreviousWeek
    const rolled = ensureWeekly10Week(s, THREE_WEEKS_LATER);
    expect(rolled.weekly10.weekKey).toBe("2026-W53");
    expect(rolled.weekly10.shares).toBe(10);
    expect(rolled.weekly10.settled).toBe(false);
    expect(rolled.weekly10.stampCard.filled).toBe(4); // KHÔNG tự cộng thưởng 3 tuần vắng mặt
    expect(rolled.weekly10.unsettledPreviousWeek).toMatchObject({ weekKey: "2026-W50", shares: 9 });
    expect(rolled.weekly10.independentDays).toBe(15);
    expect(rolled.weekly10.rules.find((r) => r.id === newRule.id).familiarized).toBe(true);

    // Chốt bù tuần đã tham gia (2026-W50, 9/10) → cộng 9 ô (4 + 9 = 13), KHÔNG ảnh hưởng tuần hiện tại W53
    const settledPrev = settleWeekly10(rolled, { actor: "parent", eventId: "sp1", target: "previous" }, THREE_WEEKS_LATER);
    expect(settledPrev.result.success).toBe(true);
    expect(settledPrev.state.weekly10.stampCard.filled).toBe(13);
    expect(settledPrev.state.weekly10.unsettledPreviousWeek).toBeNull();
    expect(settledPrev.state.weekly10.settled).toBe(false);
    expect(settledPrev.state.weekly10.settledWeekKeys).toEqual(["2026-W50"]);
  });

  test("R10/B05/P1-03: Chỉ tăng independentDays khi completedDate trùng hôm nay theo giờ VN; từ chối task hoàn thành từ hôm qua", () => {
    const s = makeState();
    const emptyDay = recordIndependentDay(s, [], MON);
    expect(emptyDay.weekly10.independentDays).toBe(0);

    // Task hoàn thành từ hôm qua (2026-12-06) hoặc không có completedDate → KHÔNG tính cho MON (2026-12-07)
    const staleTasks = [
      { id: "a", enabled: true, completed: true, completedDate: "2026-12-06", schedule: { type: "daily" } },
      { id: "b", enabled: true, completed: true, schedule: { type: "weekdays" } },
    ];
    expect(recordIndependentDay(s, staleTasks, MON).weekly10.independentDays).toBe(0);

    const tasks = [
      { id: "a", enabled: true, completed: true, completedDate: "2026-12-07", schedule: { type: "daily" } },
      { id: "b", enabled: true, completed: true, completedDate: "2026-12-07", schedule: { type: "weekdays" } },
    ];
    const done1 = recordIndependentDay(s, tasks, MON);
    expect(done1.weekly10.independentDays).toBe(1);
    const done2 = recordIndependentDay(done1, tasks, MON);
    expect(done2.weekly10.independentDays).toBe(1); // Không tăng lặp trong cùng ngày

    // Vi phạm quy ước KHÔNG làm giảm independentDays
    const activeRule = done2.weekly10.rules.find((r) => r.familiarized);
    const afterViol = recordWeekly10Violation(done2, { ruleId: activeRule.id, actor: "parent", eventId: "rv1" }, MON).state;
    expect(afterViol.weekly10.independentDays).toBe(1);
  });

  test("B05: normalizeWeekly10 bảo toàn shares=0 và không cấp lại quà khi dữ liệu bị hỏng", () => {
    const validZero = normalizeWeekly10({ weekKey: "2026-W50", shares: 0, independentDays: 0 }, MON);
    expect(validZero.shares).toBe(0);

    const corrupted = normalizeWeekly10({ weekKey: "2026-W50", shares: "NaN_CORRUPT" }, MON);
    expect(corrupted.shares).toBe(0); // Fail-closed, không tự reset thành 10
  });

  test("P1-01 & P1-02: Chặn chốt sớm trước Chủ Nhật, khóa R08 theo chu kỳ tuần (cả stampCard khi filled=0 & revision=0), sửa/hủy pendingConfig và giữ trọn >52 tuần", () => {
    // 1. Chặn chốt sớm Thứ 2 / Thứ 3
    const early = makeState();
    expect(settleWeekly10(early, { actor: "parent", eventId: "early1" }, TUE).result.error).toBe(
      "SETTLE_BEFORE_SUNDAY_BLOCKED"
    );

    // 2. Chặn mở tuần mới khi chưa sang tuần mới
    const settledSun = settleWeekly10(makeState(), { actor: "parent", eventId: "sun1" }, SUN).state;
    expect(startNewWeekly10Week(settledSun, { actor: "parent" }, SUN).result.error).toBe("WEEK_NOT_ENDED_YET");
    expect(startNewWeekly10Week(settledSun, { actor: "parent" }, NEXT_MON).result.success).toBe(true);

    // 3. R08: Ngay cả khi revision=0 và filled=0, đổi stampCard hoặc ngân sách giữa tuần đều defer sang pendingConfig
    const freshWeek = makeState(); // revision = 0, filled = 0, settled = false
    const cfgCard = updateWeekly10Config(
      freshWeek,
      { actor: "parent", patch: { stampTarget: 30, stampTitle: "Xe đạp mới", rewardMode: "money", moneyMaxVnd: 100000 } },
      TUE
    );
    expect(cfgCard.result.success).toBe(true);
    expect(cfgCard.result.deferredToNextWeek).toBe(true);
    expect(cfgCard.state.weekly10.rewardMode).toBe("stamp_card"); // tuần hiện tại giữ nguyên
    expect(cfgCard.state.weekly10.stampCard.target).toBe(20); // tuần hiện tại giữ nguyên
    expect(cfgCard.state.weekly10.pendingConfig).toMatchObject({
      rewardMode: "money",
      moneyMaxVnd: 100000,
      stampTarget: 30,
      stampTitle: "Xe đạp mới",
    });

    // Hỗ trợ hủy pendingConfig trước khi có hiệu lực
    const canceled = updateWeekly10Config(cfgCard.state, { actor: "parent", patch: { clearPendingConfig: true } }, WED);
    expect(canceled.result.success).toBe(true);
    expect(canceled.state.weekly10.pendingConfig).toBeNull();

    // Đặt lại pendingConfig trên tuần ĐÃ CHỐT và thẻ ở 0 ô để kiểm chứng áp dụng trọn vẹn khi sang tuần sau
    const settledBeforeNext = settleWeekly10(canceled.state, { actor: "parent", eventId: "st_cfg" }, SUN).state;
    settledBeforeNext.weekly10.stampCard.filled = 0;
    settledBeforeNext.weekly10.stampCard.readyToClaim = false;
    const reScheduled = updateWeekly10Config(
      settledBeforeNext,
      { actor: "parent", patch: { rewardMode: "money", moneyMaxVnd: 80000, stampTarget: 10, stampTitle: "Đi ăn kem" }, deferToNextWeek: true },
      SUN
    ).state;
    const nextW = ensureWeekly10Week(reScheduled, NEXT_MON);
    expect(nextW.weekly10.rewardMode).toBe("money");
    expect(nextW.weekly10.moneyMaxVnd).toBe(80000);
    expect(nextW.weekly10.stampCard.target).toBe(10);
    expect(nextW.weekly10.stampCard.title).toBe("Đi ăn kem");
    expect(nextW.weekly10.pendingConfig).toBeNull();

    // 4. P1-02: Giữ trọn lịch sử >52 tuần (tuần thứ 53 không bị cắt)
    const week53 = makeState();
    week53.weekly10.settledWeekKeys = Array.from({ length: 52 }, (_, i) => `2025-W${String(i + 1).padStart(2, "0")}`);
    const settled53 = settleWeekly10(week53, { actor: "parent", eventId: "w53" }, SUN);
    expect(settled53.result.success).toBe(true);
    expect(settled53.state.weekly10.settledWeekKeys).toHaveLength(53);
  });
});
