/**
 * Server-Authoritative Game State & Weekly 10 Dispatcher trên Cloudflare D1.
 *
 * SINGLE SOURCE OF TRUTH: Import trực tiếp toàn bộ engine thuần từ `src/lib/game/*`
 * (weekly10.js, economy.js, journeys.js, timetable.js, routine.js, constants.js).
 * Mọi cập nhật đều qua Optimistic CAS Atomic trên D1 SQLite:
 *   `WHERE child_id = ? AND tasks_revision = ? AND weekly10_revision = ?`
 * đảm bảo đúng 1 winner khi có concurrent requests, không bao giờ mất escrow hay drift catalog.
 */

import {
  createDefaultWeekly10,
  normalizeWeekly10,
  ensureWeekly10Week,
  recordWeekly10Violation,
  undoLastWeekly10Event,
  requestWeekly10Repair,
  approveWeekly10Repair,
  rejectWeekly10Repair,
  settleWeekly10,
  claimWeekly10StampCard,
  updateWeekly10Config,
  recordIndependentDay,
  vnDateKey,
  vnWeekKey,
} from "../game/weekly10";
import { approveAllPending, computePeriodKey } from "../game/economy";
import { advanceJourneyDaily, getJourneyById, JOURNEY_STAGE_DAYS } from "../game/journeys";
import { generateTimetableTasks } from "../game/timetable";
import { taskAppliesToDate } from "../game/routine";
import { GRADUATION_DAYS } from "../game/constants";
import { isConsciouslyHandled, clearRescue } from "../game/rescue";
import { verifyParentPinServer } from "./auth";

const MAX_EVENT_IDS = 60;

const VALID_ACTIONS = new Set([
  "ensure_week",
  "request_repair",
  "record_independent_day",
  "apply_daily_reset",
  "record_violation",
  "undo_last_event",
  "approve_repair",
  "reject_repair",
  "settle_week",
  "claim_stamp_card",
  "update_config",
  "sync_parent_tasks",
]);

const PIN_PROTECTED_ACTIONS = new Set([
  "record_violation",
  "undo_last_event",
  "approve_repair",
  "reject_repair",
  "settle_week",
  "claim_stamp_card",
  "update_config",
  "sync_parent_tasks",
]);

const SAFE_KID_RUNTIME_KEYS = [
  "approval",
  "pendingPoints",
  "earnedPoints",
  "earnedCoinReward",
  "earnedEnergy",
  "wasApprovedToday",
  "completedAt",
  "wasRejected",
  "rejectReason",
  "focusEarnedToday",
  "missStreak",
  "deferCount",
  "deferredTo",
  "deferSlot",
  "helpRequested",
  "dropReason",
];

function appendEventId(ids, eventId) {
  const arr = Array.isArray(ids) ? ids.filter((x) => typeof x === "string") : [];
  if (!eventId) return arr.slice(-MAX_EVENT_IDS);
  return [...arr, String(eventId)].slice(-MAX_EVENT_IDS);
}

function parseJsonSafe(raw, fallback = {}) {
  if (!raw) return fallback;
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function resetInsertedTasks(tasks) {
  if (!Array.isArray(tasks)) return [];
  return tasks
    .filter((t) => t && typeof t === "object")
    .map((t) => ({
      ...t,
      completed: false,
      completedDate: "",
      habitStreak: 0,
    }));
}

/**
 * Bảo vệ cấu trúc nhiệm vụ do bố mẹ thiết lập + `habitStreak` do server quản lý,
 * đồng thời đóng dấu `completedDate = today` theo giờ VN khi con chuyển `false -> true`.
 */
function sanitizeKidTasks(oldTasks, newTasks, today) {
  if (!Array.isArray(oldTasks)) return [];
  const newById = new Map();
  if (Array.isArray(newTasks)) {
    for (const item of newTasks) {
      if (item && typeof item === "object" && item.id) {
        newById.set(String(item.id), item);
      }
    }
  }

  return oldTasks
    .filter((oldT) => oldT && typeof oldT === "object")
    .map((oldT) => {
      const incoming = oldT.id ? newById.get(String(oldT.id)) : null;
      if (!incoming) return oldT;

      const oldDone = Boolean(oldT.completed);
      const newDone = Boolean(incoming.completed);
      let completedDate = "";
      if (!newDone) {
        completedDate = "";
      } else if (!oldDone && newDone) {
        completedDate = today;
      } else {
        completedDate = typeof oldT.completedDate === "string" ? oldT.completedDate : "";
      }

      const merged = {
        ...oldT,
        completed: newDone,
        completedDate,
      };
      for (const k of SAFE_KID_RUNTIME_KEYS) {
        if (incoming[k] !== undefined) {
          merged[k] = incoming[k];
        } else {
          delete merged[k];
        }
      }
      return merged;
    });
}

async function assertChildOwned(db, userId, childId) {
  if (!userId || !childId) return null;
  return db
    .prepare("SELECT id, parent_id, name, char_class, ui_mode FROM children WHERE id = ? AND parent_id = ?")
    .bind(childId, userId)
    .first();
}

/** Đọc game_states của 1 bé (có kiểm tra quyền sở hữu gia đình) */
export async function handleGameStateGet(db, { userId, childId }) {
  const child = await assertChildOwned(db, userId, childId);
  if (!child) return { ok: false, status: 403, error: "FORBIDDEN_CHILD" };

  const row = await db
    .prepare("SELECT state, tasks_revision, weekly10_revision, last_reset_date, updated_at FROM game_states WHERE child_id = ?")
    .bind(childId)
    .first();

  if (!row) {
    return { ok: true, status: 200, state: null, updatedAt: null };
  }
  return {
    ok: true,
    status: 200,
    state: parseJsonSafe(row.state, {}),
    updatedAt: row.updated_at,
  };
}

/**
 * Lưu game_states từ client autosave (thay thế PostgREST `.upsert()` / `.update()`).
 * - Khóa cứng các trường của bố mẹ & server (`weekly10`, `tasksRevision`, `timetable`, `journey`, `parentConfig`, `lastResetDate`).
 * - Từ chối TOÀN BỘ snapshot cũ (409 `STALE_AUTOSAVE`) nếu `lastResetDate` hoặc `tasksRevision` cũ hơn DB,
 *   bảo toàn 100% escrow rewards đã commit và trả `currentState` để client tự hồi phục tức thì.
 */
export async function handleGameStatePut(db, { userId, childId, incomingState, now = new Date() }) {
  const child = await assertChildOwned(db, userId, childId);
  if (!child) return { ok: false, status: 403, error: "FORBIDDEN_CHILD" };
  if (!incomingState || typeof incomingState !== "object" || Array.isArray(incomingState)) {
    return { ok: false, status: 400, error: "INVALID_STATE" };
  }

  const today = vnDateKey(now);
  const nowIso = now.toISOString();

  const existing = await db
    .prepare("SELECT state, tasks_revision, weekly10_revision, last_reset_date, updated_at FROM game_states WHERE child_id = ?")
    .bind(childId)
    .first();

  // Brand-new row INSERT (chưa có trong DB): khóa không nhận weekly10 giả, tasksRevision giả hay task đã completed sẵn
  if (!existing) {
    const cleanW10 = createDefaultWeekly10(now);
    const cleanState = {
      ...incomingState,
      weekly10: cleanW10,
      tasksRevision: 0,
      processedTaskEventIds: [],
      tasks: Array.isArray(incomingState.tasks) ? resetInsertedTasks(incomingState.tasks) : [],
    };
    const lastResetDate = typeof cleanState.lastResetDate === "string" ? cleanState.lastResetDate : "";

    const ins = await db
      .prepare(
        `INSERT OR IGNORE INTO game_states (child_id, state, tasks_revision, weekly10_revision, last_reset_date, updated_at)
         VALUES (?, ?, 0, ?, ?, ?)`
      )
      .bind(childId, JSON.stringify(cleanState), cleanW10.revision, lastResetDate, nowIso)
      .run();

    if ((ins.meta?.changes || 0) > 0) {
      return { ok: true, status: 200, state: cleanState, updatedAt: nowIso };
    }
    // Race: hàng vừa được tạo song song → rơi xuống nhánh đọc lại và kiểm tra stale
    const fresh = await db
      .prepare("SELECT state, updated_at FROM game_states WHERE child_id = ?")
      .bind(childId)
      .first();
    return {
      ok: false,
      status: 409,
      error: "STALE_AUTOSAVE",
      currentState: parseJsonSafe(fresh?.state, {}),
      updatedAt: fresh?.updated_at || nowIso,
    };
  }

  const oldState = parseJsonSafe(existing.state, {});
  const oldResetDate = typeof oldState.lastResetDate === "string" ? oldState.lastResetDate : existing.last_reset_date || "";
  const newResetDate = typeof incomingState.lastResetDate === "string" ? incomingState.lastResetDate : "";
  const oldTasksRev = Number.isInteger(oldState.tasksRevision) ? oldState.tasksRevision : existing.tasks_revision || 0;
  const newTasksRev =
    typeof incomingState.tasksRevision === "number" && Number.isFinite(incomingState.tasksRevision)
      ? Math.floor(incomingState.tasksRevision)
      : -1;
  const oldW10Rev = existing.weekly10_revision ?? oldState.weekly10?.revision ?? 0;

  // P0-02: Từ chối TOÀN BỘ snapshot cũ để 0 byte phần thưởng escrow / nhiệm vụ nào bị ghi đè!
  const isStale =
    (oldResetDate !== "" && newResetDate !== "" && newResetDate < oldResetDate) ||
    (oldResetDate !== "" && newResetDate === "" && oldResetDate === today) ||
    (oldTasksRev > 0 && newTasksRev < oldTasksRev);

  if (isStale) {
    return {
      ok: false,
      status: 409,
      error: "STALE_AUTOSAVE",
      currentState: oldState,
      updatedAt: existing.updated_at,
    };
  }

  const mergedState = {
    ...incomingState,
    // 1. weekly10 bất biến qua đường autosave
    weekly10: oldState.weekly10 && typeof oldState.weekly10 === "object" ? oldState.weekly10 : createDefaultWeekly10(now),
    // 2. Bảo vệ toàn bộ các trường cấu hình của bố mẹ & server
    tasksRevision: oldTasksRev,
    processedTaskEventIds: Array.isArray(oldState.processedTaskEventIds) ? oldState.processedTaskEventIds : [],
    ...(oldState.timetable !== undefined ? { timetable: oldState.timetable } : {}),
    ...(oldState.journey !== undefined ? { journey: oldState.journey } : {}),
    ...(oldState.parentConfig !== undefined ? { parentConfig: oldState.parentConfig } : {}),
    ...(oldResetDate !== "" ? { lastResetDate: oldResetDate } : {}),
    // 3. Sanitize tasks (khóa cấu trúc bố mẹ + habitStreak, đóng dấu completedDate = VN today)
    tasks: Array.isArray(oldState.tasks)
      ? sanitizeKidTasks(oldState.tasks, incomingState.tasks, today)
      : Array.isArray(incomingState.tasks)
      ? resetInsertedTasks(incomingState.tasks)
      : [],
  };

  const nextResetDate = typeof mergedState.lastResetDate === "string" ? mergedState.lastResetDate : "";

  // Atomic CAS trên D1: chỉ ghi nếu tasks_revision & weekly10_revision chưa bị thay đổi song song
  const upd = await db
    .prepare(
      `UPDATE game_states
       SET state = ?, last_reset_date = ?, updated_at = ?
       WHERE child_id = ? AND tasks_revision = ? AND weekly10_revision = ?`
    )
    .bind(JSON.stringify(mergedState), nextResetDate, nowIso, childId, oldTasksRev, oldW10Rev)
    .run();

  if ((upd.meta?.changes || 0) === 0) {
    const fresh = await db
      .prepare("SELECT state, updated_at FROM game_states WHERE child_id = ?")
      .bind(childId)
      .first();
    return {
      ok: false,
      status: 409,
      error: "STALE_AUTOSAVE",
      currentState: parseJsonSafe(fresh?.state, {}),
      updatedAt: fresh?.updated_at || nowIso,
    };
  }

  return { ok: true, status: 200, state: mergedState, updatedAt: nowIso };
}

/**
 * Server-Authoritative Action Dispatcher (thay thế `public.weekly10_dispatch` RPC).
 * Giữ nguyên 100% contract trả về của RPC cũ để client & tests dùng liền mạch.
 */
export async function handleWeekly10Dispatch(
  db,
  { userId, childId, action, payload = {}, expectedRevision = 0, eventId = "", parentPin = null, now = new Date() }
) {
  if (!userId) return { ok: false, error: "UNAUTHENTICATED" };

  const child = await assertChildOwned(db, userId, childId);
  if (!child) return { ok: false, error: "FORBIDDEN_CHILD" };

  if (!VALID_ACTIONS.has(action)) {
    return { ok: false, error: "INVALID_ACTION" };
  }

  if (PIN_PROTECTED_ACTIONS.has(action)) {
    const pinOk = typeof parentPin === "string" && (await verifyParentPinServer(db, userId, parentPin, now));
    if (!pinOk) {
      return { ok: false, error: "UNAUTHORIZED_PARENT_PIN" };
    }
  }

  if (action !== "ensure_week" && (!eventId || !String(eventId).trim())) {
    return { ok: false, error: "EVENT_ID_REQUIRED" };
  }

  const today = vnDateKey(now);
  const nowWeek = vnWeekKey(now);
  const nowIso = now.toISOString();

  const row = await db
    .prepare("SELECT state, tasks_revision, weekly10_revision, last_reset_date, updated_at FROM game_states WHERE child_id = ?")
    .bind(childId)
    .first();

  let rowExisted = Boolean(row);
  let state;
  if (!row) {
    if (action === "sync_parent_tasks" && payload?.initialState && typeof payload.initialState === "object") {
      state = {
        ...payload.initialState,
        weekly10: createDefaultWeekly10(now),
        tasksRevision: 0,
        processedTaskEventIds: [],
      };
    } else {
      return { ok: false, error: "STATE_NOT_FOUND" };
    }
  } else {
    state = parseJsonSafe(row.state, {});
  }

  const curTasksRev = row ? row.tasks_revision ?? state.tasksRevision ?? 0 : 0;
  const curW10Rev = row ? row.weekly10_revision ?? state.weekly10?.revision ?? 0 : 0;

  // ============================================================
  // 1. `sync_parent_tasks` — Cấu hình nhiệm vụ / TKB / Lộ trình / Onboarding (PIN + CAS)
  // ============================================================
  if (action === "sync_parent_tasks") {
    if (!Array.isArray(payload?.tasks)) {
      return { ok: false, error: "INVALID_TASKS_PAYLOAD" };
    }

    const taskEventIds = Array.isArray(state.processedTaskEventIds) ? state.processedTaskEventIds : [];
    if (taskEventIds.includes(eventId)) {
      return {
        ok: false,
        error: "DUPLICATE_EVENT",
        current_tasks_revision: curTasksRev,
        current_tasks: Array.isArray(state.tasks) ? state.tasks : [],
      };
    }

    if (curTasksRev !== (Number.isInteger(expectedRevision) ? expectedRevision : -1)) {
      return {
        ok: false,
        error: "CONFLICT_STALE_TASKS_REVISION",
        current_tasks_revision: curTasksRev,
        current_tasks: Array.isArray(state.tasks) ? state.tasks : [],
        current_timetable: state.timetable,
        current_journey: state.journey,
      };
    }

    const oldTasksById = new Map(
      (Array.isArray(state.tasks) ? state.tasks : [])
        .filter((t) => t && typeof t === "object" && t.id)
        .map((t) => [String(t.id), t])
    );

    const sanitizedTasks = payload.tasks
      .filter((t) => t && typeof t === "object")
      .map((t) => {
        if (t.completed) {
          const prev = t.id ? oldTasksById.get(String(t.id)) : null;
          const completedDate = prev?.completed ? prev.completedDate || "" : today;
          return { ...t, completedDate };
        }
        return { ...t, completedDate: "" };
      });

    const nextTasksRev = curTasksRev + 1;
    const nextW10 = state.weekly10 && typeof state.weekly10 === "object" ? state.weekly10 : createDefaultWeekly10(now);
    const nextState = {
      ...state,
      tasks: sanitizedTasks,
      tasksRevision: nextTasksRev,
      processedTaskEventIds: appendEventId(taskEventIds, eventId),
      weekly10: nextW10,
      ...(payload.timetable !== undefined ? { timetable: payload.timetable } : {}),
      ...(payload.journey !== undefined ? { journey: payload.journey } : {}),
      ...(Array.isArray(payload.rewards) ? { rewards: payload.rewards } : {}),
      ...(payload.parentConfig && typeof payload.parentConfig === "object" ? { parentConfig: payload.parentConfig } : {}),
      ...(payload.allowance && typeof payload.allowance === "object" ? { allowance: payload.allowance } : {}),
      ...(payload.onboardingCompleted !== undefined ? { onboardingCompleted: payload.onboardingCompleted } : {}),
      ...(payload.birthYear !== undefined ? { birthYear: payload.birthYear } : {}),
      ...(Array.isArray(payload.pets) ? { pets: payload.pets } : {}),
      ...(payload.activePet !== undefined ? { activePet: payload.activePet } : {}),
    };
    const nextResetDate = typeof nextState.lastResetDate === "string" ? nextState.lastResetDate : "";

    if (rowExisted) {
      const upd = await db
        .prepare(
          `UPDATE game_states
           SET state = ?, tasks_revision = ?, weekly10_revision = ?, last_reset_date = ?, updated_at = ?
           WHERE child_id = ? AND tasks_revision = ?`
        )
        .bind(JSON.stringify(nextState), nextTasksRev, nextW10.revision ?? curW10Rev, nextResetDate, nowIso, childId, curTasksRev)
        .run();

      if ((upd.meta?.changes || 0) === 0) {
        const fresh = await db.prepare("SELECT state, tasks_revision FROM game_states WHERE child_id = ?").bind(childId).first();
        const freshState = parseJsonSafe(fresh?.state, {});
        return {
          ok: false,
          error: "CONFLICT_STALE_TASKS_REVISION",
          current_tasks_revision: fresh?.tasks_revision ?? freshState.tasksRevision ?? 0,
          current_tasks: Array.isArray(freshState.tasks) ? freshState.tasks : [],
          current_timetable: freshState.timetable,
          current_journey: freshState.journey,
        };
      }
    } else {
      const ins = await db
        .prepare(
          `INSERT OR IGNORE INTO game_states (child_id, state, tasks_revision, weekly10_revision, last_reset_date, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .bind(childId, JSON.stringify(nextState), nextTasksRev, nextW10.revision ?? 0, nextResetDate, nowIso)
        .run();
      if ((ins.meta?.changes || 0) === 0) {
        const fresh = await db.prepare("SELECT state, tasks_revision FROM game_states WHERE child_id = ?").bind(childId).first();
        const freshState = parseJsonSafe(fresh?.state, {});
        return {
          ok: false,
          error: "CONFLICT_STALE_TASKS_REVISION",
          current_tasks_revision: fresh?.tasks_revision ?? 0,
          current_tasks: Array.isArray(freshState.tasks) ? freshState.tasks : [],
        };
      }
    }

    return {
      ok: true,
      tasks: sanitizedTasks,
      tasksRevision: nextTasksRev,
      weekly10: nextW10,
      _committedState: nextState,
      _updatedAt: nowIso,
    };
  }

  // ============================================================
  // 2. `apply_daily_reset` — Server-Authoritative Daily Reset (Escrow + 12/12 Journey + Timetable + CAS)
  // ============================================================
  if (action === "apply_daily_reset") {
    const taskEventIds = Array.isArray(state.processedTaskEventIds) ? state.processedTaskEventIds : [];

    // Đã reset ngày hôm nay -> noop và đồng bộ snapshot escrow/journey hiện tại (0 double credit!)
    if ((state.lastResetDate || "") === today) {
      return {
        ok: true,
        noop: true,
        lastResetDate: today,
        tasks: Array.isArray(state.tasks) ? state.tasks : [],
        tasksRevision: curTasksRev,
        points: state.points,
        heroCoins: state.heroCoins,
        trustScore: state.trustScore,
        treeGrowth: state.treeGrowth,
        allowance: state.allowance,
        rewards: Array.isArray(state.rewards) ? state.rewards : [],
        journey: state.journey ?? null,
        journeysCompleted: Array.isArray(state.journeysCompleted) ? state.journeysCompleted : [],
        lastJourneyCompleted: state.lastJourneyCompleted ?? null,
      };
    }

    if (taskEventIds.includes(eventId)) {
      return {
        ok: false,
        error: "DUPLICATE_EVENT",
        current_tasks_revision: curTasksRev,
        current_tasks: Array.isArray(state.tasks) ? state.tasks : [],
        current_last_reset_date: state.lastResetDate || "",
      };
    }

    if (curTasksRev !== (Number.isInteger(expectedRevision) ? expectedRevision : -1)) {
      return {
        ok: false,
        error: "CONFLICT_STALE_TASKS_REVISION",
        current_tasks_revision: curTasksRev,
        current_tasks: Array.isArray(state.tasks) ? state.tasks : [],
        current_timetable: state.timetable,
        current_journey: state.journey,
        current_last_reset_date: state.lastResetDate || "",
      };
    }

    // Fail-closed nếu Lộ Trình đang kích hoạt mang ID lạ không thuộc JOURNEY_CATALOG và sắp chuyển stage
    const activeJourney = state.journey && typeof state.journey === "object" ? state.journey : null;
    if (activeJourney?.id && !getJourneyById(activeJourney.id)) {
      const nextDay = (activeJourney.dayInStage || 0) + 1;
      if (nextDay >= JOURNEY_STAGE_DAYS && (activeJourney.stage || 0) < 2) {
        return { ok: false, error: "UNKNOWN_JOURNEY_ID" };
      }
    }

    // Step 0: Tự động duyệt toàn bộ escrow `approval === 'pending'` dùng CHÍNH `economy.approveAllPending`
    const prePoints = Number(state.points) || 0;
    const preCoins = Number(state.heroCoins) || 0;
    const baseForSettle = {
      ...state,
      tasks: Array.isArray(state.tasks) ? state.tasks : [],
      points: prePoints,
      heroCoins: preCoins,
      trustScore: Number.isFinite(state.trustScore) ? state.trustScore : 50,
      treeGrowth: Number(state.treeGrowth) || 0,
    };
    const { state: settled, result: approveRes } = approveAllPending(baseForSettle, { auto: true, now: now.getTime() });
    const releasedPoints = (settled.points || 0) - prePoints;
    const releasedCoins = (settled.heroCoins || 0) - preCoins;
    const pendingApprovedCount = approveRes.count || 0;

    // Lazy-roll chu kỳ quỹ xu nếu cần (giữ đúng kỳ tuần/tháng hiện tại)
    const allowancePeriod = settled.parentConfig?.allowancePeriod || "week";
    const allowanceKey = allowancePeriod === "month" ? today.slice(0, 7) : nowWeek;
    const curAllowance = settled.allowance || { periodKey: "", earnedCoins: 0 };
    const rolledAllowance =
      curAllowance.periodKey === allowanceKey
        ? curAllowance
        : { periodKey: computePeriodKey(allowancePeriod, now), earnedCoins: 0 };

    // Step 1: Tiến Lộ Trình bằng CHÍNH `advanceJourneyDaily` từ `journeys.js` (100% từ JOURNEY_CATALOG, ZERO tin payload!)
    const journeyed = advanceJourneyDaily({ ...settled, allowance: rolledAllowance });

    // Step 2: Habit streak + graduation đúng GRADUATION_DAYS (30) — không bao giờ để dropReason xóa việc bố mẹ!
    const nextTasksBase = (Array.isArray(journeyed.tasks) ? journeyed.tasks : [])
      .filter((t) => t && typeof t === "object" && t.source !== "timetable")
      .map((t) => {
        const nextHabitStreak = t.completed ? (t.habitStreak || 0) + 1 : 0;
        const nextMissStreak = t.completed
          ? 0
          : isConsciouslyHandled(t)
          ? t.missStreak || 0
          : Math.max(0, (t.missStreak || 0) + 1);
        return { ...t, habitStreak: nextHabitStreak, missStreak: nextMissStreak };
      })
      .filter((t) => (t.habitStreak || 0) < GRADUATION_DAYS)
      .map((t) => {
        const cleaned = clearRescue(t);
        delete cleaned.approval;
        delete cleaned.wasApprovedToday;
        delete cleaned.dropReason;
        return {
          ...cleaned,
          completed: false,
          completedDate: "",
          pendingPoints: 0,
          earnedPoints: 0,
          earnedCoinReward: 0,
          earnedEnergy: 0,
          wasRejected: false,
          rejectReason: null,
          focusEarnedToday: false,
        };
      });

    // Step 3: Server tự sinh nhiệm vụ Thời Khóa Biểu ngày mới bằng CHÍNH `generateTimetableTasks`
    const ttTasks = generateTimetableTasks(state.timetable, now);
    const seenIds = new Set(nextTasksBase.map((t) => t.id));
    const finalTasks = [...nextTasksBase];
    for (const tt of ttTasks) {
      if (tt?.id && !seenIds.has(tt.id)) {
        seenIds.add(tt.id);
        finalTasks.push(tt);
      }
    }

    // Step 4: Reset cờ `parentApproved` hàng ngày của rewards
    const nextRewards = (Array.isArray(state.rewards) ? state.rewards : []).map((r) =>
      r && typeof r === "object" ? { ...r, parentApproved: false } : r
    );

    const nextTasksRev = curTasksRev + 1;
    const nextState = {
      ...state,
      // Các field server-authoritative (KHÔNG BAO GIỜ chạm `parentConfig` hoặc `weekly10`)
      tasks: finalTasks,
      lastResetDate: today,
      tasksRevision: nextTasksRev,
      processedTaskEventIds: appendEventId(taskEventIds, eventId),
      points: settled.points,
      heroCoins: settled.heroCoins,
      trustScore: settled.trustScore,
      treeGrowth: settled.treeGrowth,
      allowance: rolledAllowance,
      rewards: nextRewards,
      journey: journeyed.journey ?? null,
      journeysCompleted: Array.isArray(journeyed.journeysCompleted) ? journeyed.journeysCompleted : state.journeysCompleted || [],
      lastJourneyCompleted: journeyed.lastJourneyCompleted ?? state.lastJourneyCompleted ?? null,
      // Chỉ nhận các field runtime không đặc quyền từ payload
      ...(typeof payload.streak === "number" ? { streak: payload.streak } : {}),
      ...(typeof payload.streakFreezes === "number" ? { streakFreezes: payload.streakFreezes } : {}),
      ...(payload.lastFreezeUsed !== undefined ? { lastFreezeUsed: payload.lastFreezeUsed } : {}),
      ...(Array.isArray(payload.history) ? { history: payload.history } : {}),
      ...(Array.isArray(payload.graduatedHabits) ? { graduatedHabits: payload.graduatedHabits } : {}),
      ...(payload.lastGraduation !== undefined ? { lastGraduation: payload.lastGraduation } : {}),
      ...(typeof payload.energy === "number" ? { energy: payload.energy } : {}),
      ...(Array.isArray(payload.pets) ? { pets: payload.pets } : {}),
      ...(typeof payload.bossHp === "number" ? { bossHp: payload.bossHp } : {}),
      ...(typeof payload.bossDefeated === "boolean" ? { bossDefeated: payload.bossDefeated } : {}),
      approvalNudges: [],
      screenMinutesUsedToday: 0,
      remindersToday: 0,
      todayReview: null,
    };

    const upd = await db
      .prepare(
        `UPDATE game_states
         SET state = ?, tasks_revision = ?, last_reset_date = ?, updated_at = ?
         WHERE child_id = ? AND tasks_revision = ? AND last_reset_date <> ?`
      )
      .bind(JSON.stringify(nextState), nextTasksRev, today, nowIso, childId, curTasksRev, today)
      .run();

    if ((upd.meta?.changes || 0) === 0) {
      const fresh = await db
        .prepare("SELECT state, tasks_revision, last_reset_date FROM game_states WHERE child_id = ?")
        .bind(childId)
        .first();
      const freshState = parseJsonSafe(fresh?.state, {});
      if ((fresh?.last_reset_date || freshState.lastResetDate || "") === today) {
        return {
          ok: true,
          noop: true,
          lastResetDate: today,
          tasks: Array.isArray(freshState.tasks) ? freshState.tasks : [],
          tasksRevision: fresh?.tasks_revision ?? freshState.tasksRevision ?? curTasksRev,
          points: freshState.points,
          heroCoins: freshState.heroCoins,
          trustScore: freshState.trustScore,
          treeGrowth: freshState.treeGrowth,
          allowance: freshState.allowance,
          rewards: Array.isArray(freshState.rewards) ? freshState.rewards : [],
          journey: freshState.journey ?? null,
          journeysCompleted: Array.isArray(freshState.journeysCompleted) ? freshState.journeysCompleted : [],
          lastJourneyCompleted: freshState.lastJourneyCompleted ?? null,
        };
      }
      return {
        ok: false,
        error: "CONFLICT_STALE_TASKS_REVISION",
        current_tasks_revision: fresh?.tasks_revision ?? freshState.tasksRevision ?? 0,
        current_tasks: Array.isArray(freshState.tasks) ? freshState.tasks : [],
        current_timetable: freshState.timetable,
        current_journey: freshState.journey,
        current_last_reset_date: fresh?.last_reset_date || freshState.lastResetDate || "",
      };
    }

    return {
      ok: true,
      lastResetDate: today,
      tasks: finalTasks,
      tasksRevision: nextTasksRev,
      points: nextState.points,
      heroCoins: nextState.heroCoins,
      trustScore: nextState.trustScore,
      treeGrowth: nextState.treeGrowth,
      allowance: nextState.allowance,
      rewards: nextRewards,
      releasedPoints,
      releasedCoins,
      pendingApprovedCount,
      journey: nextState.journey,
      journeysCompleted: nextState.journeysCompleted,
      lastJourneyCompleted: nextState.lastJourneyCompleted,
      streak: nextState.streak,
      streakFreezes: nextState.streakFreezes,
      history: nextState.history || [],
      graduatedHabits: nextState.graduatedHabits || [],
      lastGraduation: nextState.lastGraduation ?? null,
      energy: nextState.energy,
      pets: nextState.pets || [],
      bossHp: nextState.bossHp,
      bossDefeated: nextState.bossDefeated,
      _committedState: nextState,
      _updatedAt: nowIso,
    };
  }

  // ============================================================
  // 3. Toàn bộ 10 actions của Weekly 10 PA3 (dùng trực tiếp `weekly10.js` + CAS trên `weekly10_revision`)
  // ============================================================
  const curW = normalizeWeekly10(state.weekly10, now);
  const wRevision = curW.revision;

  if (eventId && curW.processedEventIds.includes(eventId)) {
    return { ok: false, error: "DUPLICATE_EVENT", current_weekly10: curW };
  }

  if (action !== "ensure_week" && wRevision !== (Number.isInteger(expectedRevision) ? expectedRevision : -1)) {
    return {
      ok: false,
      error: "CONFLICT_STALE_REVISION",
      current_revision: wRevision,
      current_weekly10: curW,
    };
  }

  const baseState = { ...state, weekly10: curW };
  let nextW = curW;
  let meta = {};

  if (action === "ensure_week") {
    if (curW.weekKey >= nowWeek && state.weekly10) {
      return { ok: true, noop: true, weekly10: curW };
    }
    const ensured = ensureWeekly10Week(baseState, now);
    nextW = ensured.weekly10;
    meta = { rolledTo: nowWeek };
  } else if (action === "request_repair") {
    const out = requestWeekly10Repair(baseState, { slipId: payload?.slipId }, now);
    if (!out.result.success) return { ok: false, error: out.result.error, current_weekly10: curW };
    nextW = { ...out.state.weekly10, processedEventIds: appendEventId(out.state.weekly10.processedEventIds, eventId) };
    meta = { pendingRepair: out.result.pendingRepair };
  } else if (action === "record_independent_day") {
    if (curW.lastIndependentDate === today) {
      return { ok: true, noop: true, weekly10: curW };
    }
    const tasks = Array.isArray(state.tasks) ? state.tasks : [];
    const dueToday = tasks.filter((t) => taskAppliesToDate(t, now));
    if (dueToday.length === 0 || !dueToday.every((t) => Boolean(t.completed) && t.completedDate === today)) {
      return { ok: false, error: "TASKS_NOT_ALL_DONE", current_weekly10: curW };
    }
    const updated = recordIndependentDay(baseState, tasks, now);
    nextW = { ...updated.weekly10, processedEventIds: appendEventId(updated.weekly10.processedEventIds, eventId) };
    meta = { independentDays: nextW.independentDays };
  } else if (action === "record_violation") {
    const out = recordWeekly10Violation(baseState, { ruleId: payload?.ruleId, actor: "parent", eventId }, now);
    if (!out.result.success) return { ok: false, error: out.result.error, current_weekly10: curW };
    nextW = out.state.weekly10;
    meta = { kind: out.result.kind, shares: out.result.shares, ...(out.result.slip ? { slip: out.result.slip } : {}) };
  } else if (action === "undo_last_event") {
    const out = undoLastWeekly10Event(baseState, { actor: "parent" }, now);
    if (!out.result.success) return { ok: false, error: out.result.error, current_weekly10: curW };
    nextW = { ...out.state.weekly10, processedEventIds: appendEventId(out.state.weekly10.processedEventIds, eventId) };
    meta = { undone: out.result.undone, ...(out.result.shares !== undefined ? { shares: out.result.shares } : {}) };
  } else if (action === "approve_repair") {
    const out = approveWeekly10Repair(baseState, { actor: "parent", eventId }, now);
    if (!out.result.success) return { ok: false, error: out.result.error, current_weekly10: curW };
    nextW = out.state.weekly10;
    meta = { shares: out.result.shares };
  } else if (action === "reject_repair") {
    const out = rejectWeekly10Repair(baseState, { actor: "parent" }, now);
    if (!out.result.success) return { ok: false, error: out.result.error, current_weekly10: curW };
    nextW = { ...out.state.weekly10, processedEventIds: appendEventId(out.state.weekly10.processedEventIds, eventId) };
  } else if (action === "settle_week") {
    const out = settleWeekly10(
      baseState,
      { actor: "parent", eventId, target: payload?.target || "current", weekKey: payload?.weekKey || "" },
      now
    );
    if (!out.result.success) return { ok: false, error: out.result.error, current_weekly10: curW };
    nextW = out.state.weekly10;
    meta = {
      settledWeekKey: out.result.settledWeekKey,
      settledPrevious: out.result.settledPrevious,
      payout: out.result.payout,
      overflowDiscarded: out.result.overflowDiscarded,
      cardWaitingClaim: out.result.cardWaitingClaim,
    };
  } else if (action === "claim_stamp_card") {
    const out = claimWeekly10StampCard(baseState, { actor: "parent", eventId }, now);
    if (!out.result.success) return { ok: false, error: out.result.error, current_weekly10: curW };
    nextW = out.state.weekly10;
    meta = { claimedTitle: out.result.claimedTitle };
  } else if (action === "update_config") {
    const patch = payload?.patch && typeof payload.patch === "object" ? payload.patch : payload || {};
    const out = updateWeekly10Config(
      baseState,
      { actor: "parent", patch, deferToNextWeek: Boolean(payload?.deferToNextWeek) },
      now
    );
    if (!out.result.success) return { ok: false, error: out.result.error, current_weekly10: curW };
    nextW = { ...out.state.weekly10, processedEventIds: appendEventId(out.state.weekly10.processedEventIds, eventId) };
    meta = { deferredToNextWeek: out.result.deferredToNextWeek };
  }

  const nextState = { ...state, weekly10: nextW };

  // Atomic Optimistic CAS trên `weekly10_revision`
  const upd = await db
    .prepare(
      `UPDATE game_states
       SET state = ?, weekly10_revision = ?, updated_at = ?
       WHERE child_id = ? AND weekly10_revision = ?`
    )
    .bind(JSON.stringify(nextState), nextW.revision, nowIso, childId, curW10Rev)
    .run();

  if ((upd.meta?.changes || 0) === 0) {
    const fresh = await db.prepare("SELECT state, weekly10_revision FROM game_states WHERE child_id = ?").bind(childId).first();
    const freshState = parseJsonSafe(fresh?.state, {});
    const freshW = normalizeWeekly10(freshState.weekly10, now);
    return {
      ok: false,
      error: "CONFLICT_STALE_REVISION",
      current_revision: fresh?.weekly10_revision ?? freshW.revision,
      current_weekly10: freshW,
    };
  }

  return {
    ok: true,
    weekly10: nextW,
    meta,
    _committedState: nextState,
    _updatedAt: nowIso,
  };
}
