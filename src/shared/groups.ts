import type { PrivacyMetadata, VaultItem } from './types';

export type VaultGroup = {
  id: string;
  parentId: string | null;
  name: string;
  privacy: PrivacyMetadata | null;
  deletedAt: number | null;
  updatedAt: number;
};
export type GroupKeys = Record<string, string>;
export type VaultListing = {
  groups: VaultGroup[];
  tree: VaultGroup[];
  items: VaultItem[];
  nextCursor: string | null;
  revision: number;
};
