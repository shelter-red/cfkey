<script setup lang="ts">
import { ref, watch } from "vue";
import { ArrowLeft, Check, Copy, Lock, Pencil, RotateCcw, Star, Trash2 } from "@lucide/vue";
import {
  NAlert, NButton, NCard, NCode, NEmpty, NFlex, NForm, NFormItem, NGi, NGrid, NH3,
  NIcon, NInput, NLayoutContent, NList, NListItem, NP, NPageHeader, NSpin,
  NTag, NText,
} from "naive-ui";
import { categoryPath } from "@shared/classification";
import { TEMPLATE_BY_ID } from "@shared/templates";
import type { SecretFieldDefinition, VaultItem, VaultSecretData } from "@shared/types";
import { formatShortDate } from "../format";
import MnemonicViewer from "./MnemonicViewer.vue";
import OtpViewer from "./OtpViewer.vue";

const props = defineProps<{
  selected: VaultItem | null;
  trash: boolean;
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
  favorite: [item: VaultItem];
  edit: [item: VaultItem];
  restore: [item: VaultItem];
  remove: [item: VaultItem];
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
  <NLayoutContent class="detail-pane">
    <NEmpty v-if="!selected" description="选择一条密钥查看详情" class="detail-empty" />
    <template v-else>
      <NButton class="mobile-back" quaternary @click="emit('close')">
        <template #icon><NIcon><ArrowLeft /></NIcon></template>返回列表
      </NButton>
      <NPageHeader :title="selected.name" :subtitle="TEMPLATE_BY_ID.get(selected.type)?.description" class="detail-header">
        <template #extra>
          <NFlex :wrap="false" :size="4">
            <NButton quaternary circle :title="selected.favorite ? '取消收藏' : '收藏'" @click="emit('favorite', selected)">
              <template #icon><NIcon :color="selected.favorite ? '#b68221' : undefined"><Star /></NIcon></template>
            </NButton>
            <NButton v-if="!trash" quaternary circle title="编辑" :disabled="secretLoading || Boolean(selected.privacy && !secretData)" @click="emit('edit', selected)">
              <template #icon><NIcon><Pencil /></NIcon></template>
            </NButton>
            <NButton v-if="trash" quaternary circle title="恢复" @click="emit('restore', selected)">
              <template #icon><NIcon><RotateCcw /></NIcon></template>
            </NButton>
            <NButton quaternary circle type="error" :title="trash ? '永久删除' : '移入回收站'" @click="emit('remove', selected)">
              <template #icon><NIcon><Trash2 /></NIcon></template>
            </NButton>
          </NFlex>
        </template>
      </NPageHeader>

      <NGrid cols="1 820:3" responsive="self" class="metadata-grid">
        <NGi>
          <NFlex class="metadata-cell" vertical :size="4">
            <NText depth="3" class="metadata-label">服务商</NText>
            <NText strong class="metadata-value">{{ selected.provider || "未填写" }}</NText>
          </NFlex>
        </NGi>
        <NGi>
          <NFlex class="metadata-cell" vertical :size="4">
            <NText depth="3" class="metadata-label">分类</NText>
            <NText strong class="metadata-value">{{ categoryPath(selected.category, selected.type) }}</NText>
          </NFlex>
        </NGi>
        <NGi>
          <NFlex class="metadata-cell" vertical :size="4">
            <NText depth="3" class="metadata-label">更新时间</NText>
            <NText strong class="metadata-value">{{ formatShortDate(selected.updatedAt) }}</NText>
          </NFlex>
        </NGi>
      </NGrid>

      <NFlex class="secret-section" vertical :size="14">
        <NH3>密钥内容</NH3>
        <NEmpty v-if="trash" description="恢复后可查看密钥内容" class="secret-state" />
        <NFlex v-else-if="secretLoading" class="secret-state" vertical align="center" justify="center">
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
          :hotp-busy="otpBusy"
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
    </template>
  </NLayoutContent>
</template>
