import { getDb } from "@/lib/server/cf";
import { getSessionContext, verifyParentPinServer, setParentPinServer, resetParentPinServer } from "@/lib/server/auth";

export async function POST(request) {
  try {
    const db = await getDb();
    const ctx = await getSessionContext(db, request);
    if (!ctx) return Response.json({ success: false, error: "NOT_AUTHENTICATED" }, { status: 401 });

    const body = await request.json();
    const action = body?.action;

    if (action === "verify") {
      const ok = await verifyParentPinServer(db, ctx.user.id, body?.pin);
      return Response.json({ success: ok });
    }
    if (action === "set") {
      const ok = await setParentPinServer(db, ctx.user.id, body?.newPin, body?.oldPin ?? null);
      return Response.json({ success: ok });
    }
    if (action === "reset") {
      const ok = await resetParentPinServer(db, ctx.user.id, body?.accountPassword, body?.newPin);
      return Response.json({ success: ok });
    }

    return Response.json({ success: false, error: "INVALID_ACTION" }, { status: 400 });
  } catch (err) {
    return Response.json({ success: false, error: err?.message || "PIN_ERROR" }, { status: 500 });
  }
}
