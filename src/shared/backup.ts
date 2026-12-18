import { base64UrlToBytes, bytesToBase64Url, isBase64Url } from "./base64-url";
import { derivePasswordKey, exportRawKey } from "./password-key";
import type { PrivacyEnvelope, VaultSecretData } from "./types";

export { isBase64Url } from "./base64-url";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const BACKUP_FORMAT = "cfkey.backup";
export const BACKUP_VERSION = 3;
export const BACKUP_LEGACY_VERSION = 1;
export const BACKUP_CIPHER = "AES-256-GCM";
export const BACKUP_KDF_NAME = "PBKDF2-SHA256";
export const BACKUP_AAD = "cfkey:backup:v3";
// Both historical writers used v1 AAD, including files with version: 2.
const LEGACY_AAD = "cfkey:backup:v1";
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

export type BackupVersion = 1 | 2 | 3;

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

export type BackupGroup = {
  id: string;
  parent_id: string | null;
  crypto_id: string;
  box: string;
  deleted_at: number | null;
  created_at: number;
  updated_at: number;
};

export type GroupedBackupItem = {
  id: string;
  group_id: string;
  crypto_id: string;
  meta_box: string;
  ciphertext: string;
  created_at: number;
  updated_at: number;
};

export type BackupPayload = {
  items: BackupItem[];
  groups?: BackupGroup[];
  groupedItems?: GroupedBackupItem[];
};

export type ImportMode = "merge" | "overwrite";

export async function deriveBackupKey(password: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  return derivePasswordKey(password, salt, iterations, BACKUP_KEY_BYTES);
}

export async function exportBackupKey(key: CryptoKey): Promise<string> {
  return exportRawKey(key);
}

// Reject impossible lengths and non-zero trailing pad bits without decoding a large file twice.
export function encodedBytes(value: unknown): number {
  if (typeof value !== "string" || !isBase64Url(value)) return -1;
  const tail = value.length % 4;
  if (tail === 1 || (tail === 2 && !/[AQgw]$/.test(value)) || (tail === 3 && !/[AEIMQUYcgkosw048]$/.test(value))) return -1;
  return Math.floor(value.length * 3 / 4);
}

export function isValidBackupSalt(value: unknown): value is string {
  return encodedBytes(value) === BACKUP_SALT_BYTES;
}

export async function importBackupKey(raw: string): Promise<CryptoKey> {
  if (encodedBytes(raw) !== BACKUP_KEY_BYTES) throw new Error("BACKUP_PARAMS_INVALID");
  return crypto.subtle.importKey("raw", base64UrlToBytes(raw) as BufferSource, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

function backupAad(version: BackupVersion): Uint8Array {
  return encoder.encode(version === BACKUP_VERSION ? BACKUP_AAD : LEGACY_AAD);
}

export async function encryptBackupPayload(
  key: CryptoKey, payload: BackupPayload, version: BackupVersion = BACKUP_VERSION,
): Promise<{ iv: string; ciphertext: string }> {
  validateBackupPayload(payload, version);
  const plaintext = encoder.encode(JSON.stringify(payload));
  if (plaintext.length > BACKUP_MAX_BYTES) throw new Error("BACKUP_TOO_LARGE");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv as BufferSource, additionalData: backupAad(version) as BufferSource },
    key,
    plaintext,
  );
  return { iv: bytesToBase64Url(iv), ciphertext: bytesToBase64Url(new Uint8Array(encrypted)) };
}

export async function decryptBackupPayload(
  key: CryptoKey, iv: string, ciphertext: string, version: BackupVersion = BACKUP_VERSION,
): Promise<unknown> {
  if (ciphertext.length > Math.ceil((BACKUP_MAX_BYTES + 16) * 4 / 3)) throw new Error("BACKUP_TOO_LARGE");
  let plaintext: ArrayBuffer;
  try {
    plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: base64UrlToBytes(iv) as BufferSource, additionalData: backupAad(version) as BufferSource },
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
  if (record.format !== BACKUP_FORMAT || (version !== 1 && version !== 2 && version !== BACKUP_VERSION)) {
    throw new Error("BACKUP_FILE_INVALID");
  }
  if (record.cipher !== BACKUP_CIPHER) throw new Error("BACKUP_FILE_INVALID");
  const kdf = record.kdf;
  if (!kdf || typeof kdf !== "object") throw new Error("BACKUP_FILE_INVALID");
  const kdfRecord = kdf as Record<string, unknown>;
  if (kdfRecord.name !== BACKUP_KDF_NAME) throw new Error("BACKUP_FILE_INVALID");
  if (!isValidBackupSalt(kdfRecord.salt)) throw new Error("BACKUP_FILE_INVALID");
  const iterations = kdfRecord.iterations;
  if (typeof iterations !== "number" || !Number.isInteger(iterations)) throw new Error("BACKUP_FILE_INVALID");
  if (iterations < BACKUP_MIN_ITERATIONS || iterations > BACKUP_MAX_ITERATIONS) throw new Error("BACKUP_FILE_INVALID");
  if (typeof record.iv !== "string" || encodedBytes(record.iv) !== 12) throw new Error("BACKUP_FILE_INVALID");
  if (typeof record.ciphertext !== "string" || encodedBytes(record.ciphertext) <= 16) throw new Error("BACKUP_FILE_INVALID");
  if (record.ciphertext.length > Math.ceil((BACKUP_MAX_BYTES + 16) * 4 / 3)) throw new Error("BACKUP_TOO_LARGE");
  const createdAt = record.createdAt === undefined && version < 3 ? 0 : record.createdAt;
  const itemCount = record.itemCount === undefined && version < 3 ? 0 : record.itemCount;
  if (typeof createdAt !== "number" || !Number.isSafeInteger(createdAt) || createdAt < 0
    || typeof itemCount !== "number" || !Number.isSafeInteger(itemCount) || itemCount < 0) throw new Error("BACKUP_FILE_INVALID");
  if (itemCount > BACKUP_MAX_ITEMS) throw new Error("BACKUP_TOO_LARGE");
  return {
    format: BACKUP_FORMAT,
    version,
    createdAt,
    kdf: { name: BACKUP_KDF_NAME, salt: kdfRecord.salt, iterations },
    cipher: BACKUP_CIPHER,
    iv: record.iv,
    itemCount,
    ciphertext: record.ciphertext,
  };
}

export function validateBackupPayload(value: unknown, version: BackupVersion = BACKUP_VERSION): BackupPayload {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("BACKUP_PAYLOAD_INVALID");
  const { items, groups, groupedItems } = value as Partial<BackupPayload>;
  if (!Array.isArray(items) || (groups !== undefined && !Array.isArray(groups))
    || (groupedItems !== undefined && !Array.isArray(groupedItems))) throw new Error("BACKUP_PAYLOAD_INVALID");
  if (version !== 3 && (groups !== undefined || groupedItems !== undefined)) throw new Error("BACKUP_PAYLOAD_INVALID");
  if (items.length + (groups?.length ?? 0) + (groupedItems?.length ?? 0) > BACKUP_MAX_ITEMS) {
    throw new Error("BACKUP_TOO_LARGE");
  }
  const payload: BackupPayload = { items };
  if (groups !== undefined) payload.groups = groups;
  if (groupedItems !== undefined) payload.groupedItems = groupedItems;
  return payload;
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
