/**
 * State migration / self-healing when loading a saved game state
 * (from localStorage or cloud). Pure function.
 */

import {
  createInitialState,
  DEFAULT_TASKS,
  DEFAULT_REWARDS,
  DEFAULT_PARENT_CONFIG,
  DEFAULT_INVENTORY,
  DEFAULT_STATS,
  STARTING_ENERGY,
  BOSS_MAX_HP,
  PET_HUNGER_MAX,
  COIN_RATE_VND,
  STATE_VERSION,
  ALL_DEFAULT_REWARDS,
  reconcilePetRewardCurrency,
} from "./constants";
import { normalizeWeekly10 } from "./weekly10";
import { normalizeTaskRoutine } from "./routine";

// Tỷ giá cũ (động) mà state v1 đã dùng để định giá quà + tích ví:
// coinRate = topRewardMoneyVnd / (250 × topRewardEffortDays). Default = 500000/(250×14) ≈ 142.86đ/xu.
// F = tỷ giá mới / tỷ giá cũ ≈ 7 → chia để bảo toàn GIÁ TRỊ TIỀN THẬT khi 1 xu giờ = 1000đ.
function legacyRescaleFactor(data) {
  const cfg = data.parentConfig || {};
  const legacyRate = (cfg.topRewardMoneyVnd || 500000) / (250 * (cfg.topRewardEffortDays || 14));
  return COIN_RATE_VND / legacyRate; // ≈ 7.0
}

const DEFAULT_REWARD_BY_ID = new Map(ALL_DEFAULT_REWARDS.map((r) => [r.id, r]));

/**
 * Rewrite duplicated ids (bug: same-millisecond batch inserts shared Date.now() ids).
 * Keeps the first occurrence, re-ids the rest.
 * @param {Array<{id: string}>} items
 */
function dedupeIds(items) {
  const seen = new Set();
  return items.map((item, index) => {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      return item;
    }
    const newId = `${item.id}_fix${index}`;
    seen.add(newId);
    return { ...item, id: newId };
  });
}

/**
 * Normalize any historical saved shape into the current full state shape.
 * @param {object|null|undefined} data raw parsed state
 * @returns {object} valid full game state
 */
export function migrateState(data) {
  if (!data || typeof data !== "object") return createInitialState();

  // Rescale 1 lần cho state v1 (chưa có stateVersion) sang tỷ giá 1 xu = 1000đ.
  // GATE CỨNG: state v2+ không rescale lại → chống chia lặp ví mỗi lần reload.
  const needsRescale = !data.stateVersion;
  const F = needsRescale ? legacyRescaleFactor(data) : 1;

  // Legacy: task.gold → task.energy
  let tasks = Array.isArray(data.tasks) ? data.tasks : DEFAULT_TASKS;
  tasks = tasks.map((t) => {
    const next = { ...t };
    if (next.energy === undefined) {
      next.energy = next.gold !== undefined && next.gold > 0 ? next.gold * 5 : next.exp || 15;
    }
    // V1.3: normalize old gated verify types → soft hints, drop gate-era fields
    const verifyMap = { timer: "focus", photo: "trust", witness: "parent" };
    if (verifyMap[next.verifyType]) next.verifyType = verifyMap[next.verifyType];
    if (!next.verifyType) next.verifyType = "trust";
    delete next.photoRequiredToday;
    delete next.evidencePhoto;
    // P0: tasks completed before escrow existed were paid instantly → treat as approved
    if (next.completed && !next.approval) {
      next.approval = "auto";
      if (next.earnedPoints === undefined) next.earnedPoints = next.points ?? next.exp ?? 0;
    }
    return normalizeTaskRoutine(next);
  });
  tasks = dedupeIds(tasks);

  // Legacy: reward currency gold → heroCoins/points
  let rewards = Array.isArray(data.rewards) ? data.rewards : DEFAULT_REWARDS;
  rewards = rewards.map((r) => {
    if (r.currency === "gold" || r.currency === undefined) {
      const isBigReward =
        ["r5", "r6", "r7", "r8"].some((p) => String(r.id).startsWith(p)) || r.cost > 100;
      return { ...r, currency: isBigReward ? "heroCoins" : "points" };
    }
    return { ...r };
  });
  rewards = dedupeIds(rewards);

  // Rescale giá quà sang tỷ giá mới (chỉ v1):
  //  - seed mặc định CHƯA sửa (id + title khớp default) → thay bằng entry giá mới;
  //  - quà heroCoins custom/đã sửa → chia F (bảo toàn giá trị tiền thật);
  //  - quà `points` (screen-time/skip-card) → giữ nguyên, không liên quan tỷ giá.
  if (needsRescale) {
    rewards = rewards.map((r) => {
      const def = DEFAULT_REWARD_BY_ID.get(r.id);
      if (def && r.title === def.title) return { ...def };
      if (r.currency === "heroCoins" && typeof r.cost === "number") {
        return { ...r, cost: Math.max(1, Math.round(r.cost / F)) };
      }
      return r;
    });
  }

  // Pha E §6 — đổi tiền tệ pet/thẻ (Xu→Điểm, rp2 giữ Xu rẻ) cho seed CHƯA sửa, mọi version.
  rewards = reconcilePetRewardCurrency(rewards).rewards;

  // Legacy: gold wallet → heroCoins
  const rawHeroCoins = data.heroCoins !== undefined ? data.heroCoins : data.gold || 0;
  const heroCoins = needsRescale ? Math.round(rawHeroCoins / F) : rawHeroCoins;

  return {
    stateVersion: STATE_VERSION,
    // Cờ 1-lần để UI kid hiện banner "tiền đã quy đổi theo tỷ giá mới, giá trị không đổi".
    coinRescaleNotice: needsRescale ? true : (data.coinRescaleNotice || false),
    charName: data.charName || "",
    // §13 — năm sinh (JSONB document, KHÔNG migration prod). Thiếu → null → fallback ui_mode.
    birthYear: Number.isInteger(data.birthYear) ? data.birthYear : null,
    charClass: data.charClass || "Warrior",
    level: data.level || 1,
    exp: data.exp || 0,
    streak: data.streak || 0,
    streakFreezes: data.streakFreezes !== undefined ? data.streakFreezes : 1,
    trustScore: data.trustScore !== undefined ? data.trustScore : 50,
    approvalNudges: data.approvalNudges || [],
    energy: data.energy !== undefined && data.energy > 0 ? data.energy : STARTING_ENERGY,
    stats: data.stats || { ...DEFAULT_STATS },
    tasks,
    rewards,
    bossHp: data.bossHp !== undefined ? data.bossHp : BOSS_MAX_HP,
    bossMaxHp: data.bossMaxHp !== undefined ? data.bossMaxHp : BOSS_MAX_HP,
    bossWeekId: data.bossWeekId || null,
    bossCycleCount: data.bossCycleCount || 0,
    bossChestOpened: data.bossChestOpened || false,
    bossName: data.bossName || "Thần Lười Biếng 😴",
    bossDefeated: data.bossDefeated || false,
    screenTimeLeft: data.screenTimeLeft || 0,
    isTimerActive: data.isTimerActive || false,
    timerEndTime: data.timerEndTime || 0,
    parentPin: data.parentPin || "1234",
    encouragements: data.encouragements || [],
    lastResetDate: data.lastResetDate || "",
    // Pha E — trần KIẾM xu; state cũ thiếu → default rỗng, không đụng heroCoins đã có (Q4 giữ tài sản).
    allowance: data.allowance || { periodKey: "", earnedCoins: 0 },
    // §13 Mảnh B — default-merge, state cũ thiếu → rỗng (không đụng ví/điểm đã có).
    repairFund: Number.isFinite(data.repairFund) ? data.repairFund : 0,
    familyFund: Number.isFinite(data.familyFund) ? data.familyFund : 0,
    restitutions: Array.isArray(data.restitutions) ? data.restitutions : [],
    pledges: Array.isArray(data.pledges) ? data.pledges : [],
    heroCoins,
    points: data.points || 0,
    lastPointsGain: null,
    miningHistory: data.miningHistory || [],
    inventory: data.inventory || {
      eggs: { ...DEFAULT_INVENTORY.eggs },
      potions: { ...DEFAULT_INVENTORY.potions },
      foods: { ...DEFAULT_INVENTORY.foods },
    },
    pets: (data.pets || []).map((p) => ({ ...p, hunger: p.hunger ?? PET_HUNGER_MAX })),
    activePet: data.activePet !== undefined ? data.activePet : null,
    activeMount: data.activeMount !== undefined ? data.activeMount : null,
    // Merge defaults first so config keys added in later versions get sane values
    parentConfig: { ...DEFAULT_PARENT_CONFIG, ...(data.parentConfig || {}) },
    screenMinutesUsedToday: data.screenMinutesUsedToday || 0,
    screenRedeemsThisWeek: data.screenRedeemsThisWeek || 0,
    cosmetics: data.cosmetics || { owned: [], equipped: { hat: null, frame: null, petAccessory: null, roomWall: null, roomFloor: null, roomFurniture: null, roomPet: null } },
    history: data.history || [],
    graduatedHabits: data.graduatedHabits || [],
    lastGraduation: data.lastGraduation || null,
    childMessages: data.childMessages || [],
    receivedGifts: data.receivedGifts || [],
    treeGrowth: data.treeGrowth || 0,
    journey: data.journey || null,
    journeysCompleted: data.journeysCompleted || [],
    lastJourneyCompleted: data.lastJourneyCompleted || null,
    tomorrowPlan: data.tomorrowPlan || null,
    timetable: data.timetable || null,
    todayReview: data.todayReview || null,
    remindersToday: Number.isFinite(data.remindersToday) ? Math.max(0, Math.trunc(data.remindersToday)) : 0,
    weekly10: normalizeWeekly10(data.weekly10),
    tasksRevision: Number.isInteger(data.tasksRevision) && data.tasksRevision >= 0 ? data.tasksRevision : 0,
    coPlan: data.coPlan && typeof data.coPlan === "object"
      ? {
          weekGoal: String(data.coPlan.weekGoal || "").slice(0, 160),
          studyWindow: String(data.coPlan.studyWindow || "").slice(0, 40),
          playWindow: String(data.coPlan.playWindow || "").slice(0, 40),
          updatedAt: Number.isFinite(data.coPlan.updatedAt) ? data.coPlan.updatedAt : 0,
        }
      : null,
    savedAt: data.savedAt || 0,
  };
}
