import { getDb } from "@/lib/server/cf";
import { getSessionContext } from "@/lib/server/auth";

export async function GET(request) {
  try {
    const db = await getDb();
    const ctx = await getSessionContext(db, request);
    if (!ctx) {
      return Response.json({ user: null, profile: null, children: [] });
    }
    const { results } = await db
      .prepare("SELECT id, name, char_class, ui_mode FROM children WHERE parent_id = ? ORDER BY created_at ASC")
      .bind(ctx.user.id)
      .all();

    return Response.json({
      user: ctx.user,
      profile: ctx.profile,
      children: results || [],
    });
  } catch (err) {
    return Response.json({ error: err?.message || "INTERNAL_ERROR" }, { status: 500 });
  }
}
