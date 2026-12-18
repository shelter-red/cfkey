import type { GroupKeys, VaultListing } from '../shared/groups';
import type { PrivacyEnvelope, VaultItem, VaultSecretData } from '../shared/types';
import { isValidPrivacyEnvelope } from '../shared/privacy';
import { decryptPrivacyEnvelope, decryptSecretData, encryptPrivacyEnvelope, encryptSecretData } from './crypto';
import { commit, Directory, folderId, open, revision, seal, type Folder } from './groups';
import type { Env, VaultItemRow } from './types';
import { decodeCursor, encodeCursor, normalizeText, searchable, toVaultItem } from './utils';

export type ItemRow = VaultItemRow & {
  group_id: string | null; crypto_id: string | null; meta_box: string | null; snapshot: number;
};
type Metadata = Pick<VaultItem, 'name' | 'type' | 'provider' | 'category' | 'tags' | 'favorite' | 'privacy'>;
export type Inner = { privacy: PrivacyEnvelope } | { data: VaultSecretData };
export type VaultRequest = {
  keys?: GroupKeys; revision?: number; groupId?: string | null; cursor?: string;
  q?: string; category?: string; trash?: boolean; favorite?: boolean;
  itemIds?: string[]; groupIds?: string[]; action?: string; targetId?: string | null;
};

// Metadata has a separate authentication tag so listing never decrypts fields.
async function metadata(row: ItemRow, source: Folder): Promise<VaultItem> {
  if (!source.id) return { ...toVaultItem(row), groupId: null };
  const meta = await open<Metadata>(source, 'metadata', row.crypto_id!, row.meta_box!);
  return { ...meta, id: row.id, groupId: row.group_id, createdAt: row.created_at, updatedAt: row.updated_at, deletedAt: row.deleted_at };
}
export async function unpack(env: Env, row: ItemRow, source: Folder) {
  const meta = await metadata(row, source);
  let inner: Inner;
  if (source.id) {
    inner = await open<Inner>(source, `fields:${meta.type}`, row.crypto_id!, row.ciphertext);
  } else {
    const secrets = [env.VAULT_MASTER_SECRET, env.VAULT_MASTER_SECRET_PREVIOUS ?? ''];
    const args = [secrets, row.id, row.type, row.ciphertext, row.encryption_iv, row.encryption_version] as const;
    inner = meta.privacy ? { privacy: (await decryptPrivacyEnvelope(...args)).envelope }
      : { data: (await decryptSecretData(...args)).data };
  }
  if ('privacy' in inner ? !isValidPrivacyEnvelope(inner.privacy) || inner.privacy.salt !== meta.privacy?.salt
      || inner.privacy.iterations !== meta.privacy.iterations : meta.privacy || !inner.data) throw new Error('PRIVACY_DATA_INVALID');
  return { meta, inner };
}

export async function groupedWrite(db: D1Database, folder: Folder, id: string, meta: Metadata, inner: Inner, create = false) {
  if (!folder.id) throw new Error('GROUP_INVALID');
  const cid = crypto.randomUUID();
  const { name, type, provider, category, tags, favorite, privacy } = meta;
  const metaBox = await seal(folder, 'metadata', cid, { name, type, provider, category, tags, favorite, privacy });
  const cipher = await seal(folder, `fields:${type}`, cid, inner);
  const now = Date.now();
  // Clear every legacy index and privacy column on entry into a folder.
  return create ? db.prepare(`INSERT INTO vault_item
    (group_id,crypto_id,meta_box,ciphertext,created_at,updated_at,id,name,name_normalized,type,encryption_iv,encryption_version)
    VALUES (?,?,?,?,?,?,?,'*','','grouped','',2)`).bind(folder.id, cid, metaBox, cipher, now, now, id)
    : db.prepare(`UPDATE vault_item SET group_id=?,crypto_id=?,meta_box=?,ciphertext=?,updated_at=?,
      name='*',name_normalized='',provider='',provider_normalized='',type='grouped',category='',tags_json='[]',favorite=0,
      privacy_salt=NULL,privacy_iterations=NULL,encryption_iv='',encryption_version=2 WHERE id=?`)
      .bind(folder.id, cid, metaBox, cipher, now, id);
}
async function rootWrite(env: Env, meta: VaultItem, inner: Inner) {
  const args = [env.VAULT_MASTER_SECRET, meta.id, meta.type] as const;
  const cipher = 'privacy' in inner ? await encryptPrivacyEnvelope(...args, inner.privacy) : await encryptSecretData(...args, inner.data);
  return env.DB.prepare(`UPDATE vault_item SET group_id=NULL,crypto_id=NULL,meta_box=NULL,
    name=?,name_normalized=?,type=?,provider=?,provider_normalized=?,category=?,tags_json=?,favorite=?,
    privacy_salt=?,privacy_iterations=?,ciphertext=?,encryption_iv=?,encryption_version=?,updated_at=? WHERE id=?`)
    .bind(meta.name, searchable(meta.name), meta.type, meta.provider, searchable(meta.provider), meta.category,
      JSON.stringify(meta.tags), Number(meta.favorite), meta.privacy?.salt ?? null, meta.privacy?.iterations ?? null,
      cipher.ciphertext, cipher.iv, cipher.version, Date.now(), meta.id);
}

export async function listing(dir: Directory, body: VaultRequest): Promise<VaultListing> {
  const id = folderId(body.groupId);
  await dir.access(id);
  const { groups, queue } = await dir.visible();
  const tree = groups.filter(g => g.deletedAt === null);
  const q = searchable(normalizeText(body.q, 50));
  const category = normalizeText(body.category, 80);
  const recursive = Boolean(q || body.favorite || body.trash || category);
  const scope = new Map<string | null, Folder>();
  for (const folder of queue) {
    if (folder.id === id || (recursive && folder.id && scope.has(dir.row(folder.id).parent_id))) scope.set(folder.id, folder);
  }
  const folders = body.favorite || category ? [] : groups.filter(g => scope.has(g.parentId)
    && (g.deletedAt !== null) === Boolean(body.trash) && searchable(g.name).startsWith(q));
  const items: VaultItem[] = [];
  const ids = JSON.stringify(Array.from(scope.keys()).filter(Boolean));
  const clauses = [body.trash ? 'deleted_at IS NOT NULL' : 'deleted_at IS NULL'];
  const values: string[] = [];
  const root = ['group_id IS NULL'];
  if (id === null) {
    if (q) {
      root.push('((name_normalized >= ? AND name_normalized < ?) OR (provider_normalized >= ? AND provider_normalized < ?))');
      values.push(q, `${q}\uffff`, q, `${q}\uffff`);
    }
    if (category) { root.push('category = ?'); values.push(category); }
    if (body.favorite) root.push('favorite = 1');
  }
  const parts = id === null ? [`(${root.join(' AND ')})`] : [];
  if (ids !== '[]') { parts.push('group_id IN (SELECT value FROM json_each(?))'); values.push(ids); }
  clauses.push(`(${parts.join(' OR ')})`);
  let cursor = decodeCursor<{ updatedAt: number; id: string }>(body.cursor);
  const page = 10;
  const chunk = recursive && ids !== '[]' ? 64 : page + 1;
  while (items.length <= page) {
    const more = cursor && Number.isSafeInteger(cursor.updatedAt) ? ' AND (updated_at,id) < (?,?)' : '';
    const rows: ItemRow[] = (await dir.env.DB.prepare(`SELECT id,name,type,provider,category,tags_json,favorite,privacy_salt,
      privacy_iterations,deleted_at,created_at,updated_at,group_id,crypto_id,meta_box FROM vault_item
      WHERE ${clauses.join(' AND ')}${more} ORDER BY updated_at DESC,id DESC LIMIT ?`)
      .bind(...values, ...(more ? [cursor!.updatedAt, cursor!.id] : []), chunk).all<ItemRow>()).results;
    for (const row of rows) {
      const item = await metadata(row, scope.get(row.group_id)!);
      if (category && item.category !== category || body.favorite && !item.favorite) continue;
      if (q && !searchable(item.name).startsWith(q) && !searchable(item.provider).startsWith(q)) continue;
      items.push(item);
      if (items.length > page) break;
    }
    if (rows.length < chunk) break;
    const last = rows[rows.length - 1];
    cursor = { updatedAt: last.updated_at, id: last.id };
  }
  if (await revision(dir.env.DB) !== dir.snapshot) throw new Error('VAULT_CHANGED');
  const last = items[page - 1];
  return { groups: folders, tree, revision: dir.snapshot, items: items.slice(0, page),
    nextCursor: items.length > page ? encodeCursor({ updatedAt: last.updatedAt, id: last.id }) : null };
}

function selected(input: unknown = []) {
  if (!Array.isArray(input) || input.some(id => typeof id !== 'string' || !id || id.length > 80)) throw new Error('BATCH_IDS_INVALID');
  return [...new Set<string>(input)];
}
export async function batch(dir: Directory, body: VaultRequest) {
  const db = dir.env.DB;
  const { action } = body;
  const itemIds = selected(body.itemIds);
  const groupIds = selected(body.groupIds);
  const count = itemIds.length + groupIds.length;
  if (!count) throw new Error('BATCH_IDS_INVALID');
  if (count > 100) throw new Error('BATCH_TOO_MANY_IDS');
  if (!action || !['move','favorite','trash','restore','permanent'].includes(action)) throw new Error('BATCH_ACTION_INVALID');
  if (action === 'favorite' && (typeof body.favorite !== 'boolean' || groupIds.length)) throw new Error('BATCH_FAVORITE_REQUIRED');
  if (action === 'move' && body.targetId === undefined) throw new Error('GROUP_INVALID');
  const target = action === 'move' ? await dir.access(folderId(body.targetId)) : null;
  const deleted = action === 'restore' || action === 'permanent';
  const writes: D1PreparedStatement[] = [];
  const now = Date.now();
  const covered = new Set<string>();
  for (const id of groupIds) {
    const row = dir.row(id);
    const allowingDeleted = action === 'restore' || action === 'permanent';
    await dir.access(row.parent_id, allowingDeleted);
    if ((row.deleted_at !== null) !== deleted) throw new Error('ITEM_NOT_FOUND');
    const subtree = action === 'trash' || action === 'permanent' ? await dir.authorizeSubtree(id) : dir.subtree(id);
    if (action === 'restore' && dir.chain(row.parent_id).some(parent => parent.deleted_at !== null)) {
      throw new Error('ITEM_NOT_FOUND');
    }
    for (const descendant of subtree) {
      if (covered.has(descendant.id) || target?.id === descendant.id) throw new Error('GROUP_INVALID');
      covered.add(descendant.id);
    }
    if (target) writes.push(await dir.change(id, undefined, undefined, target));
    else if (action === 'permanent') {
      const ids = JSON.stringify(subtree.map(r => r.id));
      writes.push(db.prepare('DELETE FROM vault_item WHERE group_id IN (SELECT value FROM json_each(?))').bind(ids));
      for (const child of subtree.reverse()) writes.push(db.prepare('DELETE FROM vault_group WHERE id=?').bind(child.id));
    } else {
      writes.push(db.prepare('UPDATE vault_group SET deleted_at=?,updated_at=? WHERE id=?').bind(deleted ? null : now, now, id));
    }
  }
  if (itemIds.length) {
    const rows = (await db.prepare('SELECT * FROM vault_item WHERE id IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify(itemIds)).all<ItemRow>()).results;
    if (rows.length !== itemIds.length) throw new Error('ITEM_NOT_FOUND');
    for (const row of rows) {
      const source = await dir.access(row.group_id);
      if (row.group_id && covered.has(row.group_id)) throw new Error('GROUP_INVALID');
      if ((row.deleted_at !== null) !== deleted) throw new Error('ITEM_NOT_FOUND');
      if (target) {
        if (target.id === row.group_id) continue;
        const { meta, inner } = await unpack(dir.env, row, source);
        writes.push(target.id ? await groupedWrite(db, target, row.id, meta, inner) : await rootWrite(dir.env, meta, inner));
      } else if (action === 'favorite') {
        if (!source.id) writes.push(db.prepare('UPDATE vault_item SET favorite=? WHERE id=?').bind(Number(body.favorite), row.id));
        else {
          const meta = await open<Metadata>(source, 'metadata', row.crypto_id!, row.meta_box!);
          const box = await seal(source, 'metadata', row.crypto_id!, { ...meta, favorite: body.favorite });
          writes.push(db.prepare('UPDATE vault_item SET meta_box=? WHERE id=?').bind(box, row.id));
        }
      } else if (action === 'permanent') writes.push(db.prepare('DELETE FROM vault_item WHERE id=?').bind(row.id));
      else writes.push(db.prepare('UPDATE vault_item SET deleted_at=?,updated_at=? WHERE id=?').bind(deleted ? null : now, now, row.id));
    }
  }
  await commit(db, dir.snapshot, writes);
  return { affected: count };
}
