import { getDb } from "@/lib/server/cf";
import { getSessionContext } from "@/lib/server/auth";
import { updateChildUiModeServer, deleteChildWithPinServer } from "@/lib/server/billing";

export async function PATCH(request, context) {
  try {
    const db = await getDb();
    const ctx = await getSessionContext(db, request);
    if (!ctx) return Response.json({ ok: false, error: "NOT_AUTHENTICATED" }, { status: 401 });

    const { id } = await context.params;
    const body = await request.json();
    const res = await updateChildUiModeServer(db, ctx.user.id, id, body?.ui_mode || body?.uiMode);
    if (!res.ok) return Response.json(res, { status: res.error === "FORBIDDEN_CHILD" ? 403 : 400 });
    return Response.json(res);
  } catch (err) {
    return Response.json({ ok: false, error: err?.message || "INTERNAL_ERROR" }, { status: 500 });
  }
}

export async function DELETE(request, context) {
  try {
    const db = await getDb();
    const ctx = await getSessionContext(db, request);
    if (!ctx) return Response.json({ ok: false, error: "UNAUTHENTICATED" }, { status: 401 });

    const { id } = await context.params;
    let body = {};
    try {
      body = await request.json();
    } catch {
      body = {};
    }
    const res = await deleteChildWithPinServer(db, ctx.user.id, id, body?.parentPin ?? body?.p_parent_pin ?? null);
    if (!res.ok) {
      const status = res.error === "UNAUTHORIZED_PARENT_PIN" ? 403 : 400;
      return Response.json(res, { status });
    }
    return Response.json(res);
  } catch (err) {
    return Response.json({ ok: false, error: err?.message || "INTERNAL_ERROR" }, { status: 500 });
  }
}
