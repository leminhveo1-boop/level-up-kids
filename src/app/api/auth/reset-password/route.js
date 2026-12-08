import { getCfEnv, getDb } from "@/lib/server/cf";
import { requestPasswordReset, confirmPasswordReset, buildSessionCookieHeader } from "@/lib/server/auth";

export async function POST(request) {
  try {
    const body = await request.json();
    const db = await getDb();
    const env = await getCfEnv();

    if (body?.action === "request") {
      await requestPasswordReset(db, body?.email, env);
      return Response.json({ success: true });
    }

    if (body?.action === "confirm") {
      const res = await confirmPasswordReset(db, {
        email: body?.email,
        code: body?.code,
        newPassword: body?.newPassword,
      });
      if (!res.ok) {
        return Response.json({ success: false, error: res.error }, { status: 400 });
      }
      const { results } = await db
        .prepare("SELECT id, name, char_class, ui_mode FROM children WHERE parent_id = ? ORDER BY created_at ASC")
        .bind(res.user.id)
        .all();

      return new Response(
        JSON.stringify({
          success: true,
          user: res.user,
          profile: res.profile,
          children: results || [],
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Set-Cookie": buildSessionCookieHeader(res.token, request.url),
          },
        }
      );
    }

    return Response.json({ success: false, error: "INVALID_ACTION" }, { status: 400 });
  } catch (err) {
    return Response.json({ success: false, error: err?.message || "RESET_FAILED" }, { status: 500 });
  }
}
