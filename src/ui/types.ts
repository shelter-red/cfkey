export type SessionState = {
  ready: boolean;
  required: string[];
  missing: string[];
  authenticated: boolean;
};

export type ViewMode = "all" | "favorites" | "trash";

export type FormState = {
  id: string;
  name: string;
  type: string;
  provider: string;
  category: string;
  tags: string;
  favorite: boolean;
  fields: Record<string, string>;
  notes: string;
  privacyEnabled: boolean;
  originalPrivacy: boolean;
  privacyPassword: string;
  privacyPasswordConfirm: string;
};

export type SelectOption = { label: string; value: string };

export type ImportSample = { name: string; type: string; conflict: boolean };

export type ImportPreview = {
  itemCount: number;
  groupCount: number;
  conflicting: number;
  sample: ImportSample[];
};

export type ImportResult = {
  created: number;
  overwritten: number;
  failed: number;
};
