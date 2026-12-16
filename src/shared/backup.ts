import { base64UrlToBytes, bytesToBase64Url, isBase64Url } from "./base64-url";
import { derivePasswordKey, exportRawKey } from "./password-key";
import type { PrivacyEnvelope, VaultSecretData } from "./types";

export { isBase64Url } from "./base64-url";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const BACKUP_FORMAT = "cfkey.backup";
export const BACKUP_VERSION = 2;
export const BACKUP_LEGACY_VERSION = 1;
export const BACKUP_CIPHER = "AES-256-GCM";
export const BACKUP_KDF_NAME = "PBKDF2-SHA256";
export const BACKUP_AAD = "cfkey:backup:v1";
export const BACKUP_KDF_ITERATIONS = 250_000;
export const BACKUP_MIN_ITERATIONS = 1_000;
export const BACKUP_MAX_ITERATIONS = 2_000_000;
export const BACKUP_SALT_BYTES = 16;
export const BACKUP_KEY_BYTES = 32;
export const BACKUP_MAX_ITEMS = 1_000;
export const BACKUP_MAX_BYTES = 8 * 1024 * 1024;

export type BackupKdf = {
  name: typeof BACKUP_KDF_NAME;
  salt: string;
  iterations: number;
};

export type BackupVersion = 1 | 2;

export type BackupFile = {
  format: typeof BACKUP_FORMAT;
  version: BackupVersion;
  createdAt: number;
  kdf: BackupKdf;
  cipher: typeof BACKUP_CIPHER;
  iv: string;
  itemCount: number;
  ciphertext: string;
};

type BackupItemMetadata = {
  id: string;
  name: string;
  type: string;
  provider: string;
  category: string;
  tags: string[];
  favorite: boolean;
  createdAt: number;
  updatedAt: number;
};

export type BackupItem = BackupItemMetadata & (
  | { secretData: VaultSecretData; privacy?: never }
  | { privacy: PrivacyEnvelope; secretData?: never }
);

export type BackupPayload = {
  items: BackupItem[];
};

export type ImportMode = "merge" | "overwrite";

export async function deriveBackupKey(password: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  return derivePasswordKey(password, salt, iterations, BACKUP_KEY_BYTES);
}

export async function exportBackupKey(key: CryptoKey): Promise<string> {
  return exportRawKey(key);
}

export async function importBackupKey(raw: string): Promise<CryptoKey> {
  const bytes = base64UrlToBytes(raw);
  if (bytes.byteLength !== BACKUP_KEY_BYTES) throw new Error("BACKUP_PARAMS_INVALID");
  return crypto.subtle.importKey("raw", bytes as BufferSource, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptBackupPayload(key: CryptoKey, payload: BackupPayload): Promise<{ iv: string; ciphertext: string }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv as BufferSource, additionalData: encoder.encode(BACKUP_AAD) as BufferSource },
    key,
    encoder.encode(JSON.stringify(payload)),
  );
  return { iv: bytesToBase64Url(iv), ciphertext: bytesToBase64Url(new Uint8Array(encrypted)) };
}

export async function decryptBackupPayload(key: CryptoKey, iv: string, ciphertext: string): Promise<unknown> {
  let plaintext: ArrayBuffer;
  try {
    plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: base64UrlToBytes(iv) as BufferSource, additionalData: encoder.encode(BACKUP_AAD) as BufferSource },
      key,
      base64UrlToBytes(ciphertext) as BufferSource,
    );
  } catch {
    throw new Error("BACKUP_DECRYPT_FAILED");
  }
  try {
    return JSON.parse(decoder.decode(plaintext)) as unknown;
  } catch {
    throw new Error("BACKUP_PAYLOAD_INVALID");
  }
}

export function parseBackupFile(value: unknown): BackupFile {
  if (!value || typeof value !== "object") throw new Error("BACKUP_FILE_INVALID");
  const record = value as Record<string, unknown>;
  const version = record.version;
  if (record.format !== BACKUP_FORMAT || (version !== 1 && version !== 2)) {
    throw new Error("BACKUP_FILE_INVALID");
  }
  if (record.cipher !== BACKUP_CIPHER) throw new Error("BACKUP_FILE_INVALID");
  const kdf = record.kdf;
  if (!kdf || typeof kdf !== "object") throw new Error("BACKUP_FILE_INVALID");
  const kdfRecord = kdf as Record<string, unknown>;
  if (kdfRecord.name !== BACKUP_KDF_NAME) throw new Error("BACKUP_FILE_INVALID");
  if (typeof kdfRecord.salt !== "string" || !isBase64Url(kdfRecord.salt)) throw new Error("BACKUP_FILE_INVALID");
  const iterations = kdfRecord.iterations;
  if (typeof iterations !== "number" || !Number.isInteger(iterations)) throw new Error("BACKUP_FILE_INVALID");
  if (iterations < BACKUP_MIN_ITERATIONS || iterations > BACKUP_MAX_ITERATIONS) throw new Error("BACKUP_FILE_INVALID");
  if (typeof record.iv !== "string" || !isBase64Url(record.iv)) throw new Error("BACKUP_FILE_INVALID");
  if (typeof record.ciphertext !== "string" || !isBase64Url(record.ciphertext)) throw new Error("BACKUP_FILE_INVALID");
  return {
    format: BACKUP_FORMAT,
    version: version as BackupVersion,
    createdAt: typeof record.createdAt === "number" ? record.createdAt : 0,
    kdf: { name: BACKUP_KDF_NAME, salt: kdfRecord.salt, iterations },
    cipher: BACKUP_CIPHER,
    iv: record.iv,
    itemCount: typeof record.itemCount === "number" ? record.itemCount : 0,
    ciphertext: record.ciphertext,
  };
}

export function validateBackupPayload(value: unknown): BackupPayload {
  if (!value || typeof value !== "object") throw new Error("BACKUP_PAYLOAD_INVALID");
  const items = (value as Record<string, unknown>).items;
  if (!Array.isArray(items)) throw new Error("BACKUP_PAYLOAD_INVALID");
  if (items.length > BACKUP_MAX_ITEMS) throw new Error("BACKUP_TOO_LARGE");
  return { items: items as BackupItem[] };
}

export function backupPayloadSize(payload: BackupPayload): number {
  return encoder.encode(JSON.stringify(payload)).byteLength;
}

export function createBackupFile(artifact: { iv: string; ciphertext: string }, params: { salt: string; iterations: number; itemCount: number }): BackupFile {
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: Date.now(),
    kdf: { name: BACKUP_KDF_NAME, salt: params.salt, iterations: params.iterations },
    cipher: BACKUP_CIPHER,
    iv: artifact.iv,
    itemCount: params.itemCount,
    ciphertext: artifact.ciphertext,
  };
}
