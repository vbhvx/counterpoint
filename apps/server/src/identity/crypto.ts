/**
 * Identity crypto: scrypt password hashes, peppered token digests, RFC 6238 TOTP (own implementation,
 * no dependency), AES-256-GCM for the stored authenticator secret.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomInt, scrypt, timingSafeEqual } from "node:crypto";

const N = 16384;
const R = 8;
const P = 1;

function scryptAsync(password: string, salt: Buffer, n: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => scrypt(password, salt, 64, { N: n, r, p, maxmem: 64 * 1024 * 1024 }, (e, key) => (e ? reject(e) : resolve(key))));
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, N, R, P);
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, salt, hash] = stored.split("$");
  if (alg !== "scrypt" || !n || !r || !p || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64url");
  const got = await scryptAsync(password, Buffer.from(salt, "base64url"), Number(n), Number(r), Number(p));
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** A hash to compare against when the email is unknown, so login timing does not reveal accounts. */
export const DUMMY_HASH = "scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA$" + Buffer.alloc(64).toString("base64url");

const COMMON = new Set(
  ["password", "password1", "password123", "12345678", "123456789", "1234567890", "qwerty123", "qwertyuiop", "iloveyou", "11111111", "letmein123", "admin1234", "welcome123", "abc12345", "trading123", "counterpoint"].map((s) => s.toLowerCase()),
);
export function passwordProblem(pw: string): string | null {
  if (pw.length < 8) return "Use at least 8 characters.";
  if (pw.length > 200) return "Use at most 200 characters.";
  if (COMMON.has(pw.toLowerCase())) return "That password is too common.";
  return null;
}

export class Secrets {
  private readonly pepper: string;
  private readonly key: Buffer;
  constructor(secret: string) {
    this.pepper = createHash("sha256").update(`pepper:${secret}`).digest("hex");
    this.key = createHash("sha256").update(`aes:${secret}`).digest();
  }
  hash(value: string): string {
    return createHash("sha256").update(this.pepper).update(value).digest("hex");
  }
  encrypt(plain: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return [iv, c.getAuthTag(), enc].map((b) => b.toString("base64url")).join(".");
  }
  decrypt(blob: string): string {
    const [iv, tag, enc] = blob.split(".").map((s) => Buffer.from(s ?? "", "base64url"));
    if (!iv || !tag || !enc) throw new Error("bad ciphertext");
    const d = createDecipheriv("aes-256-gcm", this.key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(enc), d.final()]).toString("utf8");
  }
}

export const randomToken = (bytes = 32): string => randomBytes(bytes).toString("base64url");
export const randomCode = (): string => String(randomInt(0, 1_000_000)).padStart(6, "0");
export function newRecoveryCode(): string {
  const a = randomBytes(5).toString("hex");
  return `${a.slice(0, 5)}-${a.slice(5)}`;
}
export function safeStringEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// ---------------------------------------------------------------- TOTP (RFC 6238, SHA-1, 30 s, 6 digits)

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
function base32Decode(s: string): Buffer {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of s.replace(/=+$/u, "").toUpperCase()) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error("bad base32");
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}
export const newTotpSecret = (): string => base32Encode(randomBytes(20));

export function totpAt(secretB32: string, step: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac("sha1", base32Decode(secretB32)).update(msg).digest();
  const off = h[h.length - 1]! & 15;
  const code = (((h[off]! & 127) << 24) | (h[off + 1]! << 16) | (h[off + 2]! << 8) | h[off + 3]!) % 1_000_000;
  return String(code).padStart(6, "0");
}
/** Returns the matching time step (within +-1) or null. The caller refuses steps <= the last accepted one. */
export function verifyTotp(secretB32: string, code: string, nowMs = Date.now()): number | null {
  if (!/^\d{6}$/u.test(code)) return null;
  const step = Math.floor(nowMs / 30_000);
  for (const s of [step, step - 1, step + 1]) if (safeStringEqual(totpAt(secretB32, s), code)) return s;
  return null;
}
export const otpauthUrl = (secret: string, email: string): string =>
  `otpauth://totp/Counterpoint:${encodeURIComponent(email)}?secret=${secret}&issuer=Counterpoint&algorithm=SHA1&digits=6&period=30`;

export function luhn(num: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = num.length - 1; i >= 0; i--) {
    let d = num.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (alt) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    alt = !alt;
  }
  return num.length >= 12 && sum % 10 === 0;
}
export function cardBrand(num: string): string {
  if (/^4/u.test(num)) return "Visa";
  if (/^(5[1-5]|2[2-7])/u.test(num)) return "Mastercard";
  if (/^3[47]/u.test(num)) return "Amex";
  return "Card";
}
