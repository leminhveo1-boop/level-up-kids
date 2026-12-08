import { getDb } from "@/lib/server/cf";
import { getSessionContext } from "@/lib/server/auth";
import { redeemActivationCodeServer } from "@/lib/server/billing";

export async function POST(request) {
  try {
    const db = await getDb();
    const ctx = await getSessionContext(db, request);
    if (!ctx) return Response.json({ success: false, error: "NOT_AUTHENTICATED" }, { status: 401 });

    const body = await request.json();
    const res = await redeemActivationCodeServer(db, ctx.user.id, body?.code);
    return Response.json(res);
  } catch (err) {
    return Response.json({ success: false, error: err?.message || "REDEEM_ERROR" }, { status: 500 });
  }
}
