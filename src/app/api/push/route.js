import { getDb } from "@/lib/server/cf";
import { getSessionContext } from "@/lib/server/auth";

export async function POST(request) {
  try {
    const db = await getDb();
    const ctx = await getSessionContext(db, request);
    if (!ctx) return Response.json({ success: false, error: "NOT_AUTHENTICATED" }, { status: 401 });

    const body = await request.json();
    const audience = body?.audience === "child" ? "child" : "parent";
    const endpoint = String(body?.endpoint || "").trim();
    const p256dh = String(body?.p256dh || "").trim();
    const auth = String(body?.auth || "").trim();
    if (!endpoint || !p256dh || !auth) {
      return Response.json({ success: false, error: "INVALID_SUBSCRIPTION" }, { status: 400 });
    }

    await db
      .prepare(
        `INSERT INTO push_subscriptions (user_id, audience, endpoint, p256dh, auth, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, audience = excluded.audience, p256dh = excluded.p256dh, auth = excluded.auth`
      )
      .bind(ctx.user.id, audience, endpoint, p256dh, auth, new Date().toISOString())
      .run();

    return Response.json({ success: true });
  } catch (err) {
    return Response.json({ success: false, error: err?.message || "PUSH_SUBSCRIBE_ERROR" }, { status: 500 });
  }
}

export async function DELETE(request) {
  try {
    const db = await getDb();
    const ctx = await getSessionContext(db, request);
    if (!ctx) return Response.json({ success: false, error: "NOT_AUTHENTICATED" }, { status: 401 });

    const body = await request.json().catch(() => ({}));
    const endpoint = String(body?.endpoint || "").trim();
    if (endpoint) {
      await db
        .prepare("DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?")
        .bind(endpoint, ctx.user.id)
        .run();
    }
    return Response.json({ success: true });
  } catch (err) {
    return Response.json({ success: false, error: err?.message || "PUSH_UNSUBSCRIBE_ERROR" }, { status: 500 });
  }
}
