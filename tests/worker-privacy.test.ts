import { describe, expect, it } from "vitest";
import {
  BACKUP_MIN_ITERATIONS,
  createBackupFile,
  decryptBackupPayload,
  deriveBackupKey,
  encryptBackupPayload,
  exportBackupKey,
  type BackupFile,
  type BackupPayload,
} from "../src/shared/backup";
import { bytesToBase64Url } from "../src/shared/base64-url";
import {
  createPrivacySalt,
  decryptPrivacySecret,
  derivePrivacyKey,
  encryptPrivacySecret,
  PRIVACY_MIN_ITERATIONS,
} from "../src/shared/privacy";
import type { VaultSecretData } from "../src/shared/types";
import app from "../src/worker/index";
import {
  createSignedToken,
  decryptPrivacyEnvelope,
  decryptSecretData,
  encryptPrivacyEnvelope,
  encryptSecretData,
} from "../src/worker/crypto";
import type { Env, VaultCipherRow, VaultItemRow } from "../src/worker/types";

const env = {
  ADMIN_PASSWORD: "admin",
  SESSION_SECRET: "session",
  VAULT_MASTER_SECRET: "master",
} as Env;
const url = (path: string) => `https://cfkey.test${path}`;
const iterations = PRIVACY_MIN_ITERATIONS;
const password = "privacy password";
const defaultSalt = bytesToBase64Url(new Uint8Array(16).fill(7));
const secretData: VaultSecretData = {
  fields: { identifier: "private-id", secret: "SUPER_SECRET_MARKER" },
  notes: "private note",
};

async function token(): Promise<string> {
  return createSignedToken(env.SESSION_SECRET, 60);
}

async function protectedRow(
  id: string,
  type = "generic",
  data: VaultSecretData = secretData,
  salt = defaultSalt,
) {
  const key = await derivePrivacyKey(password, salt, iterations);
  const envelope = await encryptPrivacySecret(key, salt, iterations, type, data);
  const wrapped = await encryptPrivacyEnvelope(env.VAULT_MASTER_SECRET, id, type, envelope);
  const row: VaultCipherRow = {
    id,
    type,
    privacy_salt: salt,
    privacy_iterations: iterations,
    ciphertext: wrapped.ciphertext,
    encryption_iv: wrapped.iv,
    encryption_version: wrapped.version,
  };
  return { row, envelope, key };
}

function accessDatabase(row: VaultCipherRow): D1Database {
  const statement = {
    bind: () => statement,
    first: async () => row,
  };
  return { prepare: () => statement } as unknown as D1Database;
}

function createDatabase(onInsert: (values: unknown[]) => void): D1Database {
  return {
    prepare(sql: string) {
      const statement = {
        bind: (...values: unknown[]) => {
          if (sql.includes("INSERT INTO vault_item")) onInsert(values);
          return statement;
        },
        run: async () => ({ success: true, meta: {} }),
        first: async () => sql.includes('vault_clock') ? { revision: 1 } : null,
        all: async () => ({ results: [] }),
      };
      return statement;
    },
    batch: async () => [],
  } as unknown as D1Database;
}

function updateDatabase(row: VaultCipherRow, onUpdate: (values: unknown[]) => void): D1Database {
  return {
    prepare(sql: string) {
      const statement = {
        bind: (...values: unknown[]) => {
          if (sql.includes("UPDATE vault_item")) onUpdate(values);
          return statement;
        },
        run: async () => ({ success: true, meta: { changes: 1 } }),
        first: async () => sql.includes("SELECT id, type, privacy_salt") ? row : null,
        all: async () => ({ results: [] }),
      };
      return statement;
    },
    batch: async () => [],
  } as unknown as D1Database;
}

function accessRequest(id: string, body?: { privacyKey?: string }, ip = "203.0.113.10") {
  return app.request(url(`/api/items/${id}/access`), {
    method: "POST",
    headers: {
      cookie: `cfkey_session=${sessionToken}`,
      "content-type": "application/json",
      "cf-connecting-ip": ip,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }, { ...env, DB: activeDb });
}

let sessionToken = "";
let activeDb: D1Database;

describe("privacy-protected item access", () => {
  it("requires the per-record key and hides content until the key is correct", async () => {
    const { row, key } = await protectedRow("access-1");
    activeDb = accessDatabase(row);
    sessionToken = await token();

    const missing = await accessRequest("access-1");
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ code: "PRIVACY_PASSWORD_REQUIRED" });

    const invalid = await accessRequest("access-1", { privacyKey: bytesToBase64Url(new Uint8Array(32).fill(1)) }, "203.0.113.11");
    expect(invalid.status).toBe(403);
    expect(await invalid.json()).toMatchObject({ code: "PRIVACY_PASSWORD_INVALID" });

    const success = await accessRequest("access-1", { privacyKey: key }, "203.0.113.11");
    expect(success.status).toBe(200);
    expect(await success.json()).toEqual({ secretData });
  });

  it("rate limits repeated wrong privacy keys per IP and item", async () => {
    const { row, key } = await protectedRow("access-rate-limit");
    activeDb = accessDatabase(row);
    sessionToken = await token();
    const wrong = bytesToBase64Url(new Uint8Array(32).fill(2));
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await accessRequest("access-rate-limit", { privacyKey: wrong }, "203.0.113.12");
      expect(response.status).toBe(403);
    }
    const blocked = await accessRequest("access-rate-limit", { privacyKey: key }, "203.0.113.12");
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toMatchObject({ code: "PRIVACY_RATE_LIMITED" });
  });
});

describe("privacy item writes", () => {
  it("creates a privacy-protected item with the supplied key material", async () => {
    let inserted: unknown[] = [];
    activeDb = createDatabase((values) => { inserted = values; });
    sessionToken = await token();
    const key = await derivePrivacyKey(password, defaultSalt, iterations);
    const response = await app.request(url("/api/items"), {
      method: "POST",
      headers: { cookie: `cfkey_session=${sessionToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        name: "工资卡",
        type: "bank-card",
        category: "finance.bank-card",
        secretData: { fields: { cardNumber: "6222000000000000", secret: "SUPER_SECRET_MARKER" }, notes: "private note" },
        privacy: { enabled: true, key, salt: defaultSalt, iterations },
      }),
    }, { ...env, DB: activeDb });

    expect(response.status).toBe(201);
    const body = await response.json() as { item: { privacy: unknown } };
    expect(body.item.privacy).toEqual({ salt: defaultSalt, iterations });
    expect(inserted[14]).toBe(defaultSalt);
    expect(inserted[15]).toBe(iterations);
    const id = inserted[0] as string;
    const unwrapped = await decryptPrivacyEnvelope(
      [env.VAULT_MASTER_SECRET], id, "bank-card", inserted[9] as string, inserted[10] as string, inserted[11] as number,
    );
    expect(await decryptPrivacySecret(key, "bank-card", unwrapped.envelope)).toEqual({
      fields: { cardNumber: "6222000000000000", secret: "SUPER_SECRET_MARKER" },
      notes: "private note",
    });
  });

  it("keeps the same password while changing the item type", async () => {
    const { row, key } = await protectedRow("update-1", "generic");
    let updated: unknown[] = [];
    activeDb = updateDatabase(row, (values) => { updated = values; });
    sessionToken = await token();
    const response = await app.request(url("/api/items/update-1"), {
      method: "PUT",
      headers: { cookie: `cfkey_session=${sessionToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Updated",
        type: "login",
        category: "account.login",
        secretData: { fields: { username: "user", password: "new" }, notes: "updated note" },
        privacy: { enabled: true, currentKey: key },
      }),
    }, { ...env, DB: activeDb });

    expect(response.status).toBe(200);
    const unwrapped = await decryptPrivacyEnvelope(
      [env.VAULT_MASTER_SECRET], "update-1", "login", updated[8] as string, updated[9] as string, updated[10] as number,
    );
    expect(await decryptPrivacySecret(key, "login", unwrapped.envelope)).toEqual({
      fields: { username: "user", password: "new" },
      notes: "updated note",
    });
    expect(updated[12]).toBe(defaultSalt);
    expect(updated[13]).toBe(iterations);
  });

  it("changes the privacy password and rejects the old key", async () => {
    const { row, key } = await protectedRow("update-change-1");
    let updated: unknown[] = [];
    activeDb = updateDatabase(row, (values) => { updated = values; });
    sessionToken = await token();
    const salt = createPrivacySalt();
    const newKey = await derivePrivacyKey("new privacy password", salt, iterations);
    const response = await app.request(url("/api/items/update-change-1"), {
      method: "PUT",
      headers: { cookie: `cfkey_session=${sessionToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Changed",
        type: "generic",
        category: "other.generic",
        secretData: { fields: { identifier: "changed", secret: "new secret" }, notes: "" },
        privacy: { enabled: true, currentKey: key, key: newKey, salt, iterations },
      }),
    }, { ...env, DB: activeDb });

    expect(response.status).toBe(200);
    const unwrapped = await decryptPrivacyEnvelope(
      [env.VAULT_MASTER_SECRET], "update-change-1", "generic", updated[8] as string, updated[9] as string, updated[10] as number,
    );
    expect(await decryptPrivacySecret(newKey, "generic", unwrapped.envelope)).toEqual({
      fields: { identifier: "changed", secret: "new secret" },
      notes: "",
    });
    await expect(decryptPrivacySecret(key, "generic", unwrapped.envelope)).rejects.toThrow("PRIVACY_PASSWORD_INVALID");
    expect(updated[12]).toBe(salt);
  });

  it("removes privacy protection after verifying the current key", async () => {
    const { row, key } = await protectedRow("update-remove-1");
    let updated: unknown[] = [];
    activeDb = updateDatabase(row, (values) => { updated = values; });
    sessionToken = await token();
    const response = await app.request(url("/api/items/update-remove-1"), {
      method: "PUT",
      headers: { cookie: `cfkey_session=${sessionToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Unprotected",
        type: "generic",
        category: "other.generic",
        secretData: { fields: { identifier: "plain", secret: "plain secret" }, notes: "" },
        privacy: { enabled: false, currentKey: key },
      }),
    }, { ...env, DB: activeDb });

    expect(response.status).toBe(200);
    expect(updated[12]).toBeNull();
    expect(updated[13]).toBeNull();
    const decrypted = await decryptSecretData(
      [env.VAULT_MASTER_SECRET], "update-remove-1", "generic",
      updated[8] as string, updated[9] as string, updated[10] as number,
    );
    expect(decrypted.data).toEqual({ fields: { identifier: "plain", secret: "plain secret" }, notes: "" });
  });

  it("refuses to update or remove a privacy item without the current key", async () => {
    const { row, key } = await protectedRow("update-guard-1");
    let updated: unknown[] = [];
    activeDb = updateDatabase(row, (values) => { updated = values; });
    sessionToken = await token();
    const base = {
      name: "Guard",
      type: "generic",
      category: "other.generic",
      secretData: { fields: { identifier: "guard", secret: "x" }, notes: "" },
    };
    const missing = await app.request(url("/api/items/update-guard-1"), {
      method: "PUT",
      headers: { cookie: `cfkey_session=${sessionToken}`, "content-type": "application/json" },
      body: JSON.stringify({ ...base, privacy: { enabled: true } }),
    }, { ...env, DB: activeDb });
    expect(missing.status).toBe(400);
    expect(updated).toHaveLength(0);

    const wrong = await app.request(url("/api/items/update-guard-1"), {
      method: "PUT",
      headers: { cookie: `cfkey_session=${sessionToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        ...base,
        privacy: { enabled: false, currentKey: bytesToBase64Url(new Uint8Array(32).fill(3)) },
      }),
    }, { ...env, DB: activeDb });
    expect(wrong.status).toBe(403);
    expect(await wrong.json()).toMatchObject({ code: "PRIVACY_PASSWORD_INVALID" });
    expect(updated).toHaveLength(0);
  });

  it("can turn an unprotected item into a privacy item", async () => {
    const id = "update-enable-1";
    const encrypted = await encryptSecretData(env.VAULT_MASTER_SECRET, id, "generic", secretData);
    const row: VaultCipherRow = {
      id,
      type: "generic",
      privacy_salt: null,
      privacy_iterations: null,
      ciphertext: encrypted.ciphertext,
      encryption_iv: encrypted.iv,
      encryption_version: encrypted.version,
    };
    let updated: unknown[] = [];
    activeDb = updateDatabase(row, (values) => { updated = values; });
    sessionToken = await token();
    const salt = createPrivacySalt();
    const key = await derivePrivacyKey("new privacy password", salt, iterations);
    const response = await app.request(url(`/api/items/${id}`), {
      method: "PUT",
      headers: { cookie: `cfkey_session=${sessionToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Now protected",
        type: "generic",
        category: "other.generic",
        secretData,
        privacy: { enabled: true, key, salt, iterations },
      }),
    }, { ...env, DB: activeDb });

    expect(response.status).toBe(200);
    const unwrapped = await decryptPrivacyEnvelope(
      [env.VAULT_MASTER_SECRET], id, "generic", updated[8] as string, updated[9] as string, updated[10] as number,
    );
    expect(await decryptPrivacySecret(key, "generic", unwrapped.envelope)).toEqual(secretData);
    expect(updated[12]).toBe(salt);
  });
});

describe("privacy and HOTP", () => {
  it("requires the privacy key and preserves it when incrementing the counter", async () => {
    const id = "otp-privacy-1";
    const fields = { mode: "hotp", secret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", algorithm: "SHA1", digits: "6", counter: "0" };
    const { row, key } = await protectedRow(id, "two-factor", { fields, notes: "" });
    const rowWithTimestamp = { ...row, updated_at: 1 };
    let updated: unknown[] = [];
    const db = {
      prepare(sql: string) {
        const statement = {
          bind: (...values: unknown[]) => {
            if (sql.includes("UPDATE vault_item")) updated = values;
            return statement;
          },
          run: async () => ({ success: true, meta: { changes: 1 } }),
          first: async () => rowWithTimestamp,
          all: async () => ({ results: [] }),
        };
        return statement;
      },
      batch: async () => [],
    } as unknown as D1Database;
    sessionToken = await token();
    const missing = await app.request(url(`/api/items/${id}/otp/next`), {
      method: "POST",
      headers: { cookie: `cfkey_session=${sessionToken}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    }, { ...env, DB: db });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ code: "PRIVACY_PASSWORD_REQUIRED" });

    const response = await app.request(url(`/api/items/${id}/otp/next`), {
      method: "POST",
      headers: { cookie: `cfkey_session=${sessionToken}`, "content-type": "application/json" },
      body: JSON.stringify({ privacyKey: key }),
    }, { ...env, DB: db });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ code: "755224", counter: "1" });
    const unwrapped = await decryptPrivacyEnvelope(
      [env.VAULT_MASTER_SECRET], id, "two-factor", updated[0] as string, updated[1] as string, updated[2] as number,
    );
    const data = await decryptPrivacySecret(key, "two-factor", unwrapped.envelope);
    expect(data.fields.counter).toBe("1");
    expect(updated[4]).toBe(defaultSalt);
  });
});

describe("privacy and encrypted backup", () => {
  async function backupMaterial() {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const key = await deriveBackupKey("backup password", salt, BACKUP_MIN_ITERATIONS);
    return { salt, key, raw: await exportBackupKey(key) };
  }

  it("exports the privacy envelope without plaintext and no privacy key", async () => {
    const { row, envelope } = await protectedRow("export-privacy-1");
    const metadataRow: VaultItemRow = {
      ...row, name: "Exported", name_normalized: "exported", provider: "", provider_normalized: "",
      category: "other.generic", tags_json: "[]", favorite: 0, deleted_at: null, created_at: 1, updated_at: 2,
    };
    const db = {
      prepare: (sql: string) => ({
        bind() { return this; },
        first: async () => ({ revision: 1 }),
        all: async () => ({ results: sql.includes('WITH RECURSIVE active') ? [] : [metadataRow] }),
      }),
    } as unknown as D1Database;
    sessionToken = await token();
    const { salt, raw, key } = await backupMaterial();
    const response = await app.request(url("/api/export"), {
      method: "POST",
      headers: { cookie: `cfkey_session=${sessionToken}`, "content-type": "application/json" },
      body: JSON.stringify({ key: raw, salt: bytesToBase64Url(salt), iterations: BACKUP_MIN_ITERATIONS }),
    }, { ...env, DB: db });

    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain("SUPER_SECRET_MARKER");
    const file = JSON.parse(text) as BackupFile;
    expect(file.version).toBe(3);
    const payload = await decryptBackupPayload(key, file.iv, file.ciphertext) as BackupPayload;
    expect(payload.items).toHaveLength(1);
    expect(payload.items[0].privacy).toEqual(envelope);
    expect("secretData" in payload.items[0]).toBe(false);
  });

  it("imports a locked privacy record without asking for its privacy password", async () => {
    const { envelope, key } = await protectedRow("import-privacy-1");
    const { salt, raw, key: backupKey } = await backupMaterial();
    const payload: BackupPayload = {
      items: [{
        id: "import-privacy-1",
        name: "Imported protected",
        type: "generic",
        provider: "",
        category: "other.generic",
        tags: [],
        favorite: false,
        createdAt: 1,
        updatedAt: 2,
        privacy: envelope,
      }],
    };
    const artifact = await encryptBackupPayload(backupKey, payload);
    const file = createBackupFile(artifact, { salt: bytesToBase64Url(salt), iterations: BACKUP_MIN_ITERATIONS, itemCount: 1 });
    let inserted: unknown[] = [];
    activeDb = createDatabase((values) => { inserted = values; });
    sessionToken = await token();
    const response = await app.request(url("/api/import"), {
      method: "POST",
      headers: { cookie: `cfkey_session=${sessionToken}`, "content-type": "application/json" },
      body: JSON.stringify({ key: raw, file, mode: "merge" }),
    }, { ...env, DB: activeDb });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ created: 1, overwritten: 0, failed: 0 });
    const id = inserted[0] as string;
    const unwrapped = await decryptPrivacyEnvelope(
      [env.VAULT_MASTER_SECRET], id, "generic", inserted[9] as string, inserted[10] as string, inserted[11] as number,
    );
    expect(await decryptPrivacySecret(key, "generic", unwrapped.envelope)).toEqual(secretData);
    expect(inserted[14]).toBe(envelope.salt);
    expect(inserted[15]).toBe(envelope.iterations);
  });

  it("still imports a version 1 backup with plaintext secret data", async () => {
    const { salt, raw, key: backupKey } = await backupMaterial();
    const payload: BackupPayload = {
      items: [{
        id: "legacy-import-1",
        name: "Legacy",
        type: "generic",
        provider: "",
        category: "other.generic",
        tags: [],
        favorite: false,
        createdAt: 1,
        updatedAt: 2,
        secretData,
      }],
    };
    const artifact = await encryptBackupPayload(backupKey, payload, 1);
    const file = { ...createBackupFile(artifact, { salt: bytesToBase64Url(salt), iterations: BACKUP_MIN_ITERATIONS, itemCount: 1 }), version: 1 } as BackupFile;
    let inserted: unknown[] = [];
    activeDb = createDatabase((values) => { inserted = values; });
    sessionToken = await token();
    const response = await app.request(url("/api/import"), {
      method: "POST",
      headers: { cookie: `cfkey_session=${sessionToken}`, "content-type": "application/json" },
      body: JSON.stringify({ key: raw, file, mode: "merge" }),
    }, { ...env, DB: activeDb });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ created: 1, overwritten: 0, failed: 0 });
    expect(inserted[14]).toBeNull();
    expect(inserted[15]).toBeNull();
    const decrypted = await decryptSecretData(
      [env.VAULT_MASTER_SECRET], inserted[0] as string, "generic",
      inserted[9] as string, inserted[10] as string, inserted[11] as number,
    );
    expect(decrypted.data).toEqual(secretData);
  });
});
