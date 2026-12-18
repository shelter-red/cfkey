<script setup lang="ts">
import { ref, watch } from "vue";
import { NButton, NForm, NFormItem, NInput, NModal } from "naive-ui";
import type { VaultGroup } from "@shared/groups";

const props = defineProps<{ challenge?: { group: VaultGroup; error: string } }>();
const emit = defineEmits<{ answer: [password?: string] }>();
const password = ref("");
watch(() => props.challenge, () => { password.value = ""; });
</script>

<template>
  <NModal :show="!!challenge" preset="card" class="compact-dialog" :mask-closable="false"
    :title="`解锁「${challenge?.group.name ?? ''}」`" @update:show="emit('answer')">
    <NForm label-placement="top" @submit.prevent="password && emit('answer', password)">
      <NFormItem label="分组密码" :feedback="challenge?.error || undefined" :validation-status="challenge?.error ? 'error' : undefined">
        <NInput v-model:value="password" autofocus type="password" show-password-on="click"
          :input-props="{ 'aria-label': '分组密码', autocomplete: 'off' }" />
      </NFormItem>
      <div class="dialog-actions">
        <NButton @click="emit('answer')">取消</NButton>
        <NButton attr-type="submit" type="primary" :disabled="!password">解锁</NButton>
      </div>
    </NForm>
  </NModal>
</template>
