import { getDb } from "@/lib/server/cf";
import { getSessionContext } from "@/lib/server/auth";

export async function POST(request) {
  try {
    const body = await request.json();
    const name = String(body?.name || "").trim().slice(0, 80);
    if (!name) return Response.json({ ok: false }, { status: 400 });

    const db = await getDb();
    const ctx = await getSessionContext(db, request).catch(() => null);
    const sessionId = body?.session_id ? String(body.session_id).slice(0, 120) : null;
    const props = body?.props ? JSON.stringify(body.props).slice(0, 4000) : null;

    await db
      .prepare("INSERT INTO events (name, session_id, user_id, props, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(name, sessionId, ctx?.user?.id || null, props, new Date().toISOString())
      .run();

    return Response.json({ ok: true });
  } catch {
    return Response.json({ ok: false }, { status: 200 });
  }
}
