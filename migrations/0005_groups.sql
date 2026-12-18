-- Existing items remain at the root, with their original ciphertext and AAD.
CREATE TABLE vault_group (
  id TEXT PRIMARY KEY NOT NULL,
  parent_id TEXT REFERENCES vault_group(id) ON DELETE RESTRICT,
  crypto_id TEXT NOT NULL,
  box TEXT NOT NULL,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (id <> parent_id)
);
CREATE INDEX vault_group_parent_idx ON vault_group(parent_id, deleted_at);
ALTER TABLE vault_item ADD COLUMN group_id TEXT REFERENCES vault_group(id) ON DELETE RESTRICT;
ALTER TABLE vault_item ADD COLUMN crypto_id TEXT;
ALTER TABLE vault_item ADD COLUMN meta_box TEXT;
CREATE INDEX vault_item_group_idx ON vault_item(group_id, deleted_at, updated_at DESC, id DESC);

-- Writers compare the snapshot they authorized against this clock inside D1.batch.
-- The check constraint deliberately aborts the entire batch on stale writes.
CREATE TABLE vault_clock (id INTEGER PRIMARY KEY CHECK(id = 1), revision INTEGER NOT NULL CONSTRAINT vault_current CHECK(revision >= 0));
INSERT INTO vault_clock VALUES (1, 0);
CREATE TRIGGER group_added AFTER INSERT ON vault_group BEGIN UPDATE vault_clock SET revision = revision + 1; END;
CREATE TRIGGER group_changed AFTER UPDATE ON vault_group BEGIN UPDATE vault_clock SET revision = revision + 1; END;
CREATE TRIGGER group_removed AFTER DELETE ON vault_group BEGIN UPDATE vault_clock SET revision = revision + 1; END;
CREATE TRIGGER item_added AFTER INSERT ON vault_item BEGIN UPDATE vault_clock SET revision = revision + 1; END;
CREATE TRIGGER item_changed AFTER UPDATE ON vault_item BEGIN UPDATE vault_clock SET revision = revision + 1; END;
CREATE TRIGGER item_removed AFTER DELETE ON vault_item BEGIN UPDATE vault_clock SET revision = revision + 1; END;
