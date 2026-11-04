<script setup lang="ts">
import { Check, Copy, RefreshCw } from "@lucide/vue";
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { NAlert, NButton, NCode, NFlex, NIcon, NList, NListItem, NProgress, NText } from "naive-ui";
import { generateOtpCode, normalizeOtpFields, totpMovingFactor, totpRemainingSeconds } from "@shared/otp";

const props = defineProps<{
  fields: Record<string, string>;
  hotpCode: string;
  hotpBusy: boolean;
  readOnly: boolean;
}>();

const emit = defineEmits<{
  generate: [];
  error: [value: unknown];
}>();

const code = ref("");
const remaining = ref(0);
const copied = ref("");
let timer: number | undefined;

const config = computed(() => {
  try { return normalizeOtpFields(props.fields); } catch { return null; }
});
const recoveryCodes = computed(() => (props.fields.recoveryCodes ?? "").split(/\r?\n/).map((value) => value.trim()).filter(Boolean));
const displayCode = computed(() => config.value?.mode === "hotp" ? props.hotpCode : code.value);
const progress = computed(() => config.value?.mode === "totp" && config.value.period > 0
  ? Math.round((remaining.value / config.value.period) * 100) : 0);

async function refreshTotp() {
  if (!config.value || config.value.mode !== "totp") return;
  try {
    const factor = totpMovingFactor(config.value);
    code.value = await generateOtpCode(config.value, factor);
    remaining.value = totpRemainingSeconds(config.value);
  } catch (error) {
    emit("error", error);
  }
}

function tick() {
  if (!config.value || config.value.mode !== "totp") return;
  const next = totpRemainingSeconds(config.value);
  if (next >= remaining.value) void refreshTotp();
  else remaining.value = next;
}

async function copyText(key: string, value: string) {
  if (!value) return;
  try {
    await navigator.clipboard.writeText(value);
    copied.value = key;
    window.setTimeout(() => { if (copied.value === key) copied.value = ""; }, 1600);
  } catch (error) { emit("error", error); }
}

watch(() => [props.fields.mode, props.fields.secret, props.fields.algorithm, props.fields.digits, props.fields.period, props.fields.counter, props.hotpCode], () => {
  if (config.value?.mode === "totp") void refreshTotp();
});

onMounted(() => {
  void refreshTotp();
  timer = window.setInterval(tick, 1000);
});
onUnmounted(() => { if (timer) window.clearInterval(timer); });
</script>

<template>
  <NFlex vertical :size="14" class="otp-viewer">
    <NAlert v-if="!config" type="error" title="两步验证配置无效">请检查验证密钥、算法、位数和计数器。</NAlert>
    <template v-else>
      <NFlex class="otp-code-panel" vertical :size="8">
        <NFlex align="center" justify="space-between" :wrap="false">
          <NText depth="3">{{ config.mode === "totp" ? "当前验证码" : "HOTP 验证码" }}</NText>
          <NButton
            v-if="config.mode === 'hotp' && !readOnly"
            size="small"
            secondary
            :loading="hotpBusy"
            @click="emit('generate')"
          >
            <template #icon><NIcon><RefreshCw /></NIcon></template>生成下一码
          </NButton>
          <NText v-else depth="3">{{ remaining }} 秒后刷新</NText>
        </NFlex>
        <NFlex align="center" :wrap="false" :size="10">
          <NCode :code="displayCode || '------'" class="otp-code" word-wrap internal-no-highlight />
          <NButton quaternary circle :disabled="!displayCode" title="复制验证码" @click="copyText('otp-code', displayCode)">
            <template #icon><NIcon><Check v-if="copied === 'otp-code'" /><Copy v-else /></NIcon></template>
          </NButton>
        </NFlex>
        <NProgress v-if="config.mode === 'totp'" type="line" :percentage="progress" :show-indicator="false" />
        <NText v-if="config.mode === 'hotp'" depth="3">当前计数器：{{ config.counter }}</NText>
      </NFlex>

      <NList bordered class="otp-meta-list">
        <NListItem v-for="item in [
          ['发行方', config.issuer], ['账号', config.account], ['验证密钥', config.secret],
          ['算法', config.algorithm], ['验证码位数', String(config.digits)],
          ...(config.mode === 'totp' ? [['周期（秒）', String(config.period)]] : [['计数器', String(config.counter)]]),
        ].filter((entry) => entry[1])" :key="item[0]">
          <NFlex align="center" justify="space-between" :wrap="false">
            <NFlex vertical :size="2" class="otp-meta-value">
              <NText depth="3">{{ item[0] }}</NText>
              <NCode :code="item[1]" word-wrap internal-no-highlight />
            </NFlex>
            <NButton quaternary circle :title="`复制${item[0]}`" @click="copyText(item[0], item[1])">
              <template #icon><NIcon><Check v-if="copied === item[0]" /><Copy v-else /></NIcon></template>
            </NButton>
          </NFlex>
        </NListItem>
      </NList>

      <NFlex v-if="recoveryCodes.length" vertical :size="8" class="recovery-code-list">
        <NFlex align="center" justify="space-between">
          <NText strong>备用码</NText>
          <NButton size="small" secondary @click="copyText('recovery-all', recoveryCodes.join('\n'))">
            <template #icon><NIcon><Check v-if="copied === 'recovery-all'" /><Copy v-else /></NIcon></template>复制全部
          </NButton>
        </NFlex>
        <NList bordered>
          <NListItem v-for="(value, index) in recoveryCodes" :key="`${index}-${value}`">
            <NFlex align="center" justify="space-between" :wrap="false">
              <NText class="recovery-code-value"><span class="recovery-code-index">{{ index + 1 }}</span>{{ value }}</NText>
              <NButton quaternary circle :title="`复制第 ${index + 1} 个备用码`" @click="copyText(`recovery-${index}`, value)">
                <template #icon><NIcon><Check v-if="copied === `recovery-${index}`" /><Copy v-else /></NIcon></template>
              </NButton>
            </NFlex>
          </NListItem>
        </NList>
      </NFlex>
    </template>
  </NFlex>
</template>
