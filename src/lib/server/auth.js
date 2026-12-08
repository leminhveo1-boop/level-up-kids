/**
 * Server-side Auth, Session Cookies & Parent PIN (Cloudflare D1).
 * - Session lưu dạng SHA-256(token) trong bảng `sessions`, gửi về client bằng HttpOnly Cookie.
 * - Parent PIN hash KHÔNG BAO GIỜ trả về client; có rate-limit 5 lần sai → khóa 5 phút.
 * - Hỗ trợ đặt lại mật khẩu qua mã 6 số gửi Resend email (cho cả user mới và user di cư).
 */

import {
  hashSecret,
  verifySecret,
  sha256Hex,
  randomToken,
  randomUuid,
  generatePaymentCode,
  generateReferralCode,
  generateSixDigitCode,
} from "./crypto";

export const SESSION_COOKIE_NAME = "luk_session";
const SESSION_TTL_SEC = 30 * 24 * 60 * 60; // 30 ngày
const PIN_MAX_FAILS = 5;
const PIN_LOCK_MS = 5 * 60 * 1000; // 5 phút
const RESET_CODE_TTL_MS = 15 * 60 * 1000; // 15 phút

export const SAFE_PROFILE_SELECT =
  "id, email, display_name, plan, premium_until, premium_since, payment_code, locale, referral_code, referred_by, created_at, is_admin";

export function normalizeProfileRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    display_name: row.display_name,
    plan: row.plan,
    premium_until: row.premium_until || null,
    premium_since: row.premium_since || null,
    payment_code: row.payment_code,
    locale: row.locale || "vi",
    referral_code: row.referral_code,
    referred_by: row.referred_by || null,
    created_at: row.created_at,
    is_admin: Boolean(row.is_admin),
  };
}

export function parseCookieHeader(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export function getSessionTokenFromRequest(request) {
  const cookies = parseCookieHeader(request.headers.get("cookie") || "");
  return cookies[SESSION_COOKIE_NAME] || null;
}

export function buildSessionCookieHeader(token, requestUrl = "") {
  const isSecure = !String(requestUrl).startsWith("http://localhost") && !String(requestUrl).startsWith("http://127.0.0.1");
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${SESSION_TTL_SEC}`,
  ];
  if (isSecure) parts.push("Secure");
  return parts.join("; ");
}

export function buildClearSessionCookieHeader(requestUrl = "") {
  const isSecure = !String(requestUrl).startsWith("http://localhost") && !String(requestUrl).startsWith("http://127.0.0.1");
  const parts = [`${SESSION_COOKIE_NAME}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (isSecure) parts.push("Secure");
  return parts.join("; ");
}

async function createSession(db, userId, now = new Date()) {
  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);
  const expiresAt = new Date(now.getTime() + SESSION_TTL_SEC * 1000).toISOString();
  await db
    .prepare("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .bind(tokenHash, userId, expiresAt, now.toISOString())
    .run();
  return { token, expiresAt };
}

/** Xác thực session cookie từ request → trả về { user, profile, children } hoặc null */
export async function getSessionFromToken(db, token, now = new Date()) {
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const sess = await db
    .prepare(
      `SELECT s.user_id, s.expires_at,
              p.id, p.email, p.display_name, p.plan, p.premium_until, p.premium_since,
              p.payment_code, p.locale, p.referral_code, p.referred_by, p.created_at, p.is_admin
       FROM sessions s
       JOIN profiles p ON p.id = s.user_id
       WHERE s.id = ?`
    )
    .bind(tokenHash)
    .first();

  if (!sess) return null;
  if (new Date(sess.expires_at).getTime() <= now.getTime()) {
    await db.prepare("DELETE FROM sessions WHERE id = ?").bind(tokenHash).run();
    return null;
  }

  const profile = normalizeProfileRow(sess);
  return {
    user: { id: profile.id, email: profile.email },
    profile,
  };
}

export async function getSessionContext(db, request, now = new Date()) {
  const token = getSessionTokenFromRequest(request);
  return getSessionFromToken(db, token, now);
}

/** Đăng ký tài khoản mới + tự tạo profile (payment_code + referral_code) + session đăng nhập ngay */
export async function signUpUser(db, { email, password, displayName }, now = new Date()) {
  const cleanEmail = String(email || "").trim().toLowerCase();
  const cleanPass = String(password || "");
  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return { ok: false, error: "INVALID_EMAIL" };
  }
  if (cleanPass.length < 6) {
    return { ok: false, error: "PASSWORD_TOO_SHORT" };
  }

  const existing = await db.prepare("SELECT id FROM users WHERE email = ?").bind(cleanEmail).first();
  if (existing) {
    return { ok: false, error: "EMAIL_ALREADY_EXISTS" };
  }

  const userId = randomUuid();
  const passHash = await hashSecret(cleanPass);
  const nowIso = now.toISOString();
  const name = String(displayName || "").trim().slice(0, 60) || cleanEmail.split("@")[0];
  const paymentCode = generatePaymentCode();
  const referralCode = generateReferralCode();

  await db.batch([
    db
      .prepare("INSERT INTO users (id, email, password_hash, must_reset_password, created_at) VALUES (?, ?, ?, 0, ?)")
      .bind(userId, cleanEmail, passHash, nowIso),
    db
      .prepare(
        `INSERT INTO profiles (id, email, display_name, plan, payment_code, referral_code, locale, is_admin, created_at)
         VALUES (?, ?, ?, 'free', ?, ?, 'vi', 0, ?)`
      )
      .bind(userId, cleanEmail, name, paymentCode, referralCode, nowIso),
  ]);

  const session = await createSession(db, userId, now);
  const profileRow = await db.prepare(`SELECT ${SAFE_PROFILE_SELECT} FROM profiles WHERE id = ?`).bind(userId).first();

  return {
    ok: true,
    token: session.token,
    user: { id: userId, email: cleanEmail },
    profile: normalizeProfileRow(profileRow),
  };
}

/** Đăng nhập bằng email + mật khẩu */
export async function signInUser(db, { email, password }, now = new Date()) {
  const cleanEmail = String(email || "").trim().toLowerCase();
  const cleanPass = String(password || "");
  if (!cleanEmail || !cleanPass) {
    return { ok: false, error: "INVALID_CREDENTIALS" };
  }

  const userRow = await db
    .prepare("SELECT id, email, password_hash, must_reset_password FROM users WHERE email = ?")
    .bind(cleanEmail)
    .first();

  if (!userRow) {
    return { ok: false, error: "INVALID_CREDENTIALS" };
  }

  if (userRow.must_reset_password) {
    return { ok: false, error: "MUST_RESET_PASSWORD" };
  }

  const valid = await verifySecret(cleanPass, userRow.password_hash);
  if (!valid) {
    return { ok: false, error: "INVALID_CREDENTIALS" };
  }

  const session = await createSession(db, userRow.id, now);
  const profileRow = await db.prepare(`SELECT ${SAFE_PROFILE_SELECT} FROM profiles WHERE id = ?`).bind(userRow.id).first();

  return {
    ok: true,
    token: session.token,
    user: { id: userRow.id, email: userRow.email },
    profile: normalizeProfileRow(profileRow),
  };
}

export async function signOutToken(db, token) {
  if (!token) return;
  const tokenHash = await sha256Hex(token);
  await db.prepare("DELETE FROM sessions WHERE id = ?").bind(tokenHash).run();
}

// ============================================================
// Parent PIN server-side verification + rate limit (5 lần sai -> khóa 5 phút)
// ============================================================

async function recordPinAttempt(db, userId, ok, now = new Date()) {
  if (ok) {
    await db
      .prepare("UPDATE profiles SET pin_fail_count = 0, pin_locked_until = NULL WHERE id = ?")
      .bind(userId)
      .run();
    return;
  }
  const row = await db.prepare("SELECT pin_fail_count, pin_locked_until FROM profiles WHERE id = ?").bind(userId).first();
  const nextCount = (row?.pin_fail_count || 0) + 1;
  const lockedUntil = nextCount >= PIN_MAX_FAILS ? new Date(now.getTime() + PIN_LOCK_MS).toISOString() : row?.pin_locked_until || null;
  await db
    .prepare("UPDATE profiles SET pin_fail_count = ?, pin_locked_until = ? WHERE id = ?")
    .bind(nextCount, lockedUntil, userId)
    .run();
}

export async function verifyParentPinServer(db, userId, pin, now = new Date()) {
  if (!userId || typeof pin !== "string" || pin.length < 4) return false;
  const row = await db
    .prepare("SELECT parent_pin_hash, pin_locked_until FROM profiles WHERE id = ?")
    .bind(userId)
    .first();
  if (!row) return false;
  if (row.pin_locked_until && new Date(row.pin_locked_until).getTime() > now.getTime()) {
    return false;
  }
  const ok = Boolean(row.parent_pin_hash) && (await verifySecret(pin, row.parent_pin_hash));
  await recordPinAttempt(db, userId, ok, now);
  return ok;
}

export async function setParentPinServer(db, userId, newPin, oldPin = null, now = new Date()) {
  if (!userId || typeof newPin !== "string" || newPin.length < 4) return false;
  const row = await db
    .prepare("SELECT parent_pin_hash, pin_locked_until FROM profiles WHERE id = ?")
    .bind(userId)
    .first();
  if (!row) return false;
  if (row.pin_locked_until && new Date(row.pin_locked_until).getTime() > now.getTime()) {
    return false;
  }

  const hasExisting = Boolean(row.parent_pin_hash);
  if (hasExisting) {
    const ok = typeof oldPin === "string" && (await verifySecret(oldPin, row.parent_pin_hash));
    await recordPinAttempt(db, userId, ok, now);
    if (!ok) return false;
  }

  const newHash = await hashSecret(newPin);
  await db
    .prepare("UPDATE profiles SET parent_pin_hash = ?, pin_fail_count = 0, pin_locked_until = NULL WHERE id = ?")
    .bind(newHash, userId)
    .run();
  return true;
}

export async function resetParentPinServer(db, userId, accountPassword, newPin, now = new Date()) {
  if (!userId || typeof accountPassword !== "string" || typeof newPin !== "string" || newPin.length < 4) {
    return false;
  }
  const userRow = await db.prepare("SELECT password_hash, must_reset_password FROM users WHERE id = ?").bind(userId).first();
  if (!userRow || userRow.must_reset_password) return false;
  const ok = await verifySecret(accountPassword, userRow.password_hash);
  if (!ok) return false;

  const newHash = await hashSecret(newPin);
  await db
    .prepare("UPDATE profiles SET parent_pin_hash = ?, pin_fail_count = 0, pin_locked_until = NULL WHERE id = ?")
    .bind(newHash, userId)
    .run();
  return true;
}

// ============================================================
// Password Reset (mã 6 số qua Resend email — phục vụ cả user cũ di cư & quên mật khẩu)
// ============================================================

export async function requestPasswordReset(db, email, env = {}, now = new Date()) {
  const cleanEmail = String(email || "").trim().toLowerCase();
  if (!cleanEmail) return { ok: true }; // Không leak thông tin email tồn tại hay không

  const userRow = await db.prepare("SELECT id, email FROM users WHERE email = ?").bind(cleanEmail).first();
  if (!userRow) return { ok: true };

  const code = generateSixDigitCode();
  const codeHash = await sha256Hex(code);
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + RESET_CODE_TTL_MS).toISOString();

  await db
    .prepare("INSERT INTO password_reset_tokens (user_id, code_hash, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .bind(userRow.id, codeHash, expiresAt, nowIso)
    .run();

  const resendKey = env?.RESEND_API_KEY;
  if (resendKey) {
    const from = env.EMAIL_FROM || "Level Up Kids <onboarding@resend.dev>";
    const to = env.EMAIL_TEST_OVERRIDE || userRow.email;
    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: [to],
        subject: "🔑 Mã đặt lại mật khẩu Level Up Kids",
        html: `<div style="font-family:system-ui,sans-serif;max-width:480px;margin:0 auto;padding:24px;background:#FDFBF7;">
          <h2 style="color:#2E7D32;margin:0 0 12px;">Đặt lại mật khẩu Level Up Kids</h2>
          <p style="color:#444;font-size:14px;">Mã xác nhận của bố mẹ (hiệu lực 15 phút):</p>
          <p style="font-size:28px;font-weight:800;letter-spacing:6px;color:#1B5E20;background:#E8F5E9;padding:14px;text-align:center;border-radius:12px;">${code}</p>
          <p style="color:#888;font-size:12px;">Nếu không phải bố mẹ yêu cầu, vui lòng bỏ qua email này.</p>
        </div>`,
      }),
    }).catch(() => {});
  }

  return { ok: true };
}

export async function confirmPasswordReset(db, { email, code, newPassword }, now = new Date()) {
  const cleanEmail = String(email || "").trim().toLowerCase();
  const cleanCode = String(code || "").trim();
  const cleanPass = String(newPassword || "");
  if (!cleanEmail || cleanCode.length !== 6 || cleanPass.length < 6) {
    return { ok: false, error: "INVALID_RESET_INPUT" };
  }

  const userRow = await db.prepare("SELECT id FROM users WHERE email = ?").bind(cleanEmail).first();
  if (!userRow) return { ok: false, error: "INVALID_OR_EXPIRED_CODE" };

  const codeHash = await sha256Hex(cleanCode);
  const tokenRow = await db
    .prepare(
      `SELECT id, expires_at FROM password_reset_tokens
       WHERE user_id = ? AND code_hash = ? AND used_at IS NULL
       ORDER BY id DESC LIMIT 1`
    )
    .bind(userRow.id, codeHash)
    .first();

  if (!tokenRow || new Date(tokenRow.expires_at).getTime() <= now.getTime()) {
    return { ok: false, error: "INVALID_OR_EXPIRED_CODE" };
  }

  const passHash = await hashSecret(cleanPass);
  const nowIso = now.toISOString();

  await db.batch([
    db.prepare("UPDATE password_reset_tokens SET used_at = ? WHERE id = ?").bind(nowIso, tokenRow.id),
    db.prepare("UPDATE users SET password_hash = ?, must_reset_password = 0 WHERE id = ?").bind(passHash, userRow.id),
    db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userRow.id),
  ]);

  const session = await createSession(db, userRow.id, now);
  const profileRow = await db.prepare(`SELECT ${SAFE_PROFILE_SELECT} FROM profiles WHERE id = ?`).bind(userRow.id).first();

  return {
    ok: true,
    token: session.token,
    user: { id: userRow.id, email: cleanEmail },
    profile: normalizeProfileRow(profileRow),
  };
}
