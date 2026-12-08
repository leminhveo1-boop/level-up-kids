import { getDb } from "@/lib/server/cf";
import { getSessionTokenFromRequest, signOutToken, buildClearSessionCookieHeader } from "@/lib/server/auth";

export async function POST(request) {
  try {
    const db = await getDb();
    const token = getSessionTokenFromRequest(request);
    await signOutToken(db, token);
  } catch {
    // Vẫn clear cookie ở trình duyệt
  }
  return new Response(JSON.stringify({ success: true }), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Set-Cookie": buildClearSessionCookieHeader(request.url),
    },
  });
}
