/**
 * Weekly 10 Server-Authoritative Persistence Adapter (P0-01 + P0-02 + P1-01 + P1-02).
 *
 * - Với cloud child: TẤT CẢ mutations weekly10 (cả Kid actions: ensure_week, request_repair,
 *   record_independent_day lẫn Parent actions: record_violation, undo_last_event,
 *   approve_repair, reject_repair, settle_week, claim_stamp_card, update_config)
 *   BẮT BUỘC đi qua server RPC `weekly10_dispatch(...)`.
 *   Server sở hữu 100% revision, đồng hồ VN (Asia/Ho_Chi_Minh), row lock FOR UPDATE,
 *   CAS expected_revision, eventId idempotency và verify_parent_pin().
 * - Với local/demo child (không có row Supabase): thực thi pure engine local.
 */

import { normalizeWeekly10 } from "./weekly10";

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
  if (!isCloudChild || !supabase) {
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

  const { data, error } = await supabase.rpc("weekly10_dispatch", {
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
