<script setup lang="ts">
import { computed } from "vue";
import { ChevronRight, Lock, LockOpen } from "@lucide/vue";
import type { VaultGroup } from "@shared/groups";

const props = defineProps<{
  parentId: string | null;
  branches: Map<string | null, VaultGroup[]>;
  expanded: Set<string>;
  unlocked: Set<string>;
  active: string | null;
}>();
const emit = defineEmits<{ open: [node: VaultGroup]; toggle: [node: VaultGroup]; lock: [node: VaultGroup] }>();
const rows = computed(() => (props.branches.get(props.parentId) ?? []).map((group) => ({
  group, expandable: props.branches.has(group.id), open: props.expanded.has(group.id),
  locked: !!group.privacy && !props.unlocked.has(group.id),
})));
</script>

<template>
  <div v-for="{ group, expandable, open, locked } in rows" :key="group.id" class="node" :class="{ open, active: active === group.id }"
    role="treeitem" :aria-label="group.name" :aria-expanded="expandable ? open : undefined" :aria-selected="active === group.id">
    <div class="tree-row">
      <button class="tw" :class="{ leaf: !expandable }" :disabled="!expandable" :aria-hidden="!expandable"
        :aria-expanded="expandable ? open : undefined" :aria-label="`${open ? '收起' : '展开'}${group.name}`" @click="emit('toggle', group)">
        <ChevronRight :size="11" :stroke-width="3.6" />
      </button>
      <button class="tree-name" :title="group.name" @click="emit('open', group)"
        @keydown.right.prevent="expandable && !open && emit('toggle', group)" @keydown.left.prevent="open && emit('toggle', group)">
        <span>{{ group.name }}</span><Lock v-if="locked" :size="14" aria-label="已上锁" />
      </button>
      <button v-if="group.privacy && !locked" class="lock-button" :aria-label="`锁定${group.name}`" title="锁定分组" @click="emit('lock', group)">
        <LockOpen :size="14" />
      </button>
    </div>
    <div v-if="expandable" role="group" class="children" :inert="!open">
      <GroupTree :parent-id="group.id" :branches="branches" :expanded="expanded" :unlocked="unlocked" :active="active"
        @open="emit('open', $event)" @toggle="emit('toggle', $event)" @lock="emit('lock', $event)" />
    </div>
  </div>
</template>

<style scoped>
.node { min-width: 0; }
.tree-row { display: flex; align-items: center; gap: 6px; padding: 5px 6px; border-radius: 7px; min-width: 0; transition: background .15s ease; }
.tree-row:hover { background: var(--surface); }
.active > .tree-row { background: var(--primary-soft); }
.tw,.tree-name,.lock-button { display: flex; align-items: center; padding: 0; border: none; color: var(--muted); background: none; cursor: pointer; }
.lock-button,.tw { width: 20px; height: 20px; flex: none; justify-content: center; border-radius: 4px; transition: transform .22s ease,color .15s ease,background .15s ease; }
.tw:hover,.lock-button:hover { color: var(--ink); background: color-mix(in srgb,var(--ink) 7%,transparent); }
.open > .tree-row .tw { transform: rotate(90deg); }
.tw.leaf { visibility: hidden; pointer-events: none; }
.tree-name { flex: 1; min-width: 0; gap: 4px; min-height: 26px; font: inherit; text-align: left; }
.tree-name span { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; transition: color .18s ease,font-weight .18s ease; }
.open > .tree-row span,.active > .tree-row span { color: var(--primary); font-weight: 600; }
.children { max-height: 0; overflow: hidden; padding-left: 16px; transition: max-height .28s ease; }
.open > .children { max-height: 400px; overflow-y: auto; }
@media(max-height:420px) {
  .tree-row { padding: 4px 5px; gap: 5px; }
  .tw { width: 18px; height: 18px; }
  .children { padding-left: 14px; }
}
</style>
