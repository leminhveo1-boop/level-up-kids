import { getDb, broadcastChildState } from "@/lib/server/cf";
import { getSessionContext } from "@/lib/server/auth";
import { handleWeekly10Dispatch } from "@/lib/server/weekly10Server";

export async function POST(request) {
  try {
    const db = await getDb();
    const ctx = await getSessionContext(db, request);
    if (!ctx) return Response.json({ ok: false, error: "UNAUTHENTICATED" }, { status: 401 });

    const body = await request.json();
    const childId = body?.childId ?? body?.p_child_id;
    const res = await handleWeekly10Dispatch(db, {
      userId: ctx.user.id,
      childId,
      action: body?.action ?? body?.p_action,
      payload: body?.payload ?? body?.p_payload ?? {},
      expectedRevision: body?.expectedRevision ?? body?.p_expected_revision ?? 0,
      eventId: body?.eventId ?? body?.p_event_id ?? "",
      parentPin: body?.parentPin ?? body?.p_parent_pin ?? null,
    });

    const { _committedState, _updatedAt, ...publicRes } = res;
    if (res.ok && _committedState) {
      await broadcastChildState(childId, _committedState, _updatedAt);
    }
    return Response.json(publicRes, { status: 200 });
  } catch (err) {
    return Response.json({ ok: false, error: err?.message || "DISPATCH_ERROR" }, { status: 500 });
  }
}
