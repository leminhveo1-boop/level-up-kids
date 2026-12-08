/**
 * Weekly 10 & Parent Tasks Server-Authoritative Persistence Adapter.
 *
 * - Cloud child: MỌI thao tác `weekly10` (Kid + Parent) và mọi thay đổi cấu hình bổn phận
 *   (`sync_parent_tasks`: Planner, Onboarding, Journey, Timetable) đều đi qua RPC
 *   `weekly10_dispatch(...)` với FOR UPDATE + CAS + Idempotency + verify_parent_pin().
 * - P0-01 / P0-02: Pure functional state mergers bảo vệ cả RPC lẫn Realtime chống ghi đè
 *   chéo hồ sơ trẻ (A -> B) và từ chối toàn bộ stale payload có revision cũ hơn.
 */

import { normalizeWeekly10 } from "./weekly10";

async function callWeekly10Server(rpcClient, params) {
  if (rpcClient && typeof rpcClient.rpc === "function") {
    return rpcClient.rpc("weekly10_dispatch", params);
  }
  try {
    const res = await fetch("/api/weekly10/dispatch", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok && !data) {
      return { data: null, error: { message: `HTTP_${res.status}` } };
    }
    return { data, error: null };
  } catch (err) {
    return { data: null, error: { message: err?.message || "NETWORK_ERROR" } };
  }
}

const PARENT_ONLY_ACTIONS = new Set([
  "record_violation",
  "undo_last_event",
  "approve_repair",
  "reject_repair",
  "settle_week",
  "claim_stamp_card",
  "update_config",
  "sync_parent_tasks",
]);

/**
 * P0-01: Chỉ merge `weekly10` đã commit từ server vào state hiện tại bằng functional updater,
 * tuyệt đối không ghi đè toàn bộ state từ snapshot trước `await`.
 * Từ chối nếu hồ sơ trẻ (`childId`) hoặc session generation đã đổi, hoặc revision phản hồi cũ hơn.
 */
export function mergeCommittedWeekly10State(
  currentState,
  committedWeekly10,
  { expectedChildId, currentChildId, expectedGen, currentGen, now = new Date() } = {}
) {
  if (!currentState || !committedWeekly10) return currentState;
  if (expectedChildId !== currentChildId || expectedGen !== currentGen) return currentState;
  const curRev = Number.isInteger(currentState.weekly10?.revision) ? currentState.weekly10.revision : -1;
  const normalized = normalizeWeekly10(committedWeekly10, now);
  if (normalized.revision < curRev) return currentState;
  return { ...currentState, weekly10: normalized };
}

/**
 * P0-02 (C5/C6): Pure guard khi merge committedPatch / conflictPatch của cấu hình kế hoạch / Daily Reset.
 * - Từ chối nếu hồ sơ trẻ/generation đã đổi HOẶC patch mang `tasksRevision` cũ hơn state hiện tại.
 * - KHÔNG BAO GIỜ ghi đè `weekly10` (bảo toàn mọi thay đổi weekly10 xảy ra song song lúc RPC đang pending).
 */
export function mergeCommittedTasksPatch(
  currentState,
  patch,
  { expectedChildId, currentChildId, expectedGen, currentGen } = {}
) {
  if (!currentState || !patch || typeof patch !== "object") return currentState;
  if (expectedChildId !== currentChildId || expectedGen !== currentGen) return currentState;
  const curTasksRev = Number.isInteger(currentState.tasksRevision) ? currentState.tasksRevision : 0;
  const nextTasksRev = Number.isInteger(patch.tasksRevision) ? patch.tasksRevision : -1;
  if (nextTasksRev < curTasksRev) return currentState;
  const { weekly10: _neverOverwriteWeekly10, ...safePatch } = patch;
  return { ...currentState, ...safePatch };
}

/**
 * P0-01 + P0-02 (C6): Gửi daily reset lên server RPC `apply_daily_reset` (không cần PIN, có CAS `tasksRevision`).
 * CHỈ trả các field Daily Reset đã được server xác nhận — KHÔNG spread `...resetState`, KHÔNG đụng `weekly10` hay `parentConfig`!
 */
export async function dispatchDailyReset({
  supabase,
  isCloudChild,
  childId,
  prevState,
  resetState,
  eventId,
}) {
  if (!prevState || !resetState) {
    return { result: { success: false, error: "NO_STATE" } };
  }

  const curTasksRev = Number.isInteger(prevState.tasksRevision) ? prevState.tasksRevision : 0;
  const buildLocalDailyFields = (s, rev) => ({
    lastResetDate: s.lastResetDate,
    tasks: s.tasks,
    tasksRevision: rev,
    points: s.points,
    heroCoins: s.heroCoins,
    trustScore: s.trustScore,
    treeGrowth: s.treeGrowth,
    allowance: s.allowance,
    rewards: s.rewards,
    journey: s.journey,
    streak: s.streak,
    streakFreezes: s.streakFreezes,
    lastFreezeUsed: s.lastFreezeUsed,
    history: s.history,
    graduatedHabits: s.graduatedHabits,
    lastGraduation: s.lastGraduation,
    journeysCompleted: s.journeysCompleted,
    lastJourneyCompleted: s.lastJourneyCompleted,
    energy: s.energy,
    pets: s.pets,
    bossHp: s.bossHp,
    bossDefeated: s.bossDefeated,
    approvalNudges: [],
    screenMinutesUsedToday: 0,
    remindersToday: 0,
    todayReview: null,
  });

  if (!isCloudChild) {
    return {
      committedPatch: buildLocalDailyFields(resetState, curTasksRev + 1),
      result: { success: true, tasksRevision: curTasksRev + 1 },
    };
  }

  const payload = {
    tasks: resetState.tasks,
    streak: resetState.streak,
    streakFreezes: resetState.streakFreezes,
    lastFreezeUsed: resetState.lastFreezeUsed,
    history: resetState.history,
    graduatedHabits: resetState.graduatedHabits,
    lastGraduation: resetState.lastGraduation,
    journey: resetState.journey,
    journeysCompleted: resetState.journeysCompleted,
    lastJourneyCompleted: resetState.lastJourneyCompleted,
    allowance: resetState.allowance,
    energy: resetState.energy,
    pets: resetState.pets,
    bossHp: resetState.bossHp,
    bossDefeated: resetState.bossDefeated,
  };

  const { data, error } = await callWeekly10Server(supabase, {
    p_child_id: childId,
    p_action: "apply_daily_reset",
    p_payload: payload,
    p_expected_revision: curTasksRev,
    p_event_id: eventId || "",
    p_parent_pin: null,
  });

  if (error) {
    return { result: { success: false, error: "RPC_TRANSPORT_ERROR", message: error.message } };
  }
  if (!data?.ok) {
    const hasConflictSnapshot = Array.isArray(data?.current_tasks) && Number.isInteger(data?.current_tasks_revision);
    return {
      syncedFromServer: hasConflictSnapshot,
      conflictPatch: hasConflictSnapshot
        ? {
            tasks: data.current_tasks,
            tasksRevision: data.current_tasks_revision,
            ...(data.current_timetable !== undefined ? { timetable: data.current_timetable } : {}),
            ...(data.current_journey !== undefined ? { journey: data.current_journey } : {}),
            ...(data.current_last_reset_date ? { lastResetDate: data.current_last_reset_date } : {}),
          }
        : null,
      result: {
        success: false,
        error: data?.error || "RPC_REJECTED",
        currentTasksRevision: data?.current_tasks_revision,
        currentLastResetDate: data?.current_last_reset_date,
      },
    };
  }

  const nextTasksRev = Number.isInteger(data.tasksRevision) ? data.tasksRevision : curTasksRev;
  if (data.noop) {
    return {
      committedPatch: {
        lastResetDate: data.lastResetDate,
        tasks: Array.isArray(data.tasks) ? data.tasks : prevState.tasks,
        tasksRevision: nextTasksRev,
        ...(data.points !== undefined ? { points: data.points } : {}),
        ...(data.heroCoins !== undefined ? { heroCoins: data.heroCoins } : {}),
        ...(data.trustScore !== undefined ? { trustScore: data.trustScore } : {}),
        ...(data.treeGrowth !== undefined ? { treeGrowth: data.treeGrowth } : {}),
        ...(data.allowance !== undefined ? { allowance: data.allowance } : {}),
        ...(Array.isArray(data.rewards) ? { rewards: data.rewards } : {}),
        ...(data.journey !== undefined ? { journey: data.journey } : {}),
        ...(Array.isArray(data.journeysCompleted) ? { journeysCompleted: data.journeysCompleted } : {}),
        ...(data.lastJourneyCompleted !== undefined ? { lastJourneyCompleted: data.lastJourneyCompleted } : {}),
      },
      result: { success: true, noop: true, tasksRevision: nextTasksRev },
    };
  }

  // Chỉ merge đúng các field Daily Reset & escrow rewards ĐÃ ĐƯỢC SERVER XÁC NHẬN (không bao giờ spread resetState hay ghi đè weekly10)
  return {
    committedPatch: {
      lastResetDate: data.lastResetDate,
      tasks: Array.isArray(data.tasks) ? data.tasks : prevState.tasks,
      tasksRevision: nextTasksRev,
      ...(data.points !== undefined ? { points: data.points } : {}),
      ...(data.heroCoins !== undefined ? { heroCoins: data.heroCoins } : {}),
      ...(data.trustScore !== undefined ? { trustScore: data.trustScore } : {}),
      ...(data.treeGrowth !== undefined ? { treeGrowth: data.treeGrowth } : {}),
      ...(data.allowance !== undefined ? { allowance: data.allowance } : {}),
      ...(Array.isArray(data.rewards) ? { rewards: data.rewards } : {}),
      ...(data.journey !== undefined ? { journey: data.journey } : {}),
      ...(data.streak !== undefined ? { streak: data.streak } : {}),
      ...(data.streakFreezes !== undefined ? { streakFreezes: data.streakFreezes } : {}),
      ...(Array.isArray(data.history) ? { history: data.history } : {}),
      ...(Array.isArray(data.graduatedHabits) ? { graduatedHabits: data.graduatedHabits } : {}),
      ...(data.lastGraduation !== undefined ? { lastGraduation: data.lastGraduation } : {}),
      ...(Array.isArray(data.journeysCompleted) ? { journeysCompleted: data.journeysCompleted } : {}),
      ...(data.lastJourneyCompleted !== undefined ? { lastJourneyCompleted: data.lastJourneyCompleted } : {}),
      ...(data.energy !== undefined ? { energy: data.energy } : {}),
      ...(Array.isArray(data.pets) ? { pets: data.pets } : {}),
      ...(data.bossHp !== undefined ? { bossHp: data.bossHp } : {}),
      ...(data.bossDefeated !== undefined ? { bossDefeated: data.bossDefeated } : {}),
      approvalNudges: [],
      screenMinutesUsedToday: 0,
      remindersToday: 0,
      todayReview: null,
    },
    result: {
      success: true,
      committedByServer: true,
      tasksRevision: nextTasksRev,
      releasedPoints: data.releasedPoints || 0,
      releasedCoins: data.releasedCoins || 0,
      pendingApprovedCount: data.pendingApprovedCount || 0,
    },
  };
}

/**
 * P0-02 (C7): Thực thi Daily Reset với cơ chế bounded retry (tối đa `maxRetries = 2` lần)
 * sau `CONFLICT_STALE_TASKS_REVISION`: đồng bộ revision mới nhất từ server, recompute `resetState`,
 * dừng ngay nếu server đã reset ngày hôm nay (`currentLastResetDate === todayStr`) — đảm bảo không cấp thưởng 2 lần.
 */
export async function runDailyResetWithBoundedRetry({
  supabase,
  isCloudChild,
  childId,
  initialState,
  todayStr,
  computeResetState,
  maxRetries = 2,
}) {
  let working = initialState;
  let attempts = 0;

  while (attempts <= maxRetries) {
    attempts += 1;
    const resetState = { ...computeResetState(working), lastResetDate: todayStr };
    const res = await dispatchDailyReset({
      supabase,
      isCloudChild,
      childId,
      prevState: working,
      resetState,
      eventId: `daily_reset_${todayStr}_a${attempts}`,
    });

    if (res.result?.success) {
      return { ...res, attempts };
    }

    if (res.result?.error === "CONFLICT_STALE_TASKS_REVISION" && res.syncedFromServer && res.conflictPatch) {
      working = { ...working, ...res.conflictPatch };
      if (res.result?.currentLastResetDate === todayStr) {
        // Server đã reset ngày hôm nay bởi thiết bị khác → dừng ngay, không retry, không cấp thưởng lặp
        return {
          syncedFromServer: true,
          committedPatch: res.conflictPatch,
          result: { success: true, noop: true, tasksRevision: res.conflictPatch.tasksRevision },
          attempts,
        };
      }
      continue;
    }

    return { ...res, attempts };
  }

  return {
    syncedFromServer: true,
    conflictPatch: { tasks: working.tasks, tasksRevision: working.tasksRevision },
    result: { success: false, error: "MAX_DAILY_RESET_RETRIES_EXCEEDED" },
    attempts,
  };
}

/**
 * P0-02 (C4): Pure guard cho Realtime postgres_changes payload.
 * - Từ chối ngay nếu sự kiện thuộc hồ sơ trẻ/generation khác (bé A đến muộn sau khi đổi sang bé B).
 * - Từ chối nếu savedAt không mới hơn lần ghi cuối.
 * - Từ chối TOÀN BỘ stale payload nếu remote `weekly10.revision` < current `weekly10.revision`
 *   HOẶC remote `tasksRevision` < current `tasksRevision` (không thay bất kỳ field nào bằng payload cũ!).
 */
export function mergeRealtimeRemoteState(
  prevState,
  remoteState,
  { expectedChildId, currentChildId, expectedGen, currentGen, lastSavedAt = 0, migrateFn = (x) => x } = {}
) {
  if (!prevState || !remoteState || typeof remoteState !== "object") {
    return { state: prevState, applied: false };
  }
  if (expectedChildId !== currentChildId || expectedGen !== currentGen) {
    return { state: prevState, applied: false };
  }
  const remoteSavedAt = Number(remoteState.savedAt || 0);
  if (remoteSavedAt <= Number(lastSavedAt || 0)) {
    return { state: prevState, applied: false };
  }

  const migrated = migrateFn(remoteState);
  const prevW10Rev = Number.isInteger(prevState.weekly10?.revision) ? prevState.weekly10.revision : -1;
  const remoteW10Rev = Number.isInteger(migrated?.weekly10?.revision) ? migrated.weekly10.revision : 0;
  if (remoteW10Rev < prevW10Rev) {
    return { state: prevState, applied: false };
  }

  const prevTasksRev = Number.isInteger(prevState.tasksRevision) ? prevState.tasksRevision : 0;
  const remoteTasksRev = Number.isInteger(migrated?.tasksRevision) ? migrated.tasksRevision : 0;
  if (remoteTasksRev < prevTasksRev) {
    return { state: prevState, applied: false };
  }

  return { state: migrated, applied: true, savedAt: remoteSavedAt || Date.now() };
}

/**
 * Dispatch một action weekly10 lên server RPC (cloud) hoặc local engine (demo/local).
 */
export async function dispatchWeekly10Action({
  supabase,
  isCloudChild,
  childId,
  action,
  payload = {},
  parentPin = null,
  prevState,
  eventId,
  localMutateFn,
  now = new Date(),
}) {
  if (!prevState) {
    return { state: prevState, result: { success: false, error: "NO_STATE" } };
  }

  // Local-only hoặc Demo child: thực thi pure domain engine cục bộ
  if (!isCloudChild) {
    if (typeof localMutateFn !== "function") {
      return { state: prevState, result: { success: false, error: "MISSING_LOCAL_MUTATOR" } };
    }
    const { state: nextState, result } = localMutateFn(prevState, now);
    return { state: nextState, result };
  }

  // Cloud child: FAIL-CLOSED nếu action đặc quyền Bố Mẹ thiếu PIN phiên
  if (PARENT_ONLY_ACTIONS.has(action) && (!parentPin || typeof parentPin !== "string")) {
    return { state: prevState, result: { success: false, error: "UNAUTHORIZED_PARENT_PIN" } };
  }

  const curW10 = normalizeWeekly10(prevState.weekly10, now);
  const expectedRevision = curW10.revision;

  const { data, error } = await callWeekly10Server(supabase, {
    p_child_id: childId,
    p_action: action,
    p_payload: payload || {},
    p_expected_revision: expectedRevision,
    p_event_id: eventId || "",
    p_parent_pin: PARENT_ONLY_ACTIONS.has(action) ? parentPin : null,
  });

  if (error) {
    return {
      state: prevState,
      result: { success: false, error: "RPC_TRANSPORT_ERROR", message: error.message },
    };
  }

  if (!data?.ok) {
    const serverW10 = data?.current_weekly10 ? normalizeWeekly10(data.current_weekly10, now) : null;
    const syncedState = serverW10 ? { ...prevState, weekly10: serverW10 } : prevState;
    return {
      state: syncedState,
      syncedFromServer: Boolean(serverW10),
      result: {
        success: false,
        error: data?.error || "RPC_REJECTED",
        currentRevision: data?.current_revision,
      },
    };
  }

  const committedW10 = normalizeWeekly10(data.weekly10, now);
  const { ok: _ok, weekly10: _w, ...meta } = data;
  return {
    state: { ...prevState, weekly10: committedW10 },
    result: { success: true, committedByServer: true, ...meta },
  };
}

/**
 * P1-01 (C4): Versioned & Idempotent Parent Tasks Configuration Sync.
 * - Cloud child: gửi `sync_parent_tasks` với `expectedRevision = prevState.tasksRevision ?? 0` + `eventId` + `parentPin`,
 *   CHỜ server ACK trước khi trả thành công; gặp `CONFLICT_STALE_TASKS_REVISION` trả kèm snapshot mới nhất từ server.
 * - Local/Demo child: tăng `tasksRevision` cục bộ và trả ngay.
 */
export async function dispatchParentTasksSync({
  supabase,
  isCloudChild,
  childId,
  parentPin = null,
  prevState,
  nextTasks,
  extraState = {},
  initialState = null,
  eventId,
}) {
  if (!prevState) {
    return { result: { success: false, error: "NO_STATE" } };
  }

  const curTasksRev = Number.isInteger(prevState.tasksRevision) ? prevState.tasksRevision : 0;

  if (!isCloudChild) {
    return {
      committedPatch: {
        ...extraState,
        tasks: nextTasks,
        tasksRevision: curTasksRev + 1,
      },
      result: { success: true, tasksRevision: curTasksRev + 1 },
    };
  }

  if (!parentPin || typeof parentPin !== "string") {
    return { result: { success: false, error: "UNAUTHORIZED_PARENT_PIN" } };
  }

  const payload = {
    tasks: nextTasks,
    ...extraState,
    ...(initialState ? { initialState } : {}),
  };

  const { data, error } = await callWeekly10Server(supabase, {
    p_child_id: childId,
    p_action: "sync_parent_tasks",
    p_payload: payload,
    p_expected_revision: curTasksRev,
    p_event_id: eventId || "",
    p_parent_pin: parentPin,
  });

  if (error) {
    return { result: { success: false, error: "RPC_TRANSPORT_ERROR", message: error.message } };
  }

  if (!data?.ok) {
    const hasConflictSnapshot = Array.isArray(data?.current_tasks) && Number.isInteger(data?.current_tasks_revision);
    return {
      syncedFromServer: hasConflictSnapshot,
      conflictPatch: hasConflictSnapshot
        ? {
            tasks: data.current_tasks,
            tasksRevision: data.current_tasks_revision,
            ...(data.current_timetable !== undefined ? { timetable: data.current_timetable } : {}),
            ...(data.current_journey !== undefined ? { journey: data.current_journey } : {}),
          }
        : null,
      result: {
        success: false,
        error: data?.error || "RPC_REJECTED",
        currentTasksRevision: data?.current_tasks_revision,
      },
    };
  }

  return {
    committedPatch: {
      ...extraState,
      tasks: Array.isArray(data.tasks) ? data.tasks : nextTasks,
      tasksRevision: Number.isInteger(data.tasksRevision) ? data.tasksRevision : curTasksRev + 1,
    },
    result: {
      success: true,
      committedByServer: true,
      tasksRevision: Number.isInteger(data.tasksRevision) ? data.tasksRevision : curTasksRev + 1,
    },
  };
}
