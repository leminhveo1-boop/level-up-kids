import { getDb } from "@/lib/server/cf";
import { signInUser, buildSessionCookieHeader } from "@/lib/server/auth";

export async function POST(request) {
  try {
    const body = await request.json();
    const db = await getDb();
    const res = await signInUser(db, {
      email: body?.email,
      password: body?.password,
    });
    if (!res.ok) {
      const status = res.error === "MUST_RESET_PASSWORD" ? 403 : 401;
      return Response.json({ success: false, error: res.error }, { status });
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
  } catch (err) {
    return Response.json({ success: false, error: err?.message || "SIGNIN_FAILED" }, { status: 500 });
  }
}
