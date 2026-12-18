<script setup lang="ts">
import { computed, ref, shallowRef } from "vue";
import { ArrowUp, ChevronRight, Folder, Lock } from "@lucide/vue";
import { NButton, NCheckbox, NEmpty, NModal } from "naive-ui";
import type { VaultItem } from "@shared/types";
import type { GroupKeys, VaultGroup } from "@shared/groups";
import { cancelled, lineage, listVault, pathKeys, type GroupId, type Selection, type useVault } from "../vault";

const props = defineProps<{
  source: Selection;
  items: VaultItem[];
  revision: number;
  tree: VaultGroup[];
  keys: GroupKeys;
  authorize: ReturnType<typeof useVault>["authorized"];
  busy: boolean;
}>();
const emit = defineEmits<{ close: []; submit: [targetId: GroupId, keys: GroupKeys]; error: [value: unknown] }>();
const tree = shallowRef(props.tree);
const target = ref<GroupId>(null);
const path = computed(() => lineage(tree.value, target.value));
const children = computed(() => tree.value.filter((g) => g.parentId === target.value));
const opening = ref(false);
const confirmed = ref(false);
const parents = computed(() => [
  ...props.items.filter((item) => props.source.itemIds.includes(item.id)).map((item) => item.groupId ?? null),
  ...props.tree.filter((group) => props.source.groupIds.includes(group.id)).map((group) => group.parentId),
]);
const leavingProtection = computed(() => {
  const remaining = new Set(path.value.map((group) => group.id));
  const lost = new Set<string>();
  for (const id of parents.value) {
    for (const group of lineage(props.tree, id)) {
      if (group.privacy && !remaining.has(group.id)) lost.add(`「${group.name}」`);
    }
  }
  if (lost.size) return `移动后不再受${[...lost].join("、")}的分组密码保护。`;
  if (target.value === null && props.items.some((item) => item.groupId && props.source.itemIds.includes(item.id))) {
    return "移到根目录后，密钥名称、分类和标签将不再受分组加密保护。";
  }
  return "";
});
let temporary: GroupKeys = {};
async function browse(id: GroupId) {
  if (opening.value || props.busy) return;
  const next = lineage(tree.value, id);
  const keys = pathKeys(next, { ...props.keys, ...temporary });
  opening.value = true;
  try {
    const { result, access } = await props.authorize((access) => listVault(id, access, { revision: props.revision }), keys);
    tree.value = result.tree;
    target.value = id;
    confirmed.value = false;
    temporary = pathKeys(lineage(tree.value, id), access);
  } catch (error) {
    if (error !== cancelled) emit("error", error);
  } finally { opening.value = false; }
}
</script>

<template>
  <NModal show preset="card" title="移动到" class="compact-dialog" :mask-closable="false" :closable="!busy && !opening"
    :close-on-esc="!busy && !opening" @update:show="emit('close')">
    <div class="target-path">
      <button v-if="target" class="icon-btn" :disabled="opening || busy" aria-label="返回上一级" @click="browse(path.at(-1)?.parentId ?? null)"><ArrowUp /></button>
      {{ ['根目录', ...path.map((group) => group.name)].join(' / ') }}
    </div>
    <div class="destinations">
      <button v-for="group in children" :key="group.id" :disabled="busy || opening || source.groupIds.includes(group.id)" @click="browse(group.id)">
        <Lock v-if="group.privacy && !keys[group.id]" :size="16" /><Folder v-else :size="16" />
        <span>{{ group.name }}</span><ChevronRight :size="16" />
      </button>
      <NEmpty v-if="!children.length" description="没有子分组" />
    </div>
    <div v-if="leavingProtection" class="protection-warning">
      <p class="risk">{{ leavingProtection }}</p>
      <NCheckbox v-model:checked="confirmed">确认移出原加密范围</NCheckbox>
    </div>
    <div class="dialog-actions">
      <NButton :disabled="busy || opening" @click="emit('close')">取消</NButton>
      <NButton type="primary" :loading="busy || opening" :disabled="busy || opening || (!!leavingProtection && !confirmed) || parents.every((id) => id === target)" @click="emit('submit', target, { ...keys, ...temporary })">移动到此处</NButton>
    </div>
  </NModal>
</template>

<style scoped>
.target-path { display: flex; align-items: center; gap: 6px; overflow-wrap: anywhere; font-weight: 600; }
.destinations { margin-top: 12px; max-height: 42dvh; overflow: auto; border-block: 1px solid var(--line); padding-block: 8px; }
.destinations button { display: flex; gap: 12px; padding: 12px; width: 100%; align-items: center; background: none; border: 0; border-radius: 8px; font: inherit; color: var(--ink); cursor: pointer; }
.destinations button:hover { background: var(--surface-soft); }
.destinations button:disabled { opacity: .4; cursor: not-allowed; }
.destinations span { flex: 1; text-align: left; overflow-wrap: anywhere; }
</style>
