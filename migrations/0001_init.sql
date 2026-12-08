-- ============================================================
-- Level Up Kids — Cloudflare D1 Schema (SQLite)
-- Thay thế toàn bộ 21 Supabase PostgreSQL migrations bằng
-- kiến trúc 100% Cloudflare (D1 + Workers API + Durable Objects + Cron).
-- ============================================================

-- 1. USERS (thay auth.users của Supabase Auth)
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  must_reset_password INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

-- 2. SESSIONS (HTTP-only session cookie — lưu SHA-256 hash của token)
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);
CREATE INDEX IF NOT EXISTS sessions_expires_idx ON sessions(expires_at);

-- 3. PASSWORD RESET TOKENS (đặt lại mật khẩu qua mã 6 số gửi Resend email)
CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS reset_tokens_user_idx ON password_reset_tokens(user_id);

-- 4. PROFILES (tài khoản phụ huynh, gói Premium, mã thanh toán, referral, PIN)
CREATE TABLE IF NOT EXISTS profiles (
  id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  email TEXT NOT NULL COLLATE NOCASE,
  display_name TEXT,
  plan TEXT NOT NULL DEFAULT 'free' CHECK(plan IN ('free', 'premium')),
  premium_until TEXT,
  premium_since TEXT,
  payment_code TEXT NOT NULL UNIQUE,
  referral_code TEXT NOT NULL UNIQUE,
  referred_by TEXT REFERENCES profiles(id),
  locale TEXT NOT NULL DEFAULT 'vi' CHECK(locale IN ('vi', 'en')),
  is_admin INTEGER NOT NULL DEFAULT 0,
  parent_pin_hash TEXT,
  pin_fail_count INTEGER NOT NULL DEFAULT 0,
  pin_locked_until TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS profiles_email_idx ON profiles(email);
CREATE INDEX IF NOT EXISTS profiles_plan_until_idx ON profiles(plan, premium_until);

-- 5. CHILDREN (hồ sơ các bé — tối đa 6 bé cho tài khoản Premium, 0 bé cho Free)
CREATE TABLE IF NOT EXISTS children (
  id TEXT PRIMARY KEY,
  parent_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  char_class TEXT NOT NULL DEFAULT 'Warrior' CHECK(char_class IN ('Warrior', 'Mage', 'Druid')),
  ui_mode TEXT NOT NULL DEFAULT 'kid' CHECK(ui_mode IN ('kid', 'teen')),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS children_parent_idx ON children(parent_id);

-- 6. GAME STATES (toàn bộ trạng thái game + cột CAS atomic trên D1 SQLite)
CREATE TABLE IF NOT EXISTS game_states (
  child_id TEXT PRIMARY KEY REFERENCES children(id) ON DELETE CASCADE,
  state TEXT NOT NULL DEFAULT '{}',
  tasks_revision INTEGER NOT NULL DEFAULT 0,
  weekly10_revision INTEGER NOT NULL DEFAULT 0,
  last_reset_date TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

-- 7. ACTIVATION CODES (mã kích hoạt Premium tạo bởi Admin)
CREATE TABLE IF NOT EXISTS activation_codes (
  code TEXT PRIMARY KEY,
  plan TEXT NOT NULL DEFAULT 'premium',
  duration_days INTEGER NOT NULL DEFAULT 365,
  redeemed_by TEXT REFERENCES profiles(id),
  redeemed_at TEXT,
  note TEXT,
  created_at TEXT NOT NULL
);

-- 8. PAYMENTS (nhật ký webhook SePay & kích hoạt thủ công)
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sepay_tx_id TEXT UNIQUE,
  profile_id TEXT REFERENCES profiles(id),
  amount REAL NOT NULL DEFAULT 0,
  transfer_content TEXT,
  status TEXT NOT NULL DEFAULT 'received' CHECK(status IN ('received', 'activated', 'unmatched', 'ignored', 'manual')),
  raw TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS payments_status_created_idx ON payments(status, created_at);

-- 9. EVENTS (funnel analytics write-only từ client)
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  session_id TEXT,
  user_id TEXT REFERENCES profiles(id) ON DELETE SET NULL,
  props TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_name_created_idx ON events(name, created_at);

-- 10. PUSH SUBSCRIPTIONS (Web Push cho thiết bị phụ huynh & con)
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  audience TEXT NOT NULL DEFAULT 'parent' CHECK(audience IN ('parent', 'child')),
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS push_subs_user_idx ON push_subscriptions(user_id);

-- 11. REFERRALS (giới thiệu 2 chiều: +180 ngày cho cả 2 gia đình khi kích hoạt lần đầu)
CREATE TABLE IF NOT EXISTS referrals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  referrer_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  referee_id TEXT NOT NULL UNIQUE REFERENCES profiles(id) ON DELETE CASCADE,
  rewarded INTEGER NOT NULL DEFAULT 0,
  rewarded_at TEXT,
  created_at TEXT NOT NULL,
  CHECK(referrer_id <> referee_id)
);
CREATE INDEX IF NOT EXISTS referrals_referrer_idx ON referrals(referrer_id);

-- 12. LIFECYCLE LOG (chống gửi trùng email lifecycle welcome/day3/week4)
CREATE TABLE IF NOT EXISTS lifecycle_log (
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  PRIMARY KEY(profile_id, kind)
);

-- 13. ENTITLEMENT GRANTS (sổ cái cấp/thu hồi quyền Premium — append-only, idempotent)
CREATE TABLE IF NOT EXISTS entitlement_grants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK(source IN ('sepay', 'code', 'referral', 'admin', 'migration', 'provisional')),
  source_ref TEXT NOT NULL,
  days INTEGER NOT NULL,
  amount_vnd REAL NOT NULL DEFAULT 0,
  granted_by TEXT REFERENCES profiles(id),
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'voided')),
  voided_by TEXT REFERENCES profiles(id),
  voided_reason TEXT,
  voided_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(source, source_ref)
);
CREATE INDEX IF NOT EXISTS entitlement_grants_profile_idx ON entitlement_grants(profile_id);

-- 14. ADMIN ACTIONS (nhật ký audit thao tác quản trị viên — append-only)
CREATE TABLE IF NOT EXISTS admin_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id TEXT NOT NULL REFERENCES profiles(id),
  target_profile_id TEXT REFERENCES profiles(id),
  action TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS admin_actions_created_idx ON admin_actions(created_at);
