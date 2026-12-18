<script setup lang="ts">
import { computed, h, ref, watch } from "vue";
import {
  ArrowLeft, Check, ChevronLeft, ChevronRight, Cloud, CreditCard, Database, Ellipsis, Folder,
  FolderInput, FolderLock, FolderOpen, KeyRound, LayoutGrid, Lock, Mail, Minus, Pencil,
  RotateCcw, Server, ShieldCheck, Star, StarOff, Trash2, X,
} from "@lucide/vue";
import { NDropdown, NEmpty, NSelect, NSpin } from "naive-ui";
import { categoryPath } from "@shared/classification";
import type { VaultGroup } from "@shared/groups";
import type { VaultItem } from "@shared/types";
import { formatShortDate } from "../format";
import { emptySelection, lineage, type BatchAction, type GroupId, type Selection } from "../vault";
import type { SelectOption, ViewMode } from "../types";

const props = defineProps<{
  items: VaultItem[];
  groups: VaultGroup[];
  tree: VaultGroup[];
  current?: VaultGroup;
  selectedId: string;
  loading: boolean;
  loadError: string;
  query: string;
  categoryFilter: string;
  categoryOptions: SelectOption[];
  viewMode: ViewMode;
  currentPage: number;
  nextCursor: string | null;
  batching: boolean;
}>();
const selection = defineModel<Selection>("selection", { required: true });
const emit = defineEmits<{
  "update:categoryFilter": [value: string];
  "update:viewMode": [value: ViewMode];
  select: [item: VaultItem];
  open: [id: GroupId];
  edit: [group: VaultGroup];
  batch: [action: BatchAction, source?: Selection, name?: string];
  create: [];
  previous: [];
  next: [];
  retry: [];
}>();
const modes = [
  { key: "all", label: "全部", icon: LayoutGrid },
  { key: "favorites", label: "收藏", icon: Star },
  { key: "trash", label: "回收站", icon: Trash2 },
] as const;
const iconByType: Record<string, typeof KeyRound> = {
  database: Database, email: Mail, mail: Mail, cloud: Cloud, ssh: Server, "two-factor": ShieldCheck, "bank-card": CreditCard,
};
const trash = computed(() => props.viewMode === "trash");
const rows = computed(() => [
  ...props.groups.map((group) => ({ group, item: undefined, entry: group, key: "groupIds" as const })),
  ...props.items.map((item) => ({ item, group: undefined, entry: item, key: "itemIds" as const })),
]);
const count = computed(() => selection.value.groupIds.length + selection.value.itemIds.length);
const all = computed(() => !!count.value && count.value === rows.value.length);
const favorite = computed(() => props.items.some((item) => selection.value.itemIds.includes(item.id) && !item.favorite));
const num = ref<HTMLElement>();
const scroll = ref<HTMLElement>();
watch(count, () => {
  if (!num.value) return;
  num.value.classList.remove("roll");
  void num.value.offsetWidth;
  num.value.classList.add("roll");
});
watch(() => [props.current?.id, props.query, props.categoryFilter, props.viewMode, props.currentPage], () => scroll.value?.scrollTo(0, 0));
function toggle(key: keyof Selection, id: string) {
  const ids = selection.value[key];
  selection.value = { ...selection.value, [key]: ids.includes(id) ? ids.filter((value) => value !== id) : [...ids, id] };
}
function selectPage() {
  selection.value = all.value ? emptySelection() : {
    itemIds: props.items.map((item) => item.id), groupIds: props.groups.map((group) => group.id),
  };
}
function open(row: typeof rows.value[number]) {
  if (count.value || (trash.value && row.group)) toggle(row.key, row.entry.id);
  else if (row.group) emit("open", row.group.id);
  else emit("select", row.item);
}
function location(id?: GroupId) {
  if (!id || id === props.current?.id) return "";
  return lineage(props.tree, id).map((node) => node.name).join(" / ");
}
function menuOption(key: string, label: string, icon: typeof KeyRound) {
  return { key, label, icon: () => h(icon, { size: 16 }) };
}
const menu = computed(() => trash.value ? [
  menuOption("restore", "恢复", RotateCcw), menuOption("permanent", "永久删除", Trash2),
] : [
  menuOption("edit", "编辑分组", Pencil), menuOption("move", "移动", FolderInput), menuOption("trash", "移入回收站", Trash2),
]);
function groupAction(action: string, group: VaultGroup) {
  if (action === "edit") emit("edit", group);
  else emit("batch", action as BatchAction, { groupIds: [group.id], itemIds: [] }, group.name);
}
</script>

<template>
  <div class="vault-pane" :inert="batching">
    <div class="tools">
      <button v-if="current" class="icon-btn" :aria-label="current.privacy ? '锁定并返回上一级' : '返回上一级'" :title="current.privacy ? '锁定并返回上一级' : '返回上一级'" @click="emit('open', current.parentId)"><ArrowLeft /></button>
      <div class="modes" role="group" aria-label="显示范围">
        <button v-for="tab in modes" :key="tab.key" :aria-pressed="viewMode === tab.key" @click="emit('update:viewMode', tab.key)">
          <component :is="tab.icon" :size="15" />{{ tab.label }}
        </button>
      </div>
      <NSelect class="category-select" size="small" filterable :value="categoryFilter" :options="categoryOptions"
        placeholder="全部分类" @update:value="emit('update:categoryFilter', $event)" />
    </div>
    <div class="list-head">
      <button role="checkbox" :aria-checked="all ? true : count ? 'mixed' : false" :disabled="!rows.length || loading" @click="selectPage">
        <span class="cb" :class="{ checked: count }"><Check v-if="all" /><Minus v-else /></span>本页全选
      </button>
      <span v-if="!loading && rows.length">{{ groups.length ? `${groups.length} 个分组 · ` : '' }}{{ items.length }} 条密钥</span>
      <span class="date-label">更新于</span>
      <button v-if="current && !trash" class="icon-btn" :disabled="loading || !!loadError" title="编辑当前分组" aria-label="编辑当前分组" @click="emit('edit', current)"><Pencil /></button>
    </div>
    <div ref="scroll" class="list" :class="{ selecting: count }" :aria-busy="loading">
      <div v-if="loading" class="pane-state"><NSpin /></div>
      <NEmpty v-else-if="loadError" class="pane-state" :description="loadError">
        <template #extra><button class="act" @click="emit('retry')">重新加载</button></template>
      </NEmpty>
      <NEmpty v-else-if="!rows.length" class="pane-state" :description="query || categoryFilter ? '没有匹配的结果' : trash ? '回收站为空' : viewMode === 'favorites' ? '暂无收藏' : '暂无密钥'">
        <template v-if="!query && !categoryFilter && viewMode === 'all'" #extra><button class="act" @click="emit('create')">新建密钥</button></template>
      </NEmpty>
      <template v-else>
        <div v-for="row in rows" :key="row.key + row.entry.id" class="item item-row"
          :class="{ active: row.item?.id === selectedId, sel: selection[row.key].includes(row.entry.id) }">
          <button class="selector" role="checkbox" :aria-checked="selection[row.key].includes(row.entry.id)" :aria-label="`选择${row.entry.name}`" @click="toggle(row.key, row.entry.id)">
            <span class="cb"><Check :stroke-width="2.8" /></span>
          </button>
          <button class="item-main" :title="row.entry.name" @click="open(row)">
            <span class="item-icon" :class="{ folder: row.group, protected: row.group?.privacy }">
              <FolderLock v-if="row.group?.privacy" /><Folder v-else-if="row.group" />
              <component v-else-if="row.item" :is="iconByType[row.item.type] ?? KeyRound" />
            </span>
            <span class="i-main">
              <span class="item-title">
                <b>{{ row.entry.name }}</b>
                <Lock v-if="row.item?.privacy" :size="13" aria-label="隐私保护" />
                <Star v-if="row.item?.favorite" :size="14" class="star" fill="currentColor" aria-label="已收藏" />
              </span>
              <span v-if="row.item" class="meta">{{ categoryPath(row.item.category, row.item.type) }}<template v-if="row.item.provider"> · {{ row.item.provider }}</template></span>
              <span v-if="location(row.group?.parentId ?? row.item?.groupId)" class="meta"><FolderOpen :size="12" /> {{ location(row.group?.parentId ?? row.item?.groupId) }}</span>
            </span>
            <span v-if="row.item?.tags.length" class="tags"><span v-for="tag in row.item.tags.slice(0, 3)" :key="tag">{{ tag }}</span></span>
            <span class="item-date">{{ formatShortDate(row.entry.updatedAt) }}</span>
          </button>
          <NDropdown v-if="row.group && !count" trigger="click" placement="bottom-end" :options="menu" @select="groupAction($event, row.group!)">
            <button class="icon-btn" :aria-label="`${row.entry.name} 分组操作`" title="分组操作"><Ellipsis /></button>
          </NDropdown>
          <button v-else-if="row.item && !count && !trash" class="icon-btn quick-star" :class="{ starred: row.item.favorite }" :aria-label="row.item.favorite ? '取消收藏' : '收藏'"
            :title="row.item.favorite ? '取消收藏' : '收藏'" @click="emit('batch', 'favorite', { itemIds: [row.item.id], groupIds: [] })"><Star :fill="row.item.favorite ? 'currentColor' : 'none'" /></button>
          <span v-else class="row-gap" />
        </div>
      </template>
      <div v-if="!loading && (nextCursor || currentPage > 1)" class="pagination-bar">
        <button class="act" :disabled="currentPage <= 1" @click="emit('previous')"><ChevronLeft :size="16" />上一页</button>
        <span>第 {{ currentPage }} 页</span>
        <button class="act" :disabled="!nextCursor" @click="emit('next')">下一页<ChevronRight :size="16" /></button>
      </div>
    </div>
    <div class="bar" :class="{ show: count }" :inert="!count" role="toolbar" aria-label="批量操作">
      <span class="count"><span ref="num" class="num">{{ count }}</span>项已选</span>
      <div class="acts">
        <button v-if="!trash && !selection.groupIds.length" class="act" :aria-label="favorite ? '收藏' : '取消收藏'" @click="emit('batch', 'favorite')">
          <Star v-if="favorite" :size="16" /><StarOff v-else :size="16" /><span>{{ favorite ? '收藏' : '取消收藏' }}</span>
        </button>
        <button v-if="!trash" class="act" aria-label="移动" @click="emit('batch', 'move')"><FolderInput :size="16" /><span>移动</span></button>
        <button v-else class="act" aria-label="恢复" @click="emit('batch', 'restore')"><RotateCcw :size="16" /><span>恢复</span></button>
        <button class="act danger" :aria-label="trash ? '永久删除' : '移入回收站'" @click="emit('batch', trash ? 'permanent' : 'trash')"><Trash2 :size="16" /><span>{{ trash ? '永久删除' : '移入回收站' }}</span></button>
        <button class="act ghost" aria-label="取消选择" @click="selection = emptySelection()"><X :size="16" /><span>取消</span></button>
      </div>
    </div>
  </div>
</template>
