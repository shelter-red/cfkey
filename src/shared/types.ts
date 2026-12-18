export type SecretFieldKind = "text" | "password" | "textarea" | "url" | "number" | "mnemonic";

export type SecretFieldOption = {
  label: string;
  value: string;
};

export type SecretFieldDefinition = {
  id: string;
  label: string;
  kind: SecretFieldKind;
  required?: boolean;
  sensitive?: boolean;
  copyable?: boolean;
  placeholder?: string;
  options?: SecretFieldOption[];
  hidden?: boolean;
  generate?: "random";
  uploadAccept?: string;
  visibleWhen?: { fieldId: string; value: string };
};

export type SecretTemplate = {
  id: string;
  name: string;
  description: string;
  fields: SecretFieldDefinition[];
};

export type VaultSecretData = {
  fields: Record<string, string>;
  notes: string;
};

export type PrivacyMetadata = {
  salt: string;
  iterations: number;
};

export type PrivacyEnvelope = {
  version: number;
  salt: string;
  iterations: number;
  iv: string;
  ciphertext: string;
};

export type PrivacyUpdate = {
  enabled: boolean;
  currentKey?: string;
  key?: string;
  salt?: string;
  iterations?: number;
};

export type VaultItem = {
  groupId?: string | null;
  id: string;
  name: string;
  type: string;
  provider: string;
  category: string;
  tags: string[];
  favorite: boolean;
  privacy: PrivacyMetadata | null;
  deletedAt: number | null;
  createdAt: number;
  updatedAt: number;
};

export type VaultItemPage = {
  items: VaultItem[];
  nextCursor: string | null;
};

export type ItemInput = {
  groupId?: string | null;
  keys?: Record<string, string>;
  revision?: number;
  name: string;
  type: string;
  provider?: string;
  category?: string;
  tags?: string[];
  favorite?: boolean;
  secretData?: VaultSecretData;
  privacy?: PrivacyUpdate;
};
