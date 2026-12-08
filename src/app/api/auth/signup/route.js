import { getDb } from "@/lib/server/cf";
import { signUpUser, buildSessionCookieHeader } from "@/lib/server/auth";

export async function POST(request) {
  try {
    const body = await request.json();
    const db = await getDb();
    const res = await signUpUser(db, {
      email: body?.email,
      password: body?.password,
      displayName: body?.displayName,
    });
    if (!res.ok) {
      return Response.json({ success: false, error: res.error }, { status: 400 });
    }
    return new Response(
      JSON.stringify({
        success: true,
        hasSession: true,
        user: res.user,
        profile: res.profile,
        children: [],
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
    return Response.json({ success: false, error: err?.message || "SIGNUP_FAILED" }, { status: 500 });
  }
}
