/**
 * Onboarding setup reducer — PURE function (no React, no side effects).
 * Thay thế 11 DEFAULT_TASKS rác bằng đúng lộ trình + việc đúng tuổi bố mẹ chọn,
 * đồng bộ tiền tệ quà Bước 2 với Quỹ tiêu vặt (Điểm ⭐ khi quỹ=0; Xu 🪙 + auto-chia
 * khi quỹ>0), và tặng Starter Pet Kit để trẻ ấp được bạn đồng hành ngay Ngày 1.
 */

import { COIN_RATE_VND, DEFAULT_INVENTORY } from "./constants";
import { budgetCoinsFor, suggestAllowanceSplit } from "./economy";
import { startJourney } from "./journeys";
import { seedScaffoldLevel } from "./scaffolding";

const STAT_KEY_MAP = {
  strength: "strength",
  intellect: "intellect",
  creative: "creative",
  help: "help",
  connection: "help",
};

// Quà Xu mặc định trong catalog (kid + teen): gỡ khi gia đình KHÔNG bật quỹ tiêu vặt
// để trẻ mới dùng không thấy thanh mục tiêu 0/20 🪙 đứng im vĩnh viễn.
const DEFAULT_COIN_PERK_IDS = new Set([
  "r5",
  "r6",
  "r7",
  "r8",
  "t_money1",
  "t_late",
  "t_out",
  "t_tech",
  "t_money2",
]);

/** Ánh xạ tuổi (4..16) sang mã nhóm tuổi của Setup Wizard. */
export function ageBandForAge(age) {
  const n = Number(age);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n <= 6) return "4-6";
  if (n <= 9) return "7-9";
  if (n <= 11) return "10-12";
  return "13-15";
}

/** Quy đổi giá trị VNĐ gợi ý sang mức Điểm ⭐ vừa sức khi chưa bật Quỹ tiêu vặt. */
export function vndToStarterPoints(vnd) {
  const raw = Math.round((Number(vnd) || 0) / 500);
  const clamped = Math.min(500, Math.max(30, raw));
  return Math.round(clamped / 10) * 10;
}

function normalizeTitle(title) {
  return String(title || "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .toLowerCase();
}

function buildStarterTask(spec, index, seed) {
  const category = spec.category || "discipline";
  const exp = Math.max(5, parseInt(spec.exp, 10) || 15);
  const points = Math.max(5, parseInt(spec.points, 10) || exp);
  const energy = Math.max(1, parseInt(spec.energy, 10) || 10);
  return {
    id: `setup_${seed}_${index}`,
    title: String(spec.title || "").trim(),
    exp,
    points,
    energy,
    category,
    completed: false,
    statKey: STAT_KEY_MAP[category] || "discipline",
    statVal: 2,
    custom: true,
    isMandatory: false,
    verifyType: spec.verifyType || "trust",
    durationMin: spec.verifyType === "focus" ? Math.max(1, parseInt(spec.durationMin, 10) || 10) : undefined,
    coinReward: 0,
  };
}

/**
 * Hoàn tất Setup Wizard nguyên tử (immutable).
 * @param {object} state full game state
 * @param {object} opts
 * @returns {{ state: object, result: { success: boolean, taskCount: number, rewardCount: number, scaffoldLevel: number, allowanceOn: boolean } }}
 */
export function applyOnboardingSetup(state, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const seed = now.toString(36);
  const ageBand = opts.ageBand || "7-9";
  const painpoints = Array.isArray(opts.painpoints) ? opts.painpoints : [];
  const selfStart = opts.selfStart || "some";
  const selfPlan = opts.selfPlan || "sometimes";
  const allowanceBudgetVnd = Math.max(0, Math.round(Number(opts.allowanceBudgetVnd) || 0));
  const allowancePeriod = opts.allowancePeriod === "month" ? "month" : "week";
  const seededScaffoldLevel = seedScaffoldLevel({ ageBand, selfStart, selfPlan });

  const nextParentConfig = {
    ...(state.parentConfig || {}),
    intake: { ageBand, painpoints, selfStart, selfPlan, updatedAt: now },
    scaffoldLevel: seededScaffoldLevel,
    scaffoldMode: "auto",
    allowanceBudgetVnd,
    allowancePeriod,
  };

  // Bắt đầu từ bảng nhiệm vụ SẠCH (bỏ 11 DEFAULT_TASKS rác + 4 mandatory mặc định).
  let next = {
    ...state,
    birthYear: Number.isInteger(opts.birthYear) ? opts.birthYear : state.birthYear ?? null,
    parentConfig: nextParentConfig,
    journey: null,
    tasks: [],
  };

  if (opts.selectedJourneyId) {
    const started = startJourney(next, opts.selectedJourneyId, now);
    if (started.result.success) next = started.state;
  }

  const seenTitles = new Set(next.tasks.map((t) => normalizeTitle(t.title)));
  const extraTasks = Array.isArray(opts.extraTasks) ? opts.extraTasks : [];
  const addedTasks = [];
  extraTasks.forEach((spec, idx) => {
    const norm = normalizeTitle(spec?.title);
    if (!norm || seenTitles.has(norm)) return;
    seenTitles.add(norm);
    addedTasks.push(buildStarterTask(spec, idx, seed));
  });

  // Nếu chỉ có 1-2 việc từ lộ trình và bố mẹ không tick thêm việc lẻ → thêm vừa đủ 3 việc đúng tuổi
  // để trẻ có đà đạt streak (3 việc) mà không bị quá tải.
  const fallbackAgeTasks = Array.isArray(opts.fallbackAgeTasks) ? opts.fallbackAgeTasks : [];
  let cursor = addedTasks.length;
  if (extraTasks.length === 0 && next.tasks.length + addedTasks.length < 3) {
    for (const spec of fallbackAgeTasks) {
      if (next.tasks.length + addedTasks.length >= 3) break;
      const norm = normalizeTitle(spec?.title);
      if (!norm || seenTitles.has(norm)) continue;
      seenTitles.add(norm);
      addedTasks.push(buildStarterTask(spec, cursor++, seed));
    }
  }

  let tasks = [...next.tasks, ...addedTasks];

  // Nếu bố mẹ bật Quỹ tiêu vặt → auto-chia xu ngay vào các nhiệm vụ vừa lập.
  const allowanceOn = budgetCoinsFor(nextParentConfig) > 0;
  if (allowanceOn && tasks.length > 0) {
    const splits = suggestAllowanceSplit(tasks, nextParentConfig);
    const byId = new Map(splits.map((s) => [s.id, s.coinReward]));
    tasks = tasks.map((t) => ({ ...t, coinReward: byId.get(t.id) || 0 }));
  }

  // Đồng bộ cửa hàng quà:
  //  - Quỹ = 0 → bỏ quà Xu mặc định chưa sửa, quà Bước 2 đổi bằng Điểm ⭐.
  //  - Quỹ > 0 → giữ quà Xu, quà Bước 2 quy đổi VNĐ → heroCoins 🪙.
  const existingRewards = Array.isArray(state.rewards) ? state.rewards : [];
  const baseRewards = allowanceOn
    ? existingRewards
    : existingRewards.filter((r) => !DEFAULT_COIN_PERK_IDS.has(r.id));

  const setupRewards = (Array.isArray(opts.rewards) ? opts.rewards : [])
    .filter((r) => r && r.enabled !== false && String(r.title || "").trim())
    .map((r, idx) => ({
      id: `reward_${seed}_${idx}`,
      title: String(r.title).trim(),
      cost: allowanceOn
        ? Math.max(1, Math.round((Number(r.vnd) || 0) / COIN_RATE_VND))
        : vndToStarterPoints(r.vnd),
      currency: allowanceOn ? "heroCoins" : "points",
      type: "perk",
      value: "custom_perk",
      parentApproved: false,
      rarity: "rare",
      custom: true,
    }));

  // Starter Pet Kit: trẻ mới chưa có pet/trứng nhận sẵn 1 Trứng Thường + 1 Thuốc Lửa + 2 Thức ăn
  // để có thể ấp bạn đồng hành ngay Ngày 1.
  const inv = state.inventory || {
    eggs: { ...DEFAULT_INVENTORY.eggs },
    potions: { ...DEFAULT_INVENTORY.potions },
    foods: { ...DEFAULT_INVENTORY.foods },
  };
  const totalEggs = (inv.eggs?.base || 0) + (inv.eggs?.wolf || 0) + (inv.eggs?.dragon || 0);
  const hasPets = Array.isArray(state.pets) && state.pets.length > 0;
  const inventory =
    !hasPets && totalEggs === 0
      ? {
          eggs: { ...DEFAULT_INVENTORY.eggs, ...(inv.eggs || {}), base: (inv.eggs?.base || 0) + 1 },
          potions: { ...DEFAULT_INVENTORY.potions, ...(inv.potions || {}), fire: (inv.potions?.fire || 0) + 1 },
          foods: {
            ...DEFAULT_INVENTORY.foods,
            ...(inv.foods || {}),
            meat: (inv.foods?.meat || 0) + 1,
            leaf: (inv.foods?.leaf || 0) + 1,
          },
        }
      : inv;

  const finalState = {
    ...next,
    tasks,
    rewards: [...baseRewards, ...setupRewards],
    inventory,
  };

  return {
    state: finalState,
    result: {
      success: true,
      taskCount: tasks.length,
      rewardCount: setupRewards.length,
      scaffoldLevel: seededScaffoldLevel,
      allowanceOn,
    },
  };
}
