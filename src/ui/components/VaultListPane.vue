<script setup lang="ts">
import { computed } from "vue";
import { ChevronLeft, ChevronRight, Lock, RotateCcw, Star, StarOff, Trash2 } from "@lucide/vue";
import {
  NButton, NCheckbox, NEmpty, NFlex, NIcon, NLayoutSider, NList, NListItem,
  NScrollbar, NSelect, NSpin, NTab, NTabs, NTag, NText, NThing,
} from "naive-ui";
import { categoryPath } from "@shared/classification";
import type { VaultItem } from "@shared/types";
import { formatShortDate } from "../format";
import type { SelectOption, ViewMode } from "../types";

const props = defineProps<{
  items: VaultItem[];
  selectedId: string;
  loading: boolean;
  query: string;
  activeFilters: number;
  categoryFilter: string;
  categoryOptions: SelectOption[];
  viewMode: ViewMode;
  currentPage: number;
  nextCursor: string | null;
  selectedIds: string[];
  batching: boolean;
}>();

const emit = defineEmits<{
  "update:categoryFilter": [value: string];
  "update:viewMode": [value: ViewMode];
  select: [item: VaultItem];
  toggleSelection: [id: string];
  togglePageSelection: [];
  batch: [action: "trash" | "restore" | "permanent" | "favorite"];
  create: [];
  previous: [];
  next: [];
}>();

const pageSelection = computed(() => props.items.filter((item) => props.selectedIds.includes(item.id)));
const allSelected = computed(() => props.items.length > 0 && pageSelection.value.length === props.items.length);
const someSelected = computed(() => pageSelection.value.length > 0 && !allSelected.value);
const favoriteTarget = computed(() => !pageSelection.value.length || !pageSelection.value.every((item) => item.favorite));
</script>

<template>
  <NLayoutSider class="vault-pane" :width="390" bordered>
    <NScrollbar class="vault-scroll">
      <NFlex class="pane-toolbar" align="center" justify="space-between" :wrap="false">
        <NFlex align="baseline" :size="8" :wrap="false">
          <NText strong>{{ viewMode === "trash" ? "回收站" : viewMode === "favorites" ? "收藏" : "全部密钥" }}</NText>
          <NText depth="3">本页 {{ items.length }} 条</NText>
        </NFlex>
        <NSelect
          class="category-select"
          size="small"
          :value="categoryFilter"
          :options="categoryOptions"
          @update:value="emit('update:categoryFilter', $event)"
        />
      </NFlex>

      <NTabs
        :value="viewMode"
        type="segment"
        size="small"
        class="view-tabs"
        :animated="false"
        @update:value="emit('update:viewMode', $event as ViewMode)"
      >
        <NTab name="all">全部</NTab>
        <NTab name="favorites">收藏</NTab>
        <NTab name="trash">回收站</NTab>
      </NTabs>

      <NFlex v-if="items.length && pageSelection.length" class="batch-toolbar" align="center" :wrap="true" :size="8">
        <NText depth="2">已选 {{ pageSelection.length }} 条</NText>
        <NButton v-if="viewMode !== 'trash'" size="small" secondary :disabled="batching" @click="emit('batch', 'trash')">
          <template #icon><NIcon><Trash2 /></NIcon></template>移入回收站
        </NButton>
        <NButton v-if="viewMode !== 'trash'" size="small" secondary :disabled="batching" @click="emit('batch', 'favorite')">
          <template #icon><NIcon><StarOff v-if="!favoriteTarget" /><Star v-else /></NIcon></template>{{ favoriteTarget ? '收藏' : '取消收藏' }}
        </NButton>
        <NButton v-if="viewMode === 'trash'" size="small" secondary :disabled="batching" @click="emit('batch', 'restore')">
          <template #icon><NIcon><RotateCcw /></NIcon></template>恢复
        </NButton>
        <NButton v-if="viewMode === 'trash'" size="small" type="error" secondary :disabled="batching" @click="emit('batch', 'permanent')">
          <template #icon><NIcon><Trash2 /></NIcon></template>永久删除
        </NButton>
      </NFlex>

      <NFlex v-if="items.length" class="selection-toolbar" align="center" justify="space-between" :wrap="false">
        <NCheckbox
          :checked="allSelected"
          :indeterminate="someSelected"
          :disabled="batching"
          @update:checked="emit('togglePageSelection')"
          @click.stop
        >本页全选</NCheckbox>
        <NText depth="3">共 {{ items.length }} 条</NText>
      </NFlex>

      <NFlex v-if="loading" class="pane-state" vertical align="center" justify="center">
        <NSpin />
        <NText depth="3">正在读取</NText>
      </NFlex>
      <NEmpty
        v-else-if="!items.length"
        :description="query || activeFilters ? '没有符合条件的密钥' : '尚未保存密钥'"
        class="pane-state"
      >
        <template v-if="viewMode !== 'trash' && !query && !activeFilters" #extra>
          <NButton @click="emit('create')">新建密钥</NButton>
        </template>
      </NEmpty>
      <NList v-else hoverable clickable class="item-list">
        <NListItem
          v-for="item in items"
          :key="item.id"
          class="item-row"
          :class="{ selected: selectedId === item.id }"
          role="button"
          tabindex="0"
          @click="emit('select', item)"
          @keydown.enter.prevent="emit('select', item)"
          @keydown.space.prevent="emit('select', item)"
        >
          <template #prefix>
            <NCheckbox
              :checked="selectedIds.includes(item.id)"
              :disabled="batching"
              :aria-label="`选择${item.name}`"
              @update:checked="emit('toggleSelection', item.id)"
              @click.stop
            />
          </template>
          <NThing>
            <template #header>
              <NFlex class="item-title" align="center" :size="7" :wrap="false">
                <NText>{{ item.name }}</NText>
                <NIcon v-if="item.privacy" title="隐私保护" aria-label="隐私保护"><Lock /></NIcon>
                <NIcon v-if="item.favorite" color="#b68221"><Star /></NIcon>
              </NFlex>
            </template>
            <template #header-extra>
              <NText depth="3" class="item-date">{{ formatShortDate(item.updatedAt) }}</NText>
            </template>
            <template #description>
              {{ categoryPath(item.category, item.type) }}<template v-if="item.provider"> · {{ item.provider }}</template>
            </template>
            <template v-if="item.tags.length" #footer>
              <NFlex :size="4"><NTag v-for="tag in item.tags.slice(0, 3)" :key="tag" size="tiny" :bordered="false">{{ tag }}</NTag></NFlex>
            </template>
          </NThing>
        </NListItem>
      </NList>

      <NFlex v-if="items.length || currentPage > 1" class="pagination-bar" align="center" justify="space-between" :wrap="false">
        <NButton quaternary :disabled="currentPage <= 1 || loading" @click="emit('previous')">
          <template #icon><NIcon><ChevronLeft /></NIcon></template><NText class="pagination-label">上一页</NText>
        </NButton>
        <NText depth="3">第 {{ currentPage }} 页</NText>
        <NButton quaternary :disabled="!nextCursor || loading" @click="emit('next')">
          <NText class="pagination-label">下一页</NText><template #icon><NIcon><ChevronRight /></NIcon></template>
        </NButton>
      </NFlex>
    </NScrollbar>
  </NLayoutSider>
</template>
