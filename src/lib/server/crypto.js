/**
 * Web Crypto helpers — 100% native Cloudflare Workers & Node 20+ (0 dependencies).
 * Dùng PBKDF2-SHA256 (100.000 vòng) cho account password và Parent PIN,
 * SHA-256 cho session token / reset code, và constant-time compare chống timing attack.
 */

const PBKDF2_ITERATIONS = 100_000;
const SALT_BYTES = 16;
const HASH_BITS = 256;
const SAFE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

function toBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function fromBase64(b64) {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function toHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

/** Constant-time byte/string equality check */
export function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/** Hash secret (password hoặc PIN) bằng PBKDF2-SHA256 */
export async function hashSecret(plain) {
  const salt = new Uint8Array(SALT_BYTES);
  crypto.getRandomValues(salt);
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey("raw", enc.encode(String(plain)), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ITERATIONS },
    baseKey,
    HASH_BITS
  );
  return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${toBase64(salt)}$${toBase64(new Uint8Array(bits))}`;
}

/** Xác thực password hoặc PIN theo format pbkdf2_sha256$iter$salt$hash */
export async function verifySecret(plain, stored) {
  if (!plain || !stored || typeof stored !== "string") return false;
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 10_000 || iterations > 500_000) return false;
  try {
    const salt = fromBase64(parts[2]);
    const enc = new TextEncoder();
    const baseKey = await crypto.subtle.importKey("raw", enc.encode(String(plain)), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations },
      baseKey,
      HASH_BITS
    );
    const computedB64 = toBase64(new Uint8Array(bits));
    return timingSafeEqual(computedB64, parts[3]);
  } catch {
    return false;
  }
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text)));
  return toHex(new Uint8Array(digest));
}

export function randomToken(byteLen = 32) {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  return toHex(bytes);
}

export function randomUuid() {
  return crypto.randomUUID();
}

/** Sinh mã chữ-số không mơ hồ (bỏ 0/O/1/I) dùng cho payment_code, referral_code, activation_codes */
export function randomSafeChars(len) {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < len; i++) {
    out += SAFE_ALPHABET[bytes[i] % SAFE_ALPHABET.length];
  }
  return out;
}

export function generatePaymentCode() {
  return "LUK" + randomSafeChars(8);
}

export function generateReferralCode() {
  return "REF" + randomSafeChars(6);
}

export function generateActivationCode() {
  return `LUKID-${randomSafeChars(4)}-${randomSafeChars(4)}`;
}

export function generateSixDigitCode() {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return String(buf[0] % 1_000_000).padStart(6, "0");
}
