import type { VaultSecretData } from "./types";

export type OtpMode = "totp" | "hotp";
export type OtpAlgorithm = "SHA1" | "SHA256" | "SHA512";

export type OtpFields = {
  mode: OtpMode;
  issuer: string;
  account: string;
  secret: string;
  algorithm: OtpAlgorithm;
  digits: number;
  period: number;
  counter: number;
  recoveryCodes: string;
};

export const OTP_RECOVERY_CODE_MAX_LENGTH = 128;
export const OTP_RECOVERY_CODE_MAX_COUNT = 100;
export const OTP_RECOVERY_CODES_MAX_BYTES = 8 * 1024;

export type RecoveryCodeStats = {
  normalized: string;
  count: number;
  bytes: number;
  error?: "OTP_RECOVERY_CODE_COUNT_INVALID" | "OTP_RECOVERY_CODE_TOO_LONG" | "OTP_RECOVERY_CODES_TOO_LARGE";
};

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function cryptoHash(algorithm: OtpAlgorithm): "SHA-1" | "SHA-256" | "SHA-512" {
  return algorithm === "SHA1" ? "SHA-1" : algorithm === "SHA256" ? "SHA-256" : "SHA-512";
}

function field(fields: Record<string, string>, key: string): string {
  return typeof fields[key] === "string" ? fields[key].trim() : "";
}

export function normalizeBase32(value: string): string {
  return value.replace(/[\s-]/g, "").replace(/=+$/g, "").toUpperCase();
}

export function base32ToBytes(value: string): Uint8Array {
  const normalized = normalizeBase32(value);
  if (!normalized || !/^[A-Z2-7]+$/.test(normalized)) throw new Error("OTP_SECRET_INVALID");
  let buffer = 0;
  let bits = 0;
  const output: number[] = [];
  for (const character of normalized) {
    buffer = (buffer << 5) | BASE32_ALPHABET.indexOf(character);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      output.push((buffer >>> bits) & 0xff);
    }
  }
  if (output.length === 0) throw new Error("OTP_SECRET_INVALID");
  return new Uint8Array(output);
}

export function getRecoveryCodeStats(value: string): RecoveryCodeStats {
  const codes = value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const normalized = codes.join("\n");
  const bytes = new TextEncoder().encode(normalized).byteLength;
  const error = codes.length > OTP_RECOVERY_CODE_MAX_COUNT
    ? "OTP_RECOVERY_CODE_COUNT_INVALID"
    : codes.some((code) => Array.from(code).length > OTP_RECOVERY_CODE_MAX_LENGTH)
      ? "OTP_RECOVERY_CODE_TOO_LONG"
      : bytes > OTP_RECOVERY_CODES_MAX_BYTES
        ? "OTP_RECOVERY_CODES_TOO_LARGE"
        : undefined;
  return { normalized, count: codes.length, bytes, error };
}

export function normalizeRecoveryCodes(value: string): string {
  const stats = getRecoveryCodeStats(value);
  if (stats.error) throw new Error(stats.error);
  return stats.normalized;
}

export function normalizeOtpFields(fields: Record<string, string>): OtpFields {
  const mode = field(fields, "mode").toLowerCase() || "totp";
  if (mode !== "totp" && mode !== "hotp") throw new Error("OTP_MODE_INVALID");
  const algorithm = field(fields, "algorithm").toUpperCase() || "SHA1";
  if (algorithm !== "SHA1" && algorithm !== "SHA256" && algorithm !== "SHA512") throw new Error("OTP_ALGORITHM_INVALID");
  const digits = Number(field(fields, "digits") || "6");
  if (digits !== 6 && digits !== 8) throw new Error("OTP_DIGITS_INVALID");
  const period = Number(field(fields, "period") || "30");
  if (!Number.isInteger(period) || period < 1 || period > 3600) throw new Error("OTP_PERIOD_INVALID");
  const counter = Number(field(fields, "counter") || "0");
  if (!Number.isSafeInteger(counter) || counter < 0) throw new Error("OTP_COUNTER_INVALID");
  const secret = normalizeBase32(field(fields, "secret"));
  base32ToBytes(secret);
  return {
    mode,
    issuer: field(fields, "issuer"),
    account: field(fields, "account"),
    secret,
    algorithm,
    digits,
    period,
    counter,
    recoveryCodes: typeof fields.recoveryCodes === "string" ? normalizeRecoveryCodes(fields.recoveryCodes) : "",
  };
}

export function otpFieldsToRecord(config: OtpFields): Record<string, string> {
  return {
    mode: config.mode,
    issuer: config.issuer,
    account: config.account,
    secret: config.secret,
    algorithm: config.algorithm,
    digits: String(config.digits),
    period: String(config.period),
    counter: String(config.counter),
    recoveryCodes: config.recoveryCodes,
  };
}

function decodeLabel(value: string): string {
  try { return decodeURIComponent(value); } catch { throw new Error("OTP_URI_INVALID"); }
}

export function parseOtpAuthUri(raw: string): Record<string, string> {
  let uri: URL;
  try { uri = new URL(raw.trim()); } catch { throw new Error("OTP_URI_INVALID"); }
  if (uri.protocol !== "otpauth:") throw new Error("OTP_URI_INVALID");
  const mode = uri.hostname.toLowerCase();
  if (mode !== "totp" && mode !== "hotp") throw new Error("OTP_MODE_INVALID");
  const label = decodeLabel(uri.pathname.replace(/^\//, ""));
  const separator = label.indexOf(":");
  const labelIssuer = separator >= 0 ? label.slice(0, separator) : "";
  const account = separator >= 0 ? label.slice(separator + 1) : label;
  const issuer = uri.searchParams.get("issuer")?.trim() || labelIssuer;
  const secret = normalizeBase32(uri.searchParams.get("secret") ?? "");
  base32ToBytes(secret);
  const algorithm = (uri.searchParams.get("algorithm") || "SHA1").toUpperCase();
  if (algorithm !== "SHA1" && algorithm !== "SHA256" && algorithm !== "SHA512") throw new Error("OTP_ALGORITHM_INVALID");
  const digits = uri.searchParams.get("digits") || "6";
  if (digits !== "6" && digits !== "8") throw new Error("OTP_DIGITS_INVALID");
  const result: Record<string, string> = {
    mode,
    issuer,
    account,
    secret,
    algorithm,
    digits,
    period: uri.searchParams.get("period") || "30",
    counter: uri.searchParams.get("counter") || "0",
    recoveryCodes: "",
  };
  if (mode === "hotp" && !uri.searchParams.has("counter")) throw new Error("OTP_COUNTER_INVALID");
  normalizeOtpFields(result);
  return result;
}

export async function generateOtpCode(config: OtpFields, movingFactor: number): Promise<string> {
  const secret = base32ToBytes(config.secret);
  if (!Number.isSafeInteger(movingFactor) || movingFactor < 0) throw new Error("OTP_COUNTER_INVALID");
  const message = new ArrayBuffer(8);
  const view = new DataView(message);
  const high = Math.floor(movingFactor / 0x100000000);
  const low = movingFactor >>> 0;
  view.setUint32(0, high);
  view.setUint32(4, low);
  const key = await crypto.subtle.importKey(
    "raw", secret as BufferSource, { name: "HMAC", hash: cryptoHash(config.algorithm) }, false, ["sign"],
  );
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, message));
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = ((digest[offset] & 0x7f) << 24)
    | ((digest[offset + 1] & 0xff) << 16)
    | ((digest[offset + 2] & 0xff) << 8)
    | (digest[offset + 3] & 0xff);
  return String(binary % (10 ** config.digits)).padStart(config.digits, "0");
}

export function totpMovingFactor(config: OtpFields, timestamp = Date.now()): number {
  return Math.floor(timestamp / 1000 / config.period);
}

export function totpRemainingSeconds(config: OtpFields, timestamp = Date.now()): number {
  const elapsed = Math.floor(timestamp / 1000) % config.period;
  return config.period - elapsed;
}

export function validateOtpSecretData(data: VaultSecretData): VaultSecretData {
  const config = normalizeOtpFields(data.fields);
  return { ...data, fields: otpFieldsToRecord(config) };
}
