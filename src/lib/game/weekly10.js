/**
 * Weekly 10 PA3 Engine — PURE (không React, không side effect).
 *
 * Triết lý chốt từ Gate 2 Spec Freeze (PA3 = 93.75/100):
 * - R01/R02: Duy nhất 1 số dư Quà Tuần nguyên trong [0..10], không âm, không nợ.
 * - R03: Quy ước mới lập có đúng 1 lần nhắc làm quen (familiarized: false -> true), không reset tuần.
 * - R05/R06: Vi phạm quy ước đang áp dụng trừ thẳng -1; hỗ trợ eventId chống replay & Hoàn tác (undo).
 * - R07: Phục hồi tối đa +1/ngày, từ ngày sau vi phạm (Asia/Ho_Chi_Minh), đúng quy ước đã vi phạm, không vượt 10.
 * - R08: Không đổi bất lợi cấu hình giữa tuần; bảo toàn tiến trình Thẻ Tích Ô khi đổi chế độ.
 * - R09: Chốt sổ Chủ Nhật 1 lần/weekKey (settledWeekKeys), không chuyển dư phần quà tuần sang tuần mới.
 * - R10/R11/R12: Tiến trình trưởng thành (independentDays) chỉ tăng tối đa +1/ngày khi hoàn thành đủ việc hôm nay, KHÔNG bao giờ bị trừ.
 * - B01..B05: Kiểm tra actor === "parent", làm tròn xuống Math.floor, không tự sinh thưởng cho tuần vắng mặt, migrate fail-closed.
 */

import { vnDateParts, taskAppliesToDate } from "./routine";

export const WEEKLY10_MAX_SHARES = 10;
export const VALID_REWARD_MODES = ["stamp_card", "money", "minutes"];
export const VALID_STAMP_TARGETS = [10, 20, 30];
const MAX_LOGS = 30;
const MAX_PROCESSED_EVENTS = 60;

export const DEFAULT_WEEKLY10_RULES = [
  { id: "w10_r1", title: "Tắt màn hình đúng giờ quy định", familiarized: true, enabled: true },
  { id: "w10_r2", title: "Ngồi vào bàn học đúng giờ đã chốt", familiarized: true, enabled: true },
  { id: "w10_r3", title: "Tự dọn góc học tập & đồ chơi sau khi dùng", familiarized: false, enabled: true },
];

export const DEFAULT_STAMP_CARD = {
  icon: "📚",
  title: "Chọn 1 cuốn truyện tranh mới",
  filled: 0,
  target: 20,
  readyToClaim: false,
};

/** YYYY-MM-DD cố định theo múi giờ Việt Nam (Asia/Ho_Chi_Minh). */
export function vnDateKey(now = new Date()) {
  return vnDateParts(now).dateKey;
}

/** ISO week YYYY-Www (Thứ 2 – Chủ Nhật) cố định theo lịch Việt Nam (Asia/Ho_Chi_Minh). */
export function vnWeekKey(now = new Date()) {
  const { year, month, day } = vnDateParts(now);
  const u = new Date(Date.UTC(year, month - 1, day));
  const dayNum = u.getUTCDay() || 7;
  u.setUTCDate(u.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(u.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((u - yearStart) / 86400000 + 1) / 7);
  return `${u.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

/** Khởi tạo bản ghi weekly10 sạch cho gia đình mới. */
export function createDefaultWeekly10(now = new Date()) {
  return {
    weekKey: vnWeekKey(now),
    revision: 0,
    shares: WEEKLY10_MAX_SHARES,
    rewardMode: "stamp_card",
    moneyMaxVnd: 50000,
    minutesMax: 50,
    stampCard: { ...DEFAULT_STAMP_CARD },
    pendingConfig: null,
    rules: DEFAULT_WEEKLY10_RULES.map((r) => ({ ...r })),
    openSlips: [],
    lastRecoveredDate: "",
    pendingRepair: null,
    lastEvent: null,
    settled: false,
    settledWeekKeys: [],
    processedEventIds: [],
    independentDays: 0,
    lastIndependentDate: "",
    logs: [],
  };
}

function clampInt(val, min, max, fallback) {
  if (!Number.isInteger(val)) return fallback;
  return Math.max(min, Math.min(max, val));
}

function normalizeRules(rawRules) {
  if (!Array.isArray(rawRules) || rawRules.length === 0) {
    return DEFAULT_WEEKLY10_RULES.map((r) => ({ ...r }));
  }
  const seen = new Set();
  const out = [];
  for (const r of rawRules) {
    if (!r || typeof r !== "object") continue;
    const title = String(r.title || "").trim();
    if (!title) continue;
    const id = String(r.id || `w10_r_${out.length + 1}`);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      title: title.slice(0, 100),
      familiarized: Boolean(r.familiarized),
      enabled: r.enabled !== false,
    });
  }
  return out.length > 0 ? out : DEFAULT_WEEKLY10_RULES.map((r) => ({ ...r }));
}

function normalizeStampCard(raw) {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_STAMP_CARD };
  const target = VALID_STAMP_TARGETS.includes(raw.target) ? raw.target : DEFAULT_STAMP_CARD.target;
  const filled = clampInt(raw.filled, 0, target, 0);
  const readyToClaim = Boolean(raw.readyToClaim) && filled >= target;
  return {
    icon: String(raw.icon || DEFAULT_STAMP_CARD.icon).slice(0, 8),
    title: String(raw.title || DEFAULT_STAMP_CARD.title).trim().slice(0, 80) || DEFAULT_STAMP_CARD.title,
    filled,
    target,
    readyToClaim,
  };
}

/**
 * Chuẩn hóa weekly10 an toàn & idempotent (B05).
 * - Nếu raw null/undefined (save cũ chưa từng có weekly10) → khởi tạo mới (shares: 10).
 * - Nếu raw đã tồn tại nhưng shares bị hỏng (không phải integer) → fail-closed shares: 0 (không tự cấp lại quà).
 * - Bảo toàn tuyệt đối giá trị 0 hợp lệ (`shares: 0`, `filled: 0`, `independentDays: 0`, `moneyMaxVnd: 0`).
 */
export function normalizeWeekly10(raw, now = new Date()) {
  if (!raw || typeof raw !== "object") return createDefaultWeekly10(now);
  const weekKey = typeof raw.weekKey === "string" && /^\d{4}-W\d{2}$/.test(raw.weekKey) ? raw.weekKey : vnWeekKey(now);
  const shares = clampInt(raw.shares, 0, WEEKLY10_MAX_SHARES, 0);
  const rewardMode = VALID_REWARD_MODES.includes(raw.rewardMode) ? raw.rewardMode : "stamp_card";
  const moneyMaxVnd = Number.isInteger(raw.moneyMaxVnd) && raw.moneyMaxVnd >= 0 ? raw.moneyMaxVnd : 50000;
  const minutesMax = Number.isInteger(raw.minutesMax) && raw.minutesMax >= 0 ? raw.minutesMax : 50;
  const stampCard = normalizeStampCard(raw.stampCard);
  const settledWeekKeys = Array.isArray(raw.settledWeekKeys)
    ? [...new Set(raw.settledWeekKeys.filter((k) => typeof k === "string"))]
    : [];
  const settled = Boolean(raw.settled) || settledWeekKeys.includes(weekKey);
  const processedEventIds = Array.isArray(raw.processedEventIds)
    ? raw.processedEventIds.filter((x) => typeof x === "string").slice(-MAX_PROCESSED_EVENTS)
    : [];
  const openSlips = Array.isArray(raw.openSlips)
    ? raw.openSlips
        .filter((s) => s && typeof s === "object" && s.id && s.ruleId)
        .map((s) => ({
          id: String(s.id),
          ruleId: String(s.ruleId),
          ruleTitle: String(s.ruleTitle || ""),
          weekKey: String(s.weekKey || weekKey),
          dateKey: String(s.dateKey || ""),
          deducted: s.deducted !== false,
          status: s.status === "recovered" || s.status === "undone" ? s.status : "open",
        }))
    : [];
  const independentDays = Number.isInteger(raw.independentDays) && raw.independentDays >= 0 ? raw.independentDays : 0;

  return {
    weekKey,
    revision: Number.isInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0,
    shares,
    rewardMode,
    moneyMaxVnd,
    minutesMax,
    stampCard,
    pendingConfig: raw.pendingConfig && typeof raw.pendingConfig === "object" ? { ...raw.pendingConfig } : null,
    rules: normalizeRules(raw.rules),
    openSlips,
    lastRecoveredDate: typeof raw.lastRecoveredDate === "string" ? raw.lastRecoveredDate : "",
    pendingRepair: raw.pendingRepair && typeof raw.pendingRepair === "object" ? { ...raw.pendingRepair } : null,
    lastEvent: raw.lastEvent && typeof raw.lastEvent === "object" ? { ...raw.lastEvent } : null,
    settled,
    settledWeekKeys,
    processedEventIds,
    independentDays,
    lastIndependentDate: typeof raw.lastIndependentDate === "string" ? raw.lastIndependentDate : "",
    logs: Array.isArray(raw.logs) ? raw.logs.slice(0, MAX_LOGS) : [],
  };
}

/** Tính giá trị nhận cuối tuần — LUÔN làm tròn xuống (Math.floor) để không vượt ngân sách (B05). */
export function calculateWeekly10Payout(weekly10) {
  const shares = clampInt(weekly10?.shares, 0, WEEKLY10_MAX_SHARES, 0);
  const mode = VALID_REWARD_MODES.includes(weekly10?.rewardMode) ? weekly10.rewardMode : "stamp_card";
  if (mode === "money") {
    const max = Math.max(0, Number(weekly10?.moneyMaxVnd) || 0);
    return { mode, shares, max, amount: Math.floor((max * shares) / WEEKLY10_MAX_SHARES) };
  }
  if (mode === "minutes") {
    const max = Math.max(0, Number(weekly10?.minutesMax) || 0);
    return { mode, shares, max, amount: Math.floor((max * shares) / WEEKLY10_MAX_SHARES) };
  }
  return { mode: "stamp_card", shares, max: WEEKLY10_MAX_SHARES, amount: shares };
}

function appendLog(logs, entry) {
  return [entry, ...(Array.isArray(logs) ? logs : [])].slice(0, MAX_LOGS);
}

function recordEventId(ids, eventId) {
  if (!eventId) return ids;
  return [...ids, String(eventId)].slice(-MAX_PROCESSED_EVENTS);
}

function isDuplicateEvent(w, eventId) {
  return Boolean(eventId) && w.processedEventIds.includes(String(eventId));
}

function requireParent(actor) {
  return actor === "parent";
}

function applyPendingConfig(w) {
  if (!w.pendingConfig) return w;
  const p = w.pendingConfig;
  const next = { ...w, pendingConfig: null };
  if (VALID_REWARD_MODES.includes(p.rewardMode)) next.rewardMode = p.rewardMode;
  if (Number.isInteger(p.moneyMaxVnd) && p.moneyMaxVnd >= 0) next.moneyMaxVnd = p.moneyMaxVnd;
  if (Number.isInteger(p.minutesMax) && p.minutesMax >= 0) next.minutesMax = p.minutesMax;
  return next;
}

/**
 * Lazy-roll khi sang tuần mới (B02).
 * Không cấp thưởng hồi tố cho các tuần vắng mặt; reset shares về 10, giữ nguyên familiarized, stampCard & independentDays.
 */
export function ensureWeekly10Week(state, now = new Date()) {
  const w = normalizeWeekly10(state?.weekly10, now);
  const currentWeek = vnWeekKey(now);
  if (w.weekKey === currentWeek) return state;

  const withPending = applyPendingConfig(w);
  const nextW = {
    ...withPending,
    weekKey: currentWeek,
    revision: w.revision + 1,
    shares: WEEKLY10_MAX_SHARES,
    openSlips: [],
    lastRecoveredDate: "",
    pendingRepair: null,
    lastEvent: null,
    settled: withPending.settledWeekKeys.includes(currentWeek),
    logs: appendLog(w.logs, `${vnDateKey(now)}: Tuần mới ${currentWeek} bắt đầu (10/10 phần quà)`),
  };
  return { ...state, weekly10: nextW };
}

/** Bố mẹ ghi nhận vi phạm quy ước (R03 làm quen 1 lần · R05/R06 trừ -1 · B01 auth + idempotency · B04 shares=0). */
export function recordWeekly10Violation(state, { ruleId, actor, eventId } = {}, now = new Date()) {
  if (!requireParent(actor)) return { state, result: { success: false, error: "UNAUTHORIZED_ACTOR" } };
  const rolled = ensureWeekly10Week(state, now);
  const w = normalizeWeekly10(rolled.weekly10, now);
  if (isDuplicateEvent(w, eventId)) return { state: rolled, result: { success: false, error: "DUPLICATE_EVENT" } };
  if (w.settled) return { state: rolled, result: { success: false, error: "WEEK_ALREADY_SETTLED" } };

  const rule = w.rules.find((r) => r.id === ruleId && r.enabled);
  if (!rule) return { state: rolled, result: { success: false, error: "RULE_NOT_FOUND" } };

  const today = vnDateKey(now);
  const processedEventIds = recordEventId(w.processedEventIds, eventId);

  // R03: Quy ước mới nhắc 1 lần đầu duy nhất (0 trừ)
  if (!rule.familiarized) {
    const nextRules = w.rules.map((r) => (r.id === rule.id ? { ...r, familiarized: true } : r));
    const nextW = {
      ...w,
      revision: w.revision + 1,
      rules: nextRules,
      lastEvent: { type: "familiarize", ruleId: rule.id, weekKey: w.weekKey, dateKey: today },
      processedEventIds,
      logs: appendLog(w.logs, `${today}: Nhắc làm quen lần đầu "${rule.title}" (0 trừ)`),
    };
    return { state: { ...rolled, weekly10: nextW }, result: { success: true, kind: "familiarized", shares: nextW.shares } };
  }

  // B04: Đã chạm 0/10 → không trừ âm, không tạo slip phục hồi
  if (w.shares <= 0) {
    const nextW = {
      ...w,
      revision: w.revision + 1,
      processedEventIds,
      logs: appendLog(w.logs, `${today}: Ghi nhận "${rule.title}" (đã 0/10, không trừ âm)`),
    };
    return { state: { ...rolled, weekly10: nextW }, result: { success: true, kind: "at_zero", shares: 0 } };
  }

  // R06: Trừ thẳng -1 phần ngay lập tức
  const slipId = eventId ? `sl_${eventId}` : `sl_${Date.now()}_${w.revision + 1}`;
  const slip = {
    id: slipId,
    ruleId: rule.id,
    ruleTitle: rule.title,
    weekKey: w.weekKey,
    dateKey: today,
    deducted: true,
    status: "open",
  };
  const nextShares = w.shares - 1;
  const nextW = {
    ...w,
    revision: w.revision + 1,
    shares: nextShares,
    openSlips: [...w.openSlips, slip],
    lastEvent: { type: "violation", slipId, ruleId: rule.id, weekKey: w.weekKey, dateKey: today },
    processedEventIds,
    logs: appendLog(w.logs, `${today}: Vi phạm "${rule.title}" (-1 phần → ${nextShares}/10)`),
  };
  return { state: { ...rolled, weekly10: nextW }, result: { success: true, kind: "deducted", shares: nextShares, slip } };
}

/** Bố mẹ hoàn tác thao tác ghi nhận nhầm gần nhất (B04: đảo toàn bộ trạng thái liên quan, chặn sau settle). */
export function undoLastWeekly10Event(state, { actor } = {}, now = new Date()) {
  if (!requireParent(actor)) return { state, result: { success: false, error: "UNAUTHORIZED_ACTOR" } };
  const w = normalizeWeekly10(state?.weekly10, now);
  if (w.settled) return { state, result: { success: false, error: "WEEK_ALREADY_SETTLED" } };
  if (!w.lastEvent) return { state, result: { success: false, error: "NOTHING_TO_UNDO" } };
  if (w.lastEvent.weekKey !== w.weekKey) return { state, result: { success: false, error: "STALE_UNDO" } };

  const ev = w.lastEvent;
  if (ev.type === "familiarize") {
    const nextW = {
      ...w,
      revision: w.revision + 1,
      rules: w.rules.map((r) => (r.id === ev.ruleId ? { ...r, familiarized: false } : r)),
      lastEvent: null,
      logs: appendLog(w.logs, `${vnDateKey(now)}: Hoàn tác nhắc làm quen nhầm`),
    };
    return { state: { ...state, weekly10: nextW }, result: { success: true, undone: "familiarize" } };
  }

  if (ev.type === "violation") {
    const targetSlip = w.openSlips.find((s) => s.id === ev.slipId && s.status === "open" && s.deducted);
    if (!targetSlip) return { state, result: { success: false, error: "STALE_UNDO" } };
    const nextShares = Math.min(WEEKLY10_MAX_SHARES, w.shares + 1);
    const nextSlips = w.openSlips.map((s) => (s.id === ev.slipId ? { ...s, status: "undone" } : s));
    const nextRepair = w.pendingRepair?.slipId === ev.slipId ? null : w.pendingRepair;
    const nextW = {
      ...w,
      revision: w.revision + 1,
      shares: nextShares,
      openSlips: nextSlips,
      pendingRepair: nextRepair,
      lastEvent: null,
      logs: appendLog(w.logs, `${vnDateKey(now)}: Hoàn tác vi phạm nhầm (+1 → ${nextShares}/10)`),
    };
    return { state: { ...state, weekly10: nextW }, result: { success: true, undone: "violation", shares: nextShares } };
  }

  return { state, result: { success: false, error: "NOTHING_TO_UNDO" } };
}

/** Lọc các slip mở hợp lệ cho phục hồi hôm nay (R07 & B04: cùng tuần, từ ngày sau vi phạm, chưa phục hồi). */
export function getEligibleRepairSlips(weekly10, now = new Date()) {
  const w = normalizeWeekly10(weekly10, now);
  if (w.settled || w.shares >= WEEKLY10_MAX_SHARES) return [];
  const today = vnDateKey(now);
  return w.openSlips.filter(
    (s) => s.status === "open" && s.deducted && s.weekKey === w.weekKey && Boolean(s.dateKey) && s.dateKey < today
  );
}

/** Con gửi yêu cầu xác nhận sửa sai cho đúng 1 vi phạm mở (R07). */
export function requestWeekly10Repair(state, { slipId } = {}, now = new Date()) {
  const w = normalizeWeekly10(state?.weekly10, now);
  if (w.settled) return { state, result: { success: false, error: "WEEK_ALREADY_SETTLED" } };
  if (w.shares >= WEEKLY10_MAX_SHARES) return { state, result: { success: false, error: "ALREADY_FULL" } };
  if (w.pendingRepair) return { state, result: { success: false, error: "REPAIR_ALREADY_PENDING" } };

  const today = vnDateKey(now);
  if (w.lastRecoveredDate === today) return { state, result: { success: false, error: "DAILY_RECOVERY_LIMIT" } };

  const slip = w.openSlips.find((s) => s.id === slipId);
  if (!slip || slip.status !== "open" || !slip.deducted || slip.weekKey !== w.weekKey) {
    return { state, result: { success: false, error: "SLIP_NOT_ELIGIBLE" } };
  }
  if (!slip.dateKey || slip.dateKey >= today) {
    return { state, result: { success: false, error: "SAME_DAY_REPAIR_BLOCKED" } };
  }

  const nextW = {
    ...w,
    revision: w.revision + 1,
    pendingRepair: {
      slipId: slip.id,
      ruleId: slip.ruleId,
      ruleTitle: slip.ruleTitle,
      dateKey: today,
    },
  };
  return { state: { ...state, weekly10: nextW }, result: { success: true, pendingRepair: nextW.pendingRepair } };
}

/** Bố mẹ xác nhận con đã sửa sai (+1 phần, tối đa 1 lần/ngày, không vượt 10). */
export function approveWeekly10Repair(state, { actor, eventId } = {}, now = new Date()) {
  if (!requireParent(actor)) return { state, result: { success: false, error: "UNAUTHORIZED_ACTOR" } };
  const w = normalizeWeekly10(state?.weekly10, now);
  if (isDuplicateEvent(w, eventId)) return { state, result: { success: false, error: "DUPLICATE_EVENT" } };
  if (w.settled) return { state, result: { success: false, error: "WEEK_ALREADY_SETTLED" } };
  if (!w.pendingRepair) return { state, result: { success: false, error: "NO_PENDING_REPAIR" } };

  const today = vnDateKey(now);
  if (w.lastRecoveredDate === today) return { state, result: { success: false, error: "DAILY_RECOVERY_LIMIT" } };

  const slip = w.openSlips.find((s) => s.id === w.pendingRepair.slipId && s.status === "open" && s.deducted && s.weekKey === w.weekKey);
  if (!slip) return { state, result: { success: false, error: "SLIP_NOT_ELIGIBLE" } };
  if (!slip.dateKey || slip.dateKey >= today) return { state, result: { success: false, error: "SAME_DAY_REPAIR_BLOCKED" } };

  const nextShares = Math.min(WEEKLY10_MAX_SHARES, w.shares + 1);
  const nextSlips = w.openSlips.map((s) => (s.id === slip.id ? { ...s, status: "recovered" } : s));
  const nextW = {
    ...w,
    revision: w.revision + 1,
    shares: nextShares,
    openSlips: nextSlips,
    lastRecoveredDate: today,
    pendingRepair: null,
    lastEvent: null,
    processedEventIds: recordEventId(w.processedEventIds, eventId),
    logs: appendLog(w.logs, `${today}: Sửa sai thành công "${slip.ruleTitle}" (+1 → ${nextShares}/10)`),
  };
  return { state: { ...state, weekly10: nextW }, result: { success: true, shares: nextShares } };
}

/** Bố mẹ từ chối / nhắc con làm thêm rồi gửi lại. */
export function rejectWeekly10Repair(state, { actor } = {}, now = new Date()) {
  if (!requireParent(actor)) return { state, result: { success: false, error: "UNAUTHORIZED_ACTOR" } };
  const w = normalizeWeekly10(state?.weekly10, now);
  if (!w.pendingRepair) return { state, result: { success: false, error: "NO_PENDING_REPAIR" } };
  const nextW = { ...w, revision: w.revision + 1, pendingRepair: null };
  return { state: { ...state, weekly10: nextW }, result: { success: true } };
}

/**
 * Chốt sổ Chủ Nhật (R09, B01, B02, B03):
 * - Mỗi weekKey chỉ chốt ĐÚNG 1 LẦN (settledWeekKeys).
 * - Thẻ Tích Ô đang đầy (readyToClaim) → KHÔNG cộng thêm và KHÔNG tự mở thẻ mới.
 * - Ô vượt target KHÔNG chuyển tiếp (overflowDiscarded).
 */
export function settleWeekly10(state, { actor, eventId } = {}, now = new Date()) {
  if (!requireParent(actor)) return { state, result: { success: false, error: "UNAUTHORIZED_ACTOR" } };
  const w = normalizeWeekly10(state?.weekly10, now);
  if (isDuplicateEvent(w, eventId)) return { state, result: { success: false, error: "DUPLICATE_EVENT" } };
  if (w.settled || w.settledWeekKeys.includes(w.weekKey)) {
    return { state, result: { success: false, error: "WEEK_ALREADY_SETTLED" } };
  }

  // P1-01: Cutoff Chủ Nhật theo múi giờ VN (hoặc chốt bù cho tuần đã kết thúc w.weekKey < currentWeek)
  const vnParts = vnDateParts(now);
  const currentWeek = vnWeekKey(now);
  if (w.weekKey >= currentWeek && vnParts.weekday !== "sun") {
    return { state, result: { success: false, error: "SETTLE_BEFORE_SUNDAY_BLOCKED" } };
  }

  const today = vnDateKey(now);
  const payout = calculateWeekly10Payout(w);
  let nextCard = { ...w.stampCard };
  let overflowDiscarded = 0;
  let cardWaitingClaim = false;
  let logText = "";

  if (w.rewardMode === "stamp_card") {
    if (nextCard.readyToClaim) {
      cardWaitingClaim = true;
      logText = `${today}: Chốt tuần ${w.weekKey} (${w.shares}/10) — thẻ quà đang đầy, chờ trao quà`;
    } else {
      const rawTotal = nextCard.filled + payout.amount;
      overflowDiscarded = Math.max(0, rawTotal - nextCard.target);
      nextCard.filled = Math.min(nextCard.target, rawTotal);
      if (nextCard.filled >= nextCard.target) nextCard.readyToClaim = true;
      logText = `${today}: Chốt tuần ${w.weekKey} (+${payout.amount} ô → ${nextCard.filled}/${nextCard.target} ô)`;
    }
  } else if (w.rewardMode === "money") {
    logText = `${today}: Chốt tuần ${w.weekKey} (${w.shares}/10 → ${payout.amount.toLocaleString("vi-VN")}đ)`;
  } else {
    logText = `${today}: Chốt tuần ${w.weekKey} (${w.shares}/10 → ${payout.amount} phút)`;
  }

  const nextW = {
    ...w,
    revision: w.revision + 1,
    settled: true,
    settledWeekKeys: [...new Set([...w.settledWeekKeys, w.weekKey])],
    stampCard: nextCard,
    pendingRepair: null,
    lastEvent: null,
    processedEventIds: recordEventId(w.processedEventIds, eventId),
    logs: appendLog(w.logs, logText),
  };

  return {
    state: { ...state, weekly10: nextW },
    result: { success: true, payout, overflowDiscarded, cardWaitingClaim },
  };
}

/** Bố mẹ xác nhận đã trao quà cho Thẻ Tích Ô đầy → mở thẻ mới ở 0 ô đúng 1 lần (B03). */
export function claimWeekly10StampCard(state, { actor, eventId } = {}, now = new Date()) {
  if (!requireParent(actor)) return { state, result: { success: false, error: "UNAUTHORIZED_ACTOR" } };
  const w = normalizeWeekly10(state?.weekly10, now);
  if (isDuplicateEvent(w, eventId)) return { state, result: { success: false, error: "DUPLICATE_EVENT" } };
  if (!w.stampCard.readyToClaim) return { state, result: { success: false, error: "NOT_READY_TO_CLAIM" } };

  const claimedTitle = w.stampCard.title;
  const nextW = {
    ...w,
    revision: w.revision + 1,
    stampCard: { ...w.stampCard, filled: 0, readyToClaim: false },
    processedEventIds: recordEventId(w.processedEventIds, eventId),
    logs: appendLog(w.logs, `${vnDateKey(now)}: Đã trao quà thẻ "${claimedTitle}" & mở thẻ mới`),
  };
  return { state: { ...state, weekly10: nextW }, result: { success: true, claimedTitle } };
}

/** Mở tuần mới khi tuần mới đã thực sự bắt đầu theo giờ VN (P1-01 / R09). */
export function startNewWeekly10Week(state, { actor } = {}, now = new Date()) {
  if (!requireParent(actor)) return { state, result: { success: false, error: "UNAUTHORIZED_ACTOR" } };
  const w = normalizeWeekly10(state?.weekly10, now);
  const currentWeek = vnWeekKey(now);
  if (currentWeek <= w.weekKey) {
    return { state, result: { success: false, error: "WEEK_NOT_ENDED_YET" } };
  }
  const rolled = ensureWeekly10Week(state, now);
  return { state: rolled, result: { success: true, weekKey: currentWeek } };
}

/**
 * Cập nhật cấu hình Quà Tuần & Quy ước (B03, P1-01, R08).
 * - Không bao giờ xóa tiến trình `stampCard.filled` khi đổi chế độ thưởng.
 * - P1-01: Khi `stampCard.filled > 0` (hoặc `readyToClaim`), KHÓA cứng mục tiêu (`target`)
 *   và nội dung phần quà (`title`, `icon`) cho đến khi hoàn thành và nhận quà.
 */
export function updateWeekly10Config(state, { actor, patch = {}, deferToNextWeek = false } = {}, now = new Date()) {
  if (!requireParent(actor)) return { state, result: { success: false, error: "UNAUTHORIZED_ACTOR" } };
  const w = normalizeWeekly10(state?.weekly10, now);

  if (patch.stampTarget !== undefined) {
    if (!VALID_STAMP_TARGETS.includes(patch.stampTarget)) {
      return { state, result: { success: false, error: "INVALID_STAMP_TARGET" } };
    }
    if (patch.stampTarget < w.stampCard.filled) {
      return { state, result: { success: false, error: "TARGET_BELOW_FILLED" } };
    }
  }

  // P1-01: Bảo toàn cam kết Thẻ Tích Ô khi con đã tích >= 1 ô
  const cardLocked = w.stampCard.filled > 0 || w.stampCard.readyToClaim;
  if (cardLocked) {
    const nextTitle =
      patch.stampTitle !== undefined ? String(patch.stampTitle).trim().slice(0, 80) : w.stampCard.title;
    const nextIcon =
      patch.stampIcon !== undefined ? String(patch.stampIcon).slice(0, 8) : w.stampCard.icon;
    const nextTarget = patch.stampTarget !== undefined ? patch.stampTarget : w.stampCard.target;

    if (
      nextTarget !== w.stampCard.target ||
      nextTitle !== w.stampCard.title ||
      nextIcon !== w.stampCard.icon
    ) {
      return { state, result: { success: false, error: "STAMP_CARD_LOCKED_IN_PROGRESS" } };
    }
  }

  let nextW = { ...w, revision: w.revision + 1 };
  const hasRewardPolicyChange =
    VALID_REWARD_MODES.includes(patch.rewardMode) ||
    (Number.isInteger(patch.moneyMaxVnd) && patch.moneyMaxVnd >= 0) ||
    (Number.isInteger(patch.minutesMax) && patch.minutesMax >= 0);

  // P1-01 / R08: Khi tuần đang chạy (chưa chốt và revision > 0), mọi thay đổi chế độ/ngân sách thưởng
  // bắt buộc hẹn áp dụng từ Thứ 2 tuần sau (pendingConfig) để không đổi luật giữa tuần.
  const effectiveDefer = Boolean(deferToNextWeek) || (!w.settled && w.revision > 0);
  let deferredToNextWeek = false;

  if (hasRewardPolicyChange) {
    if (effectiveDefer) {
      deferredToNextWeek = true;
      nextW.pendingConfig = {
        ...(w.pendingConfig || {}),
        ...(VALID_REWARD_MODES.includes(patch.rewardMode) ? { rewardMode: patch.rewardMode } : {}),
        ...(Number.isInteger(patch.moneyMaxVnd) && patch.moneyMaxVnd >= 0 ? { moneyMaxVnd: patch.moneyMaxVnd } : {}),
        ...(Number.isInteger(patch.minutesMax) && patch.minutesMax >= 0 ? { minutesMax: patch.minutesMax } : {}),
      };
    } else {
      if (VALID_REWARD_MODES.includes(patch.rewardMode)) nextW.rewardMode = patch.rewardMode;
      if (Number.isInteger(patch.moneyMaxVnd) && patch.moneyMaxVnd >= 0) nextW.moneyMaxVnd = patch.moneyMaxVnd;
      if (Number.isInteger(patch.minutesMax) && patch.minutesMax >= 0) nextW.minutesMax = patch.minutesMax;
    }
  }

  // Stamp card title/icon/target update preserving filled progress
  if (patch.stampIcon !== undefined || patch.stampTitle !== undefined || patch.stampTarget !== undefined) {
    const target = patch.stampTarget !== undefined ? patch.stampTarget : w.stampCard.target;
    nextW.stampCard = {
      ...w.stampCard,
      icon: patch.stampIcon !== undefined ? String(patch.stampIcon).slice(0, 8) : w.stampCard.icon,
      title: patch.stampTitle !== undefined ? String(patch.stampTitle).trim().slice(0, 80) || w.stampCard.title : w.stampCard.title,
      target,
      readyToClaim: w.stampCard.filled >= target,
    };
  }

  if (Array.isArray(patch.rules)) {
    const oldById = new Map(w.rules.map((r) => [r.id, r]));
    nextW.rules = normalizeRules(patch.rules).map((r) => ({
      ...r,
      // Không bao giờ cho phép reset familiarized=true về false (R03)
      familiarized: Boolean(oldById.get(r.id)?.familiarized) || Boolean(r.familiarized),
    }));
  }

  return { state: { ...state, weekly10: nextW }, result: { success: true, deferredToNextWeek } };
}

/**
 * Ghi nhận Tiến trình trưởng thành (R10, R11, B05):
 * - Chỉ tăng +1 khi ngày hôm nay (Asia/Ho_Chi_Minh) có ÍT NHẤT 1 việc bật đến hạn
 *   VÀ 100% việc đến hạn cả ngày đã hoàn thành (không phụ thuộc bộ lọc buổi).
 * - Tối đa 1 lần/ngày; KHÔNG bao giờ bị trừ.
 */
export function recordIndependentDay(state, tasks, now = new Date()) {
  const w = normalizeWeekly10(state?.weekly10, now);
  const today = vnDateKey(now);
  if (w.lastIndependentDate === today) return state;

  const list = Array.isArray(tasks) ? tasks : [];
  const dueToday = list.filter((t) => taskAppliesToDate(t, now));
  if (dueToday.length === 0) return state;
  if (!dueToday.every((t) => Boolean(t.completed))) return state;

  const nextW = {
    ...w,
    revision: w.revision + 1,
    independentDays: w.independentDays + 1,
    lastIndependentDate: today,
  };
  return { ...state, weekly10: nextW };
}

/**
 * Hợp nhất an toàn 2 bản weekly10 khi sync đa thiết bị (B01):
 * Ưu tiên revision lớn hơn, luôn hợp nhất tập settledWeekKeys & processedEventIds để không chốt đúp.
 */
export function reconcileWeekly10State(localRaw, remoteRaw, now = new Date()) {
  const a = normalizeWeekly10(localRaw, now);
  const b = normalizeWeekly10(remoteRaw, now);
  const winner = b.revision >= a.revision ? b : a;
  const settledWeekKeys = [...new Set([...a.settledWeekKeys, ...b.settledWeekKeys])];
  const processedEventIds = [...new Set([...a.processedEventIds, ...b.processedEventIds])].slice(-MAX_PROCESSED_EVENTS);
  const independentDays = Math.max(a.independentDays, b.independentDays);
  return {
    ...winner,
    settledWeekKeys,
    settled: winner.settled || settledWeekKeys.includes(winner.weekKey),
    processedEventIds,
    independentDays,
  };
}
