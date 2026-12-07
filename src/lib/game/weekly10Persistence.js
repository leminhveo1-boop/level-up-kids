/**
 * Weekly 10 Persistence Adapter (P0-01 + P0-02).
 *
 * - Với cloud child: mọi mutation đặc quyền Bố Mẹ BẮT BUỘC đi qua server-side
 *   atomic RPC `apply_weekly10_mutation` (row lock FOR UPDATE + CAS expected_revision
 *   + eventId idempotency + verify_parent_pin). KHÔNG bao giờ để client upsert ghi đè mù.
 * - Với local/demo child (không có row Supabase): thực thi pure engine local fail-closed.
 */

import { normalizeWeekly10 } from "./weekly10";

/**
 * Thực thi mutation đặc quyền Bố Mẹ với CAS + server PIN verification.
 * @param {object} params
 * @param {object|null} params.supabase         Supabase client (hoặc stub trong test)
 * @param {boolean} params.isCloudChild         true khi child lưu trên Supabase cloud
 * @param {string} params.childId
 * @param {string} params.parentPin             PIN trong memory của phiên Phòng Bố Mẹ (KHÔNG lưu localStorage)
 * @param {object} params.prevState             Full game state hiện tại
 * @param {string} params.eventId               ID duy nhất chống replay
 * @param {(state: object, now: Date) => { state: object, result: object }} params.mutateFn
 * @param {Date} [params.now]
 * @returns {Promise<{ state: object, result: object, syncedFromServer?: boolean }>}
 */
export async function commitParentWeekly10Mutation({
  supabase,
  isCloudChild,
  childId,
  parentPin,
  prevState,
  eventId,
  mutateFn,
  now = new Date(),
}) {
  if (!prevState) {
    return { state: prevState, result: { success: false, error: "NO_STATE" } };
  }

  const curW10 = normalizeWeekly10(prevState.weekly10, now);
  const expectedRevision = curW10.revision;

  const { state: candidateState, result: domainResult } = mutateFn(prevState, now);
  if (!domainResult?.success) {
    return { state: prevState, result: domainResult || { success: false, error: "MUTATION_REJECTED" } };
  }

  // Local-only hoặc Demo child: không có row Supabase
  if (!isCloudChild || !supabase) {
    return { state: candidateState, result: domainResult };
  }

  // Cloud child: FAIL-CLOSED nếu chưa có PIN Bố Mẹ trong phiên
  if (!parentPin || typeof parentPin !== "string") {
    return { state: prevState, result: { success: false, error: "UNAUTHORIZED_PARENT_PIN" } };
  }

  const { data, error } = await supabase.rpc("apply_weekly10_mutation", {
    p_child_id: childId,
    p_parent_pin: parentPin,
    p_expected_revision: expectedRevision,
    p_event_id: eventId || "",
    p_next_weekly10: candidateState.weekly10,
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

  const committedW10 = normalizeWeekly10(data.weekly10 || candidateState.weekly10, now);
  return {
    state: { ...candidateState, weekly10: committedW10 },
    result: { ...domainResult, committedByServer: true },
  };
}
