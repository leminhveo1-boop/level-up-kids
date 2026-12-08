import { getDb } from "@/lib/server/cf";
import { getSessionContext } from "@/lib/server/auth";
import {
  adminStatsServer,
  adminSearchFamiliesServer,
  adminGrantPremiumServer,
  adminSetPremiumUntilServer,
  adminRevokePremiumServer,
  adminListPaymentsServer,
  adminCreateCodesServer,
} from "@/lib/server/admin";

function errorResponse(err) {
  const msg = err?.message || "INTERNAL_ERROR";
  const status = err?.status || (msg === "FORBIDDEN" ? 403 : msg === "PROFILE_NOT_FOUND" ? 404 : 400);
  return Response.json({ error: msg }, { status });
}

export async function GET(request) {
  try {
    const db = await getDb();
    const ctx = await getSessionContext(db, request);
    if (!ctx) return Response.json({ error: "FORBIDDEN" }, { status: 403 });

    const { searchParams } = new URL(request.url);
    const op = searchParams.get("op");

    if (op === "stats") {
      const data = await adminStatsServer(db, ctx.profile);
      return Response.json({ data });
    }
    if (op === "families") {
      const data = await adminSearchFamiliesServer(db, ctx.profile, searchParams.get("q") || "");
      return Response.json({ data });
    }
    if (op === "payments") {
      const status = searchParams.get("status") || "unmatched";
      const limit = Number(searchParams.get("limit")) || 50;
      const data = await adminListPaymentsServer(db, ctx.profile, { status, limit });
      return Response.json({ data });
    }
    return Response.json({ error: "INVALID_OP" }, { status: 400 });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(request) {
  try {
    const db = await getDb();
    const ctx = await getSessionContext(db, request);
    if (!ctx) return Response.json({ error: "FORBIDDEN" }, { status: 403 });

    const body = await request.json();
    const op = body?.op;

    if (op === "grant") {
      const data = await adminGrantPremiumServer(db, ctx.profile, {
        profileId: body?.profileId,
        days: body?.days,
        reason: body?.reason,
        amount: body?.amount,
        txRef: body?.txRef,
      });
      return Response.json({ data });
    }
    if (op === "set_until") {
      const data = await adminSetPremiumUntilServer(db, ctx.profile, {
        profileId: body?.profileId,
        until: body?.until,
        reason: body?.reason,
      });
      return Response.json({ data });
    }
    if (op === "revoke") {
      const data = await adminRevokePremiumServer(db, ctx.profile, {
        profileId: body?.profileId,
        reason: body?.reason,
      });
      return Response.json({ data });
    }
    if (op === "create_codes") {
      const data = await adminCreateCodesServer(db, ctx.profile, {
        count: body?.count,
        days: body?.days,
        note: body?.note,
      });
      return Response.json({ data });
    }
    return Response.json({ error: "INVALID_OP" }, { status: 400 });
  } catch (err) {
    return errorResponse(err);
  }
}
