/**
 * Server-side Billing, Children CRUD, Sibling Gift, Referral & Premium Expiry (Cloudflare D1).
 * Thay thế 100% các PostgreSQL RPC:
 *   - activate_from_payment (SePay webhook)
 *   - redeem_activation_code
 *   - apply_referral_code / grant_referral_bonus (+180 ngày 2 phía)
 *   - enforce_child_limit (Paid-only: 0 bé cho Free, tối đa 6 bé cho Premium)
 *   - delete_child_with_pin
 *   - expire_premium
 */

import { randomUuid } from "./crypto";
import { verifyParentPinServer } from "./auth";
import { migrateState } from "../game/migrate";
import { applyGiftToRecipient } from "../game/gifting";

const DAY_MS = 24 * 60 * 60 * 1000;
const REFERRAL_BONUS_DAYS = 180;
const MAX_CHILDREN_PREMIUM = 6;
const VALID_CHAR_CLASSES = new Set(["Warrior", "Mage", "Druid"]);
const VALID_UI_MODES = new Set(["kid", "teen"]);

function addDaysFromNowOrExisting(existingUntilIso, days, now = new Date()) {
  const nowMs = now.getTime();
  const baseMs = existingUntilIso ? Math.max(nowMs, new Date(existingUntilIso).getTime()) : nowMs;
  return new Date(baseMs + days * DAY_MS).toISOString();
}

/** Cấp thưởng referral 2 chiều (+180 ngày cho cả người giới thiệu & người được giới thiệu, 1 lần duy nhất) */
export async function grantReferralBonusServer(db, refereeId, bonusDays = REFERRAL_BONUS_DAYS, now = new Date()) {
  const ref = await db
    .prepare("SELECT id, referrer_id, referee_id FROM referrals WHERE referee_id = ? AND rewarded = 0")
    .bind(refereeId)
    .first();
  if (!ref) return false;

  const nowIso = now.toISOString();
  // Atomic claim cờ rewarded = 1 (tránh race cấp 2 lần)
  const claimed = await db
    .prepare("UPDATE referrals SET rewarded = 1, rewarded_at = ? WHERE id = ? AND rewarded = 0")
    .bind(nowIso, ref.id)
    .run();
  if ((claimed.meta?.changes || 0) === 0) return false;

  const [referee, referrer] = await Promise.all([
    db.prepare("SELECT id, premium_until, premium_since FROM profiles WHERE id = ?").bind(refereeId).first(),
    db.prepare("SELECT id, premium_until, premium_since FROM profiles WHERE id = ?").bind(ref.referrer_id).first(),
  ]);

  const stmts = [];
  if (referee) {
    const newUntil = addDaysFromNowOrExisting(referee.premium_until, bonusDays, now);
    stmts.push(
      db
        .prepare("UPDATE profiles SET plan = 'premium', premium_until = ?, premium_since = COALESCE(premium_since, ?) WHERE id = ?")
        .bind(newUntil, nowIso, referee.id)
    );
  }
  if (referrer) {
    const newUntil = addDaysFromNowOrExisting(referrer.premium_until, bonusDays, now);
    stmts.push(
      db
        .prepare("UPDATE profiles SET plan = 'premium', premium_until = ?, premium_since = COALESCE(premium_since, ?) WHERE id = ?")
        .bind(newUntil, nowIso, referrer.id)
    );
  }
  if (stmts.length > 0) await db.batch(stmts);
  return true;
}

/** Kích hoạt Premium từ webhook SePay (idempotent theo sepay_tx_id) */
export async function activateFromPaymentServer(
  db,
  { paymentCode, amount, txId, content, raw, minAmount = 199000, daysPerPeriod = 365 },
  now = new Date()
) {
  const nowIso = now.toISOString();
  const rawJson = typeof raw === "string" ? raw : JSON.stringify(raw ?? null);

  const dup = await db.prepare("SELECT id FROM payments WHERE sepay_tx_id = ?").bind(txId).first();
  if (dup) {
    return { success: true, status: "duplicate" };
  }

  const code = String(paymentCode || "").toUpperCase();
  const profile = await db
    .prepare("SELECT id, plan, premium_until, premium_since FROM profiles WHERE payment_code = ?")
    .bind(code)
    .first();

  if (!profile) {
    await db
      .prepare(
        "INSERT OR IGNORE INTO payments (sepay_tx_id, amount, transfer_content, status, raw, created_at) VALUES (?, ?, ?, 'unmatched', ?, ?)"
      )
      .bind(txId, amount, content, rawJson, nowIso)
      .run();
    return { success: false, error: "PAYMENT_CODE_NOT_FOUND" };
  }

  if (amount < minAmount) {
    await db
      .prepare(
        "INSERT OR IGNORE INTO payments (sepay_tx_id, profile_id, amount, transfer_content, status, raw, created_at) VALUES (?, ?, ?, ?, 'ignored', ?, ?)"
      )
      .bind(txId, profile.id, amount, content, rawJson, nowIso)
      .run();
    return { success: false, error: "AMOUNT_TOO_LOW" };
  }

  const periods = Math.floor(amount / minAmount);
  const totalDays = periods * daysPerPeriod;
  const nextUntil = addDaysFromNowOrExisting(profile.premium_until, totalDays, now);

  // Chèn payment trước với UNIQUE(sepay_tx_id) để chống double-credit đồng thời
  const insPay = await db
    .prepare(
      "INSERT OR IGNORE INTO payments (sepay_tx_id, profile_id, amount, transfer_content, status, raw, created_at) VALUES (?, ?, ?, ?, 'activated', ?, ?)"
    )
    .bind(txId, profile.id, amount, content, rawJson, nowIso)
    .run();

  if ((insPay.meta?.changes || 0) === 0) {
    return { success: true, status: "duplicate" };
  }

  await db.batch([
    db
      .prepare("UPDATE profiles SET plan = 'premium', premium_until = ?, premium_since = COALESCE(premium_since, ?) WHERE id = ?")
      .bind(nextUntil, nowIso, profile.id),
    db
      .prepare(
        `INSERT OR IGNORE INTO entitlement_grants (profile_id, source, source_ref, days, amount_vnd, reason, status, created_at)
         VALUES (?, 'sepay', ?, ?, ?, ?, 'active', ?)`
      )
      .bind(profile.id, txId, totalDays, amount, content || "SePay auto-activation", nowIso),
  ]);

  await grantReferralBonusServer(db, profile.id, REFERRAL_BONUS_DAYS, now);

  return { success: true, status: "activated", profile_id: profile.id, periods };
}

/** Ghi nhận thanh toán SePay chưa khớp mã LUK (cho Admin đối soát thủ công) */
export async function logUnmatchedPaymentServer(db, { txId, amount, content, raw }, now = new Date()) {
  const rawJson = typeof raw === "string" ? raw : JSON.stringify(raw ?? null);
  await db
    .prepare(
      "INSERT OR IGNORE INTO payments (sepay_tx_id, amount, transfer_content, status, raw, created_at) VALUES (?, ?, ?, 'unmatched', ?, ?)"
    )
    .bind(txId, amount, content, rawJson, now.toISOString())
    .run();
}

/** Nhập mã kích hoạt Premium (atomic CAS `WHERE redeemed_by IS NULL` chống dùng 2 lần) */
export async function redeemActivationCodeServer(db, userId, rawCode, now = new Date()) {
  if (!userId) return { success: false, error: "NOT_AUTHENTICATED" };
  const code = String(rawCode || "").trim().toUpperCase();
  if (!code) return { success: false, error: "CODE_NOT_FOUND" };

  const codeRow = await db.prepare("SELECT code, duration_days, redeemed_by FROM activation_codes WHERE code = ?").bind(code).first();
  if (!codeRow) return { success: false, error: "CODE_NOT_FOUND" };
  if (codeRow.redeemed_by) return { success: false, error: "CODE_ALREADY_USED" };

  const nowIso = now.toISOString();
  const claimed = await db
    .prepare("UPDATE activation_codes SET redeemed_by = ?, redeemed_at = ? WHERE code = ? AND redeemed_by IS NULL")
    .bind(userId, nowIso, code)
    .run();

  if ((claimed.meta?.changes || 0) === 0) {
    return { success: false, error: "CODE_ALREADY_USED" };
  }

  const profile = await db.prepare("SELECT premium_until FROM profiles WHERE id = ?").bind(userId).first();
  const nextUntil = addDaysFromNowOrExisting(profile?.premium_until, codeRow.duration_days, now);

  await db.batch([
    db
      .prepare("UPDATE profiles SET plan = 'premium', premium_until = ?, premium_since = COALESCE(premium_since, ?) WHERE id = ?")
      .bind(nextUntil, nowIso, userId),
    db
      .prepare(
        `INSERT OR IGNORE INTO entitlement_grants (profile_id, source, source_ref, days, amount_vnd, reason, status, created_at)
         VALUES (?, 'code', ?, ?, 0, 'Activation code', 'active', ?)`
      )
      .bind(userId, code, codeRow.duration_days, nowIso),
  ]);

  await grantReferralBonusServer(db, userId, REFERRAL_BONUS_DAYS, now);

  return { success: true, plan: "premium", duration_days: codeRow.duration_days };
}

/** Áp dụng mã giới thiệu từ bạn bè (trước khi thanh toán) */
export async function applyReferralCodeServer(db, userId, rawCode, now = new Date()) {
  if (!userId) return { success: false, error: "NOT_AUTHENTICATED" };
  const code = String(rawCode || "").trim().toUpperCase();

  const already = await db.prepare("SELECT id FROM referrals WHERE referee_id = ?").bind(userId).first();
  if (already) return { success: false, error: "ALREADY_REFERRED" };

  const referrer = await db.prepare("SELECT id FROM profiles WHERE referral_code = ?").bind(code).first();
  if (!referrer) return { success: false, error: "CODE_NOT_FOUND" };
  if (referrer.id === userId) return { success: false, error: "SELF_REFERRAL" };

  const nowIso = now.toISOString();
  await db.batch([
    db
      .prepare("INSERT INTO referrals (referrer_id, referee_id, rewarded, created_at) VALUES (?, ?, 0, ?)")
      .bind(referrer.id, userId, nowIso),
    db.prepare("UPDATE profiles SET referred_by = ? WHERE id = ?").bind(referrer.id, userId),
  ]);

  return { success: true };
}

/** Hạ tài khoản Premium hết hạn về `free` (chạy hằng đêm 00:00 VN bởi Cron Trigger) */
export async function expirePremiumServer(db, now = new Date()) {
  const res = await db
    .prepare("UPDATE profiles SET plan = 'free' WHERE plan = 'premium' AND (premium_until IS NULL OR premium_until < ?)")
    .bind(now.toISOString())
    .run();
  return res.meta?.changes || 0;
}

/** Tạo hồ sơ trẻ mới (enforce Paid-only: Free = 0 bé, Premium = tối đa 6 bé) */
export async function createChildServer(db, userId, { name, charClass = "Warrior", uiMode = "kid" }, now = new Date()) {
  if (!userId) return { ok: false, error: "NOT_AUTHENTICATED" };
  const cleanName = String(name || "").trim().slice(0, 40);
  if (!cleanName) return { ok: false, error: "NAME_REQUIRED" };
  if (!VALID_CHAR_CLASSES.has(charClass)) return { ok: false, error: "INVALID_CHAR_CLASS" };
  const safeUiMode = VALID_UI_MODES.has(uiMode) ? uiMode : "kid";

  const profile = await db.prepare("SELECT plan, premium_until FROM profiles WHERE id = ?").bind(userId).first();
  const isPremiumActive =
    profile?.plan === "premium" && profile.premium_until && new Date(profile.premium_until).getTime() > now.getTime();
  if (!isPremiumActive) {
    return { ok: false, error: "PREMIUM_REQUIRED" };
  }

  const cntRow = await db.prepare("SELECT count(*) AS cnt FROM children WHERE parent_id = ?").bind(userId).first();
  if ((cntRow?.cnt || 0) >= MAX_CHILDREN_PREMIUM) {
    return { ok: false, error: "MAX_CHILDREN_REACHED" };
  }

  const id = randomUuid();
  const nowIso = now.toISOString();
  await db
    .prepare("INSERT INTO children (id, parent_id, name, char_class, ui_mode, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, userId, cleanName, charClass, safeUiMode, nowIso)
    .run();

  return {
    ok: true,
    child: { id, name: cleanName, char_class: charClass, ui_mode: safeUiMode },
  };
}

/** Đổi chế độ hiển thị (kid / teen) cho hồ sơ trẻ */
export async function updateChildUiModeServer(db, userId, childId, uiMode) {
  if (!VALID_UI_MODES.has(uiMode)) return { ok: false, error: "INVALID_UI_MODE" };
  const res = await db
    .prepare("UPDATE children SET ui_mode = ? WHERE id = ? AND parent_id = ?")
    .bind(uiMode, childId, userId)
    .run();
  if ((res.meta?.changes || 0) === 0) return { ok: false, error: "FORBIDDEN_CHILD" };
  return { ok: true };
}

/** Xóa hồ sơ trẻ có bắt buộc xác thực Parent PIN server-side (chặn bypass xóa cascade) */
export async function deleteChildWithPinServer(db, userId, childId, parentPin, now = new Date()) {
  if (!userId) return { ok: false, error: "UNAUTHENTICATED" };
  const pinOk = typeof parentPin === "string" && (await verifyParentPinServer(db, userId, parentPin, now));
  if (!pinOk) return { ok: false, error: "UNAUTHORIZED_PARENT_PIN" };

  const res = await db.prepare("DELETE FROM children WHERE id = ? AND parent_id = ?").bind(childId, userId).run();
  if ((res.meta?.changes || 0) === 0) return { ok: false, error: "FORBIDDEN_CHILD" };
  return { ok: true };
}

/** Giao quà giữa anh chị em trong cùng gia đình (server-side, giữ nguyên weekly10/tasksRevision của bé nhận) */
export async function deliverSiblingGiftServer(db, { userId, toChildId, giftId, fromName }, now = new Date()) {
  const child = await db
    .prepare("SELECT id FROM children WHERE id = ? AND parent_id = ?")
    .bind(toChildId, userId)
    .first();
  if (!child) return { ok: false, error: "FORBIDDEN_CHILD" };

  const row = await db
    .prepare("SELECT state, tasks_revision, weekly10_revision, last_reset_date FROM game_states WHERE child_id = ?")
    .bind(toChildId)
    .first();

  const current = migrateState(row ? JSON.parse(row.state) : null);
  const next = applyGiftToRecipient(current, giftId, fromName);
  const nowIso = now.toISOString();

  if (row) {
    const upd = await db
      .prepare(
        `UPDATE game_states SET state = ?, updated_at = ?
         WHERE child_id = ? AND tasks_revision = ? AND weekly10_revision = ?`
      )
      .bind(JSON.stringify(next), nowIso, toChildId, row.tasks_revision, row.weekly10_revision)
      .run();
    if ((upd.meta?.changes || 0) === 0) {
      return { ok: false, error: "CONFLICT_RETRY" };
    }
  } else {
    await db
      .prepare(
        `INSERT INTO game_states (child_id, state, tasks_revision, weekly10_revision, last_reset_date, updated_at)
         VALUES (?, ?, 0, ?, '', ?)`
      )
      .bind(toChildId, JSON.stringify(next), next.weekly10?.revision || 0, nowIso)
      .run();
  }

  return { ok: true, state: next, updatedAt: nowIso };
}
