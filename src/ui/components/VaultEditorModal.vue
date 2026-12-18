<script setup lang="ts">
import { Link, ShieldCheck, Sparkles, Upload } from "@lucide/vue";
import {
  NButton, NCascader, NCheckbox, NDivider, NFlex, NForm, NFormItem, NFormItemGi, NGrid,
  NIcon, NInput, NModal, NSelect, NText, NUpload,
  type UploadFileInfo,
} from "naive-ui";
import type { ClassificationCascaderOption } from "@shared/classification";
import type { SecretFieldDefinition, SecretTemplate } from "@shared/types";
import type { FormState, SelectOption } from "../types";
import MnemonicField from "./MnemonicField.vue";
import { computed, ref } from "vue";
import {
  getRecoveryCodeStats,
  OTP_RECOVERY_CODE_MAX_COUNT,
  OTP_RECOVERY_CODE_MAX_LENGTH,
  OTP_RECOVERY_CODES_MAX_BYTES,
  parseOtpAuthUri,
} from "@shared/otp";
import { decodeOtpQrImage } from "../qr";

const props = defineProps<{
  show: boolean;
  form: FormState;
  template: SecretTemplate;
  classificationOptions: ClassificationCascaderOption[];
  providerOptions: SelectOption[];
  saving: boolean;
}>();

const emit = defineEmits<{
  "update:show": [value: boolean];
  selectCategory: [category: string];
  save: [];
  generate: [fieldId: string];
  connectionChange: [];
  imported: [message: string];
  error: [value: unknown];
  closed: [];
}>();

const MAX_IMPORTED_FIELD_BYTES = 60 * 1024;
const attempted = ref(false);
const otpUri = ref("");
const otpUriError = ref("");
const otpQrReading = ref(false);
const recoveryCodeStats = computed(() => {
  const raw = props.form.fields.recoveryCodes ?? "";
  const stats = getRecoveryCodeStats(raw);
  const error = stats.error === "OTP_RECOVERY_CODE_TOO_LONG"
    ? `单条备用码不能超过 ${OTP_RECOVERY_CODE_MAX_LENGTH} 个字符`
    : stats.error === "OTP_RECOVERY_CODE_COUNT_INVALID"
      ? `备用码最多保存 ${OTP_RECOVERY_CODE_MAX_COUNT} 条`
      : stats.error === "OTP_RECOVERY_CODES_TOO_LARGE"
        ? "备用码内容不能超过 8KB"
        : "";
  return { ...stats, error };
});
const visibleFields = computed(() => props.template.fields.filter((field) => {
  if (field.hidden) return false;
  return !field.visibleWhen || props.form.fields[field.visibleWhen.fieldId] === field.visibleWhen.value;
}));
const privacyPasswordError = computed(() => {
  if (!props.form.privacyEnabled) return "";
  if (props.form.originalPrivacy) {
    if (!props.form.privacyPassword && !props.form.privacyPasswordConfirm) return "";
    if (!props.form.privacyPassword) return "请输入隐私密码";
    return "";
  }
  return props.form.privacyPassword ? "" : "请输入隐私密码";
});
const privacyConfirmError = computed(() => {
  if (!props.form.privacyEnabled || !props.form.privacyPassword) return "";
  return props.form.privacyPassword === props.form.privacyPasswordConfirm ? "" : "两次输入的隐私密码不一致";
});
const privacyInvalid = computed(() => Boolean(privacyPasswordError.value || privacyConfirmError.value));

/** Selects are advisory: an unlisted value is kept verbatim and an empty one becomes "". */
function setFieldValue(fieldId: string, value: string | number | null): void {
  props.form.fields[fieldId] = value == null ? "" : String(value);
}

/** Mirrors the server-side cap so a long custom value is clamped instead of silently truncated. */
const PROVIDER_MAX_LENGTH = 120;

function setProvider(value: string | number | null): void {
  props.form.provider = value == null ? "" : String(value).slice(0, PROVIDER_MAX_LENGTH);
}

function setCategory(value: string | number | null): void {
  const category = value == null ? "" : String(value).slice(0, 80);
  if (category) emit("selectCategory", category);
}

function fieldError(field: SecretFieldDefinition): string | undefined {
  if (field.id === "recoveryCodes" && recoveryCodeStats.value.error) return recoveryCodeStats.value.error;
  return attempted.value && field.required && !props.form.fields[field.id]?.trim()
    ? `请填写${field.label}`
    : undefined;
}

function fieldFeedback(field: SecretFieldDefinition): string | undefined {
  const error = fieldError(field);
  if (error) return error;
  if (field.id === "recoveryCodes") {
    return `外部服务生成的应急码，CFKey 仅安全保存和复制。每行一个，${recoveryCodeStats.value.count}/${OTP_RECOVERY_CODE_MAX_COUNT} 条，${recoveryCodeStats.value.bytes}/${OTP_RECOVERY_CODES_MAX_BYTES} 字节。`;
  }
  return undefined;
}

function submit() {
  attempted.value = true;
  if (recoveryCodeStats.value.error || privacyInvalid.value) return;
  emit("save");
}

function close(value: boolean) {
  if (!value) {
    attempted.value = false;
    otpUri.value = "";
    otpUriError.value = "";
    otpQrReading.value = false;
  }
  emit("update:show", value);
}

function parseOtpUri() {
  if (!otpUri.value.trim()) return;
  try {
    const parsed = parseOtpAuthUri(otpUri.value);
    for (const [key, value] of Object.entries(parsed)) {
      if (key !== "recoveryCodes") props.form.fields[key] = value;
    }
    if (props.form.type !== "two-factor") emit("selectCategory", "account.two-factor");
    otpUriError.value = "";
    emit("imported", `已解析 ${parsed.mode.toUpperCase()} 地址`);
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    otpUriError.value = ({
      OTP_URI_INVALID: "otpauth 地址格式无效",
      OTP_MODE_INVALID: "只支持 TOTP 或 HOTP 地址",
      OTP_SECRET_INVALID: "地址中的验证密钥无效",
      OTP_ALGORITHM_INVALID: "地址中的算法不受支持",
      OTP_DIGITS_INVALID: "地址中的验证码位数只能是 6 或 8",
      OTP_PERIOD_INVALID: "地址中的周期无效",
      OTP_COUNTER_INVALID: "HOTP 地址缺少有效计数器",
    } as Record<string, string>)[code] ?? "otpauth 地址无法解析";
  }
}

function otpImportError(error: unknown): string {
  const code = error instanceof Error ? error.message : "";
  return ({
    OTP_QR_IMAGE_INVALID: "请选择有效的图片文件",
    OTP_QR_IMAGE_TOO_LARGE: "二维码图片不能超过 10MB",
    OTP_QR_NOT_FOUND: "未识别到二维码",
    OTP_URI_INVALID: "二维码中不是有效的 otpauth 地址",
    OTP_MODE_INVALID: "二维码只支持 TOTP 或 HOTP 地址",
    OTP_SECRET_INVALID: "二维码中的验证密钥无效",
  } as Record<string, string>)[code] ?? "二维码无法解析";
}

async function importOtpQr(file: File): Promise<boolean> {
  otpQrReading.value = true;
  otpUriError.value = "";
  try {
    otpUri.value = await decodeOtpQrImage(file);
    parseOtpUri();
  } catch (error) {
    otpUriError.value = otpImportError(error);
  } finally {
    otpQrReading.value = false;
  }
  return false;
}

function importOtpQrFile(fileInfo: UploadFileInfo): Promise<boolean> {
  return fileInfo.file ? importOtpQr(fileInfo.file) : Promise.resolve(false);
}

function handleOtpPaste(event: ClipboardEvent): void {
  const item = Array.from(event.clipboardData?.items ?? []).find((entry) => entry.type.startsWith("image/"));
  const file = item?.getAsFile();
  if (!file) return;
  event.preventDefault();
  void importOtpQr(file);
}

async function importField(field: SecretFieldDefinition, fileInfo: UploadFileInfo): Promise<boolean> {
  const file = fileInfo.file;
  if (!file) return false;
  if (file.size > MAX_IMPORTED_FIELD_BYTES) {
    emit("error", new Error("文件不能超过 60KB"));
    return false;
  }
  try {
    const content = await file.text();
    if (!content) throw new Error("文件内容为空");
    props.form.fields[field.id] = content;
    emit("imported", `已载入 ${file.name}`);
  } catch (value) {
    emit("error", value);
  }
  return false;
}
</script>

<template>
  <NModal
    :show="show"
    preset="card"
    :title="form.id ? '编辑密钥' : '新建密钥'"
    class="form-modal"
    :mask-closable="false" :close-on-esc="!saving" :closable="!saving"
    @update:show="close"
    @after-leave="attempted = false; emit('closed')"
  >
    <NForm class="editor-form" :model="form" label-placement="top" @submit.prevent="submit">
      <NGrid cols="1 620:2" responsive="self" :x-gap="16">
        <NFormItemGi label="名称" required :validation-status="attempted && !form.name.trim() ? 'error' : undefined" :feedback="attempted && !form.name.trim() ? '请输入名称' : undefined">
          <NInput v-model:value="form.name" maxlength="160" />
        </NFormItemGi>
        <NFormItemGi label="分类" required>
          <NCascader
            :value="form.category || null"
            :options="classificationOptions"
            check-strategy="child"
            filterable
            placeholder="选择大类 / 小类"
            @update:value="setCategory"
          />
        </NFormItemGi>
        <NFormItemGi label="服务商">
          <NSelect
            :value="form.provider || null"
            :options="providerOptions"
            filterable
            tag
            clearable
            placeholder="选择或直接输入"
            @update:value="setProvider"
          />
        </NFormItemGi>
        <NFormItemGi label="标签"><NInput v-model:value="form.tags" placeholder="使用逗号分隔" /></NFormItemGi>
      </NGrid>

      <NDivider title-placement="left">
        <NFlex align="baseline" :size="8">
          <NText strong>{{ template.name }}</NText>
        </NFlex>
      </NDivider>

      <NFormItem v-if="form.type === 'two-factor'" label="导入 otpauth 地址" :feedback="otpUriError || '可粘贴 otpauth:// 地址，或粘贴、上传二维码图片。'" :validation-status="otpUriError ? 'error' : undefined">
        <NFlex vertical :size="8" class="otp-import-field">
          <NInput v-model:value="otpUri" type="textarea" :autosize="{ minRows: 2, maxRows: 4 }" placeholder="otpauth://totp/... 或 otpauth://hotp/..." @blur="parseOtpUri" @paste="handleOtpPaste" />
          <NFlex :wrap="true" :size="8">
            <NButton size="small" secondary :disabled="!otpUri.trim() || otpQrReading" @click="parseOtpUri">
              <template #icon><NIcon><Link /></NIcon></template>解析地址
            </NButton>
            <NUpload :show-file-list="false" :default-upload="false" accept="image/*" :max="1" @before-upload="({ file }) => importOtpQrFile(file)">
              <NButton size="small" secondary :loading="otpQrReading" :disabled="otpQrReading">
                <template #icon><NIcon><Upload /></NIcon></template>上传二维码
              </NButton>
            </NUpload>
          </NFlex>
        </NFlex>
      </NFormItem>

      <div class="field-stack">
        <NFormItem
          v-for="field in visibleFields"
          :key="field.id"
          :class="{ wide: field.kind === 'textarea' || field.kind === 'mnemonic' }"
          :label="field.label"
          :required="field.required"
          :validation-status="fieldError(field) ? 'error' : undefined"
          :feedback="fieldFeedback(field)"
        >
          <NFlex class="field-editor" vertical :size="8">
            <MnemonicField
              v-if="field.kind === 'mnemonic'"
              v-model="form.fields[field.id]"
              @error="emit('error', $event)"
            />
            <NSelect
              v-else-if="field.options?.length"
              :value="form.fields[field.id] || null"
              :options="field.options"
              :placeholder="field.placeholder ?? '选择或直接输入'"
              filterable
              tag
              clearable
              @update:value="setFieldValue(field.id, $event)"
            />
            <NInput
              v-else
              v-model:value="form.fields[field.id]"
              :type="field.kind === 'textarea' ? 'textarea' : field.kind === 'password' ? 'password' : 'text'"
              :show-password-on="field.kind === 'password' ? 'click' : undefined"
              :input-props="field.kind === 'url' ? { type: 'url', inputmode: 'url' } : field.kind === 'number' ? { type: 'number', inputmode: 'decimal' } : undefined"
              :placeholder="field.placeholder"
              :maxlength="field.id === 'recoveryCodes' ? OTP_RECOVERY_CODES_MAX_BYTES : undefined"
              :autosize="field.kind === 'textarea' ? { minRows: 4, maxRows: 12 } : false"
              @change="form.type === 'database' && field.id === 'connectionString' ? emit('connectionChange') : undefined"
            />
            <NFlex v-if="field.uploadAccept || field.generate" justify="flex-end" :size="8">
              <NUpload
                v-if="field.uploadAccept"
                :show-file-list="false"
                :default-upload="false"
                :accept="field.uploadAccept"
                :max="1"
                @before-upload="({ file }) => importField(field, file)"
              >
                <NButton size="small" dashed>
                  <template #icon><NIcon><Upload /></NIcon></template>上传已有
                </NButton>
              </NUpload>
              <NButton v-if="field.generate" size="small" dashed @click="emit('generate', field.id)">
                <template #icon><NIcon><Sparkles /></NIcon></template>生成新的
              </NButton>
            </NFlex>
          </NFlex>
        </NFormItem>
      </div>
      <NFormItem label="备注">
        <NInput v-model:value="form.notes" type="textarea" :autosize="{ minRows: 2, maxRows: 8 }" />
      </NFormItem>

      <NFlex class="privacy-section" vertical :size="8">
        <NCheckbox v-model:checked="form.privacyEnabled">隐私保护</NCheckbox>
        <NFlex v-if="form.privacyEnabled" class="privacy-form" vertical :size="4">
          <NFormItem
            :label="form.originalPrivacy ? '新隐私密码' : '隐私密码'"
            :required="!form.originalPrivacy"
            :validation-status="attempted && privacyPasswordError ? 'error' : undefined"
            :feedback="attempted && privacyPasswordError ? privacyPasswordError : undefined"
          >
            <NInput
              v-model:value="form.privacyPassword"
              type="password"
              show-password-on="click"
              :placeholder="form.originalPrivacy ? '留空则保持不变' : undefined"
              :input-props="{ autocomplete: 'new-password', spellcheck: false }"
            />
          </NFormItem>
          <NFormItem
            label="确认隐私密码"
            :required="!form.originalPrivacy"
            :validation-status="attempted && privacyConfirmError ? 'error' : undefined"
            :feedback="attempted && privacyConfirmError ? privacyConfirmError : undefined"
          >
            <NInput
              v-model:value="form.privacyPasswordConfirm"
              type="password"
              show-password-on="click"
              :input-props="{ autocomplete: 'new-password', spellcheck: false }"
            />
          </NFormItem>
        </NFlex>
      </NFlex>

      <NFlex class="form-footer" align="center" justify="space-between" :wrap="false">
        <NCheckbox v-model:checked="form.favorite">收藏</NCheckbox>
        <NButton type="primary" attr-type="submit" :loading="saving" :disabled="saving">
          <template #icon><NIcon><ShieldCheck /></NIcon></template>保存
        </NButton>
      </NFlex>
    </NForm>
  </NModal>
</template>
