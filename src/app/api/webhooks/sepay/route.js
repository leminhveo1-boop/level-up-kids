import { getCfEnv, getDb } from "@/lib/server/cf";
import { activateFromPaymentServer, logUnmatchedPaymentServer } from "@/lib/server/billing";
import { parsePaymentCode } from "@/lib/payments";

const SIGNATURE_MAX_AGE_SEC = 300; // reject webhooks older than 5 minutes (replay guard)

/**
 * Verify SePay HMAC-SHA256 signature (Web Crypto, edge-compatible).
 * signature = "sha256=" + HMAC_SHA256(timestamp + "." + rawBody, secret)
 */
async function verifyHmac(signatureHeader, timestampHeader, rawBody, secret) {
  if (!signatureHeader || !timestampHeader || !secret) return false;

  const ts = parseInt(timestampHeader, 10);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > SIGNATURE_MAX_AGE_SEC) {
    return false;
  }

  const expectedHex = signatureHeader.replace(/^sha256=/, "").toLowerCase();
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestampHeader}.${rawBody}`));
  const computedHex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");

  if (computedHex.length !== expectedHex.length) return false;
  let diff = 0;
  for (let i = 0; i < computedHex.length; i++) diff |= computedHex.charCodeAt(i) ^ expectedHex.charCodeAt(i);
  return diff === 0;
}

/**
 * SePay webhook — bank transfer IPN (https://developer.sepay.vn) chạy trực tiếp trên Cloudflare D1.
 */
export async function POST(request) {
  const rawBody = await request.text();
  const env = await getCfEnv().catch(() => ({}));

  const hmacSecret = env?.SEPAY_WEBHOOK_SECRET || process.env.SEPAY_WEBHOOK_SECRET;
  const legacyKey = env?.SEPAY_WEBHOOK_API_KEY || process.env.SEPAY_WEBHOOK_API_KEY;

  const hmacOk = await verifyHmac(
    request.headers.get("x-sepay-signature"),
    request.headers.get("x-sepay-timestamp"),
    rawBody,
    hmacSecret
  );

  const apikeyOk = Boolean(
    legacyKey && legacyKey !== "CHANGE_ME" && request.headers.get("authorization") === `Apikey ${legacyKey}`
  );

  if (!hmacOk && !apikeyOk) {
    return Response.json({ success: false, error: "UNAUTHORIZED" }, { status: 401 });
  }

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return Response.json({ success: false, error: "INVALID_JSON" }, { status: 400 });
  }

  if (payload.transferType && payload.transferType !== "in") {
    return Response.json({ success: true, status: "ignored_outgoing" });
  }

  const amount = Number(payload.transferAmount) || 0;
  const txId = String(payload.id ?? payload.referenceCode ?? "");
  const content = String(payload.content ?? payload.description ?? payload.code ?? "");

  if (!txId) {
    return Response.json({ success: false, error: "MISSING_TX_ID" }, { status: 400 });
  }

  const db = await getDb();
  const paymentCode = parsePaymentCode(content);

  if (!paymentCode) {
    await logUnmatchedPaymentServer(db, { txId, amount, content, raw: payload });
    return Response.json({ success: true, status: "unmatched" });
  }

  const minAmount = Number(env?.PREMIUM_PRICE_VND || process.env.PREMIUM_PRICE_VND) || 199000;
  const daysPerPeriod = Number(env?.PREMIUM_DAYS_PER_PERIOD || process.env.PREMIUM_DAYS_PER_PERIOD) || 365;

  try {
    const data = await activateFromPaymentServer(db, {
      paymentCode,
      amount,
      txId,
      content,
      raw: payload,
      minAmount,
      daysPerPeriod,
    });
    return Response.json({ success: true, ...data });
  } catch (err) {
    return Response.json({ success: false, error: err?.message || "WEBHOOK_ERROR" }, { status: 500 });
  }
}
