import { computed, ref, shallowRef } from "vue";
import type { GroupKeys, VaultGroup, VaultListing } from "@shared/groups";
import type { VaultItem } from "@shared/types";
import { derivePrivacyKey } from "@shared/privacy";
import { api, ApiError } from "./api";
import type { ViewMode } from "./types";

export type GroupId = string | null;
export type Selection = { itemIds: string[]; groupIds: string[] };
export type BatchAction = "move" | "favorite" | "trash" | "restore" | "permanent";
export const emptySelection = (): Selection => ({ itemIds: [], groupIds: [] });
export const cancelled = Symbol("cancelled");

export function lineage(tree: VaultGroup[], id: GroupId) {
  const byId = new Map(tree.map((group) => [group.id, group]));
  const path: VaultGroup[] = [];
  const seen = new Set<string>();
  while (id && !seen.has(id)) {
    const group = byId.get(id);
    if (!group) break;
    path.unshift(group);
    seen.add(id);
    id = group.parentId;
  }
  return path;
}

// Only keys on the open path survive navigation. Never reuse a key after a salt change.
export function pathKeys(path: VaultGroup[], keys: GroupKeys, previous: VaultGroup[] = path) {
  const retained: GroupKeys = {};
  for (const group of path) {
    if (group.privacy && keys[group.id] && previous.find((g) => g.id === group.id)?.privacy?.salt === group.privacy.salt) {
      retained[group.id] = keys[group.id];
    }
  }
  return retained;
}

export function listVault(groupId: GroupId, keys: GroupKeys, filters = {}) {
  return api<VaultListing>("/api/vault/list", {
    method: "POST", body: JSON.stringify({ groupId, keys, ...filters }),
  });
}

export function useVault(clearDetail: () => void, onError: (error: unknown) => void) {
  const tree = shallowRef<VaultGroup[]>([]);
  const groups = shallowRef<VaultGroup[]>([]);
  const items = ref<VaultItem[]>([]);
  const groupId = ref<GroupId>(null);
  const trail = computed(() => lineage(tree.value, groupId.value));
  const current = computed(() => trail.value.at(-1));
  const keys = shallowRef<GroupKeys>({});
  const expanded = ref(new Set<string>());
  const revision = ref(0);
  const query = ref("");
  const category = ref("");
  const mode = ref<ViewMode>("all");
  const selection = ref(emptySelection());
  const loading = ref(false);
  const loadError = ref("");
  const nextCursor = ref<string | null>(null);
  const page = ref(1);
  const cursors: (string | null)[] = [null];
  let epoch = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const challenge = shallowRef<{ group: VaultGroup; error: string }>();
  let answer: ((password: string) => void) | undefined;

  function respond(password = "") {
    const resolve = answer;
    challenge.value = undefined;
    answer = undefined;
    resolve?.(password);
  }

  // A retry chain owns its temporary keys. Only navigation explicitly adopts a
  // successful chain; recursive deletion and destination browsing never do.
  async function authorized<T>(request: (access: GroupKeys) => Promise<T>, initial = keys.value) {
    const token = epoch;
    const access = { ...initial };
    while (true) {
      if (token !== epoch) throw cancelled;
      try {
        const result = await request(access);
        if (token !== epoch) throw cancelled;
        return { result, access };
      } catch (error) {
        if (token !== epoch) throw cancelled;
        if (!(error instanceof ApiError && error.status === 403 && error.group?.privacy
          && (error.code === "GROUP_LOCKED" || error.code === "GROUP_PASSWORD_INVALID"))) throw error;
        const group = error.group;
        const { salt, iterations } = error.group.privacy;
        if (answer) throw cancelled;
        challenge.value = { group, error: access[group.id] ? error.message : "" };
        const password = await new Promise<string>((resolve) => { answer = resolve; });
        if (!password || token !== epoch) throw cancelled;
        access[group.id] = await derivePrivacyKey(password, salt, iterations);
      }
    }
  }

  function invalidate() {
    epoch++;
    clearTimeout(timer);
    respond();
    selection.value = emptySelection();
  }

  function reset() {
    invalidate();
    keys.value = {};
    expanded.value.clear();
    groupId.value = null;
    tree.value = [];
    items.value = [];
    groups.value = [];
    query.value = category.value = loadError.value = "";
    mode.value = "all";
    revision.value = 0;
    loading.value = false;
    page.value = 1;
    nextCursor.value = null;
    cursors.length = 1;
    clearDetail();
  }

  function isCurrent(token: number) { return token === epoch; }
  function snapshot() { return epoch; }

  async function load(targetPage = 1, keepDetail = false) {
    invalidate();
    const token = epoch;
    const target = groupId.value;
    const cursor = targetPage === page.value + 1 ? nextCursor.value : cursors[targetPage - 1] ?? null;
    loading.value = true;
    loadError.value = "";
    if (!keepDetail) clearDetail();
    try {
      const { result, access } = await authorized((access) => listVault(target, access, {
        q: query.value.trim() || undefined, category: category.value || undefined,
        favorite: mode.value === "favorites", trash: mode.value === "trash", cursor,
      }));
      if (token !== epoch) return;
      const path = lineage(result.tree, target);
      keys.value = pathKeys(path, access);
      tree.value = result.tree;
      groups.value = result.groups;
      items.value = result.items;
      revision.value = result.revision;
      page.value = targetPage;
      nextCursor.value = result.nextCursor;
      cursors.length = targetPage;
      cursors[targetPage - 1] = cursor;
      const visible = new Set(result.tree.map((group) => group.id));
      for (const id of expanded.value) if (!visible.has(id)) expanded.value.delete(id);
    } catch (error) {
      if (token !== epoch) return;
      if (error instanceof ApiError && error.status === 401) return onError(error);
      if (target && (error === cancelled || (error instanceof ApiError && [403, 404].includes(error.status)))) {
        const parent = current.value?.parentId ?? null;
        if (error !== cancelled) onError(error);
        return navigate(parent);
      }
      items.value = [];
      groups.value = [];
      clearDetail();
      loadError.value = error instanceof Error ? error.message : "无法读取密钥库";
    } finally {
      if (token === epoch) loading.value = false;
    }
  }

  async function navigate(target: GroupId): Promise<void> {
    const path = lineage(tree.value, target);
    const nextKeys = pathKeys(path, keys.value);
    // Purge names as well as credentials before rendering the next frame, even
    // if the new request stalls, is cancelled or follows a password change.
    const discarded = new Set(Object.keys(keys.value).filter((id) => !nextKeys[id]));
    if (discarded.size) {
      const children = new Map<GroupId, string[]>();
      for (const node of tree.value) {
        const siblings = children.get(node.parentId) ?? [];
        siblings.push(node.id);
        children.set(node.parentId, siblings);
      }
      const hidden = new Set<string>();
      for (const id of discarded) {
        expanded.value.delete(id);
        for (const child of children.get(id) ?? []) hidden.add(child);
      }
      for (const id of hidden) {
        expanded.value.delete(id);
        for (const child of children.get(id) ?? []) hidden.add(child);
      }
      tree.value = tree.value.filter((node) => !hidden.has(node.id));
    }
    keys.value = nextKeys;
    groupId.value = target;
    groups.value = [];
    items.value = [];
    mode.value = "all";
    category.value = query.value = "";
    for (const node of path) expanded.value.add(node.id);
    await load();
  }

  function toggle(group: VaultGroup) {
    if (!expanded.value.delete(group.id)) {
      expanded.value.add(group.id);
      return;
    }
    if (trail.value.some((node) => node.id === group.id)) void navigate(group.parentId);
  }

  function filter(changes: { query?: string; mode?: ViewMode; category?: string }) {
    if (changes.mode !== undefined) mode.value = changes.mode;
    if (changes.category !== undefined) category.value = changes.category;
    if (changes.query !== undefined) query.value = changes.query;
    invalidate();
    clearDetail();
    loading.value = true;
    if (changes.query) timer = setTimeout(() => void load(), 300);
    else void load();
  }

  return {
    items, groups, tree, groupId, current, trail, keys, expanded, revision, query, mode, category, selection,
    loading, loadError, nextCursor, page, challenge, respond, authorized, snapshot, isCurrent,
    reset, load, navigate, toggle, filter,
  };
}
