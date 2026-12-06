import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * One-time codes from an authenticator app (TOTP, RFC 6238), and the recovery codes that
 * stand in for it when the phone is lost.
 *
 * The shared secret is 20 random bytes, the size HMAC-SHA1 works with, written in base32
 * as every authenticator app expects. A code is good for its 30-second step and the steps
 * either side, for clocks that are a little out; once used, no code of that step or an
 * earlier one is accepted again, so a code seen over a shoulder cannot be replayed.
 */

const STEP_SECONDS = 30;
const DIGITS = 6;
/** Steps either side of now that are accepted. */
const WINDOW = 1;
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0, value = 0, out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Uint8Array {
  const clean = text.toUpperCase().replace(/[\s=-]/g, "");
  const out: number[] = [];
  let bits = 0, value = 0;
  for (const char of clean) {
    const index = BASE32.indexOf(char);
    if (index === -1) throw new Error("Not base32");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Uint8Array.from(out);
}

/** A new shared secret, in base32. */
export function newTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

/** The code for one step (HOTP, RFC 4226), `digits` long. */
export function hotp(secret: Uint8Array, counter: number, digits: number = DIGITS): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac("sha1", secret).update(message).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const number = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits;
  return String(number).padStart(digits, "0");
}

/** The step a moment falls in. */
export const stepAt = (ms: number): number => Math.floor(ms / 1000 / STEP_SECONDS);

/**
 * The step `code` belongs to, if it is right for now or a step either side and newer than
 * `lastStep`, the step of the last code accepted; otherwise null.
 */
export function matchTotp(secretBase32: string, code: string, nowMs: number, lastStep: number | null): number | null {
  const digits = code.replace(/\s/g, "");
  if (!/^\d{6}$/.test(digits)) return null;
  const secret = base32Decode(secretBase32);
  const now = stepAt(nowMs);
  // The code just used, while it is still current: the next step can, rarely, have the same
  // digits, and would let it through a second time.
  if (lastStep !== null && lastStep >= now - WINDOW && timingSafeEqual(Buffer.from(hotp(secret, lastStep)), Buffer.from(digits))) return null;
  let found: number | null = null;
  // Every step is computed, so how long this takes does not say which one matched.
  for (let step = now - WINDOW; step <= now + WINDOW; step++) {
    if (step <= (lastStep ?? -1)) continue;
    if (timingSafeEqual(Buffer.from(hotp(secret, step)), Buffer.from(digits))) found ??= step;
  }
  return found;
}

/** What an authenticator app reads from the QR code. */
export function otpauthUri(issuer: string, account: string, secretBase32: string): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const query = new URLSearchParams({ secret: secretBase32, issuer, algorithm: "SHA1", digits: String(DIGITS), period: String(STEP_SECONDS) });
  return `otpauth://totp/${label}?${query}`;
}

// ─── Recovery codes ──────────────────────────────────────────────────────────

/** Recovery codes handed out at a time. */
export const RECOVERY_CODE_COUNT = 10;
/** No 0/O or 1/l/I: they are read off paper and typed in by hand. */
const RECOVERY_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

/** New recovery codes, as shown: `xxxxx-xxxxx`, about 49 bits each. */
export function newRecoveryCodes(count: number = RECOVERY_CODE_COUNT): string[] {
  return Array.from({ length: count }, () => {
    const bytes = randomBytes(10);
    const chars = Array.from(bytes, b => RECOVERY_ALPHABET[b % RECOVERY_ALPHABET.length]).join("");
    return `${chars.slice(0, 5)}-${chars.slice(5)}`;
  });
}

/** A recovery code as typed, reduced to what it is: case, spaces and dashes do not count. */
export function normaliseRecoveryCode(code: string): string {
  return code.toLowerCase().replace(/[\s-]/g, "");
}

/**
 * What is stored for a recovery code. A fast hash is enough: the codes are random and long,
 * so there is nothing for a slow one to protect, as with API keys.
 */
export function hashRecoveryCode(code: string): string {
  return createHash("sha256").update(normaliseRecoveryCode(code)).digest("hex");
}

/** Whether `text` looks like a recovery code rather than a 6-digit one. */
export const isRecoveryCode = (text: string): boolean => normaliseRecoveryCode(text).length === 10;
