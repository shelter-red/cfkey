-- Per-record privacy protection. Rows with privacy_salt are encrypted with a
-- key derived from the user's privacy password before the normal master key
-- wraps the envelope. Existing rows remain unprotected.
ALTER TABLE vault_item ADD COLUMN privacy_salt TEXT;
ALTER TABLE vault_item ADD COLUMN privacy_iterations INTEGER;
