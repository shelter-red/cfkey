import {
  BACKUP_MAX_ITEMS, encodedBytes, validateBackupPayload,
  type BackupPayload, type GroupedBackupItem, type ImportMode,
} from "../shared/backup";
import { portableBox, restoreBox, validHeader, type GroupRow } from "./groups";
import type { Env } from "./types";

// A child may still be marked active while an ancestor is in the recycle bin.
const activeTree = `WITH RECURSIVE active(id) AS (
  SELECT id FROM vault_group WHERE parent_id IS NULL AND deleted_at IS NULL
  UNION ALL
  SELECT g.id FROM vault_group g JOIN active a ON g.parent_id = a.id WHERE g.deleted_at IS NULL
  LIMIT ${BACKUP_MAX_ITEMS + 1}
)`;

export async function exportGroups(env: Env): Promise<Pick<BackupPayload, "groups" | "groupedItems">> {
  const { results: groups } = await env.DB.prepare(`${activeTree}
    SELECT id, parent_id, crypto_id, box, deleted_at, created_at, updated_at FROM vault_group
    WHERE id IN (SELECT id FROM active)`).all<GroupRow>();
  if (groups.length > BACKUP_MAX_ITEMS) throw new Error("BACKUP_TOO_LARGE");
  if (!groups.length) return { groups: [], groupedItems: [] };
  const { results: groupedItems } = await env.DB.prepare(`${activeTree}
    SELECT id, group_id, crypto_id, meta_box, ciphertext, created_at, updated_at FROM vault_item
    WHERE deleted_at IS NULL AND group_id IN (SELECT id FROM active)
    LIMIT ${BACKUP_MAX_ITEMS + 1 - groups.length}`).all<GroupedBackupItem>();
  if (groups.length + groupedItems.length > BACKUP_MAX_ITEMS) throw new Error("BACKUP_TOO_LARGE");
  // Only root headers depend on this instance's master key. Never open a password layer.
  for (const row of groups) {
    if (row.parent_id === null) row.box = await portableBox(env, row);
  }
  validateGroups({ items: [], groups, groupedItems });
  return { groups, groupedItems };
}

function invalid(): never { throw new Error("BACKUP_PAYLOAD_INVALID"); }

function validId(id: unknown): id is string {
  return typeof id === "string" && /^[\w-]{1,80}$/.test(id);
}

function validBox(box: unknown): boolean {
  return typeof box === "string" && box[16] === "." && encodedBytes(box.slice(0, 16)) === 12
    && encodedBytes(box.slice(17)) > 16;
}

function checkRow(row: GroupRow | GroupedBackupItem) {
  if (!row || !validId(row.id) || !validId(row.crypto_id)
    || !Number.isSafeInteger(row.created_at) || row.created_at < 0
    || !Number.isSafeInteger(row.updated_at) || row.updated_at < 0) invalid();
}

// Traverse iteratively: a foreign backup can be out of order or as deep as the row limit.
function orderedGroups(payload: BackupPayload): GroupRow[] {
  const { items, groups = [], groupedItems = [] } = validateBackupPayload(payload);
  const ids = new Set<string>();
  const children = new Map<string | null, GroupRow[]>();
  for (const group of groups) {
    checkRow(group);
    if (ids.has(group.id) || group.deleted_at !== null || typeof group.box !== "string") invalid();
    if (group.parent_id === null) {
      try { validHeader(JSON.parse(group.box)); } catch { invalid(); }
    } else if (!validId(group.parent_id) || !validBox(group.box)) invalid();
    ids.add(group.id);
    const siblings = children.get(group.parent_id) ?? [];
    siblings.push(group);
    children.set(group.parent_id, siblings);
  }
  const ordered = children.get(null) ?? [];
  for (const row of ordered) ordered.push(...(children.get(row.id) ?? []));
  // With unique IDs and a single parent, any unreachable node is dangling or cyclic.
  if (ordered.length !== groups.length) invalid();

  const itemIds = new Set<string>();
  for (const item of items) {
    if (!item || typeof item.id !== "string" || !item.id || item.id.length > 80 || itemIds.has(item.id)) invalid();
    itemIds.add(item.id);
  }
  for (const item of groupedItems) {
    checkRow(item);
    if (!ids.has(item.group_id) || itemIds.has(item.id) || !validBox(item.meta_box) || !validBox(item.ciphertext)) invalid();
    itemIds.add(item.id);
  }
  return ordered;
}

export function validateGroups(payload: BackupPayload): void {
  orderedGroups(payload);
}

// Include deleted records: restoring by ID must not silently destroy a recoverable entry.
async function conflicts(env: Env, source: "vault_group" | "vault_item", ids: string[], groupedOnly = false) {
  let count = 0;
  for (let i = 0; i < ids.length; i += 90) {
    const page = ids.slice(i, i + 90);
    const query = `SELECT id FROM ${source} WHERE ${groupedOnly ? "group_id IS NOT NULL AND " : ""}id IN (${page.map(() => "?").join(",")})`;
    const { results } = await env.DB.prepare(query).bind(...page).all();
    count += results.length;
  }
  return count;
}

export async function planGroupImport(env: Env, payload: BackupPayload, mode: ImportMode) {
  const groups = orderedGroups(payload);
  const { groupedItems = [] } = payload;
  const conflicting = await conflicts(env, "vault_group", groups.map((group) => group.id))
    + await conflicts(env, "vault_item", groupedItems.map((item) => item.id));
  // Root conflicts are counted by the root importer, but this check also applies to v1/v2.
  if (mode === "overwrite" && (conflicting || await conflicts(env, "vault_item", payload.items.map((item) => item.id), true))) {
    throw new Error("BACKUP_GROUP_CONFLICT");
  }

  const statements: D1PreparedStatement[] = [];
  const remap = new Map<string, string>();
  const dbId = (id: string) => mode === "merge" ? crypto.randomUUID() : id;
  for (const group of groups) {
    const id = dbId(group.id);
    remap.set(group.id, id);
    const parent = group.parent_id === null ? null : remap.get(group.parent_id)!;
    const box = parent === null ? await restoreBox(env, group) : group.box;
    statements.push(env.DB.prepare(`INSERT INTO vault_group
      (id, parent_id, crypto_id, box, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(id, parent, group.crypto_id, box, group.created_at, group.updated_at));
  }
  for (const item of groupedItems) {
    statements.push(env.DB.prepare(`INSERT INTO vault_item
      (id, group_id, crypto_id, meta_box, ciphertext, created_at, updated_at,
       name, name_normalized, type, encryption_iv, encryption_version)
      VALUES (?, ?, ?, ?, ?, ?, ?, '*', '', 'grouped', '', 2)`)
      .bind(dbId(item.id), remap.get(item.group_id)!, item.crypto_id, item.meta_box, item.ciphertext,
        item.created_at, item.updated_at));
  }
  return { statements, created: groupedItems.length, overwritten: 0, conflicting };
}
