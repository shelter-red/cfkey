<script setup lang="ts">
import { computed, h, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import { DatabaseBackup, LogOut, Plus, RefreshCw, Search, ShieldCheck, SlidersHorizontal } from "@lucide/vue";
import {
  NButton, NCard, NConfigProvider, NDrawer, NDrawerContent, NFlex, NForm,
  NFormItem, NGlobalStyle, NH1, NIcon, NInput, NLayout, NLayoutHeader,
  NList, NListItem, NP, NResult, NSpin, NTag, NText, NThing,
  createDiscreteApi, zhCN, type GlobalThemeOverrides,
} from "naive-ui";
import { bytesToBase64Url } from "@shared/base64-url";
import { REQUIRED_SECRET_NAMES } from "@shared/config";
import { PRIVACY_KDF_ITERATIONS, createPrivacySalt, derivePrivacyKey } from "@shared/privacy";
import { TEMPLATE_BY_ID } from "@shared/templates";
import type { ItemInput, PrivacyUpdate, VaultItem, VaultItemPage, VaultSecretData } from "@shared/types";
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
import type { FormState, SessionState, ViewMode } from "./types";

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
const items = ref<VaultItem[]>([]);
const selectedId = ref("");
const nextCursor = ref<string | null>(null);
const currentPage = ref(1);
const pageCursors = ref<(string | null)[]>([null]);
const loadingItems = ref(false);
const query = ref("");
const categoryFilter = ref("");
const favoriteFilter = ref(false);
const trashFilter = ref(false);
const filtersOpen = ref(false);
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
const selectedItemIds = ref<string[]>([]);
const batchBusy = ref(false);
let searchTimer: ReturnType<typeof setTimeout> | undefined;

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
const selectedItems = computed(() => items.value.filter((item) => selectedItemIds.value.includes(item.id)));
const batchFavoriteTarget = computed(() => !selectedItems.value.length || !selectedItems.value.every((item) => item.favorite));
const formTemplate = computed(() => TEMPLATE_BY_ID.get(form.type) ?? TEMPLATE_BY_ID.get("generic")!);
const activeFilters = computed(() => Number(Boolean(categoryFilter.value)) + Number(favoriteFilter.value) + Number(trashFilter.value));
const viewMode = computed<ViewMode>({
  get: () => trashFilter.value ? "trash" : favoriteFilter.value ? "favorites" : "all",
  set: (value) => {
    favoriteFilter.value = value === "favorites";
    trashFilter.value = value === "trash";
  },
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

function announce(text: string) { uiMessage.success(text, { duration: 2200 }); }
function showError(value: unknown) { uiMessage.error(value instanceof Error ? value.message : "操作失败", { duration: 4000 }); }
function readySession(authenticated: boolean): SessionState {
  return { ready: true, required: [...REQUIRED_SECRET_NAMES], missing: [], authenticated };
}

async function refreshSession() {
  session.value = normalizeSession(await api<unknown>("/api/auth/session"));
  if (session.value.authenticated) await reloadFirstPage();
}

async function login() {
  loginBusy.value = true;
  try {
    await api("/api/auth/login", { method: "POST", body: JSON.stringify({ password: password.value }) });
    password.value = "";
    session.value = readySession(true);
    await reloadFirstPage();
  } catch (value) { showError(value); }
  finally { loginBusy.value = false; }
}

async function logout() {
  await api("/api/auth/logout", { method: "POST" }).catch(() => undefined);
  formOpen.value = false;
  backupOpen.value = false;
  clearSecretData();
  clearPrivacyKey();
  clearFormFields();
  items.value = [];
  selectedId.value = "";
  selectedItemIds.value = [];
  session.value = readySession(false);
}

function itemQuery(cursor?: string | null) {
  const params = new URLSearchParams();
  if (query.value.trim()) params.set("q", query.value.trim());
  if (categoryFilter.value) params.set("category", categoryFilter.value);
  if (favoriteFilter.value) params.set("favorite", "1");
  if (trashFilter.value) params.set("trash", "1");
  if (cursor) params.set("cursor", cursor);
  return `/api/items?${params}`;
}

function resetPagination() {
  selectedItemIds.value = [];
  currentPage.value = 1;
  pageCursors.value = [null];
  nextCursor.value = null;
}

async function loadItems(page = 1, cursor: string | null = pageCursors.value[page - 1] ?? null) {
  loadingItems.value = true;
  try {
    const result = await api<VaultItemPage>(itemQuery(cursor));
    items.value = result.items;
    selectedItemIds.value = selectedItemIds.value.filter((id) => result.items.some((item) => item.id === id));
    currentPage.value = page;
    nextCursor.value = result.nextCursor;
    if (!items.value.some((item) => item.id === selectedId.value)) {
      clearSecretData();
      clearPrivacyKey();
      selectedId.value = "";
    }
    const selectedItem = items.value.find((item) => item.id === selectedId.value);
    if (selectedItem) await loadSecretData(selectedItem);
    else clearSecretData();
  } catch (value) {
    if (value instanceof ApiError && value.status === 401) return logout();
    showError(value);
  } finally {
    loadingItems.value = false;
  }
}

async function reloadFirstPage() {
  resetPagination();
  await loadItems(1, null);
}

async function nextPage() {
  if (!nextCursor.value) return;
  selectedItemIds.value = [];
  pageCursors.value[currentPage.value] = nextCursor.value;
  await loadItems(currentPage.value + 1, nextCursor.value);
}

async function previousPage() {
  if (currentPage.value <= 1) return;
  selectedItemIds.value = [];
  await loadItems(currentPage.value - 1, pageCursors.value[currentPage.value - 2] ?? null);
}

watch([query, categoryFilter, favoriteFilter, trashFilter], () => {
  selectedItemIds.value = [];
  window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => void reloadFirstPage(), 350);
});

function selectItem(item: VaultItem) {
  if (selectedId.value !== item.id) clearPrivacyKey();
  selectedId.value = item.id;
  clearSecretData();
  void loadSecretData(item);
}

function toggleSelection(id: string) {
  selectedItemIds.value = selectedItemIds.value.includes(id)
    ? selectedItemIds.value.filter((itemId) => itemId !== id)
    : [...selectedItemIds.value, id];
}

function togglePageSelection() {
  const pageIds = items.value.map((item) => item.id);
  const allSelected = pageIds.length > 0 && pageIds.every((id) => selectedItemIds.value.includes(id));
  selectedItemIds.value = allSelected
    ? selectedItemIds.value.filter((id) => !pageIds.includes(id))
    : [...new Set([...selectedItemIds.value, ...pageIds])];
}

async function executeBatch(action: "trash" | "restore" | "permanent" | "favorite") {
  const ids = [...selectedItemIds.value];
  if (!ids.length || batchBusy.value) return;
  const favoriteTarget = batchFavoriteTarget.value;
  batchBusy.value = true;
  try {
    const result = await api<{ affected: number }>("/api/items/batch", {
      method: "POST",
      body: JSON.stringify({
        action,
        ids,
        ...(action === "favorite" ? { favorite: favoriteTarget } : {}),
      }),
    });
    if (selectedId.value && ids.includes(selectedId.value)) {
      selectedId.value = "";
      clearSecretData();
      clearPrivacyKey();
    }
    selectedItemIds.value = [];
    const labels = {
      trash: "已移入回收站",
      restore: "已恢复",
      permanent: "已永久删除",
      favorite: favoriteTarget ? "已收藏" : "已取消收藏",
    } as const;
    announce(`${labels[action]} ${result.affected} 条密钥`);
    await reloadFirstPage();
  } catch (value) {
    if (value instanceof ApiError && value.status === 401) return logout();
    showError(value);
  } finally {
    batchBusy.value = false;
  }
}

function batchItems(action: "trash" | "restore" | "permanent" | "favorite") {
  const count = selectedItemIds.value.length;
  if (!count) return;
  if (action !== "trash" && action !== "permanent") {
    void executeBatch(action);
    return;
  }
  dialog.warning({
    title: action === "permanent" ? "永久删除密钥" : "移入回收站",
    content: action === "permanent" ? `确定永久删除选中的 ${count} 条密钥？删除后无法恢复。` : `确定将选中的 ${count} 条密钥移入回收站？`,
    positiveText: action === "permanent" ? "永久删除" : "移入回收站",
    negativeText: "取消",
    positiveButtonProps: { type: "error" },
    onPositiveClick: () => executeBatch(action),
  });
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
  if (!canSave.value) return;
  syncDatabaseConnectionString();
  saving.value = true;
  try {
    const prepared = await preparePrivacyForSave();
    const payload = formPayload(prepared.update);
    const itemId = form.id;
    if (itemId) {
      await api(`/api/items/${itemId}`, { method: "PUT", body: JSON.stringify(payload) });
      announce("密钥已更新");
      if (prepared.enabled && prepared.key) privacyKey.value = { itemId, key: prepared.key };
      else clearPrivacyKey();
    } else {
      await api("/api/items", { method: "POST", body: JSON.stringify(payload) });
      announce("密钥已创建");
    }
    formOpen.value = false;
    clearFormFields();
    clearSecretData();
    await reloadFirstPage();
  } catch (value) { showError(value); }
  finally { saving.value = false; }
}

async function saveItem() {
  if (!canSave.value) return;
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
      ...(item.privacy ? { body: JSON.stringify({ privacyKey: key }) } : {}),
    });
    if (selectedId.value === itemId) secretData.value = result.secretData;
  } catch (value) {
    if (value instanceof ApiError && value.status === 401) return logout();
    if (selectedId.value === itemId) {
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
    if (selectedId.value === itemId) secretLoading.value = false;
  }
}

function privacyErrorMessage(value: unknown): string {
  if (value instanceof Error && value.message === "PRIVACY_PARAMS_INVALID") return "隐私记录参数无效";
  return value instanceof Error ? value.message : "隐私密码验证失败";
}

async function unlockPrivacy(password: string) {
  const item = selected.value;
  if (!item?.privacy || privacyBusy.value) return;
  privacyBusy.value = true;
  privacyError.value = "";
  try {
    const key = await derivePrivacyKey(password, item.privacy.salt, item.privacy.iterations);
    const result = await api<{ secretData: VaultSecretData }>(`/api/items/${item.id}/access`, {
      method: "POST",
      body: JSON.stringify({ privacyKey: key }),
    });
    if (selectedId.value === item.id) {
      privacyKey.value = { itemId: item.id, key };
      secretItemId.value = item.id;
      secretData.value = result.secretData;
      secretError.value = "";
    }
  } catch (value) {
    if (value instanceof ApiError && value.status === 401) return logout();
    if (selectedId.value === item.id) privacyError.value = privacyErrorMessage(value);
  } finally {
    if (selectedId.value === item.id) privacyBusy.value = false;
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
  if (item.type !== "two-factor" || otpBusy.value) return;
  const key = item.privacy ? (privacyKey.value?.itemId === item.id ? privacyKey.value.key : "") : "";
  if (item.privacy && !key) {
    showError(new Error("请先解锁隐私记录"));
    return;
  }
  otpBusy.value = true;
  try {
    const result = await api<{ code: string; counter: string; updatedAt: number }>(`/api/items/${item.id}/otp/next`, {
      method: "POST",
      body: JSON.stringify(item.privacy ? { privacyKey: key } : {}),
    });
    if (selectedId.value === item.id && secretData.value) {
      secretData.value.fields.counter = result.counter;
      otpCode.value = result.code;
      item.updatedAt = result.updatedAt;
    }
    announce("HOTP 验证码已生成");
  } catch (value) {
    if (value instanceof ApiError && value.status === 401) return logout();
    if (value instanceof ApiError && (
      value.code === "PRIVACY_PASSWORD_INVALID"
      || value.code === "PRIVACY_PASSWORD_REQUIRED"
      || value.code === "PRIVACY_RATE_LIMITED"
    )) {
      if (selectedId.value === item.id) {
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

async function toggleFavorite(item: VaultItem) {
  try {
    await api(`/api/items/${item.id}/favorite`, { method: "PATCH", body: JSON.stringify({ favorite: !item.favorite }) });
    item.favorite = !item.favorite;
  } catch (value) { showError(value); }
}

function removeItem(item: VaultItem) {
  dialog.warning({
    title: trashFilter.value ? "永久删除密钥" : "移入回收站",
    content: trashFilter.value ? "删除后无法恢复。" : `确认将“${item.name}”移入回收站？`,
    positiveText: trashFilter.value ? "永久删除" : "移入回收站",
    negativeText: "取消",
    positiveButtonProps: { type: "error" },
    onPositiveClick: async () => {
      try {
        await api(trashFilter.value ? `/api/items/${item.id}/permanent` : `/api/items/${item.id}`, { method: "DELETE" });
        announce(trashFilter.value ? "密钥已永久删除" : "密钥已移入回收站");
        selectedId.value = "";
        clearSecretData();
        clearPrivacyKey();
        await reloadFirstPage();
      } catch (value) { showError(value); }
    },
  });
}

async function restoreItem(item: VaultItem) {
  try {
    await api(`/api/items/${item.id}/restore`, { method: "POST" });
    announce("密钥已恢复");
    await reloadFirstPage();
  } catch (value) { showError(value); }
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
function chooseCategory(category: string) { categoryFilter.value = category; trashFilter.value = false; filtersOpen.value = false; }
function closeDetail() {
  selectedId.value = "";
  clearSecretData();
  clearPrivacyKey();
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

onMounted(() => { void refreshSession().catch(showError); });
onUnmounted(() => { window.clearTimeout(searchTimer); });
</script>

<template>
  <NConfigProvider :locale="zhCN" :theme-overrides="themeOverrides">
    <NGlobalStyle />
    <NLayout class="app-root">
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
          <NP depth="3">集中管理部署密钥、证书和访问令牌。</NP>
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

      <template v-else>
        <NLayoutHeader class="app-header" :class="{ 'detail-mode': selected }" bordered>
          <NFlex class="app-header-inner" align="center" :wrap="false">
            <BrandLockup compact />
            <NInput v-model:value="query" clearable placeholder="搜索名称或服务商" aria-label="搜索密钥">
              <template #prefix><NIcon><Search /></NIcon></template>
            </NInput>
            <NFlex class="header-actions" :wrap="false" :size="4">
              <NButton class="mobile-filter" quaternary circle title="筛选分类" @click="filtersOpen = true">
                <template #icon><NIcon><SlidersHorizontal /></NIcon></template>
              </NButton>
              <NButton quaternary circle title="加密备份" aria-label="加密备份" @click="backupOpen = true">
                <template #icon><NIcon><DatabaseBackup /></NIcon></template>
              </NButton>
              <NButton quaternary circle title="退出登录" @click="logout">
                <template #icon><NIcon><LogOut /></NIcon></template>
              </NButton>
              <NButton type="primary" class="add-button" aria-label="新建" @click="openCreate">
                <template #icon><NIcon><Plus /></NIcon></template><NText class="add-label">新建</NText>
              </NButton>
            </NFlex>
          </NFlex>
        </NLayoutHeader>

        <NLayout class="workspace" has-sider :class="{ 'detail-active': selected }">
          <VaultListPane
            :items="items" :selected-id="selectedId" :loading="loadingItems"
            :query="query" :active-filters="activeFilters" :category-filter="categoryFilter"
            :category-options="categoryFilterOptions" :view-mode="viewMode" :current-page="currentPage"
            :next-cursor="nextCursor" :selected-ids="selectedItemIds" :batching="batchBusy"
            @update:category-filter="categoryFilter = $event" @update:view-mode="viewMode = $event"
            @select="selectItem" @toggle-selection="toggleSelection" @toggle-page-selection="togglePageSelection"
            @batch="batchItems" @create="openCreate" @previous="previousPage" @next="nextPage"
          />
          <VaultDetailPane
            :selected="selected" :trash="trashFilter" :secret-data="secretData"
            :secret-loading="secretLoading" :secret-error="secretError" :copied-field="copiedField"
            :privacy-error="privacyError" :privacy-busy="privacyBusy"
            :otp-code="otpCode" :otp-busy="otpBusy"
            @close="closeDetail" @favorite="toggleFavorite" @edit="openEdit"
            @restore="restoreItem" @remove="removeItem" @retry="loadSecretData($event, true)" @copy="copyField"
            @unlock="unlockPrivacy" @generate-otp="generateOtp" @error="showError"
          />
        </NLayout>
      </template>

      <NDrawer v-model:show="filtersOpen" placement="bottom" height="70vh">
        <NDrawerContent title="分类筛选" closable>
          <NFlex vertical>
            <NButton
              v-for="option in categoryFilterOptions" :key="option.value" block
              :type="categoryFilter === option.value ? 'primary' : 'default'"
              :secondary="categoryFilter !== option.value" @click="chooseCategory(option.value)"
            >{{ option.label }}</NButton>
          </NFlex>
        </NDrawerContent>
      </NDrawer>

      <VaultEditorModal
        v-model:show="formOpen" :form="form" :template="formTemplate"
        :classification-options="formClassificationOptions" :provider-options="formProviderOptions" :saving="saving"
        @save="saveItem" @select-category="requestClassification" @generate="generateField" @connection-change="applyDatabaseConnectionString"
        @imported="announce" @error="showError" @closed="clearFormFields"
      />

      <BackupDialog
        v-model:show="backupOpen"
        @notify="announce"
        @error="showError"
        @imported="(message) => { announce(message); void reloadFirstPage(); }"
      />
    </NLayout>
  </NConfigProvider>
</template>
