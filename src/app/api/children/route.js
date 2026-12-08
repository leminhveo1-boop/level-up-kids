import { getDb } from "@/lib/server/cf";
import { getSessionContext } from "@/lib/server/auth";
import { createChildServer } from "@/lib/server/billing";

export async function GET(request) {
  try {
    const db = await getDb();
    const ctx = await getSessionContext(db, request);
    if (!ctx) return Response.json({ error: "NOT_AUTHENTICATED" }, { status: 401 });
    const { results } = await db
      .prepare("SELECT id, name, char_class, ui_mode FROM children WHERE parent_id = ? ORDER BY created_at ASC")
      .bind(ctx.user.id)
      .all();
    return Response.json({ children: results || [] });
  } catch (err) {
    return Response.json({ error: err?.message || "INTERNAL_ERROR" }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const db = await getDb();
    const ctx = await getSessionContext(db, request);
    if (!ctx) return Response.json({ ok: false, error: "NOT_AUTHENTICATED" }, { status: 401 });

    const body = await request.json();
    const res = await createChildServer(db, ctx.user.id, {
      name: body?.name,
      charClass: body?.char_class || body?.charClass || "Warrior",
      uiMode: body?.ui_mode || body?.uiMode || "kid",
    });
    if (!res.ok) {
      const status = res.error === "PREMIUM_REQUIRED" || res.error === "MAX_CHILDREN_REACHED" ? 403 : 400;
      return Response.json(res, { status });
    }
    return Response.json(res);
  } catch (err) {
    return Response.json({ ok: false, error: err?.message || "INTERNAL_ERROR" }, { status: 500 });
  }
}
