import type { BackupGroup } from '../shared/backup';
import type { GroupKeys, VaultGroup } from '../shared/groups';
import { base64UrlToBytes, bytesToBase64Url, isBase64Url } from '../shared/base64-url';
import { isValidPrivacyKey, isValidPrivacyMetadata } from '../shared/privacy';
import type { PrivacyMetadata, PrivacyUpdate } from '../shared/types';
import { deriveVaultKey } from './crypto';
import type { Env } from './types';
import { normalizeText } from './utils';

export type GroupRow = BackupGroup;
type Header = { name: string; privacy: PrivacyMetadata | null; key: string };
export type Folder = { key: CryptoKey; cid: string; id: string | null };
type Limiter = { check(id: string): void; fail(id: string): void; clear(id: string): void };
const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Stable cryptographic IDs survive database ID remapping on merge restore.
function aad(kind: string, parent: string, object: string) {
  return encoder.encode(JSON.stringify(['cfkey:directory:v1', kind, parent, object]));
}
async function importKey(raw: string) {
  if (!isValidPrivacyKey(raw)) throw new Error('PRIVACY_PARAMS_INVALID');
  return crypto.subtle.importKey('raw', base64UrlToBytes(raw) as BufferSource, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
export async function seal(folder: Folder, kind: string, cid: string, value: unknown) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(kind, folder.cid, cid) },
    folder.key, encoder.encode(JSON.stringify(value)));
  return `${bytesToBase64Url(iv)}.${bytesToBase64Url(new Uint8Array(encrypted))}`;
}
export async function open<T>(folder: Folder, kind: string, cid: string, value: string): Promise<T> {
  try {
    const [iv, cipher, extra] = value.split('.');
    if (extra !== undefined || iv.length !== 16 || !cipher) throw new Error();
    const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: base64UrlToBytes(iv) as BufferSource,
      additionalData: aad(kind, folder.cid, cid) }, folder.key, base64UrlToBytes(cipher) as BufferSource);
    return JSON.parse(decoder.decode(decrypted));
  } catch { throw new Error('VAULT_DECRYPT_FAILED'); }
}
async function root(secret: string): Promise<Folder> {
  return { key: await deriveVaultKey(secret), id: null, cid: 'root' };
}
export function isValidBox(value: string): boolean {
  const [iv, cipher, extra] = value.split('.');
  if (extra !== undefined || !isBase64Url(iv) || !isBase64Url(cipher)) return false;
  try { return base64UrlToBytes(iv).byteLength === 12 && base64UrlToBytes(cipher).byteLength > 16; }
  catch { return false; }
}
export function validHeader(header: Header): Header {
  if (!header || typeof header.name !== 'string' || !header.name.trim() || header.name.length > 160
    || typeof header.key !== 'string' || (header.privacy === null ? !isValidPrivacyKey(header.key)
      : !isValidPrivacyMetadata(header.privacy) || !isValidBox(header.key))) {
    throw new Error('BACKUP_PAYLOAD_INVALID');
  }
  return header;
}
async function readHeader(env: Env, row: GroupRow, parent: Folder): Promise<Header> {
  try { return validHeader(await open(parent, 'group', row.crypto_id, row.box)); }
  catch (err) {
    if (parent.id !== null || !env.VAULT_MASTER_SECRET_PREVIOUS) throw err;
    return validHeader(await open(await root(env.VAULT_MASTER_SECRET_PREVIOUS), 'group', row.crypto_id, row.box));
  }
}
export async function portableBox(env: Env, row: GroupRow) {
  if (row.parent_id !== null) return row.box;
  return JSON.stringify(await readHeader(env, row, await root(env.VAULT_MASTER_SECRET)));
}
export async function restoreBox(env: Env, row: GroupRow) {
  if (row.parent_id !== null) return row.box;
  let header: Header;
  try { header = validHeader(JSON.parse(row.box)); } catch { throw new Error('BACKUP_PAYLOAD_INVALID'); }
  return seal(await root(env.VAULT_MASTER_SECRET), 'group', row.crypto_id, header);
}
async function passwordLayer(key: string, privacy: PrivacyMetadata): Promise<Folder> {
  return { key: await importKey(key), cid: `${privacy.salt}:${privacy.iterations}`, id: null };
}
async function protect(name: string, cid: string, raw: string, update?: PrivacyUpdate): Promise<Header> {
  if (update === undefined || update?.enabled === false) return { name, privacy: null, key: raw };
  if (update?.enabled !== true || !isValidPrivacyMetadata(update) || !isValidPrivacyKey(update.key)) {
    throw new Error('PRIVACY_PARAMS_INVALID');
  }
  const privacy = { salt: update.salt, iterations: update.iterations };
  return { name, privacy, key: await seal(await passwordLayer(update.key, privacy), 'password', cid, raw) };
}
export class Locked extends Error {
  constructor(readonly group: VaultGroup, wrong: boolean) { super(wrong ? 'GROUP_PASSWORD_INVALID' : 'GROUP_LOCKED'); }
}
export async function revision(db: D1Database): Promise<number> {
  const row = await db.prepare('SELECT revision FROM vault_clock WHERE id = 1').first<{revision: number}>();
  if (!row || !Number.isSafeInteger(row.revision)) throw new Error('VAULT_CHANGED');
  return row.revision;
}
export async function commit(db: D1Database, snapshot: number, writes: D1PreparedStatement[]) {
  const guard = db.prepare('UPDATE vault_clock SET revision = CASE WHEN revision = ? THEN revision ELSE -1 END WHERE id = 1').bind(snapshot);
  try { await db.batch([guard, ...writes]); }
  catch (error) {
    if (error instanceof Error && error.message.includes('vault_current')) throw new Error('VAULT_CHANGED');
    throw error;
  }
}
export function folderId(id: unknown): string | null {
  if (id == null) return null;
  if (typeof id !== 'string' || !id || id.length > 80) throw new Error('GROUP_INVALID');
  return id;
}
function groupName(name: unknown) {
  const clean = normalizeText(name, 160);
  if (!clean) throw new Error('GROUP_INVALID');
  return clean;
}

// Per-request only. A child header (including its name) can be read only after
// opening its parent. An encrypted header contains a wrapped, never raw, key.
export class Directory {
  readonly rows = new Map<string, GroupRow>();
  readonly children = new Map<string | null, GroupRow[]>();
  private readonly headers = new Map<string, Header>();
  private readonly opened = new Map<string | null, Folder>();
  private readonly rawKeys = new Map<string, string>();
  private constructor(readonly env: Env, readonly snapshot: number, private keys: GroupKeys, private limits: Limiter) {}

  static async load(env: Env, keys: GroupKeys | undefined, limits: Limiter, expected?: number) {
    const snapshot = await revision(env.DB);
    if (expected !== undefined && expected !== snapshot) throw new Error('VAULT_CHANGED');
    const dir = new Directory(env, snapshot, keys ?? {}, limits);
    dir.opened.set(null, await root(env.VAULT_MASTER_SECRET));
    const result = await env.DB.prepare('SELECT * FROM vault_group').all<GroupRow>();
    for (const row of result.results) {
      dir.rows.set(row.id, row);
      const siblings = dir.children.get(row.parent_id) ?? [];
      siblings.push(row);
      dir.children.set(row.parent_id, siblings);
    }
    return dir;
  }
  row(id: string) {
    const row = this.rows.get(id);
    if (!row) throw new Error('ITEM_NOT_FOUND');
    return row;
  }
  chain(id: string | null) {
    const path: GroupRow[] = [];
    while (id !== null) {
      if (path.length >= this.rows.size) throw new Error('GROUP_INVALID');
      const row = this.row(id);
      path.push(row);
      id = row.parent_id;
    }
    return path.reverse();
  }
  subtree(id: string) {
    const rows = [this.row(id)];
    for (const row of rows) {
      rows.push(...this.children.get(row.id) ?? []);
      if (rows.length > this.rows.size) throw new Error('GROUP_INVALID');
    }
    return rows;
  }
  async header(row: GroupRow, parent: Folder) {
    let h = this.headers.get(row.id);
    if (!h) {
      h = await readHeader(this.env, row, parent);
      this.headers.set(row.id, h);
    }
    return h;
  }
  view(row: GroupRow, h: Header): VaultGroup {
    return { id: row.id, parentId: row.parent_id, name: h.name, privacy: h.privacy, deletedAt: row.deleted_at, updatedAt: row.updated_at };
  }
  supplied(id: string) { return Object.prototype.hasOwnProperty.call(this.keys, id); }
  async unlock(row: GroupRow, parent: Folder): Promise<Folder> {
    const cached = this.opened.get(row.id);
    if (cached) return cached;
    const h = await this.header(row, parent);
    let raw = h.key;
    if (h.privacy) {
      if (!this.supplied(row.id)) throw new Locked(this.view(row, h), false);
      this.limits.check(row.id);
      try {
        const layer = await passwordLayer(this.keys[row.id], h.privacy);
        raw = await open<string>(layer, 'password', row.crypto_id, h.key);
      } catch {
        this.limits.fail(row.id);
        throw new Locked(this.view(row, h), true);
      }
      this.limits.clear(row.id);
    }
    const folder = { key: await importKey(raw), cid: row.crypto_id, id: row.id };
    this.rawKeys.set(row.id, raw);
    this.opened.set(row.id, folder);
    return folder;
  }
  async access(id: string | null, allowDeleted = false) {
    let parent = this.opened.get(null)!;
    for (const row of this.chain(id)) {
      if (row.deleted_at !== null && !allowDeleted) throw new Error('ITEM_NOT_FOUND');
      parent = await this.unlock(row, parent);
    }
    return parent;
  }
  async visible() {
    const queue: Folder[] = [this.opened.get(null)!];
    const groups: VaultGroup[] = [];
    for (const parent of queue) {
      for (const row of this.children.get(parent.id) ?? []) {
        const h = await this.header(row, parent);
        groups.push(this.view(row, h));
        if (row.deleted_at === null && (!h.privacy || this.supplied(row.id))) queue.push(await this.unlock(row, parent));
      }
    }
    return { groups, queue };
  }
  async create(parentId: string | null, name: unknown, privacy?: PrivacyUpdate) {
    const parent = await this.access(parentId);
    const id = crypto.randomUUID();
    const cid = crypto.randomUUID();
    const raw = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const box = await seal(parent, 'group', cid, await protect(groupName(name), cid, raw, privacy));
    const now = Date.now();
    await commit(this.env.DB, this.snapshot, [this.env.DB.prepare(
      'INSERT INTO vault_group (id,parent_id,crypto_id,box,created_at,updated_at) VALUES (?,?,?,?,?,?)',
    ).bind(id, parentId, cid, box, now, now)]);
    return id;
  }
  async change(id: string, name?: unknown, privacy?: PrivacyUpdate, destination?: Folder) {
    const row = this.row(id);
    const parent = await this.access(row.parent_id);
    if (row.deleted_at !== null) throw new Error('ITEM_NOT_FOUND');
    await this.unlock(row, parent);
    const header = await this.header(row, parent);
    const label = name === undefined ? header.name : groupName(name);
    const next = privacy === undefined ? { ...header, name: label } : await protect(label, row.crypto_id, this.rawKeys.get(id)!, privacy);
    const target = destination ?? parent;
    const box = await seal(target, 'group', row.crypto_id, next);
    return this.env.DB.prepare('UPDATE vault_group SET parent_id=?,box=?,updated_at=? WHERE id=?').bind(target.id, box, Date.now(), id);
  }
  async authorizeSubtree(id: string) {
    const rows = this.subtree(id);
    const parent = await this.access(rows[0].parent_id);
    for (const row of rows) await this.unlock(row, this.opened.get(row.parent_id) ?? parent);
    return rows;
  }
}
