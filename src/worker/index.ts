import { Hono, type Context, type Next } from "hono";
import { Directory, Locked, commit, folderId, revision } from './groups';
import { batch, groupedWrite, listing, unpack, type Inner, type ItemRow, type VaultRequest } from './group-items';
import { exportGroups, planGroupImport, validateGroups } from './group-backup';
import {
  BACKUP_KDF_ITERATIONS,
  BACKUP_MAX_BYTES,
  BACKUP_MAX_ITEMS,
  BACKUP_MAX_ITERATIONS,
  BACKUP_MIN_ITERATIONS,
  backupPayloadSize,
  createBackupFile,
  decryptBackupPayload,
  encryptBackupPayload,
  importBackupKey,
  isValidBackupSalt,
  parseBackupFile,
  validateBackupPayload,
  type BackupItem,
  type BackupPayload,
  type BackupVersion,
  type ImportMode,
} from "../shared/backup";
import {
  databaseEngineForCategory, isClassificationLeaf, resolveStoredCategory,
} from "../shared/classification";
import { REQUIRED_SECRET_NAMES } from "../shared/config";
import {
  decryptPrivacySecret, encryptPrivacySecret, isValidPrivacyEnvelope, isValidPrivacyIterations,
  isValidPrivacyKey, isValidPrivacyMetadata, isValidPrivacySalt,
} from "../shared/privacy";
import { TEMPLATE_BY_ID } from "../shared/templates";
import { generateOtpCode, normalizeOtpFields, otpFieldsToRecord, validateOtpSecretData } from "../shared/otp";
import type {
  ItemInput, PrivacyEnvelope, PrivacyMetadata, PrivacyUpdate, VaultItem, VaultItemPage, VaultSecretData,
} from "../shared/types";
import {
  constantTimeEqual,
  createSignedToken,
  decryptPrivacyEnvelope,
  decryptSecretData,
  encryptPrivacyEnvelope,
  encryptSecretData,
  verifySignedToken,
} from "./crypto";
import type { Env, VaultCipherRow, VaultItemListRow, VaultItemRow } from "./types";
import {
  decodeCursor,
  encodeCursor,
  normalizeText,
  searchable,
  tagsFrom,
  toVaultItem,
} from "./utils";

type Bindings = { Bindings: Env };
const app = new Hono<Bindings>();

const SESSION_COOKIE = "cfkey_session";
const SESSION_SECONDS = 12 * 60 * 60;
const MAX_SECRET_BYTES = 64 * 1024;
const MAX_PRIVACY_ENVELOPE_BYTES = 3 * 64 * 1024;
const loginFailures = new Map<string, { count: number; blockedUntil: number; updatedAt: number }>();
const privacyFailures = new Map<string, { count: number; blockedUntil: number; updatedAt: number }>();

const ITEM_COLUMNS = "id, name, type, provider, category, tags_json, favorite, privacy_salt, privacy_iterations, deleted_at, created_at, updated_at";

function cookieValue(request: Request, name: string): string | undefined {
  const cookies = request.headers.get("cookie") ?? "";
  for (const pair of cookies.split(";")) {
    const separator = pair.indexOf("=");
    if (separator < 0) continue;
    if (pair.slice(0, separator).trim() === name) return pair.slice(separator + 1).trim();
  }
  return undefined;
}

function cookie(name: string, value: string, maxAge: number): string {
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;
}

function clearCookie(name: string): string {
  return `${name}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;
}

function clientAddress(request: Request): string {
  return request.headers.get("cf-connecting-ip") ?? "unknown";
}

function privacyFailureKey(c: Context<Bindings>, itemId: string): string {
  return `${clientAddress(c.req.raw)}:${itemId}`;
}

function prunePrivacyFailures(): void {
  if (privacyFailures.size <= 1_000) return;
  const cutoff = Date.now() - 60 * 60 * 1000;
  for (const [key, value] of privacyFailures) {
    if (value.updatedAt < cutoff) privacyFailures.delete(key);
  }
}

function assertPrivacyNotBlocked(c: Context<Bindings>, itemId: string): void {
  prunePrivacyFailures();
  const failure = privacyFailures.get(privacyFailureKey(c, itemId));
  if (failure?.blockedUntil && failure.blockedUntil > Date.now()) throw new Error("PRIVACY_RATE_LIMITED");
}

function recordPrivacyFailure(c: Context<Bindings>, itemId: string): void {
  prunePrivacyFailures();
  const key = privacyFailureKey(c, itemId);
  const failure = privacyFailures.get(key);
  const count = (failure?.count ?? 0) + 1;
  privacyFailures.set(key, {
    count,
    blockedUntil: count >= 5 ? Date.now() + Math.min(60_000, 2 ** (count - 5) * 2_000) : 0,
    updatedAt: Date.now(),
  });
}

function clearPrivacyFailures(c: Context<Bindings>, itemId: string): void {
  privacyFailures.delete(privacyFailureKey(c, itemId));
}

function httpsRedirect(request: Request): Response | null {
  const target = new URL(request.url);
  if (target.protocol !== "http:") return null;
  target.protocol = "https:";
  return new Response(null, {
    status: 308,
    headers: { "cache-control": "no-store", location: target.toString() },
  });
}

function configuration(env: Env): { ready: boolean; missing: string[] } {
  const missing = REQUIRED_SECRET_NAMES.filter((key) => {
    const value = env[key];
    return typeof value !== "string" || value.length === 0;
  });
  return { ready: missing.length === 0, missing };
}

async function hasSession(c: Context<Bindings>): Promise<boolean> {
  return verifySignedToken(c.env.SESSION_SECRET, cookieValue(c.req.raw, SESSION_COOKIE));
}

async function requireSession(c: Context<Bindings>, next: Next): Promise<Response | void> {
  if (!(await hasSession(c))) return c.json({ code: "AUTH_REQUIRED", message: "请先登录" }, 401);
  await next();
}

function jsonSize(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function validSecretData(value: unknown): value is VaultSecretData {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (!record.fields || typeof record.fields !== "object" || Array.isArray(record.fields)) return false;
  if (typeof record.notes !== "string") return false;
  return Object.entries(record.fields as Record<string, unknown>).every(
    ([key, field]) => key.length <= 80 && typeof field === "string",
  );
}

function validateInput(payload: ItemInput, requireSecret: boolean, restoring = false) {
  const name = normalizeText(payload.name, 160);
  const type = normalizeText(payload.type, 40);
  if (!name) throw new Error("ITEM_NAME_REQUIRED");
  if (!TEMPLATE_BY_ID.has(type)) throw new Error("ITEM_TYPE_INVALID");

  const rawCategory = normalizeText(payload.category, 80);
  const category = resolveStoredCategory(rawCategory, type);
  if (rawCategory && isClassificationLeaf(rawCategory) && category !== rawCategory) {
    throw new Error("ITEM_CATEGORY_INVALID");
  }

  const validSecret = validSecretData(payload.secretData);
  if (requireSecret && !validSecret) throw new Error("ITEM_SECRET_REQUIRED");
  if (payload.secretData && (!validSecret || jsonSize(payload.secretData) > MAX_SECRET_BYTES)) {
    throw new Error("ITEM_SECRET_TOO_LARGE");
  }
  // Historical backups may predate a template's required fields.
  if (validSecret && !restoring) {
    const missingRequired = TEMPLATE_BY_ID.get(type)?.fields.some((field) => {
      if (!field.required || field.hidden) return false;
      if (field.visibleWhen && payload.secretData!.fields[field.visibleWhen.fieldId] !== field.visibleWhen.value) return false;
      return !payload.secretData!.fields[field.id]?.trim();
    });
    if (missingRequired) throw new Error("ITEM_SECRET_REQUIRED");
  }

  let secretData = validSecret ? payload.secretData : undefined;
  if (secretData && type === "two-factor") secretData = validateOtpSecretData(secretData);
  if (secretData && type === "database") {
    const engine = databaseEngineForCategory(category);
    if (engine) secretData = { ...secretData, fields: { ...secretData.fields, engine } };
  }

  return {
    name,
    type,
    provider: normalizeText(payload.provider, 120),
    category,
    tags: tagsFrom(payload.tags),
    favorite: Boolean(payload.favorite),
    secretData,
  };
}

function errorResponse(error: unknown, c: Context<Bindings>) {
  const code = error instanceof Error ? error.message : "UNKNOWN_ERROR";
  const known: Record<string, [string, 400 | 403 | 404 | 409 | 413 | 429 | 500 | 503]> = {
    GROUP_LOCKED: ['请输入分组密码', 403],
    GROUP_PASSWORD_INVALID: ['分组密码错误', 403],
    GROUP_INVALID: ['分组名称或目标位置无效', 400],
    VAULT_CHANGED: ['密钥库已更新，请刷新后重试', 409],
    BACKUP_GROUP_CONFLICT: ['已有分组或组内密钥与备份冲突，请选择合并新建', 409],
    ITEM_NAME_REQUIRED: ["请输入名称", 400],
    ITEM_TYPE_INVALID: ["密钥类型无效", 400],
    ITEM_CATEGORY_INVALID: ["分类与密钥类型不匹配", 400],
    ITEM_SECRET_REQUIRED: ["请填写密钥字段", 400],
    ITEM_SECRET_TOO_LARGE: ["单条密钥内容不能超过 64KB", 413],
    OTP_MODE_INVALID: ["两步验证方式无效", 400],
    OTP_SECRET_INVALID: ["验证密钥不是有效的 Base32 密钥", 400],
    OTP_ALGORITHM_INVALID: ["两步验证算法无效", 400],
    OTP_DIGITS_INVALID: ["验证码位数只能是 6 或 8", 400],
    OTP_PERIOD_INVALID: ["验证码周期无效", 400],
    OTP_COUNTER_INVALID: ["HOTP 计数器无效", 400],
    OTP_RECOVERY_CODE_TOO_LONG: ["单条备用码不能超过 128 个字符", 400],
    OTP_RECOVERY_CODE_COUNT_INVALID: ["备用码最多保存 100 条", 400],
    OTP_RECOVERY_CODES_TOO_LARGE: ["备用码内容不能超过 8KB", 413],
    OTP_TYPE_REQUIRED: ["只有两步验证条目支持生成验证码", 400],
    OTP_HOTP_REQUIRED: ["只有 HOTP 条目支持生成下一码", 400],
    OTP_COUNTER_CONFLICT: ["HOTP 计数器已被更新，请重新生成", 409],
    BATCH_ACTION_INVALID: ["批量操作无效", 400],
    BATCH_IDS_INVALID: ["请选择要操作的密钥", 400],
    BATCH_TOO_MANY_IDS: ["单次最多操作 100 条密钥", 400],
    BATCH_FAVORITE_REQUIRED: ["批量收藏操作缺少目标状态", 400],
    ITEM_NOT_FOUND: ["密钥不存在", 404],
    ITEM_NOT_DELETED: ["只能永久删除回收站中的密钥", 409],
    VAULT_DECRYPT_FAILED: ["密钥解密失败，请检查部署主密钥", 500],
    PRIVACY_PASSWORD_REQUIRED: ["请输入隐私密码", 400],
    PRIVACY_PASSWORD_INVALID: ["隐私密码错误", 403],
    PRIVACY_RATE_LIMITED: ["尝试次数过多，请稍后重试", 429],
    PRIVACY_PARAMS_INVALID: ["隐私密码设置无效", 400],
    PRIVACY_DATA_INVALID: ["隐私记录内容无效", 500],
    CONFIGURATION_INCOMPLETE: ["部署密钥配置不完整", 503],
    BACKUP_KEY_REQUIRED: ["缺少备份密钥", 400],
    BACKUP_PARAMS_INVALID: ["备份密钥或参数无效", 400],
    BACKUP_FILE_INVALID: ["备份文件格式无效，只能导入 CFKey 导出的备份", 400],
    BACKUP_DECRYPT_FAILED: ["备份口令错误或文件已损坏", 400],
    BACKUP_PAYLOAD_INVALID: ["备份内容无效", 400],
    BACKUP_TOO_LARGE: ["备份内容超过导入上限", 413],
    BACKUP_MODE_INVALID: ["导入方式无效", 400],
  };
  const descriptor = known[code];
  if (descriptor) {
    const detail = code === "CONFIGURATION_INCOMPLETE"
      ? { required: [...REQUIRED_SECRET_NAMES], missing: configuration(c.env).missing }
      : {};
    return c.json({ code, message: descriptor[0], ...detail, ...(error instanceof Locked ? { group: error.group } : {}) }, descriptor[1]);
  }
  const errorId = `ERR-${crypto.randomUUID().slice(0, 8)}`;
  console.error("CFKey request failed", { errorId, method: c.req.method, path: c.req.routePath });
  return c.json({ code: "INTERNAL_ERROR", message: `服务暂时不可用（${errorId}）`, errorId }, 500);
}

type ValidatedInput = ReturnType<typeof validateInput>;
type PrivacyTarget = { key: string; salt: string; iterations: number };
type StoredContent = {
  ciphertext: string;
  encryptionIv: string;
  encryptionVersion: number;
  privacySalt: string | null;
  privacyIterations: number | null;
};

function rowPrivacy(row: Pick<VaultCipherRow, "privacy_salt" | "privacy_iterations">): PrivacyMetadata | null {
  if (row.privacy_salt == null && row.privacy_iterations == null) return null;
  if (!isValidPrivacyMetadata({ salt: row.privacy_salt, iterations: row.privacy_iterations })) {
    throw new Error("PRIVACY_DATA_INVALID");
  }
  return { salt: row.privacy_salt!, iterations: row.privacy_iterations! };
}

async function readSecretData(
  c: Context<Bindings>,
  row: VaultCipherRow,
  privacyKey?: string,
  rotate = true,
): Promise<VaultSecretData> {
  const secrets = [c.env.VAULT_MASTER_SECRET, c.env.VAULT_MASTER_SECRET_PREVIOUS ?? ""];
  const privacy = rowPrivacy(row);
  if (!privacy) {
    const decrypted = await decryptSecretData(secrets, row.id, row.type, row.ciphertext, row.encryption_iv, row.encryption_version);
    if (rotate && (decrypted.needsRewrap || decrypted.secretIndex > 0)) {
      const rotated = await encryptSecretData(c.env.VAULT_MASTER_SECRET, row.id, row.type, decrypted.data);
      c.executionCtx.waitUntil(c.env.DB.prepare(
        "UPDATE vault_item SET ciphertext = ?, encryption_iv = ?, encryption_version = ? WHERE id = ? AND group_id IS NULL AND ciphertext = ?",
      ).bind(rotated.ciphertext, rotated.iv, rotated.version, row.id, row.ciphertext).run());
    }
    return decrypted.data;
  }

  if (!privacyKey) throw new Error("PRIVACY_PASSWORD_REQUIRED");
  if (!isValidPrivacyKey(privacyKey)) throw new Error("PRIVACY_PASSWORD_INVALID");
  const unwrapped = await decryptPrivacyEnvelope(
    secrets, row.id, row.type, row.ciphertext, row.encryption_iv, row.encryption_version,
  );
  if (unwrapped.envelope.salt !== privacy.salt || unwrapped.envelope.iterations !== privacy.iterations) {
    throw new Error("PRIVACY_DATA_INVALID");
  }
  const data = await decryptPrivacySecret(privacyKey, row.type, unwrapped.envelope);
  if (rotate && unwrapped.secretIndex > 0) {
    const rotated = await encryptPrivacyEnvelope(c.env.VAULT_MASTER_SECRET, row.id, row.type, unwrapped.envelope);
    c.executionCtx.waitUntil(c.env.DB.prepare(
      "UPDATE vault_item SET ciphertext = ?, encryption_iv = ?, encryption_version = ? WHERE id = ? AND group_id IS NULL AND ciphertext = ?",
    ).bind(rotated.ciphertext, rotated.iv, rotated.version, row.id, row.ciphertext).run());
  }
  return data;
}

async function readPrivacyEnvelopeForExport(c: Context<Bindings>, row: VaultCipherRow): Promise<PrivacyEnvelope> {
  const privacy = rowPrivacy(row);
  if (!privacy) throw new Error("PRIVACY_DATA_INVALID");
  const secrets = [c.env.VAULT_MASTER_SECRET, c.env.VAULT_MASTER_SECRET_PREVIOUS ?? ""];
  const unwrapped = await decryptPrivacyEnvelope(
    secrets, row.id, row.type, row.ciphertext, row.encryption_iv, row.encryption_version,
  );
  if (unwrapped.envelope.salt !== privacy.salt || unwrapped.envelope.iterations !== privacy.iterations) {
    throw new Error("PRIVACY_DATA_INVALID");
  }
  return unwrapped.envelope;
}

function parsePrivacyUpdate(value: unknown): PrivacyUpdate | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object") throw new Error("PRIVACY_PARAMS_INVALID");
  const record = value as Record<string, unknown>;
  if (typeof record.enabled !== "boolean") throw new Error("PRIVACY_PARAMS_INVALID");
  const optionalString = (key: string): string | undefined => {
    const item = record[key];
    if (item === undefined) return undefined;
    if (typeof item !== "string") throw new Error("PRIVACY_PARAMS_INVALID");
    return item;
  };
  let iterations: number | undefined;
  if (record.iterations !== undefined) {
    if (!isValidPrivacyIterations(record.iterations)) throw new Error("PRIVACY_PARAMS_INVALID");
    iterations = record.iterations;
  }
  return {
    enabled: record.enabled,
    currentKey: optionalString("currentKey"),
    key: optionalString("key"),
    salt: optionalString("salt"),
    iterations,
  };
}

function privacyTargetFrom(key: unknown, salt: unknown, iterations: unknown): PrivacyTarget {
  if (!isValidPrivacyKey(key) || !isValidPrivacySalt(salt) || !isValidPrivacyIterations(iterations)) {
    throw new Error("PRIVACY_PARAMS_INVALID");
  }
  return { key, salt, iterations };
}

function privacyTargetFromUpdate(update: PrivacyUpdate): PrivacyTarget {
  return privacyTargetFrom(update.key, update.salt, update.iterations);
}

async function encryptContent(
  c: Context<Bindings>,
  id: string,
  type: string,
  data: VaultSecretData,
  privacy: PrivacyTarget | null,
): Promise<StoredContent> {
  if (!privacy) {
    const encrypted = await encryptSecretData(c.env.VAULT_MASTER_SECRET, id, type, data);
    return {
      ciphertext: encrypted.ciphertext,
      encryptionIv: encrypted.iv,
      encryptionVersion: encrypted.version,
      privacySalt: null,
      privacyIterations: null,
    };
  }
  const envelope = await encryptPrivacySecret(privacy.key, privacy.salt, privacy.iterations, type, data);
  const wrapped = await encryptPrivacyEnvelope(c.env.VAULT_MASTER_SECRET, id, type, envelope);
  return {
    ciphertext: wrapped.ciphertext,
    encryptionIv: wrapped.iv,
    encryptionVersion: wrapped.version,
    privacySalt: envelope.salt,
    privacyIterations: envelope.iterations,
  };
}

async function contentFromPrivacyEnvelope(
  c: Context<Bindings>,
  id: string,
  type: string,
  envelope: PrivacyEnvelope,
): Promise<StoredContent> {
  if (!isValidPrivacyEnvelope(envelope)) throw new Error("PRIVACY_PARAMS_INVALID");
  const wrapped = await encryptPrivacyEnvelope(c.env.VAULT_MASTER_SECRET, id, type, envelope);
  return {
    ciphertext: wrapped.ciphertext,
    encryptionIv: wrapped.iv,
    encryptionVersion: wrapped.version,
    privacySalt: envelope.salt,
    privacyIterations: envelope.iterations,
  };
}

async function backupKey(raw: string): Promise<CryptoKey> {
  if (!raw) throw new Error("BACKUP_KEY_REQUIRED");
  try {
    return await importBackupKey(raw);
  } catch {
    throw new Error("BACKUP_PARAMS_INVALID");
  }
}

async function existingIds(c: Context<Bindings>, ids: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  for (let index = 0; index < ids.length; index += 90) {
    const chunk = ids.slice(index, index + 90);
    if (chunk.length === 0) continue;
    const placeholders = chunk.map(() => "?").join(", ");
    const result = await c.env.DB.prepare(`SELECT id FROM vault_item WHERE id IN (${placeholders})`)
      .bind(...chunk).all<{ id: string }>();
    for (const row of result.results ?? []) found.add(row.id);
  }
  return found;
}

function assertImportable(payload: BackupPayload, version: BackupVersion): void {
  if (payload.items.length > BACKUP_MAX_ITEMS) throw new Error("BACKUP_TOO_LARGE");
  if (backupPayloadSize(payload) > BACKUP_MAX_BYTES) throw new Error("BACKUP_TOO_LARGE");
  for (const item of payload.items) {
    if (!item || typeof item !== "object") throw new Error("BACKUP_PAYLOAD_INVALID");
    const record = item as unknown as Record<string, unknown>;
    if (typeof item.id !== "string" || item.id.length === 0 || item.id.length > 80) throw new Error("BACKUP_PAYLOAD_INVALID");
    if (typeof item.name !== "string") throw new Error("BACKUP_PAYLOAD_INVALID");
    if (typeof item.type !== "string" || !TEMPLATE_BY_ID.has(item.type)) throw new Error("BACKUP_PAYLOAD_INVALID");

    const hasPrivacy = Object.prototype.hasOwnProperty.call(record, "privacy");
    const hasSecret = Object.prototype.hasOwnProperty.call(record, "secretData");
    if (version === 1) {
      if (hasPrivacy || !validSecretData(record.secretData)) throw new Error("BACKUP_PAYLOAD_INVALID");
      if (jsonSize(record.secretData) > MAX_SECRET_BYTES) throw new Error("BACKUP_PAYLOAD_INVALID");
      continue;
    }
    if (hasPrivacy === hasSecret) throw new Error("BACKUP_PAYLOAD_INVALID");
    if (hasPrivacy) {
      if (!isValidPrivacyEnvelope(record.privacy) || jsonSize(record.privacy) > MAX_PRIVACY_ENVELOPE_BYTES) {
        throw new Error("BACKUP_PAYLOAD_INVALID");
      }
    } else {
      if (!validSecretData(record.secretData)) throw new Error("BACKUP_PAYLOAD_INVALID");
      if (jsonSize(record.secretData) > MAX_SECRET_BYTES) throw new Error("BACKUP_PAYLOAD_INVALID");
    }
  }
}

function insertStored(
  c: Context<Bindings>,
  input: ValidatedInput,
  id: string,
  createdAt: number,
  updatedAt: number,
  content: StoredContent,
): D1PreparedStatement {
  return c.env.DB.prepare(
    `INSERT INTO vault_item (
      id, name, name_normalized, type, provider, provider_normalized, category,
      tags_json, favorite, ciphertext, encryption_iv, encryption_version, created_at, updated_at,
      privacy_salt, privacy_iterations
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    id, input.name, searchable(input.name), input.type, input.provider, searchable(input.provider),
    input.category, JSON.stringify(input.tags), input.favorite ? 1 : 0,
    content.ciphertext, content.encryptionIv, content.encryptionVersion, createdAt, updatedAt,
    content.privacySalt, content.privacyIterations,
  );
}

function overwriteStored(
  c: Context<Bindings>,
  input: ValidatedInput,
  id: string,
  updatedAt: number,
  content: StoredContent,
): D1PreparedStatement {
  return c.env.DB.prepare(
    `UPDATE vault_item SET name = ?, name_normalized = ?, type = ?, provider = ?, provider_normalized = ?,
     category = ?, tags_json = ?, favorite = ?, ciphertext = ?, encryption_iv = ?,
     encryption_version = ?, updated_at = ?, privacy_salt = ?, privacy_iterations = ? WHERE id = ? AND group_id IS NULL`,
  ).bind(
    input.name, searchable(input.name), input.type, input.provider, searchable(input.provider),
    input.category, JSON.stringify(input.tags), input.favorite ? 1 : 0,
    content.ciphertext, content.encryptionIv, content.encryptionVersion, updatedAt,
    content.privacySalt, content.privacyIterations, id,
  );
}

function countItems(payload: BackupPayload) {
  return payload.items.length + (payload.groupedItems?.length ?? 0);
}

async function readBackupPayload(
  c: Context<Bindings>,
  body: { key?: unknown; file?: unknown },
): Promise<{ key: CryptoKey; payload: BackupPayload; version: BackupVersion }> {
  const key = await backupKey(typeof body.key === "string" ? body.key : "");
  const file = parseBackupFile(body.file);
  const payload = validateBackupPayload(await decryptBackupPayload(key, file.iv, file.ciphertext, file.version), file.version);
  if (file.version === 3 && countItems(payload) !== file.itemCount) throw new Error('BACKUP_PAYLOAD_INVALID');
  assertImportable(payload, file.version);
  validateGroups(payload);
  return { key, payload, version: file.version };
}

app.onError(errorResponse);

async function apiMiddleware(c: Context<Bindings>, next: Next): Promise<Response | void> {
  const redirect = httpsRedirect(c.req.raw);
  if (redirect) return redirect;
  const config = configuration(c.env);
  if (!config.ready && c.req.path !== "/api/auth/session") throw new Error("CONFIGURATION_INCOMPLETE");
  await next();
  const headers: Record<string, string> = {
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  };
  for (const [name, value] of Object.entries(headers)) c.res.headers.set(name, value);
}

app.use("/api", apiMiddleware);
app.use("/api/*", apiMiddleware);

app.get("/api/auth/session", async (c) => {
  const config = configuration(c.env);
  return c.json({
    ...config,
    required: [...REQUIRED_SECRET_NAMES],
    authenticated: config.ready && (await hasSession(c)),
  });
});

app.post("/api/auth/login", async (c) => {
  const ip = clientAddress(c.req.raw);
  if (loginFailures.size > 1_000) {
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const [key, value] of loginFailures) if (value.updatedAt < cutoff) loginFailures.delete(key);
  }
  const failure = loginFailures.get(ip);
  if (failure?.blockedUntil && failure.blockedUntil > Date.now()) {
    return c.json({ code: "LOGIN_RATE_LIMITED", message: "尝试次数过多，请稍后重试" }, 429);
  }
  const payload = await c.req.json<{ password?: unknown }>();
  const password = typeof payload.password === "string" ? payload.password : "";
  if (!constantTimeEqual(password, c.env.ADMIN_PASSWORD)) {
    const count = (failure?.count ?? 0) + 1;
    loginFailures.set(ip, {
      count,
      blockedUntil: count >= 5 ? Date.now() + Math.min(60_000, 2 ** (count - 5) * 2_000) : 0,
      updatedAt: Date.now(),
    });
    return c.json({ code: "LOGIN_FAILED", message: "密码错误" }, 401);
  }
  loginFailures.delete(ip);
  const token = await createSignedToken(c.env.SESSION_SECRET, SESSION_SECONDS);
  return c.json({ ok: true }, 200, { "set-cookie": cookie(SESSION_COOKIE, token, SESSION_SECONDS) });
});

app.post("/api/auth/logout", (c) => {
  return c.json({ ok: true }, 200, { "set-cookie": clearCookie(SESSION_COOKIE) });
});

app.use("/api/items/*", requireSession);
app.use("/api/items", requireSession);
app.use("/api/export", requireSession);
app.use("/api/import/preview", requireSession);
app.use("/api/import", requireSession);

app.use('/api/groups', requireSession);
app.use('/api/groups/*', requireSession);
app.use('/api/vault/*', requireSession);

function directory(c: Context<Bindings>, body: VaultRequest, expected?: number) {
  if (expected !== undefined && body.revision !== undefined && body.revision !== expected) throw new Error('VAULT_CHANGED');
  return Directory.load(c.env, body.keys, {
    check: id => assertPrivacyNotBlocked(c, `group:${id}`),
    fail: id => recordPrivacyFailure(c, `group:${id}`),
    clear: id => clearPrivacyFailures(c, `group:${id}`),
  }, expected ?? body.revision);
}

app.post('/api/vault/list', async c => {
  const body = await c.req.json<VaultRequest>();
  return c.json(await listing(await directory(c, body), body));
});
app.post('/api/groups', async c => {
  const body = await c.req.json<VaultRequest & { parentId?: string | null; name: string; privacy?: PrivacyUpdate }>();
  const dir = await directory(c, body);
  return c.json({ id: await dir.create(folderId(body.parentId), body.name, body.privacy) }, 201);
});
app.post('/api/groups/:id', async c => {
  const body = await c.req.json<VaultRequest & { name?: string; privacy?: PrivacyUpdate }>();
  const dir = await directory(c, body);
  await commit(c.env.DB, dir.snapshot, [await dir.change(c.req.param('id'), body.name, body.privacy)]);
  return c.json({ ok: true });
});
app.post('/api/vault/batch', async c => {
  const body = await c.req.json<VaultRequest>();
  return c.json(await batch(await directory(c, body), body));
});

// Fetch the item's parent and its authorization snapshot in a single statement.
const ITEM_FOR_ACCESS = `SELECT id, type, privacy_salt, privacy_iterations, ciphertext, encryption_iv, encryption_version,
  updated_at,created_at,deleted_at,group_id,crypto_id,meta_box,(SELECT revision FROM vault_clock) AS snapshot
  FROM vault_item WHERE id = ?`;
async function groupedContent(c: Context<Bindings>, row: ItemRow, body: VaultRequest) {
  const dir = await directory(c, body, row.snapshot);
  const folder = await dir.access(row.group_id);
  const { meta, inner } = await unpack(c.env, row, folder);
  return { dir, folder, meta, inner };
}
async function unlockInner(c: Context<Bindings>, id: string, type: string, inner: Inner, key?: string) {
  if ('data' in inner) return inner.data;
  if (!key) throw new Error('PRIVACY_PASSWORD_REQUIRED');
  assertPrivacyNotBlocked(c, id);
  try {
    const data = await decryptPrivacySecret(key, type, inner.privacy);
    clearPrivacyFailures(c, id);
    return data;
  } catch (error) {
    recordPrivacyFailure(c, id);
    throw error;
  }
}
async function packInner(type: string, data: VaultSecretData, privacy: PrivacyTarget | null): Promise<Inner> {
  return privacy ? { privacy: await encryptPrivacySecret(privacy.key, privacy.salt, privacy.iterations, type, data) } : { data };
}
function publicPrivacy(privacy: PrivacyTarget | null) {
  return privacy ? { salt: privacy.salt, iterations: privacy.iterations } : null;
}

app.get("/api/items", async (c) => {
  const limit = 11;
  const q = searchable(normalizeText(c.req.query("q"), 50));
  const category = normalizeText(c.req.query("category"), 80);
  const type = normalizeText(c.req.query("type"), 40);
  const favorite = c.req.query("favorite") === "1";
  const trash = c.req.query("trash") === "1";
  const cursor = decodeCursor<{ updatedAt: number; id: string }>(c.req.query("cursor"));
  const clauses = ['i.group_id IS NULL', trash ? "i.deleted_at IS NOT NULL" : "i.deleted_at IS NULL"];
  const bindings: unknown[] = [];

  if (q) {
    clauses.push("((i.name_normalized >= ? AND i.name_normalized < ?) OR (i.provider_normalized >= ? AND i.provider_normalized < ?))");
    bindings.push(q, `${q}\uffff`, q, `${q}\uffff`);
  }
  if (category) { clauses.push("i.category = ?"); bindings.push(category); }
  else if (type) { clauses.push("i.type = ?"); bindings.push(type); }
  if (favorite) clauses.push("i.favorite = 1");
  if (cursor) {
    clauses.push("(i.updated_at < ? OR (i.updated_at = ? AND i.id < ?))");
    bindings.push(cursor.updatedAt, cursor.updatedAt, cursor.id);
  }

  const result = await c.env.DB.prepare(
    `SELECT ${ITEM_COLUMNS} FROM vault_item i WHERE ${clauses.join(" AND ")}
     ORDER BY i.updated_at DESC, i.id DESC LIMIT ?`,
  ).bind(...bindings, limit).all<VaultItemListRow>();
  const rows = result.results ?? [];
  const visible = rows.slice(0, 10);
  const last = visible.at(-1);
  const response: VaultItemPage = {
    items: visible.map(toVaultItem),
    nextCursor: rows.length > 10 && last ? encodeCursor({ updatedAt: last.updated_at, id: last.id }) : null,
  };
  return c.json(response);
});

app.post("/api/items", async (c) => {
  const payload = await c.req.json<ItemInput>();
  const input = validateInput(payload, true);
  const privacyUpdate = parsePrivacyUpdate(payload.privacy);
  const privacy = privacyUpdate?.enabled ? privacyTargetFromUpdate(privacyUpdate) : null;
  const id = crypto.randomUUID();
  const now = Date.now();
  const groupId = folderId(payload.groupId);
  if (groupId !== null) {
    const dir = await directory(c, payload);
    const folder = await dir.access(groupId);
    const inner = await packInner(input.type, input.secretData!, privacy);
    const meta = { ...input, privacy: publicPrivacy(privacy) };
    await commit(c.env.DB, dir.snapshot, [await groupedWrite(c.env.DB, folder, id, meta, inner, true)]);
  } else {
    const content = await encryptContent(c, id, input.type, input.secretData!, privacy);
    const stmt = insertStored(c, input, id, now, now, content);
    if (payload.revision === undefined) await stmt.run();
    else await commit(c.env.DB, payload.revision, [stmt]);
  }
  return c.json({
    item: {
      id,
      name: input.name,
      type: input.type,
      provider: input.provider,
      category: input.category,
      tags: input.tags,
      favorite: input.favorite,
      groupId, privacy: publicPrivacy(privacy),
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    } satisfies VaultItem,
  }, 201);
});

app.put("/api/items/:id", async (c) => {
  const id = c.req.param("id");
  const payload = await c.req.json<ItemInput>();
  const input = validateInput(payload, true);
  const privacyUpdate = parsePrivacyUpdate(payload.privacy);
  const existing = await c.env.DB.prepare(ITEM_FOR_ACCESS).bind(id).first<ItemRow>();
  if (!existing || existing.deleted_at != null) throw new Error('ITEM_NOT_FOUND');
  if (payload.groupId !== undefined && payload.groupId !== (existing.group_id ?? null)) throw new Error('VAULT_CHANGED');
  const grouped = existing.group_id ? await groupedContent(c, existing, payload) : null;
  const existingPrivacy = grouped ? grouped.meta.privacy : rowPrivacy(existing);
  let target: PrivacyTarget | null;
  if (existingPrivacy) {
    if (!privacyUpdate?.currentKey) throw new Error("PRIVACY_PASSWORD_REQUIRED");
    if (!isValidPrivacyKey(privacyUpdate.currentKey)) {
      recordPrivacyFailure(c, id);
      throw new Error("PRIVACY_PASSWORD_INVALID");
    }
    if (grouped) await unlockInner(c, id, grouped.meta.type, grouped.inner, privacyUpdate.currentKey);
    else {
      assertPrivacyNotBlocked(c, id);
      try {
        await readSecretData(c, existing, privacyUpdate.currentKey, false);
      } catch (error) {
        if (error instanceof Error && error.message === 'PRIVACY_PASSWORD_INVALID') recordPrivacyFailure(c, id);
        throw error;
      }
      clearPrivacyFailures(c, id);
    }
    if (!privacyUpdate.enabled) {
      target = null;
    } else if (privacyUpdate.key !== undefined || privacyUpdate.salt !== undefined || privacyUpdate.iterations !== undefined) {
      target = privacyTargetFromUpdate(privacyUpdate);
    } else {
      target = {
        key: privacyUpdate.currentKey,
        salt: existingPrivacy.salt,
        iterations: existingPrivacy.iterations,
      };
    }
  } else {
    target = privacyUpdate?.enabled ? privacyTargetFromUpdate(privacyUpdate) : null;
  }

  if (payload.revision !== undefined && payload.revision !== existing.snapshot) throw new Error('VAULT_CHANGED');
  const write = grouped
    ? await groupedWrite(c.env.DB, grouped.folder, id, { ...input, privacy: publicPrivacy(target) },
      await packInner(input.type, input.secretData!, target))
    : overwriteStored(c, input, id, Date.now(), await encryptContent(c, id, input.type, input.secretData!, target));
  await commit(c.env.DB, existing.snapshot, [write]);
  return c.json({ ok: true });
});

app.post("/api/items/batch", async (c) => {
  const payload = await c.req.json<{ action?: unknown; ids?: unknown; favorite?: unknown }>()
    .catch(() => ({}) as { action?: unknown; ids?: unknown; favorite?: unknown });
  const action = payload.action;
  if (action !== "trash" && action !== "restore" && action !== "permanent" && action !== "favorite") {
    throw new Error("BATCH_ACTION_INVALID");
  }
  if (!Array.isArray(payload.ids)) throw new Error("BATCH_IDS_INVALID");
  if (!payload.ids.every((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 80)) {
    throw new Error("BATCH_IDS_INVALID");
  }
  const ids = [...new Set(payload.ids)];
  if (ids.length === 0) throw new Error("BATCH_IDS_INVALID");
  if (ids.length > 100) throw new Error("BATCH_TOO_MANY_IDS");
  if (action === "favorite" && typeof payload.favorite !== "boolean") throw new Error("BATCH_FAVORITE_REQUIRED");

  const placeholders = ids.map(() => "?").join(", ");
  const now = Date.now();
  let statement: D1PreparedStatement;
  if (action === "trash") {
    statement = c.env.DB.prepare(
      `UPDATE vault_item SET deleted_at = ?, updated_at = ? WHERE deleted_at IS NULL AND group_id IS NULL AND id IN (${placeholders})`,
    ).bind(now, now, ...ids);
  } else if (action === "restore") {
    statement = c.env.DB.prepare(
      `UPDATE vault_item SET deleted_at = NULL, updated_at = ? WHERE deleted_at IS NOT NULL AND group_id IS NULL AND id IN (${placeholders})`,
    ).bind(now, ...ids);
  } else if (action === "permanent") {
    statement = c.env.DB.prepare(`DELETE FROM vault_item WHERE deleted_at IS NOT NULL AND group_id IS NULL AND id IN (${placeholders})`).bind(...ids);
  } else {
    statement = c.env.DB.prepare(
      `UPDATE vault_item SET favorite = ? WHERE deleted_at IS NULL AND group_id IS NULL AND id IN (${placeholders})`,
    ).bind(payload.favorite === true ? 1 : 0, ...ids);
  }
  const result = await statement.run();
  return c.json({ affected: result.meta.changes ?? 0 });
});

app.patch("/api/items/:id/favorite", async (c) => {
  const payload = await c.req.json<{ favorite?: unknown }>();
  const result = await c.env.DB.prepare("UPDATE vault_item SET favorite = ? WHERE id = ? AND group_id IS NULL")
    .bind(payload.favorite === true ? 1 : 0, c.req.param("id")).run();
  if (result.meta.changes === 0) throw new Error("ITEM_NOT_FOUND");
  return c.json({ ok: true });
});

app.post("/api/items/:id/access", async (c) => {
  const body = await c.req.json<VaultRequest & { privacyKey?: string }>().catch(() => ({} as VaultRequest & { privacyKey?: string }));
  const privacyKey = typeof body.privacyKey === "string" ? body.privacyKey : "";
  const row = await c.env.DB.prepare(ITEM_FOR_ACCESS).bind(c.req.param('id')).first<ItemRow>();
  if (!row) throw new Error('ITEM_NOT_FOUND');
  if (row.group_id) {
    const { meta, inner } = await groupedContent(c, row, body);
    const secretData = await unlockInner(c, row.id, meta.type, inner, privacyKey);
    if (await revision(c.env.DB) !== row.snapshot) throw new Error('VAULT_CHANGED');
    return c.json({ secretData });
  }
  if (rowPrivacy(row)) {
    if (!privacyKey) throw new Error("PRIVACY_PASSWORD_REQUIRED");
    assertPrivacyNotBlocked(c, row.id);
    try {
      const data = await readSecretData(c, row, privacyKey);
      clearPrivacyFailures(c, row.id);
      return c.json({ secretData: data });
    } catch (error) {
      if (error instanceof Error && error.message === "PRIVACY_PASSWORD_INVALID") recordPrivacyFailure(c, row.id);
      throw error;
    }
  }
  return c.json({ secretData: await readSecretData(c, row) });
});

app.post("/api/items/:id/otp/next", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json<VaultRequest & { privacyKey?: string }>().catch(() => ({} as VaultRequest & { privacyKey?: string }));
  const privacyKey = typeof body.privacyKey === "string" ? body.privacyKey : "";
  const row = await c.env.DB.prepare(`${ITEM_FOR_ACCESS} AND deleted_at IS NULL`).bind(id).first<ItemRow>();
  if (!row) throw new Error('ITEM_NOT_FOUND');
  const grouped = row.group_id ? await groupedContent(c, row, body) : null;
  if ((grouped?.meta.type ?? row.type) !== 'two-factor') throw new Error('OTP_TYPE_REQUIRED');

  const privacy = grouped ? grouped.meta.privacy : rowPrivacy(row);
  let data: VaultSecretData;
  if (grouped) data = await unlockInner(c, id, grouped.meta.type, grouped.inner, privacyKey);
  else if (privacy) {
    if (!privacyKey) throw new Error("PRIVACY_PASSWORD_REQUIRED");
    assertPrivacyNotBlocked(c, id);
    try {
      data = await readSecretData(c, row, privacyKey, false);
    } catch (error) {
      if (error instanceof Error && error.message === "PRIVACY_PASSWORD_INVALID") recordPrivacyFailure(c, id);
      throw error;
    }
    clearPrivacyFailures(c, id);
  } else {
    data = await readSecretData(c, row, undefined, false);
  }

  const config = normalizeOtpFields(data.fields);
  if (config.mode !== "hotp") throw new Error("OTP_HOTP_REQUIRED");
  if (config.counter >= Number.MAX_SAFE_INTEGER) throw new Error("OTP_COUNTER_INVALID");
  const code = await generateOtpCode(config, config.counter);
  const nextFields = otpFieldsToRecord({ ...config, counter: config.counter + 1 });
  const target = privacy
    ? { key: privacyKey, salt: privacy.salt, iterations: privacy.iterations }
    : null;
  if (grouped) {
    const inner = await packInner(grouped.meta.type, { ...data, fields: nextFields }, target);
    const write = await groupedWrite(c.env.DB, grouped.folder, id, grouped.meta, inner);
    await commit(c.env.DB, row.snapshot, [write]);
    return c.json({ code, counter: String(config.counter + 1), updatedAt: Date.now() });
  }
  const content = await encryptContent(c, id, row.type, { ...data, fields: nextFields }, target);
  const updatedAt = Math.max(Date.now(), row.updated_at + 1);
  const result = await c.env.DB.prepare(
    `UPDATE vault_item SET ciphertext = ?, encryption_iv = ?, encryption_version = ?, updated_at = ?,
     privacy_salt = ?, privacy_iterations = ?
     WHERE id = ? AND updated_at = ? AND deleted_at IS NULL AND group_id IS NULL`,
  ).bind(
    content.ciphertext, content.encryptionIv, content.encryptionVersion, updatedAt,
    content.privacySalt, content.privacyIterations, id, row.updated_at,
  ).run();
  if (result.meta.changes === 0) throw new Error("OTP_COUNTER_CONFLICT");
  return c.json({ code, counter: String(config.counter + 1), updatedAt });
});

app.delete("/api/items/:id", async (c) => {
  const now = Date.now();
  const result = await c.env.DB.prepare("UPDATE vault_item SET deleted_at = ?, updated_at = ? WHERE id = ? AND group_id IS NULL AND deleted_at IS NULL")
    .bind(now, now, c.req.param("id")).run();
  if (result.meta.changes === 0) throw new Error("ITEM_NOT_FOUND");
  return c.json({ ok: true });
});

app.post("/api/items/:id/restore", async (c) => {
  const now = Date.now();
  const result = await c.env.DB.prepare("UPDATE vault_item SET deleted_at = NULL, updated_at = ? WHERE id = ? AND group_id IS NULL AND deleted_at IS NOT NULL")
    .bind(now, c.req.param("id")).run();
  if (result.meta.changes === 0) throw new Error("ITEM_NOT_FOUND");
  return c.json({ ok: true });
});

app.delete("/api/items/:id/permanent", async (c) => {
  const result = await c.env.DB.prepare("DELETE FROM vault_item WHERE id = ? AND group_id IS NULL AND deleted_at IS NOT NULL")
    .bind(c.req.param("id")).run();
  if (result.meta.changes === 0) throw new Error("ITEM_NOT_DELETED");
  return c.json({ ok: true });
});

app.post("/api/export", async (c) => {
  const body = await c.req.json<{ key?: unknown; salt?: unknown; iterations?: unknown }>()
    .catch(() => ({}) as { key?: unknown; salt?: unknown; iterations?: unknown });
  const salt = typeof body.salt === "string" ? body.salt : "";
  const iterations = typeof body.iterations === "number" ? body.iterations : BACKUP_KDF_ITERATIONS;
  if (!isValidBackupSalt(salt) || !Number.isInteger(iterations)
    || iterations < BACKUP_MIN_ITERATIONS || iterations > BACKUP_MAX_ITERATIONS) {
    throw new Error("BACKUP_PARAMS_INVALID");
  }
  const key = await backupKey(typeof body.key === "string" ? body.key : "");
  const snapshot = await revision(c.env.DB);
  const result = await c.env.DB.prepare(
    `SELECT ${ITEM_COLUMNS}, ciphertext, encryption_iv, encryption_version FROM vault_item
     WHERE group_id IS NULL AND deleted_at IS NULL ORDER BY updated_at DESC, id DESC LIMIT ?`,
  ).bind(BACKUP_MAX_ITEMS + 1).all<VaultItemRow>();
  const rows = result.results ?? [];
  if (rows.length > BACKUP_MAX_ITEMS) throw new Error('BACKUP_TOO_LARGE');
  const items: BackupItem[] = [];
  for (const row of rows) {
    const item = toVaultItem(row);
    const metadata = {
      id: item.id,
      name: item.name,
      type: item.type,
      provider: item.provider,
      category: item.category,
      tags: item.tags,
      favorite: item.favorite,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    };
    if (item.privacy) {
      items.push({
        ...metadata,
        privacy: await readPrivacyEnvelopeForExport(c, row),
      });
    } else {
      items.push({
        ...metadata,
        secretData: await readSecretData(c, row, undefined, false),
      });
    }
  }

  const payload: BackupPayload = { items, ...await exportGroups(c.env) };
  if (snapshot !== await revision(c.env.DB)) throw new Error('VAULT_CHANGED');
  validateGroups(payload);
  const artifact = await encryptBackupPayload(key, payload);
  return c.json(createBackupFile(artifact, { salt, iterations, itemCount: countItems(payload) }));
});

app.post("/api/import/preview", async (c) => {
  const body = await c.req.json<{ key?: unknown; file?: unknown }>()
    .catch(() => ({}) as { key?: unknown; file?: unknown });
  const { payload } = await readBackupPayload(c, body);
  const ids = payload.items.map((item) => item.id);
  const existing = await existingIds(c, ids);
  const plan = await planGroupImport(c.env, payload, 'merge');
  return c.json({
    itemCount: countItems(payload), groupCount: payload.groups?.length ?? 0,
    conflicting: plan.conflicting + ids.filter((id) => existing.has(id)).length,
    sample: payload.items.slice(0, 20).map((item) => ({
      name: item.name,
      type: item.type,
      conflict: existing.has(item.id),
    })),
  });
});

app.post("/api/import", async (c) => {
  const body = await c.req.json<{ key?: unknown; file?: unknown; mode?: unknown }>()
    .catch(() => ({}) as { key?: unknown; file?: unknown; mode?: unknown });
  const mode: ImportMode | null = body.mode === "merge" || body.mode === "overwrite" ? body.mode : null;
  if (!mode) throw new Error("BACKUP_MODE_INVALID");
  const { payload } = await readBackupPayload(c, body);

  const now = Date.now();
  const snapshot = await revision(c.env.DB);
  const plan = await planGroupImport(c.env, payload, mode);
  const existing = mode === 'overwrite' ? await existingIds(c, payload.items.map(item => item.id)) : new Set<string>();
  for (const item of payload.items) {
    const input = validateInput({ ...item, privacy: undefined }, !item.privacy, true);
    const id = mode === 'overwrite' ? item.id : crypto.randomUUID();
    const content = item.privacy ? await contentFromPrivacyEnvelope(c, id, input.type, item.privacy)
      : await encryptContent(c, id, input.type, input.secretData!, null);
    if (existing.has(item.id)) {
      plan.statements.push(overwriteStored(c, input, id, now, content));
      plan.overwritten++;
    } else {
      plan.statements.push(insertStored(c, input, id, item.createdAt || now, item.updatedAt || now, content));
      plan.created++;
    }
  }
  await commit(c.env.DB, snapshot, plan.statements);
  return c.json({ created: plan.created, overwritten: plan.overwritten, failed: 0 });
});

export default app;
