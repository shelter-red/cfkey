<script setup lang="ts">
import { ref, watch } from "vue";
import { ArrowLeft, Check, Copy, FolderInput, Lock, Pencil, RotateCcw, Star, Trash2, X } from "@lucide/vue";
import {
  NAlert, NButton, NCard, NCode, NEmpty, NFlex, NForm, NFormItem,
  NIcon, NInput, NList, NListItem, NP, NSpin,
  NTag, NText,
} from "naive-ui";
import { categoryPath } from "@shared/classification";
import { TEMPLATE_BY_ID } from "@shared/templates";
import type { SecretFieldDefinition, VaultItem, VaultSecretData } from "@shared/types";
import type { BatchAction } from "../vault";
import { formatShortDate } from "../format";
import MnemonicViewer from "./MnemonicViewer.vue";
import OtpViewer from "./OtpViewer.vue";

const props = defineProps<{
  selected: VaultItem | null;
  trash: boolean;
  busy: boolean;
  secretData: VaultSecretData | null;
  secretLoading: boolean;
  secretError: string;
  privacyError: string;
  privacyBusy: boolean;
  copiedField: string;
  otpCode: string;
  otpBusy: boolean;
}>();

const emit = defineEmits<{
  close: [];
  action: [action: BatchAction, item: VaultItem];
  edit: [item: VaultItem];
  retry: [item: VaultItem];
  unlock: [password: string];
  copy: [fieldId: string];
  error: [value: unknown];
  generateOtp: [item: VaultItem];
}>();

function visibleFields(item: VaultItem): SecretFieldDefinition[] {
  const template = TEMPLATE_BY_ID.get(item.type);
  return template?.fields.filter((field) => !field.hidden
    && (!field.visibleWhen || props.secretData?.fields[field.visibleWhen.fieldId] === field.visibleWhen.value)
    && Boolean(props.secretData?.fields[field.id])) ?? [];
}

const privacyPassword = ref("");
watch(() => props.selected?.id, () => { privacyPassword.value = ""; });
watch(() => props.secretData, (value) => { if (value) privacyPassword.value = ""; });

function submitPrivacy() {
  if (!privacyPassword.value || props.privacyBusy) return;
  emit("unlock", privacyPassword.value);
}
</script>

<template>
  <section v-if="selected" class="detail-pane">
      <div class="detail-actions">
        <button class="icon-btn mobile-back" aria-label="返回列表" @click="emit('close')"><ArrowLeft /></button>
        <button v-if="!trash" class="icon-btn" :disabled="busy" :class="{ star: selected.favorite }" :title="selected.favorite ? '取消收藏' : '收藏'"
          :aria-label="selected.favorite ? '取消收藏' : '收藏'" @click="emit('action', 'favorite', selected)"><Star :fill="selected.favorite ? 'currentColor' : 'none'" /></button>
        <button v-if="!trash" class="icon-btn" title="移动" aria-label="移动" :disabled="busy" @click="emit('action', 'move', selected)"><FolderInput /></button>
        <button v-if="!trash" class="icon-btn" title="编辑" aria-label="编辑" :disabled="busy || !secretData" @click="emit('edit', selected)"><Pencil /></button>
        <button v-if="trash" class="icon-btn" title="恢复" aria-label="恢复" :disabled="busy" @click="emit('action', 'restore', selected)"><RotateCcw /></button>
        <button class="icon-btn danger" :title="trash ? '永久删除' : '移入回收站'" :aria-label="trash ? '永久删除' : '移入回收站'" :disabled="busy"
          @click="emit('action', trash ? 'permanent' : 'trash', selected)"><Trash2 /></button>
        <button class="icon-btn close-detail" title="关闭" aria-label="关闭" @click="emit('close')"><X /></button>
      </div>
      <div class="detail-header">
        <h2>{{ selected.name }}</h2>
        <div class="detail-meta">{{ categoryPath(selected.category, selected.type) }}<template v-if="selected.provider"> · {{ selected.provider }}</template></div>
        <div class="detail-date">更新于 {{ formatShortDate(selected.updatedAt) }}</div>
      </div>
      <NFlex class="secret-section" vertical :size="14">
        <NFlex v-if="secretLoading" class="secret-state" vertical align="center" justify="center">
          <NSpin />
          <NText depth="3">正在解密</NText>
        </NFlex>
        <NAlert v-else-if="secretError" type="error" title="密钥内容读取失败">
          <NFlex align="center" justify="space-between">
            <NText>{{ secretError }}</NText>
            <NButton size="small" @click="emit('retry', selected)">重新加载</NButton>
          </NFlex>
        </NAlert>
        <NFlex v-else-if="secretData === null && selected.privacy" class="privacy-lock" vertical :size="12">
          <NForm label-placement="top" @submit.prevent="submitPrivacy">
            <NFormItem
              label="隐私密码"
              :validation-status="privacyError ? 'error' : undefined"
              :feedback="privacyError || undefined"
            >
              <NInput
                v-model:value="privacyPassword"
                type="password"
                show-password-on="click"
                autofocus
                :input-props="{ autocomplete: 'off', spellcheck: false, 'aria-label': '隐私密码' }"
              />
            </NFormItem>
            <NButton type="primary" attr-type="submit" :loading="privacyBusy" :disabled="!privacyPassword || privacyBusy">
              <template #icon><NIcon><Lock /></NIcon></template>解锁
            </NButton>
          </NForm>
        </NFlex>
        <OtpViewer
          v-else-if="secretData && selected.type === 'two-factor'"
          :fields="secretData.fields"
          :hotp-code="otpCode"
          :hotp-busy="otpBusy || busy"
          :read-only="trash"
          @generate="emit('generateOtp', selected)"
          @error="emit('error', $event)"
        />
        <NList v-else-if="secretData && visibleFields(selected).length" bordered class="secret-list">
          <NListItem v-for="field in visibleFields(selected)" :key="field.id">
            <NFlex v-if="field.kind === 'mnemonic'" class="secret-row secret-row--mnemonic" vertical :size="6">
              <NText depth="3" class="secret-label">{{ field.label }}</NText>
              <MnemonicViewer
                :value="secretData.fields[field.id]"
                @copy="emit('copy', field.id)"
                @error="emit('error', $event)"
              />
            </NFlex>
            <NFlex v-else class="secret-row" align="flex-start" justify="space-between" :wrap="false">
              <NFlex class="secret-content" vertical :size="4">
                <NText depth="3" class="secret-label">{{ field.label }}</NText>
                <NCode :code="secretData.fields[field.id]" word-wrap internal-no-highlight />
              </NFlex>
              <NButton v-if="field.copyable" quaternary circle :title="`复制${field.label}`" @click="emit('copy', field.id)">
                <template #icon><NIcon><Check v-if="copiedField === field.id" /><Copy v-else /></NIcon></template>
              </NButton>
            </NFlex>
          </NListItem>
        </NList>
        <NEmpty v-else-if="secretData && !secretData.notes" description="未填写密钥内容" class="secret-state" />
        <NCard v-if="secretData?.notes" size="small" title="备注" class="notes-block" :bordered="false">
          <NP>{{ secretData.notes }}</NP>
        </NCard>
        <NFlex v-if="selected.tags.length" class="detail-tags" :size="4">
          <NTag v-for="tag in selected.tags" :key="tag" size="small" :bordered="false">{{ tag }}</NTag>
        </NFlex>
      </NFlex>
  </section>
</template>
