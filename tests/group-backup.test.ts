import { describe, expect, it } from "vitest";
import {
  BACKUP_MAX_ITEMS, BACKUP_MIN_ITERATIONS, decryptBackupPayload, deriveBackupKey, encryptBackupPayload,
  exportBackupKey, parseBackupFile, validateBackupPayload, type BackupGroup, type BackupItem, type BackupPayload,
} from "../src/shared/backup";
import { bytesToBase64Url } from "../src/shared/base64-url";
import { createPrivacySalt, derivePrivacyKey, encryptPrivacySecret } from "../src/shared/privacy";
import { createSignedToken } from "../src/worker/crypto";
import app from "../src/worker/index";
import { exportGroups, planGroupImport, validateGroups } from "../src/worker/group-backup";
import { groupedWrite, unpack, type ItemRow } from "../src/worker/group-items";
import { commit, Directory, revision } from "../src/worker/groups";
import type { Env } from "../src/worker/types";
// @ts-ignore Node 22 built-in, tests only
import { DatabaseSync } from "node:sqlite";
// @ts-ignore Node built-in, tests only
import { readdirSync, readFileSync } from "node:fs";

const migrations = new URL("../migrations/", (import.meta as ImportMeta & { url: string }).url);
const schema = (readdirSync(migrations) as string[]).filter((file) => file.endsWith(".sql")).sort()
  .map((file) => readFileSync(new URL(file, migrations), "utf8")).join("\n");

function testDb(): D1Database {
  const db = new DatabaseSync(":memory:");
  db.exec(schema);
  function prepare(sql: string, values: unknown[] = []) {
    const statement = db.prepare(sql);
    function execute() {
      if (statement.columns().length) return { results: statement.all(...values), success: true, meta: { changes: 0 } };
      const { changes, lastInsertRowid } = statement.run(...values);
      return { results: [], success: true, meta: { changes, last_row_id: lastInsertRowid } };
    }
    return {
      bind: (...args: unknown[]) => prepare(sql, args),
      async first(column?: string) { const row = statement.get(...values); return (column === undefined ? row : row?.[column]) ?? null; },
      async all() { return execute(); },
      async run() { return execute(); },
      execute,
    };
  }
  return {
    prepare,
    async batch(statements: ReturnType<typeof prepare>[]) {
      db.exec("BEGIN");
      try { const results = statements.map((statement) => statement.execute()); db.exec("COMMIT"); return results; }
      catch (error) { db.exec("ROLLBACK"); throw error; }
    },
  } as unknown as D1Database;
}

function vault(): Env {
  return { DB: testDb(), ADMIN_PASSWORD: "a", SESSION_SECRET: "b", VAULT_MASTER_SECRET: crypto.randomUUID() };
}

const limits = { check() {}, clear() {}, fail() {} };
const metadata = { name: "hidden item", type: "generic", provider: "", category: "other.generic", tags: [], favorite: true, privacy: null };
const data = { fields: { secret: "hidden secret" }, notes: "" };
const rootItem: BackupItem = { ...metadata, privacy: undefined, id: "item-1", secretData: data, createdAt: 1, updatedAt: 2 };

async function createTree(env: Env) {
  const salt = createPrivacySalt();
  const key = await derivePrivacyKey("group password", salt, BACKUP_MIN_ITERATIONS);
  const dir = await Directory.load(env, {}, limits);
  const root = await dir.create(null, "locked", { enabled: true, key, salt, iterations: BACKUP_MIN_ITERATIONS });
  const keys = { [root]: key };
  const child = await (await Directory.load(env, keys, limits)).create(root, "hidden child");
  const folder = await (await Directory.load(env, keys, limits)).access(child);
  await (await groupedWrite(env.DB, folder, rootItem.id, metadata, { data }, true)).run();
  return { root, child, key };
}

async function post(env: Env, path: string, body: unknown) {
  const token = await createSignedToken(env.SESSION_SECRET, 60);
  return app.request(`https://cfkey.test/api/${path}`, {
    method: "POST", headers: { cookie: `cfkey_session=${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  }, env);
}

const salt = new Uint8Array(16).fill(3);
const iterations = BACKUP_MIN_ITERATIONS;
async function backupParams() {
  return { key: await exportBackupKey(await deriveBackupKey("backup", salt, iterations)), salt: bytesToBase64Url(salt), iterations };
}

describe("Worker backup API with real migrations", () => {
  it("exports without unlocking, previews all conflicts and restores a mixed v3 backup", async () => {
    const source = vault();
    const { key } = await createTree(source);
    expect((await post(source, "items", { ...metadata, privacy: undefined, secretData: data })).status).toBe(201);
    const params = await backupParams();
    const response = await post(source, "export", params);
    expect(response.status).toBe(200);
    const file = parseBackupFile(await response.json());
    expect(file).toMatchObject({ version: 3, itemCount: 2 });
    const body = { key: params.key, file };
    const preview = await post(source, "import/preview", body);
    expect(await preview.json()).toMatchObject({ groupCount: 2, itemCount: 2, conflicting: 4 });
    const original = await revision(source.DB);
    expect(await (await post(source, "import", { ...body, mode: "overwrite" })).json()).toMatchObject({ code: "BACKUP_GROUP_CONFLICT" });
    expect(await revision(source.DB)).toBe(original);
    const dest = vault();
    const result = await post(dest, "import", { ...body, mode: "merge" });
    expect(await result.json()).toMatchObject({ created: 2, overwritten: 0, failed: 0 });
    const rootId = await dest.DB.prepare("SELECT id FROM vault_group WHERE parent_id IS NULL").first<string>("id");
    const itemId = await dest.DB.prepare("SELECT id FROM vault_item WHERE group_id IS NOT NULL").first<string>("id");
    const path = `items/${itemId}/access`;
    expect((await post(dest, path, {})).status).toBe(403);
    expect(await (await post(dest, path, { keys: { [rootId!]: key } })).json()).toEqual({ secretData: data });
    expect((await post(dest, "import/preview", { ...body, file: { ...file, itemCount: 1 } })).status).toBe(400);
  });

  it.each([1, 2] as const)("imports independent v%i fixtures but never overwrites a grouped target", async (version) => {
    const params = await backupParams();
    const privacyKey = await derivePrivacyKey("privacy", params.salt, iterations);
    const privacy = await encryptPrivacySecret(privacyKey, params.salt, iterations, "generic", data);
    const legacy = version === 1 ? { ...rootItem, secretData: { fields: {}, notes: "legacy" } }
      : { ...rootItem, secretData: undefined, privacy };
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt({
      name: "AES-GCM", iv, additionalData: new TextEncoder().encode("cfkey:backup:v1"),
    }, await deriveBackupKey("backup", salt, iterations), new TextEncoder().encode(JSON.stringify({ items: [legacy] })));
    const file = { format: "cfkey.backup", version, createdAt: 1, cipher: "AES-256-GCM", itemCount: 1,
      iv: bytesToBase64Url(iv), ciphertext: bytesToBase64Url(new Uint8Array(cipher)),
      kdf: { name: "PBKDF2-SHA256", salt: params.salt, iterations } };
    const body = { key: params.key, file, mode: "overwrite" };
    const dest = vault();
    expect(await (await post(dest, "import", body)).json()).toMatchObject({ created: 1, overwritten: 0, failed: 0 });
    const access = await post(dest, `items/${rootItem.id}/access`, { privacyKey });
    expect(await access.json()).toEqual({ secretData: version === 1 ? legacy.secretData : data });
    const occupied = vault();
    await createTree(occupied);
    expect(await (await post(occupied, "import", body)).json()).toMatchObject({ code: "BACKUP_GROUP_CONFLICT" });
  });

  it("reports oversize trees instead of producing partial exports", async () => {
    const env = vault();
    await env.DB.prepare(`WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i <= ?)
      INSERT INTO vault_group(id,crypto_id,box,created_at,updated_at) SELECT i,i,'-',1,2 FROM ids`)
      .bind(BACKUP_MAX_ITEMS).run();
    const result = await post(env, "export", await backupParams());
    expect(result.status).toBe(413);
    expect(await result.json()).toMatchObject({ code: "BACKUP_TOO_LARGE" });
  });
});

describe("group backup", () => {
  it.each(["merge", "overwrite"] as const)("restores locked trees across master keys (%s)", async (mode) => {
    const source = vault();
    const { root, child, key } = await createTree(source);
    const exported = { items: [], ...await exportGroups(source) };
    const serialized = JSON.stringify(exported);
    for (const marker of [key, "hidden child", "hidden item", "hidden secret"]) expect(serialized).not.toContain(marker);
    const backupKey = await deriveBackupKey("backup password", new Uint8Array(16), BACKUP_MIN_ITERATIONS);
    const encrypted = await encryptBackupPayload(backupKey, exported);
    const payload = validateBackupPayload(await decryptBackupPayload(backupKey, encrypted.iv, encrypted.ciphertext, 3), 3);
    expect(payload).toEqual(exported);
    payload.groups!.sort((a, b) => Number(!a.parent_id) - Number(!b.parent_id));

    const dest = vault();
    const planned = await planGroupImport(dest, payload, mode);
    expect(planned).toMatchObject({ created: 1, overwritten: 0, conflicting: 0 });
    expect(await revision(dest.DB)).toBe(0);
    await commit(dest.DB, 0, planned.statements);
    const row = (await dest.DB.prepare("SELECT * FROM vault_item").first<ItemRow>())!;
    expect(row).toMatchObject({ name: "*", type: "grouped", name_normalized: "", encryption_iv: "", encryption_version: 2,
      meta_box: payload.groupedItems![0].meta_box, ciphertext: payload.groupedItems![0].ciphertext,
      crypto_id: payload.groupedItems![0].crypto_id });
    const locked = await Directory.load(dest, {}, limits);
    const childRow = locked.row(row.group_id!);
    const rootId = childRow.parent_id!;
    expect(childRow.box).toBe(payload.groups![0].box);
    expect(locked.row(rootId).box).not.toBe(payload.groups![1].box);
    expect([rootId === root, childRow.id === child, row.id === rootItem.id]).toEqual(Array(3).fill(mode === "overwrite"));
    await expect(locked.access(childRow.id)).rejects.toThrow("GROUP_LOCKED");
    const unlocked = await Directory.load(dest, { [rootId]: key }, limits);
    const recovered = await unpack(dest, row, await unlocked.access(childRow.id));
    expect(recovered.inner).toEqual({ data });
    expect(recovered.meta).toMatchObject(metadata);
  });

  it("excludes deleted items, deleted groups and their still-active descendants", async () => {
    const env = vault();
    const { root } = await createTree(env);
    await env.DB.prepare("UPDATE vault_item SET deleted_at = 3").run();
    expect(await exportGroups(env)).toMatchObject({ groups: [expect.anything(), expect.anything()], groupedItems: [] });
    await env.DB.prepare("UPDATE vault_item SET deleted_at = NULL").run();
    await env.DB.prepare("UPDATE vault_group SET deleted_at = 4 WHERE id = ?").bind(root).run();
    expect(await exportGroups(env)).toEqual({ groups: [], groupedItems: [] });
  });

  it("counts collisions in merge and refuses all grouped overwrites, including deleted and legacy targets", async () => {
    const env = vault();
    await createTree(env);
    const payload = { items: [], ...await exportGroups(env) };
    const plan = await planGroupImport(env, payload, "merge");
    expect(plan).toMatchObject({ created: 1, overwritten: 0, conflicting: 3 });
    await env.DB.batch(plan.statements);
    // Cloned trees legitimately share crypto IDs, but never database IDs.
    const combined = await exportGroups(env);
    expect(combined.groups).toHaveLength(4);
    expect(combined.groupedItems).toHaveLength(2);
    await env.DB.prepare("UPDATE vault_group SET deleted_at = 4").run();
    await env.DB.prepare("UPDATE vault_item SET deleted_at = 4").run();
    await expect(planGroupImport(env, { ...payload, groupedItems: [] }, "overwrite")).rejects.toThrow("BACKUP_GROUP_CONFLICT");
    await expect(planGroupImport(env, { items: [rootItem] }, "overwrite")).rejects.toThrow("BACKUP_GROUP_CONFLICT");
    const other = vault();
    await other.DB.prepare(`INSERT INTO vault_item(id,name,name_normalized,type,ciphertext,encryption_iv,created_at,updated_at)
      VALUES (?, 'Root', 'root', 'generic', '', '', 1, 2)`).bind(rootItem.id).run();
    await expect(planGroupImport(other, payload, "overwrite")).rejects.toThrow("BACKUP_GROUP_CONFLICT");
    expect((await planGroupImport(other, { items: [rootItem] }, "overwrite")).statements).toHaveLength(0);
  });

  it("rolls back all earlier inserts when an item conflicts at batch time", async () => {
    const env = vault();
    await createTree(env);
    const dest = vault();
    const plan = await planGroupImport(dest, { items: [], ...await exportGroups(env) }, "overwrite");
    await expect(dest.DB.batch([...plan.statements, plan.statements.at(-1)!])).rejects.toThrow("UNIQUE");
    expect(await revision(dest.DB)).toBe(0);
    expect(await exportGroups(dest)).toEqual({ groups: [], groupedItems: [] });
  });
});

const header = JSON.stringify({ name: "group", privacy: null, key: bytesToBase64Url(new Uint8Array(32)) });
const box = `${"A".repeat(16)}.${"A".repeat(24)}`;
const group: BackupGroup = { id: "g", parent_id: null, box: header, crypto_id: "cid", created_at: 1, updated_at: 2, deleted_at: null };
const item = { id: "i", group_id: "g", crypto_id: "item-cid", meta_box: box, ciphertext: box, created_at: 1, updated_at: 2 };

describe("group payload boundaries", () => {
  it("refuses malformed boxes, duplicate IDs, dangling references, deleted nodes and cycles", () => {
    const invalid: BackupPayload[] = [
      { items: [], groups: [group, group] },
      { items: [], groups: [{ ...group, parent_id: "missing", box }] },
      { items: [], groups: [{ ...group, parent_id: "other", box }, { ...group, id: "other", parent_id: "g", box }] },
      { items: [], groups: [{ ...group, box: "{}" }] },
      { items: [], groups: [{ ...group, deleted_at: 1 }] },
      { items: [], groups: [group, { ...group, id: "child", parent_id: "g", box: "invalid" }] },
      { items: [], groupedItems: [item] },
      { items: [], groups: [group], groupedItems: [item, item] },
      { items: [rootItem], groups: [group], groupedItems: [{ ...item, id: rootItem.id }] },
      { items: [], groups: [group], groupedItems: [{ ...item, meta_box: "plaintext" }] },
      { items: [], groups: [group], groupedItems: [{ ...item, ciphertext: "" }] },
      { items: [], groups: [group], groupedItems: [{ ...item, updated_at: NaN }] },
    ];
    for (const payload of invalid) expect(() => validateGroups(payload)).toThrow("BACKUP_PAYLOAD_INVALID");
  });

  it("accepts a deep unordered tree up to the aggregate limit", () => {
    const groups = Array.from({ length: BACKUP_MAX_ITEMS }, (_, i) => ({
      ...group, id: `g${i}`, parent_id: i ? `g${i - 1}` : null, box: i ? box : header,
    })).reverse();
    expect(() => validateGroups({ items: [], groups })).not.toThrow();
    expect(() => validateGroups({ items: [rootItem], groups })).toThrow("BACKUP_TOO_LARGE");
  });
});
