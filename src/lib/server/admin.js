/**
 * Server-side Admin Ops trên Cloudflare D1.
 * Mọi hàm đều kiểm tra `profile?.is_admin` ở dòng đầu tiên, ghi sổ cái `entitlement_grants`
 * và nhật ký bất biến `admin_actions` tương đương 100% `20260725000001_admin_ops.sql`.
 */

import { generateActivationCode, randomUuid } from "./crypto";

const DAY_MS = 24 * 60 * 60 * 1000;

function requireAdmin(profile) {
  if (!profile?.is_admin) {
    const err = new Error("FORBIDDEN");
    err.status = 403;
    throw err;
  }
}

export async function adminStatsServer(db, profile, now = new Date()) {
  requireAdmin(profile);
  const nowIso = now.toISOString();
  const in30dIso = new Date(now.getTime() + 30 * DAY_MS).toISOString();
  const ago30dIso = new Date(now.getTime() - 30 * DAY_MS).toISOString();
  const ago7dIso = new Date(now.getTime() - 7 * DAY_MS).toISOString();

  const [activePrem, exp30d, rev30d, new7d, unmatched] = await db.batch([
    db.prepare("SELECT count(*) AS v FROM profiles WHERE plan = 'premium' AND premium_until > ?").bind(nowIso),
    db.prepare("SELECT count(*) AS v FROM profiles WHERE plan = 'premium' AND premium_until BETWEEN ? AND ?").bind(nowIso, in30dIso),
    db
      .prepare("SELECT COALESCE(SUM(amount), 0) AS v FROM payments WHERE status IN ('activated', 'manual') AND created_at > ?")
      .bind(ago30dIso),
    db.prepare("SELECT count(*) AS v FROM profiles WHERE created_at > ?").bind(ago7dIso),
    db.prepare("SELECT count(*) AS v FROM payments WHERE status = 'unmatched'"),
  ]);

  return {
    active_premium: activePrem.results?.[0]?.v ?? 0,
    expiring_30d: exp30d.results?.[0]?.v ?? 0,
    revenue_30d: rev30d.results?.[0]?.v ?? 0,
    new_families_7d: new7d.results?.[0]?.v ?? 0,
    unmatched_payments: unmatched.results?.[0]?.v ?? 0,
  };
}

export async function adminSearchFamiliesServer(db, profile, q) {
  requireAdmin(profile);
  const clean = String(q || "").trim();
  if (clean.length < 2) return [];
  const like = `%${clean}%`;

  const { results } = await db
    .prepare(
      `SELECT p.id, p.email, p.display_name, p.plan, p.premium_until,
              p.payment_code, p.referral_code, p.referred_by,
              (SELECT count(*) FROM children c WHERE c.parent_id = p.id) AS child_count,
              p.created_at
       FROM profiles p
       WHERE p.email LIKE ? COLLATE NOCASE
          OR p.payment_code LIKE ? COLLATE NOCASE
          OR p.referral_code LIKE ? COLLATE NOCASE
          OR COALESCE(p.display_name, '') LIKE ? COLLATE NOCASE
       ORDER BY p.created_at DESC
       LIMIT 25`
    )
    .bind(like, like, like, like)
    .all();

  return results || [];
}

export async function adminGrantPremiumServer(db, profile, { profileId, days, reason, amount = 0, txRef = null }, now = new Date()) {
  requireAdmin(profile);
  const d = Number(days);
  if (!Number.isInteger(d) || d < 1 || d > 400) throw new Error("INVALID_DAYS");
  const cleanReason = String(reason || "").trim();
  if (!cleanReason) throw new Error("REASON_REQUIRED");

  const target = await db.prepare("SELECT id, premium_until FROM profiles WHERE id = ?").bind(profileId).first();
  if (!target) throw new Error("PROFILE_NOT_FOUND");

  const nowIso = now.toISOString();
  const baseMs = target.premium_until ? Math.max(now.getTime(), new Date(target.premium_until).getTime()) : now.getTime();
  const afterIso = new Date(baseMs + d * DAY_MS).toISOString();
  const ref = String(txRef || "").trim() || `admin-${randomUuid()}`;
  const amt = Number(amount) || 0;

  // Idempotent via UNIQUE(source, source_ref) trên entitlement_grants
  const grantRes = await db
    .prepare(
      `INSERT INTO entitlement_grants (profile_id, source, source_ref, days, amount_vnd, granted_by, reason, status, created_at)
       VALUES (?, 'admin', ?, ?, ?, ?, ?, 'active', ?)`
    )
    .bind(profileId, ref, d, amt, profile.id, cleanReason, nowIso)
    .run();

  const stmts = [
    db
      .prepare("UPDATE profiles SET plan = 'premium', premium_until = ?, premium_since = COALESCE(premium_since, ?) WHERE id = ?")
      .bind(afterIso, nowIso, profileId),
    db
      .prepare(
        `INSERT INTO admin_actions (actor_id, target_profile_id, action, before_json, after_json, note, created_at)
         VALUES (?, ?, 'grant_premium', ?, ?, ?, ?)`
      )
      .bind(
        profile.id,
        profileId,
        JSON.stringify({ premium_until: target.premium_until }),
        JSON.stringify({ premium_until: afterIso, days: d, amount: amt }),
        cleanReason,
        nowIso
      ),
  ];

  if (amt > 0) {
    stmts.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO payments (sepay_tx_id, profile_id, amount, transfer_content, status, raw, created_at)
           VALUES (?, ?, ?, ?, 'manual', ?, ?)`
        )
        .bind(`MANUAL-${ref}`, profileId, amt, cleanReason, JSON.stringify({ by: profile.id, days: d }), nowIso)
    );
  }

  await db.batch(stmts);
  return { success: true, premium_until: afterIso, grant_id: grantRes.meta?.last_row_id };
}

export async function adminSetPremiumUntilServer(db, profile, { profileId, until, reason }, now = new Date()) {
  requireAdmin(profile);
  const cleanReason = String(reason || "").trim();
  if (!cleanReason) throw new Error("REASON_REQUIRED");

  const target = await db.prepare("SELECT id, premium_until FROM profiles WHERE id = ?").bind(profileId).first();
  if (!target) throw new Error("PROFILE_NOT_FOUND");

  const untilIso = until ? new Date(until).toISOString() : null;
  const plan = untilIso && new Date(untilIso).getTime() > now.getTime() ? "premium" : "free";
  const nowIso = now.toISOString();

  await db.batch([
    db.prepare("UPDATE profiles SET premium_until = ?, plan = ? WHERE id = ?").bind(untilIso, plan, profileId),
    db
      .prepare(
        `INSERT INTO admin_actions (actor_id, target_profile_id, action, before_json, after_json, note, created_at)
         VALUES (?, ?, 'set_premium_until', ?, ?, ?, ?)`
      )
      .bind(
        profile.id,
        profileId,
        JSON.stringify({ premium_until: target.premium_until }),
        JSON.stringify({ premium_until: untilIso }),
        cleanReason,
        nowIso
      ),
  ]);

  return { success: true, premium_until: untilIso };
}

export async function adminRevokePremiumServer(db, profile, { profileId, reason }, now = new Date()) {
  requireAdmin(profile);
  const cleanReason = String(reason || "").trim();
  if (!cleanReason) throw new Error("REASON_REQUIRED");

  const target = await db.prepare("SELECT id, premium_until FROM profiles WHERE id = ?").bind(profileId).first();
  if (!target) throw new Error("PROFILE_NOT_FOUND");

  const nowIso = now.toISOString();
  await db.batch([
    db.prepare("UPDATE profiles SET plan = 'free', premium_until = ? WHERE id = ?").bind(nowIso, profileId),
    db
      .prepare(
        `UPDATE entitlement_grants SET status = 'voided', voided_by = ?, voided_reason = ?, voided_at = ?
         WHERE profile_id = ? AND status = 'active'`
      )
      .bind(profile.id, cleanReason, nowIso, profileId),
    db
      .prepare(
        `INSERT INTO admin_actions (actor_id, target_profile_id, action, before_json, after_json, note, created_at)
         VALUES (?, ?, 'revoke_premium', ?, ?, ?, ?)`
      )
      .bind(
        profile.id,
        profileId,
        JSON.stringify({ premium_until: target.premium_until }),
        JSON.stringify({ premium_until: nowIso }),
        cleanReason,
        nowIso
      ),
  ]);

  return { success: true };
}

export async function adminListPaymentsServer(db, profile, { status = "unmatched", limit = 50 } = {}) {
  requireAdmin(profile);
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
  if (status) {
    const { results } = await db
      .prepare("SELECT * FROM payments WHERE status = ? ORDER BY created_at DESC LIMIT ?")
      .bind(status, safeLimit)
      .all();
    return results || [];
  }
  const { results } = await db.prepare("SELECT * FROM payments ORDER BY created_at DESC LIMIT ?").bind(safeLimit).all();
  return results || [];
}

export async function adminCreateCodesServer(db, profile, { count, days, note = null }, now = new Date()) {
  requireAdmin(profile);
  const c = Number(count);
  const d = Number(days);
  if (!Number.isInteger(c) || c < 1 || c > 100) throw new Error("INVALID_COUNT");
  if (!Number.isInteger(d) || d < 1 || d > 1000) throw new Error("INVALID_DAYS");

  const nowIso = now.toISOString();
  const cleanNote = String(note || "").trim() || `admin ${nowIso.slice(0, 10)}`;
  const created = [];

  for (let i = 0; i < c; i++) {
    const code = generateActivationCode();
    const res = await db
      .prepare("INSERT OR IGNORE INTO activation_codes (code, plan, duration_days, note, created_at) VALUES (?, 'premium', ?, ?, ?)")
      .bind(code, d, cleanNote, nowIso)
      .run();
    if ((res.meta?.changes || 0) === 0) continue;

    await db
      .prepare(
        `INSERT INTO admin_actions (actor_id, action, after_json, note, created_at)
         VALUES (?, 'create_code', ?, ?, ?)`
      )
      .bind(profile.id, JSON.stringify({ code, days: d }), cleanNote, nowIso)
      .run();
    created.push(code);
  }

  return created;
}
