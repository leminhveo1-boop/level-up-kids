import { getDb, broadcastChildState } from "@/lib/server/cf";
import { getSessionContext } from "@/lib/server/auth";
import { handleGameStateGet, handleGameStatePut } from "@/lib/server/weekly10Server";

export async function GET(request, context) {
  try {
    const db = await getDb();
    const ctx = await getSessionContext(db, request);
    if (!ctx) return Response.json({ ok: false, error: "NOT_AUTHENTICATED" }, { status: 401 });

    const { childId } = await context.params;
    const res = await handleGameStateGet(db, { userId: ctx.user.id, childId });
    return Response.json(res, { status: res.status || 200 });
  } catch (err) {
    return Response.json({ ok: false, error: err?.message || "INTERNAL_ERROR" }, { status: 500 });
  }
}

export async function PUT(request, context) {
  try {
    const db = await getDb();
    const ctx = await getSessionContext(db, request);
    if (!ctx) return Response.json({ ok: false, error: "NOT_AUTHENTICATED" }, { status: 401 });

    const { childId } = await context.params;
    const body = await request.json();
    const res = await handleGameStatePut(db, {
      userId: ctx.user.id,
      childId,
      incomingState: body?.state ?? body,
    });
    if (res.ok && res.state) {
      await broadcastChildState(childId, res.state, res.updatedAt);
    }
    return Response.json(res, { status: res.status || 200 });
  } catch (err) {
    return Response.json({ ok: false, error: err?.message || "INTERNAL_ERROR" }, { status: 500 });
  }
}
