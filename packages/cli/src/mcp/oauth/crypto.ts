/**
 * Small cryptographic helpers of the OAuth server of `exocortex mcp --http`
 * (req 4153eb29): random tokens, SHA-256 hashes, constant-time comparison,
 * base32 and TOTP (RFC 6238 over HOTP, RFC 4226). Only `node:crypto` is used —
 * the CLI bundle gains no dependency.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "crypto";

/** Encode bytes as base64url without padding. */
export function base64url(bytes: Buffer): string {
  return bytes.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Decode base64url (padding optional); `null` when the text is not base64url. */
export function fromBase64url(text: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(text)) return null;
  return Buffer.from(text.replace(/=+$/, "").replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

/** A random token of `bytes` bytes, base64url. */
export function randomToken(bytes = 32): string {
  return base64url(randomBytes(bytes));
}

export function sha256(data: Buffer | string): Buffer {
  return createHash("sha256").update(data).digest();
}

/** Hex SHA-256 of a token: the only form in which a token is stored. */
export function tokenHash(token: string): string {
  return sha256(token).toString("hex");
}

/** Compare two strings in time independent of where they differ. */
export function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) {
    // Still spend a comparison so the length mismatch is not the only fast path.
    timingSafeEqual(left, left);
    return false;
  }
  return timingSafeEqual(left, right);
}

/** PKCE S256: base64url(SHA-256(verifier)). */
export function pkceChallenge(verifier: string): string {
  return base64url(sha256(verifier));
}

/** A PKCE code verifier is 43–128 characters of the unreserved set (RFC 7636 §4.1). */
export function isPkceVerifier(text: string): boolean {
  return /^[A-Za-z0-9\-._~]{43,128}$/.test(text);
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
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

export function base32Decode(text: string): Buffer {
  const clean = text.replace(/=+$/, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = BASE32.indexOf(char);
    if (index === -1) throw new Error("invalid base32");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** TOTP time step, seconds (RFC 6238 default). */
export const TOTP_STEP_SECONDS = 30;
/** Accepted drift, in steps, on each side of the current one. */
export const TOTP_WINDOW = 1;
/** Digits of a code. */
export const TOTP_DIGITS = 6;

/** HOTP value (RFC 4226) of `counter` as a zero-padded decimal string. */
export function hotp(secret: Buffer, counter: number): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", secret).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) | (digest[offset + 1] << 16) | (digest[offset + 2] << 8) | digest[offset + 3];
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, "0");
}

/** The TOTP step of a moment in milliseconds. */
export function totpStep(nowMs: number): number {
  return Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);
}

/**
 * Check a TOTP `code` at the current step ±{@link TOTP_WINDOW}. A step not
 * later than `lastUsedStep` is never accepted, so a used code (and any code
 * older than it) cannot be replayed. Returns the matched step or `null`.
 */
export function verifyTotp(secret: Buffer, code: string, nowMs: number, lastUsedStep: number): number | null {
  if (!/^[0-9]{6}$/.test(code)) return null;
  const current = totpStep(nowMs);
  let matched: number | null = null;
  for (let delta = -TOTP_WINDOW; delta <= TOTP_WINDOW; delta++) {
    const step = current + delta;
    // Every candidate is compared, so the time taken does not tell which one matched.
    const equal = constantTimeEqual(hotp(secret, step), code);
    if (equal && step > lastUsedStep && matched === null) matched = step;
  }
  return matched;
}
