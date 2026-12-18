import { base64UrlToBytes, bytesToBase64Url, isBase64Url } from "./base64-url";
import { derivePasswordKey, exportRawKey } from "./password-key";
import type { PrivacyEnvelope, PrivacyMetadata, VaultSecretData } from "./types";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const PRIVACY_VERSION = 1;
export const PRIVACY_SALT_BYTES = 16;
export const PRIVACY_KEY_BYTES = 32;
export const PRIVACY_IV_BYTES = 12;
export const PRIVACY_KDF_ITERATIONS = 250_000;
export const PRIVACY_MIN_ITERATIONS = 1_000;
export const PRIVACY_MAX_ITERATIONS = 2_000_000;

function hasBytes(value: unknown, expected: number): value is string {
  if (typeof value !== "string" || !isBase64Url(value)) return false;
  try {
    return base64UrlToBytes(value).byteLength === expected;
  } catch {
    return false;
  }
}

export function isValidPrivacySalt(value: unknown): value is string {
  return hasBytes(value, PRIVACY_SALT_BYTES);
}

export function isValidPrivacyKey(value: unknown): value is string {
  return hasBytes(value, PRIVACY_KEY_BYTES);
}

export function isValidPrivacyIterations(value: unknown): value is number {
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= PRIVACY_MIN_ITERATIONS
    && value <= PRIVACY_MAX_ITERATIONS;
}

export function isValidPrivacyMetadata(value: unknown): value is PrivacyMetadata {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return isValidPrivacySalt(record.salt) && isValidPrivacyIterations(record.iterations);
}

export function isValidPrivacyEnvelope(value: unknown): value is PrivacyEnvelope {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return record.version === PRIVACY_VERSION
    && isValidPrivacySalt(record.salt)
    && isValidPrivacyIterations(record.iterations)
    && hasBytes(record.iv, PRIVACY_IV_BYTES)
    && typeof record.ciphertext === "string"
    && isBase64Url(record.ciphertext);
}

export function createPrivacySalt(): string {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(PRIVACY_SALT_BYTES)));
}

export async function derivePrivacyKey(password: string, salt: string, iterations: number): Promise<string> {
  if (!isValidPrivacySalt(salt) || !isValidPrivacyIterations(iterations)) throw new Error("PRIVACY_PARAMS_INVALID");
  return exportRawKey(await derivePasswordKey(password, base64UrlToBytes(salt), iterations, PRIVACY_KEY_BYTES));
}

function privacyAad(salt: string, itemType: string, version = PRIVACY_VERSION): Uint8Array {
  return encoder.encode(`cfkey:privacy:v${version}:${salt}:${itemType}`);
}

async function importPrivacyKey(key: string, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  if (!isValidPrivacyKey(key)) throw new Error("PRIVACY_PARAMS_INVALID");
  return crypto.subtle.importKey("raw", base64UrlToBytes(key) as BufferSource, { name: "AES-GCM" }, false, [usage]);
}

export async function encryptPrivacySecret(
  key: string,
  salt: string,
  iterations: number,
  itemType: string,
  data: VaultSecretData,
): Promise<PrivacyEnvelope> {
  if (!isValidPrivacySalt(salt) || !isValidPrivacyIterations(iterations)) throw new Error("PRIVACY_PARAMS_INVALID");
  const iv = crypto.getRandomValues(new Uint8Array(PRIVACY_IV_BYTES));
  const encrypted = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: iv as BufferSource,
      additionalData: privacyAad(salt, itemType) as BufferSource,
    },
    await importPrivacyKey(key, "encrypt"),
    encoder.encode(JSON.stringify(data)),
  );
  return {
    version: PRIVACY_VERSION,
    salt,
    iterations,
    iv: bytesToBase64Url(iv),
    ciphertext: bytesToBase64Url(new Uint8Array(encrypted)),
  };
}

export async function decryptPrivacySecret(
  key: string,
  itemType: string,
  envelope: PrivacyEnvelope,
): Promise<VaultSecretData> {
  if (!isValidPrivacyEnvelope(envelope)) throw new Error("PRIVACY_PARAMS_INVALID");
  let plaintext: ArrayBuffer;
  try {
    plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: base64UrlToBytes(envelope.iv) as BufferSource,
        additionalData: privacyAad(envelope.salt, itemType, envelope.version) as BufferSource,
      },
      await importPrivacyKey(key, "decrypt"),
      base64UrlToBytes(envelope.ciphertext) as BufferSource,
    );
  } catch (error) {
    if (error instanceof Error && error.message === "PRIVACY_PARAMS_INVALID") throw error;
    throw new Error("PRIVACY_PASSWORD_INVALID");
  }
  try {
    return JSON.parse(decoder.decode(plaintext)) as VaultSecretData;
  } catch {
    throw new Error("PRIVACY_DATA_INVALID");
  }
}
