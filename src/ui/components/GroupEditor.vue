<script setup lang="ts">
import { computed, ref } from "vue";
import { NButton, NCheckbox, NForm, NFormItem, NInput, NModal } from "naive-ui";
import type { VaultGroup } from "@shared/groups";

const props = defineProps<{ group: VaultGroup | null; parent: string; busy: boolean; error: string }>();
const emit = defineEmits<{
  close: [];
  save: [name: string, current: string, password: string | null];
}>();
const name = ref(props.group?.name ?? "");
const enabled = ref(!!props.group?.privacy);
const current = ref("");
const password = ref("");
const confirm = ref("");
const change = computed(() => !!props.group?.privacy && (!enabled.value || !!password.value));
const mismatch = computed(() => enabled.value && confirm.value && password.value !== confirm.value);
const valid = computed(() => Boolean(name.value.trim()) && (!change.value || current.value)
  && (!enabled.value || ((props.group?.privacy || password.value) && confirm.value === password.value)));
function save() {
  if (valid.value && !props.busy) emit("save", name.value.trim(), change.value ? current.value : "", enabled.value ? password.value : null);
}
</script>

<template>
  <NModal show preset="card" class="compact-dialog" :title="group ? '编辑分组' : '新建分组'"
    :mask-closable="false" :closable="!busy" :close-on-esc="!busy" @update:show="emit('close')">
    <NForm label-placement="top" @submit.prevent="save">
      <div v-if="!group" class="parent-label">上级分组：{{ parent }}</div>
      <NFormItem label="分组名称" required>
        <NInput v-model:value="name" maxlength="160" autofocus :input-props="{ 'aria-label': '分组名称' }" />
      </NFormItem>
      <NCheckbox v-model:checked="enabled">分组密码保护</NCheckbox>
      <div v-if="enabled" class="group-password-fields">
        <NFormItem :label="group?.privacy ? '新分组密码' : '分组密码'" :required="!group?.privacy">
          <NInput v-model:value="password" type="password" show-password-on="click" autocomplete="new-password"
            :placeholder="group?.privacy ? '留空则保持不变' : undefined" />
        </NFormItem>
        <NFormItem label="确认分组密码" :required="!group?.privacy || !!password" :validation-status="mismatch ? 'error' : undefined"
          :feedback="mismatch ? '两次输入的密码不一致' : undefined">
          <NInput v-model:value="confirm" type="password" show-password-on="click" autocomplete="new-password" />
        </NFormItem>
      </div>
      <NFormItem v-if="change" label="当前分组密码" required class="group-password-fields">
        <NInput v-model:value="current" type="password" autocomplete="off" show-password-on="click" />
      </NFormItem>
      <p v-if="group?.privacy && !enabled" class="risk">取消保护后，进入该分组将不再需要密码。</p>
      <p v-if="error" role="alert" class="risk">{{ error }}</p>
      <div class="dialog-actions">
        <NButton :disabled="busy" @click="emit('close')">取消</NButton>
        <NButton type="primary" attr-type="submit" :loading="busy" :disabled="!valid || busy">{{ group ? '保存' : '创建' }}</NButton>
      </div>
    </NForm>
  </NModal>
</template>
