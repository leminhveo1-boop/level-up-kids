import { getDb, broadcastChildState } from "@/lib/server/cf";
import { getSessionContext } from "@/lib/server/auth";
import { deliverSiblingGiftServer } from "@/lib/server/billing";

export async function POST(request, context) {
  try {
    const db = await getDb();
    const ctx = await getSessionContext(db, request);
    if (!ctx) return Response.json({ ok: false, error: "NOT_AUTHENTICATED" }, { status: 401 });

    const { id } = await context.params;
    const body = await request.json();
    const res = await deliverSiblingGiftServer(db, {
      userId: ctx.user.id,
      toChildId: id,
      giftId: body?.giftId,
      fromName: body?.fromName,
    });
    if (!res.ok) return Response.json({ success: false, error: res.error }, { status: res.error === "FORBIDDEN_CHILD" ? 403 : 409 });

    await broadcastChildState(id, res.state, res.updatedAt);
    return Response.json({ success: true });
  } catch (err) {
    return Response.json({ success: false, error: err?.message || "GIFT_ERROR" }, { status: 500 });
  }
}
