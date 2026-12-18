<script setup lang="ts">
import { computed, h, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import { ChevronRight, DatabaseBackup, FolderPlus, LogOut, Plus, RefreshCw, Search, ShieldCheck } from "@lucide/vue";
import {
  NButton, NCard, NConfigProvider, NFlex, NForm, NFormItem, NGlobalStyle, NH1, NIcon,
  NInput, NList, NListItem, NResult, NSpin, NTag, NText, NThing,
  createDiscreteApi, zhCN, type GlobalThemeOverrides,
} from "naive-ui";
import type { GroupKeys, VaultGroup } from "@shared/groups";
import { cancelled, emptySelection, lineage, useVault, type BatchAction, type GroupId, type Selection } from "./vault";
import GroupTree from "./components/GroupTree.vue";
import GroupPassword from "./components/GroupPassword.vue";
import GroupEditor from "./components/GroupEditor.vue";
import MoveDialog from "./components/MoveDialog.vue";
import { bytesToBase64Url } from "@shared/base64-url";
import { REQUIRED_SECRET_NAMES } from "@shared/config";
import { PRIVACY_KDF_ITERATIONS, createPrivacySalt, derivePrivacyKey } from "@shared/privacy";
import { TEMPLATE_BY_ID } from "@shared/templates";
import type { ItemInput, PrivacyUpdate, VaultItem, VaultSecretData } from "@shared/types";
import {
  CLASSIFICATION_FILTER_OPTIONS, CLASSIFICATION_LEAF_BY_ID, createClassificationOptions,
  databaseCategoryForEngine, databaseEngineForCategory, providerOptionsForCategory,
  fieldDefaultsForCategory, resolveStoredCategory,
} from "@shared/classification";
import { planTemplateTransition } from "@shared/field-transition";
import { api, ApiError } from "./api";
import BackupDialog from "./components/BackupDialog.vue";
import BrandLockup from "./components/BrandLockup.vue";
import VaultDetailPane from "./components/VaultDetailPane.vue";
import VaultEditorModal from "./components/VaultEditorModal.vue";
import VaultListPane from "./components/VaultListPane.vue";
import { buildDatabaseConnectionString, parseDatabaseConnectionString } from "./database-connection";
import type { FormState, SessionState } from "./types";

const themeOverrides: GlobalThemeOverrides = {
  common: {
    primaryColor: "#11786d",
    primaryColorHover: "#0f6b61",
    primaryColorPressed: "#0a5f57",
    primaryColorSuppl: "#0f6b61",
    borderRadius: "6px",
    fontFamily: '"Inter Variable", Inter, "PingFang SC", "Microsoft YaHei", sans-serif',
  },
  Button: { borderRadiusMedium: "6px", heightMedium: "40px" },
  Card: { borderRadius: "8px" },
  Input: { borderRadius: "6px", heightMedium: "42px" },
};
const discreteConfig = computed(() => ({ themeOverrides }));
const { message: uiMessage, dialog } = createDiscreteApi(["message", "dialog"], { configProviderProps: discreteConfig });

const session = ref<SessionState | null>(null);
const password = ref("");
const loginBusy = ref(false);
const vault = useVault(closeDetail, handleError);
const {
  items, groups, groupId, tree, keys, current, trail, expanded, mode, category, query, revision,
  selection, page, loading, nextCursor, loadError, challenge, respond, filter, load, navigate,
} = vault;
const branches = computed(() => {
  const byParent = new Map<GroupId, VaultGroup[]>();
  for (const group of tree.value) {
    const siblings = byParent.get(group.parentId) ?? [];
    siblings.push(group);
    byParent.set(group.parentId, siblings);
  }
  return byParent;
});
const crumbs = ref<HTMLElement>();
watch(trail, () => {
  if (crumbs.value) crumbs.value.scrollLeft = crumbs.value.scrollWidth;
}, { flush: "post" });
const unlocked = computed(() => new Set(Object.keys(keys.value)));
const groupEditor = ref<{ group: VaultGroup | null }>();
const groupError = ref("");
const moving = ref<Selection>();
const selectedId = ref("");
let detailEpoch = 0;
const formOpen = ref(false);
const backupOpen = ref(false);
const saving = ref(false);
const copiedField = ref("");
const secretData = ref<VaultSecretData | null>(null);
const secretItemId = ref("");
const secretLoading = ref(false);
const secretError = ref("");
const privacyKey = ref<{ itemId: string; key: string } | null>(null);
const privacyError = ref("");
const privacyBusy = ref(false);
const otpCode = ref("");
const otpBusy = ref(false);
const batchBusy = ref(false);
const busy = computed(() => batchBusy.value || otpBusy.value || saving.value);
const canWrite = computed(() => !loading.value && !busy.value && !loadError.value);

const emptyForm = (): FormState => ({
  id: "", name: "", type: "generic", provider: "", category: "other.generic",
  tags: "", favorite: false, fields: {}, notes: "",
  privacyEnabled: false, originalPrivacy: false, privacyPassword: "", privacyPasswordConfirm: "",
});
const form = reactive<FormState>(emptyForm());
const categoryFilterOptions = [{ label: "全部分类", value: "" }, ...CLASSIFICATION_FILTER_OPTIONS];
const formClassificationOptions = computed(() => createClassificationOptions(
  undefined,
  Boolean(form.id && form.category === "database.legacy"),
));
const formProviderOptions = computed(() => providerOptionsForCategory(form.category));

const selected = computed(() => items.value.find((item) => item.id === selectedId.value) ?? null);
const formTemplate = computed(() => TEMPLATE_BY_ID.get(form.type) ?? TEMPLATE_BY_ID.get("generic")!);
watch(selected, (item, old) => {
  if (!item) closeDetail();
  else if (item.id === old?.id && item.privacy?.salt !== old?.privacy?.salt && !saving.value) {
    closeDetail();
    selectItem(item);
  }
});
const canSave = computed(() => Boolean(form.name.trim()) && formTemplate.value.fields
  .filter((field) => field.required && !field.hidden
    && (!field.visibleWhen || form.fields[field.visibleWhen.fieldId] === field.visibleWhen.value))
  .every((field) => Boolean(form.fields[field.id]?.trim())));

function normalizeSession(value: unknown): SessionState {
  const record = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const ready = record.ready === true;
  const required = Array.isArray(record.required)
    ? record.required.filter((name): name is string => typeof name === "string")
    : [...REQUIRED_SECRET_NAMES];
  const reportedMissing = Array.isArray(record.missing)
    ? record.missing.filter((name): name is string => typeof name === "string")
    : [];
  return {
    ready,
    required: required.length ? required : [...REQUIRED_SECRET_NAMES],
    missing: !ready && reportedMissing.length === 0 ? [...REQUIRED_SECRET_NAMES] : reportedMissing,
    authenticated: record.authenticated === true,
  };
}

function announce(text: string) { uiMessage.destroyAll(); uiMessage.success(text, { duration: 2200 }); }
function showError(value: unknown) { uiMessage.error(value instanceof Error ? value.message : "操作失败", { duration: 4000 }); }
function readySession(authenticated: boolean): SessionState {
  return { ready: true, required: [...REQUIRED_SECRET_NAMES], missing: [], authenticated };
}

async function refreshSession() {
  session.value = normalizeSession(await api<unknown>("/api/auth/session"));
  if (session.value.authenticated) await load();
}

async function login() {
  loginBusy.value = true;
  try {
    await api("/api/auth/login", { method: "POST", body: JSON.stringify({ password: password.value }) });
    password.value = "";
    session.value = readySession(true);
    await load();
  } catch (value) { showError(value); }
  finally { loginBusy.value = false; }
}

function logout() {
  session.value = readySession(false);
  vault.reset();
  backupOpen.value = false;
  dialog.destroyAll();
  uiMessage.destroyAll();
  return api("/api/auth/logout", { method: "POST" }).catch(() => undefined);
}

function handleError(error: unknown) {
  if (error === cancelled) return;
  if (error instanceof ApiError) {
    if (error.status === 401) { void logout(); return; }
    if (error.code === "VAULT_CHANGED" || error.code.startsWith("GROUP_PASSWORD") || error.code === "GROUP_LOCKED") {
      vault.reset();
      void load();
    }
  }
  showError(error);
}

function selectItem(item: VaultItem) {
  if (busy.value || (selectedId.value === item.id && !secretError.value)) return;
  closeDetail();
  selectedId.value = item.id;
  void loadSecretData(item);
}

function openGroupEditor(group: VaultGroup | null = null) {
  groupError.value = "";
  groupEditor.value = { group };
}

async function saveGroup(name: string, currentPassword: string, password: string | null) {
  if (!groupEditor.value || !canWrite.value) return;
  const { group } = groupEditor.value;
  const token = vault.snapshot();
  const access = { ...keys.value };
  groupError.value = "";
  saving.value = true;
  try {
    if (group?.privacy && currentPassword) {
      access[group.id] = await derivePrivacyKey(currentPassword, group.privacy.salt, group.privacy.iterations);
    }
    let privacy: PrivacyUpdate | undefined;
    if (password) {
      const salt = createPrivacySalt();
      const iterations = PRIVACY_KDF_ITERATIONS;
      privacy = { enabled: true, salt, iterations, key: await derivePrivacyKey(password, salt, iterations) };
    } else if (group?.privacy && password === null) privacy = { enabled: false };
    if (!vault.isCurrent(token)) return;
    const request = (keys: GroupKeys) => api(group ? `/api/groups/${group.id}` : "/api/groups", {
      method: "POST", body: JSON.stringify({ name, ...(!group ? { parentId: groupId.value } : {}), privacy, keys, revision: revision.value }),
    });
    // A password change must verify the freshly entered password, not the cached key.
    if (currentPassword) await request(access);
    else await vault.authorized(request, access);
    if (!vault.isCurrent(token)) return;
    if (group && privacy && group.id === groupId.value) {
      const updated = { ...keys.value };
      if (privacy.key) updated[group.id] = privacy.key;
      else delete updated[group.id];
      keys.value = updated;
    }
    groupEditor.value = undefined;
    announce(group ? "分组已更新" : "分组已创建");
    await load();
  } catch (error) {
    if (error === cancelled || !vault.isCurrent(token)) return;
    if (error instanceof ApiError && (error.status === 401 || error.code === "VAULT_CHANGED")) handleError(error);
    else groupError.value = error instanceof Error ? error.message : "保存失败";
  } finally { saving.value = false; }
}

async function executeBatch(action: BatchAction, source: Selection, targetId?: GroupId, access = keys.value) {
  if (!canWrite.value) return;
  const favorite = action === "favorite" ? !items.value.filter((item) => source.itemIds.includes(item.id)).every((item) => item.favorite) : undefined;
  batchBusy.value = true;
  try {
    await vault.authorized((keys) => api("/api/vault/batch", {
      method: "POST", body: JSON.stringify({ action, ...source, targetId, favorite, keys, revision: revision.value }),
    }), access);
    const labels = { trash: "已移入回收站", restore: "已恢复", permanent: "已永久删除", move: "已移动", favorite: favorite ? "已收藏" : "已取消收藏" };
    announce(labels[action]);
    moving.value = undefined;
    await load(1, action === "favorite");
  } catch (error) {
    moving.value = undefined;
    handleError(error);
  } finally { batchBusy.value = false; }
}

function batch(action: BatchAction, source = selection.value, name?: string) {
  // A recursive search can match a folder and its descendants. Submit each
  // subtree only once so a move cannot flatten it or delete anything twice.
  if (source.groupIds.length && mode.value !== "trash") {
    const selectedGroups = new Set(source.groupIds);
    const covered = (id?: GroupId) => lineage(tree.value, id ?? null).some((node) => selectedGroups.has(node.id));
    source = {
      groupIds: source.groupIds.filter((id) => !covered(tree.value.find((node) => node.id === id)?.parentId)),
      itemIds: source.itemIds.filter((id) => !covered(items.value.find((item) => item.id === id)?.groupId)),
    };
  }
  const count = source.groupIds.length + source.itemIds.length;
  if (!count || !canWrite.value) return;
  if (count > 100) { showError(new Error("一次最多操作 100 项")); return; }
  if (action === "move") { moving.value = source; return; }
  if (action === "favorite" || action === "restore") { void executeBatch(action, source); return; }
  const permanent = action === "permanent";
  const target = name ? `「${name}」` : `选中的 ${count} 项`;
  const contents = source.groupIds.length ? "（含子分组和密钥）" : "";
  dialog.warning({
    title: permanent ? "永久删除" : "移入回收站",
    content: permanent ? `永久删除${target}${contents}？此操作无法撤销。` : `将${target}${contents}移入回收站？`,
    positiveText: permanent ? "永久删除" : "移入回收站", negativeText: "取消",
    positiveButtonProps: { type: "error" },
    onPositiveClick: () => { void executeBatch(action, source); },
  });
}

function itemAction(action: BatchAction, item: VaultItem) {
  batch(action, { itemIds: [item.id], groupIds: [] }, item.name);
}

function resetForm() { Object.assign(form, emptyForm()); }
function openCreate() { resetForm(); formOpen.value = true; }
function tagsForSubmit(): string[] { return form.tags.split(/[,，]/).map((value) => value.trim()).filter(Boolean); }

function applyClassification(category: string): void {
  const leaf = CLASSIFICATION_LEAF_BY_ID.get(category);
  const targetTemplate = leaf ? TEMPLATE_BY_ID.get(leaf.templateId) : undefined;
  if (!leaf || !targetTemplate) return;

  const transition = planTemplateTransition(form.fields, form.type, leaf.templateId);
  const nextFields = transition.fields;
  for (const [fieldId, value] of Object.entries(fieldDefaultsForCategory(category))) {
    if (targetTemplate.fields.some((field) => field.id === fieldId)) nextFields[fieldId] = value;
  }

  form.category = category;
  form.type = leaf.templateId;
  form.fields = nextFields;
  form.provider = "";
  if (leaf.databaseEngine) form.fields.engine = leaf.databaseEngine;
  syncDatabaseConnectionString();
}

function requestClassification(category: string): void {
  const leaf = CLASSIFICATION_LEAF_BY_ID.get(category);
  if (!leaf || category === form.category) return;
  if (!form.id || leaf.templateId === form.type) {
    applyClassification(category);
    return;
  }

  const transition = planTemplateTransition(form.fields, form.type, leaf.templateId);
  const preserved = transition.preserved.length ? transition.preserved.join("、") : "无同名字段";
  const dropped = transition.dropped.length ? transition.dropped.join("、") : "无";
  dialog.warning({
    title: "切换分类将更换字段模板",
    content: () => h("div", { style: "display:grid;gap:8px;line-height:1.6;" }, [
      h("div", `保留：${preserved}`),
      h("div", `丢弃：${dropped}`),
      h("div", "名称、标签、收藏、备注会保留，服务商会清空。"),
    ]),
    positiveText: "确认切换",
    negativeText: "取消",
    onPositiveClick: () => applyClassification(category),
  });
}

function applyDatabaseConnectionString() {
  const raw = form.fields.connectionString?.trim();
  if (!raw || form.type !== "database") return;
  const parsed = parseDatabaseConnectionString(raw);
  const inferredCategory = parsed.engine ? databaseCategoryForEngine(parsed.engine) : undefined;
  if (inferredCategory && inferredCategory !== form.category) {
    form.category = inferredCategory;
    form.provider = "";
  }
  for (const [key, value] of Object.entries(parsed)) if (value !== undefined) form.fields[key] = value;
  const derivedEngine = databaseEngineForCategory(form.category);
  if (derivedEngine) form.fields.engine = derivedEngine;
  syncDatabaseConnectionString();
}

function syncDatabaseConnectionString() {
  if (form.type !== "database") return;
  const derivedEngine = databaseEngineForCategory(form.category);
  if (derivedEngine) form.fields.engine = derivedEngine;
  const value = buildDatabaseConnectionString(form.fields);
  if (value) form.fields.connectionString = value;
}

function formPayload(privacy?: PrivacyUpdate): ItemInput {
  return {
    name: form.name, type: form.type, provider: form.provider,
    category: resolveStoredCategory(form.category, form.type),
    tags: tagsForSubmit(), favorite: form.favorite,
    secretData: { fields: { ...form.fields }, notes: form.notes },
    ...(privacy ? { privacy } : {}),
  };
}

type PreparedPrivacy = {
  update?: PrivacyUpdate;
  key: string | null;
  enabled: boolean;
};

async function preparePrivacyForSave(): Promise<PreparedPrivacy> {
  const currentKey = form.originalPrivacy && privacyKey.value?.itemId === form.id
    ? privacyKey.value.key
    : "";
  if (form.originalPrivacy && !currentKey) throw new Error("请先解锁隐私记录");
  if (!form.privacyEnabled) {
    return form.originalPrivacy
      ? { update: { enabled: false, currentKey }, key: null, enabled: false }
      : { key: null, enabled: false };
  }
  if (form.originalPrivacy && !form.privacyPassword) {
    if (form.privacyPasswordConfirm) throw new Error("请输入隐私密码");
    return { update: { enabled: true, currentKey }, key: currentKey, enabled: true };
  }
  if (!form.privacyPassword) throw new Error("请输入隐私密码");
  if (form.privacyPassword !== form.privacyPasswordConfirm) throw new Error("两次输入的隐私密码不一致");
  const salt = createPrivacySalt();
  const iterations = PRIVACY_KDF_ITERATIONS;
  const key = await derivePrivacyKey(form.privacyPassword, salt, iterations);
  return {
    update: { enabled: true, ...(currentKey ? { currentKey } : {}), key, salt, iterations },
    key,
    enabled: true,
  };
}

async function commitSave() {
  if (!canSave.value || !canWrite.value || !formOpen.value) return;
  const token = vault.snapshot();
  syncDatabaseConnectionString();
  saving.value = true;
  try {
    const prepared = await preparePrivacyForSave();
    if (!vault.isCurrent(token)) return;
    const payload = { ...formPayload(prepared.update), keys: keys.value, revision: revision.value, ...(!form.id ? { groupId: groupId.value } : {}) };
    const itemId = form.id;
    if (itemId) {
      await api(`/api/items/${itemId}`, { method: "PUT", body: JSON.stringify(payload) });
      if (!vault.isCurrent(token)) return;
      announce("密钥已更新");
      if (prepared.enabled && prepared.key) privacyKey.value = { itemId, key: prepared.key };
      else clearPrivacyKey();
    } else {
      await api("/api/items", { method: "POST", body: JSON.stringify(payload) });
      if (!vault.isCurrent(token)) return;
      announce("密钥已创建");
    }
    formOpen.value = false;
    clearFormFields();
    clearSecretData();
    await load(1, !!itemId);
    if (selected.value?.id === itemId) await loadSecretData(selected.value, true);
  } catch (value) { if (vault.isCurrent(token)) handleError(value); }
  finally { saving.value = false; }
}

async function saveItem() {
  if (!canSave.value || !canWrite.value) return;
  if (form.originalPrivacy && !form.privacyEnabled) {
    dialog.warning({
      title: "取消隐私保护",
      content: "取消后，登录后可直接查看此记录的字段和备注。",
      positiveText: "取消保护",
      negativeText: "取消",
      onPositiveClick: () => commitSave(),
    });
    return;
  }
  await commitSave();
}

function clearPrivacyKey() {
  privacyKey.value = null;
  privacyBusy.value = false;
}

function clearSecretData() {
  secretData.value = null;
  secretItemId.value = "";
  secretLoading.value = false;
  secretError.value = "";
  privacyError.value = "";
  privacyBusy.value = false;
  copiedField.value = "";
  otpCode.value = "";
  otpBusy.value = false;
}

async function loadSecretData(item: VaultItem, force = false) {
  const token = ++detailEpoch;
  const itemId = item.id;
  if (!force && secretItemId.value === itemId && secretData.value) return;
  const key = privacyKey.value?.itemId === itemId ? privacyKey.value.key : "";
  if (item.privacy && !key) {
    secretLoading.value = false;
    secretData.value = null;
    secretItemId.value = itemId;
    secretError.value = "";
    privacyError.value = "";
    otpCode.value = "";
    return;
  }
  secretLoading.value = true;
  secretError.value = "";
  privacyError.value = "";
  secretData.value = null;
  secretItemId.value = itemId;
  otpCode.value = "";
  try {
    const result = await api<{ secretData: VaultSecretData }>(`/api/items/${itemId}/access`, {
      method: "POST",
      body: JSON.stringify({ keys: keys.value, privacyKey: key || undefined }),
    });
    if (token === detailEpoch && selectedId.value === itemId) secretData.value = result.secretData;
  } catch (value) {
    if (token !== detailEpoch) return;
    if (value instanceof ApiError && (value.status === 401 || value.code.startsWith("GROUP_") || value.code === "VAULT_CHANGED")) return handleError(value);
    if (token === detailEpoch && selectedId.value === itemId) {
      if (value instanceof ApiError && (
        value.code === "PRIVACY_PASSWORD_INVALID"
        || value.code === "PRIVACY_PASSWORD_REQUIRED"
        || value.code === "PRIVACY_RATE_LIMITED"
      )) {
        clearPrivacyKey();
        privacyError.value = value.message;
      } else {
        secretError.value = value instanceof Error ? value.message : "密钥内容读取失败";
      }
    }
  } finally {
    if (token === detailEpoch && selectedId.value === itemId) secretLoading.value = false;
  }
}

function privacyErrorMessage(value: unknown): string {
  if (value instanceof Error && value.message === "PRIVACY_PARAMS_INVALID") return "隐私记录参数无效";
  return value instanceof Error ? value.message : "隐私密码验证失败";
}

async function unlockPrivacy(password: string) {
  const item = selected.value;
  if (!item?.privacy || privacyBusy.value) return;
  const token = ++detailEpoch;
  privacyBusy.value = true;
  privacyError.value = "";
  try {
    const key = await derivePrivacyKey(password, item.privacy.salt, item.privacy.iterations);
    if (token !== detailEpoch) return;
    const result = await api<{ secretData: VaultSecretData }>(`/api/items/${item.id}/access`, {
      method: "POST",
      body: JSON.stringify({ keys: keys.value, privacyKey: key }),
    });
    if (token === detailEpoch && selectedId.value === item.id) {
      privacyKey.value = { itemId: item.id, key };
      secretItemId.value = item.id;
      secretData.value = result.secretData;
      secretError.value = "";
    }
  } catch (value) {
    if (token !== detailEpoch) return;
    if (value instanceof ApiError && (value.status === 401 || value.code.startsWith("GROUP_") || value.code === "VAULT_CHANGED")) return handleError(value);
    if (token === detailEpoch && selectedId.value === item.id) privacyError.value = privacyErrorMessage(value);
  } finally {
    if (token === detailEpoch && selectedId.value === item.id) privacyBusy.value = false;
  }
}

async function copyField(fieldId: string) {
  const value = secretData.value?.fields[fieldId];
  if (typeof value !== "string") return;
  try {
    await navigator.clipboard.writeText(value);
    copiedField.value = fieldId;
    window.setTimeout(() => { if (copiedField.value === fieldId) copiedField.value = ""; }, 1600);
    announce("已复制");
  } catch (value) { showError(value); }
}

async function generateOtp(item: VaultItem) {
  if (item.type !== "two-factor" || !canWrite.value) return;
  const token = detailEpoch;
  const key = item.privacy ? (privacyKey.value?.itemId === item.id ? privacyKey.value.key : "") : "";
  if (item.privacy && !key) {
    showError(new Error("请先解锁隐私记录"));
    return;
  }
  otpBusy.value = true;
  try {
    const result = await api<{ code: string; counter: string; updatedAt: number }>(`/api/items/${item.id}/otp/next`, {
      method: "POST",
      body: JSON.stringify({ keys: keys.value, privacyKey: key || undefined, revision: revision.value }),
    });
    if (token === detailEpoch && selectedId.value === item.id && secretData.value) {
      secretData.value.fields.counter = result.counter;
      otpCode.value = result.code;
      item.updatedAt = result.updatedAt;
    }
    if (session.value?.authenticated && token === detailEpoch) await load(1, true);
    if (token === detailEpoch) announce("HOTP 验证码已生成");
  } catch (value) {
    if (token !== detailEpoch) return;
    if (value instanceof ApiError && (value.status === 401 || value.code.startsWith("GROUP_") || value.code === "VAULT_CHANGED")) return handleError(value);
    if (value instanceof ApiError && (
      value.code === "PRIVACY_PASSWORD_INVALID"
      || value.code === "PRIVACY_PASSWORD_REQUIRED"
      || value.code === "PRIVACY_RATE_LIMITED"
    )) {
      if (token === detailEpoch && selectedId.value === item.id) {
        clearSecretData();
        clearPrivacyKey();
        privacyError.value = value.message;
      }
      return;
    }
    showError(value);
    if (value instanceof ApiError && value.code === "OTP_COUNTER_CONFLICT") await loadSecretData(item, true);
  } finally { otpBusy.value = false; }
}

async function openEdit(item: VaultItem) {
  if (item.privacy) {
    if (secretItemId.value !== item.id || !secretData.value
      || privacyKey.value?.itemId !== item.id) return;
  } else if (secretItemId.value !== item.id || !secretData.value) {
    await loadSecretData(item);
  }
  if (!secretData.value || secretItemId.value !== item.id) return;
  Object.assign(form, {
    id: item.id, name: item.name, type: item.type, provider: item.provider,
    category: resolveStoredCategory(item.category, item.type), tags: item.tags.join(", "), favorite: item.favorite,
    fields: { ...secretData.value.fields }, notes: secretData.value.notes,
    privacyEnabled: Boolean(item.privacy), originalPrivacy: Boolean(item.privacy),
    privacyPassword: "", privacyPasswordConfirm: "",
  });
  if (item.type === "database") applyDatabaseConnectionString();
  formOpen.value = true;
}

function generateField(fieldId: string) {
  form.fields[fieldId] = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(24)));
  announce("已生成新的随机值");
}

function clearFormFields() {
  form.fields = {};
  form.notes = "";
  form.privacyEnabled = false;
  form.originalPrivacy = false;
  form.privacyPassword = "";
  form.privacyPasswordConfirm = "";
}
function closeDetail() {
  detailEpoch++;
  selectedId.value = "";
  formOpen.value = false;
  moving.value = groupEditor.value = undefined;
  clearSecretData();
  clearPrivacyKey();
  resetForm();
}

function closeOnEscape(event: KeyboardEvent) {
  if (event.key !== "Escape" || event.defaultPrevented || busy.value || challenge.value || moving.value
    || backupOpen.value || groupEditor.value || formOpen.value || document.querySelector(".n-dialog, .n-base-select-menu")) return;
  if (selection.value.itemIds.length || selection.value.groupIds.length) selection.value = emptySelection();
  else if (selectedId.value) closeDetail();
}

function handlePopState() {
  if (formOpen.value || backupOpen.value || groupEditor.value || moving.value || challenge.value) {
    formOpen.value = false; backupOpen.value = false; groupEditor.value = undefined; moving.value = undefined; respond();
  } else if (selectedId.value) closeDetail();
  else if (groupId.value) void navigate(current.value?.parentId ?? null);
}
function clearEphemeral() {
  closeDetail();
  selection.value = emptySelection();
  vault.reset();
}
function afterImport(message: string) {
  announce(message);
  vault.reset();
  void load();
}

watch(() => form.type, () => {
  const valid = new Set(formTemplate.value.fields.map((field) => field.id));
  form.fields = Object.fromEntries(Object.entries(form.fields).filter(([key]) => valid.has(key)));
  syncDatabaseConnectionString();
});
watch(
  () => form.type === "database" ? [form.fields.engine, form.fields.host, form.fields.port, form.fields.database, form.fields.username, form.fields.password] : [],
  syncDatabaseConnectionString,
);

onMounted(() => {
  window.addEventListener("popstate", handlePopState);
  window.addEventListener("pagehide", clearEphemeral);
  document.addEventListener("keydown", closeOnEscape);
  void refreshSession().catch(showError);
});
onUnmounted(() => {
  window.removeEventListener("popstate", handlePopState);
  window.removeEventListener("pagehide", clearEphemeral);
  document.removeEventListener("keydown", closeOnEscape);
  vault.reset();
});
</script>

<template>
  <NConfigProvider :locale="zhCN" :theme-overrides="themeOverrides">
    <NGlobalStyle />
    <div class="app-root">
      <NFlex v-if="!session" class="state-screen" vertical align="center" justify="center">
        <NSpin size="large" /><NText depth="3">正在读取部署状态</NText>
      </NFlex>

      <NFlex v-else-if="!session.ready" class="state-screen" vertical align="center" justify="center">
        <NCard class="setup-card" :bordered="false">
          <NResult status="warning" title="部署配置不完整" description="当前 Worker 运行版本的密钥配置检测结果">
            <template #footer>
              <NList bordered>
                <NListItem v-for="name in session.required" :key="name">
                  <NThing :title="name">
                    <template #header-extra>
                      <NTag :type="session.missing.includes(name) ? 'error' : 'success'" size="small">
                        {{ session.missing.includes(name) ? "未检测到" : "已检测到" }}
                      </NTag>
                    </template>
                  </NThing>
                </NListItem>
              </NList>
              <NFlex vertical align="center" class="setup-actions">
                <NText depth="3">这里只检查配置是否存在，不会读取密钥内容。</NText>
                <NButton type="primary" @click="refreshSession">
                  <template #icon><NIcon><RefreshCw /></NIcon></template>重新检查
                </NButton>
              </NFlex>
            </template>
          </NResult>
        </NCard>
      </NFlex>

      <NFlex v-else-if="!session.authenticated" class="login-screen" align="center" justify="center">
        <NFlex class="login-brand" vertical>
          <BrandLockup />
          <NH1>密钥管理器</NH1>
        </NFlex>
        <NCard title="登录" class="login-card" :bordered="false">
          <NForm label-placement="top" @submit.prevent="login">
            <NFormItem label="管理员密码">
              <NInput v-model:value="password" type="password" show-password-on="click" autocomplete="current-password" autofocus />
            </NFormItem>
            <NButton block type="primary" attr-type="submit" :loading="loginBusy" :disabled="!password">
              <template #icon><NIcon><ShieldCheck /></NIcon></template>登录
            </NButton>
          </NForm>
        </NCard>
      </NFlex>

      <div v-else class="shell" :class="{ 'detail-active': selected }">
        <header class="app-header">
          <BrandLockup compact />
          <NInput class="search-input" :value="query" :disabled="busy" clearable placeholder="搜索分组、密钥或服务商"
            :input-props="{ 'aria-label': '搜索密钥', autocomplete: 'off' }" @update:value="filter({ query: $event })">
            <template #prefix><NIcon><Search /></NIcon></template>
          </NInput>
          <div class="header-actions">
            <button class="icon-btn" title="加密备份" aria-label="加密备份" :disabled="busy" @click="backupOpen = true"><DatabaseBackup /></button>
            <button class="icon-btn" title="退出登录" aria-label="退出登录" @click="logout"><LogOut /></button>
          </div>
        </header>
        <main class="workspace">
          <aside class="sidebar" aria-label="分组导航" :inert="busy">
            <div class="side-head"><strong>分组</strong><button class="icon-btn" aria-label="新建分组" title="新建分组" :disabled="!canWrite" @click="openGroupEditor()"><FolderPlus /></button></div>
            <button class="root-nav" :class="{ active: !groupId }" @click="navigate(null)"><ShieldCheck :size="17" />根目录</button>
            <div class="tree" role="tree" aria-label="分组">
              <GroupTree :parent-id="null" :branches="branches" :active="groupId" :expanded="expanded" :unlocked="unlocked"
                @toggle="vault.toggle" @open="navigate($event.id)" @lock="navigate($event.parentId)" />
            </div>
          </aside>
          <section class="page">
            <div class="pane-head">
              <nav ref="crumbs" class="crumbs" aria-label="分组路径">
                <button :disabled="busy" @click="navigate(null)">根目录</button>
                <template v-for="node in trail" :key="node.id">
                  <ChevronRight :size="15" />
                  <button :disabled="busy" :title="node.name" @click="navigate(node.id)">{{ node.name }}</button>
                </template>
              </nav>
              <button v-if="mode !== 'trash'" class="icon-btn" title="新建子分组" aria-label="新建子分组" :disabled="!canWrite" @click="openGroupEditor()"><FolderPlus /></button>
              <button v-if="mode !== 'trash'" class="primary-btn" aria-label="新建密钥" :disabled="!canWrite" @click="openCreate"><Plus :size="17" />新建密钥</button>
            </div>
            <VaultListPane :items="items" :groups="groups" :tree="tree" :current="current" :selected-id="selectedId" :loading="loading" :load-error="loadError"
              :query="query" :category-filter="category" :category-options="categoryFilterOptions" :view-mode="mode"
              :current-page="page" :next-cursor="nextCursor" v-model:selection="selection" :batching="busy"
              @update:category-filter="filter({ category: $event })" @update:view-mode="filter({ mode: $event })"
              @select="selectItem" @open="navigate" @edit="openGroupEditor" @batch="batch" @create="openCreate" @retry="load()"
              @previous="load(page - 1)" @next="load(page + 1)" />
          </section>
          <aside class="panel" role="region" aria-label="密钥详情" :inert="!selected" :aria-hidden="!selected">
            <div class="panel-inner">
              <VaultDetailPane v-if="selected" :key="selected.id" :selected="selected" :trash="mode === 'trash'" :busy="busy || loading"
                :secret-data="secretData" :secret-loading="secretLoading" :secret-error="secretError" :copied-field="copiedField"
                :privacy-error="privacyError" :privacy-busy="privacyBusy" :otp-code="otpCode" :otp-busy="otpBusy"
                @close="closeDetail" @action="itemAction" @edit="openEdit" @retry="loadSecretData($event, true)" @copy="copyField"
                @unlock="unlockPrivacy" @generate-otp="generateOtp" @error="showError" />
            </div>
          </aside>
        </main>
      </div>
      <GroupEditor v-if="groupEditor" :group="groupEditor.group" :parent="current?.name ?? '根目录'" :busy="saving" :error="groupError"
        @close="groupEditor = undefined" @save="saveGroup" />
      <MoveDialog v-if="moving" :source="moving" :items="items" :revision="revision" :tree="tree" :keys="keys" :busy="batchBusy" :authorize="vault.authorized"
        @submit="(target, access) => moving && executeBatch('move', moving, target, access)" @close="moving = undefined"
        @error="moving = undefined; handleError($event)" />
      <GroupPassword :challenge="challenge" @answer="respond" />

      <VaultEditorModal
        v-model:show="formOpen" :form="form" :template="formTemplate"
        :classification-options="formClassificationOptions" :provider-options="formProviderOptions" :saving="saving"
        @save="saveItem" @select-category="requestClassification" @generate="generateField" @connection-change="applyDatabaseConnectionString"
        @imported="announce" @error="showError" @closed="clearFormFields"
      />

      <BackupDialog
        v-model:show="backupOpen"
        @notify="announce"
        @error="handleError"
        @imported="afterImport"
      />
    </div>
  </NConfigProvider>
</template>
