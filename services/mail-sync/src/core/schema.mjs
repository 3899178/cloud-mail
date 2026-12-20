export const schema = `
CREATE TABLE IF NOT EXISTS owner_state (
  owner_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, suspended INTEGER NOT NULL CHECK(suspended IN (0,1))
) STRICT;
CREATE TABLE IF NOT EXISTS accounts (
  owner_id TEXT NOT NULL, id TEXT NOT NULL, provider TEXT NOT NULL, address TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', error_code TEXT, created_at INTEGER NOT NULL,
  PRIMARY KEY(owner_id,id)
) STRICT;
CREATE TABLE IF NOT EXISTS owner_paused_accounts (
  owner_id TEXT NOT NULL, account_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status<>'paused'), error_code TEXT,
  PRIMARY KEY(owner_id,account_id),
  FOREIGN KEY(owner_id,account_id) REFERENCES accounts(owner_id,id) ON DELETE CASCADE
) STRICT;
-- Older clients can try to resume during a downgrade. Refuse the transition
-- until a signed owner restoration has committed in the compatible service.
CREATE TRIGGER IF NOT EXISTS owner_block_resume BEFORE UPDATE OF status ON accounts
WHEN NEW.status<>'paused' AND EXISTS (
  SELECT 1 FROM owner_state WHERE owner_id=NEW.owner_id AND suspended=1
)
BEGIN SELECT RAISE(ABORT,'OWNER_SUSPENDED'); END;
CREATE TRIGGER IF NOT EXISTS owner_block_binding BEFORE INSERT ON accounts
WHEN EXISTS (SELECT 1 FROM owner_state WHERE owner_id=NEW.owner_id AND suspended=1)
BEGIN SELECT RAISE(ABORT,'OWNER_SUSPENDED'); END;
CREATE TABLE IF NOT EXISTS external_account_preferences (
  owner_id TEXT NOT NULL, account_id TEXT NOT NULL,
  alias TEXT NOT NULL, group_name TEXT NOT NULL,
  pinned INTEGER NOT NULL CHECK(pinned IN (0,1)), revision INTEGER NOT NULL CHECK(revision>0),
  PRIMARY KEY(owner_id,account_id),
  FOREIGN KEY(owner_id,account_id) REFERENCES accounts(owner_id,id) ON DELETE CASCADE
) STRICT;
CREATE TABLE IF NOT EXISTS sync_health (
  owner_id TEXT NOT NULL, account_id TEXT NOT NULL, attempted INTEGER NOT NULL,
  succeeded INTEGER, failed INTEGER, retry_at INTEGER, failures INTEGER NOT NULL DEFAULT 0, phase TEXT NOT NULL,
  PRIMARY KEY(owner_id,account_id),
  FOREIGN KEY(owner_id,account_id) REFERENCES accounts(owner_id,id) ON DELETE CASCADE
) STRICT;
CREATE TABLE IF NOT EXISTS oversized_messages (
  owner_id TEXT NOT NULL, account_id TEXT NOT NULL, source_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
  PRIMARY KEY(owner_id,account_id,source_id),
  FOREIGN KEY(owner_id,account_id) REFERENCES accounts(owner_id,id) ON DELETE CASCADE
) STRICT;
CREATE TABLE IF NOT EXISTS credentials (
  owner_id TEXT NOT NULL, account_id TEXT NOT NULL, kind TEXT NOT NULL, envelope TEXT NOT NULL,
  PRIMARY KEY(owner_id,account_id,kind),
  FOREIGN KEY(owner_id,account_id) REFERENCES accounts(owner_id,id) ON DELETE CASCADE
) STRICT;
CREATE TABLE IF NOT EXISTS messages (
  owner_id TEXT NOT NULL, account_id TEXT NOT NULL, ref TEXT NOT NULL, source_id TEXT NOT NULL,
  received_at INTEGER NOT NULL, subject TEXT NOT NULL, sender TEXT NOT NULL, text_body TEXT NOT NULL,
  html_body TEXT NOT NULL, unread INTEGER NOT NULL, folder TEXT NOT NULL,
  PRIMARY KEY(owner_id,ref), UNIQUE(owner_id,account_id,source_id),
  FOREIGN KEY(owner_id,account_id) REFERENCES accounts(owner_id,id) ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS message_page ON messages(owner_id,received_at DESC,ref DESC);
CREATE TABLE IF NOT EXISTS reader_body_v1 (
  owner_id TEXT NOT NULL, ref TEXT NOT NULL, visible TEXT NOT NULL,
  PRIMARY KEY(owner_id,ref), FOREIGN KEY(owner_id,ref) REFERENCES messages(owner_id,ref) ON DELETE CASCADE
) STRICT;
CREATE TRIGGER IF NOT EXISTS invalidate_reader_v1 AFTER UPDATE OF html_body ON messages
BEGIN DELETE FROM reader_body_v1 WHERE owner_id=OLD.owner_id AND ref=OLD.ref; END;
CREATE TABLE IF NOT EXISTS checkpoints (
  owner_id TEXT NOT NULL, account_id TEXT NOT NULL, folder TEXT NOT NULL, value TEXT NOT NULL,
  PRIMARY KEY(owner_id,account_id,folder),
  FOREIGN KEY(owner_id,account_id) REFERENCES accounts(owner_id,id) ON DELETE CASCADE
) STRICT;
CREATE TABLE IF NOT EXISTS operations (
  owner_id TEXT NOT NULL, id TEXT NOT NULL, account_id TEXT NOT NULL, ref TEXT,
  kind TEXT NOT NULL, state TEXT NOT NULL, error_code TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY(owner_id,id), FOREIGN KEY(owner_id,account_id) REFERENCES accounts(owner_id,id) ON DELETE CASCADE
) STRICT;
CREATE TABLE IF NOT EXISTS send_requests (
  owner_id TEXT NOT NULL, account_id TEXT NOT NULL, request_id TEXT NOT NULL,
  operation_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
  PRIMARY KEY(owner_id,account_id,request_id),
  FOREIGN KEY(owner_id,operation_id) REFERENCES operations(owner_id,id) ON DELETE CASCADE
) STRICT;
CREATE TABLE IF NOT EXISTS reply_addresses (
  owner_id TEXT NOT NULL, ref TEXT NOT NULL, address TEXT NOT NULL,
  PRIMARY KEY(owner_id,ref), FOREIGN KEY(owner_id,ref) REFERENCES messages(owner_id,ref) ON DELETE CASCADE
) STRICT;
CREATE TABLE IF NOT EXISTS devices (
  owner_id TEXT NOT NULL, id TEXT NOT NULL, label TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER,
  PRIMARY KEY(owner_id,id)
) STRICT;
CREATE TABLE IF NOT EXISTS device_enrollments (
  code_hash TEXT PRIMARY KEY, owner_id TEXT NOT NULL, label TEXT NOT NULL,
  challenge TEXT NOT NULL, session_hash TEXT NOT NULL, expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS device_enrollment_expiry ON device_enrollments(expires_at);
CREATE TABLE IF NOT EXISTS device_sessions (
  owner_id TEXT NOT NULL, device_id TEXT NOT NULL, session_hash TEXT NOT NULL,
  initial_cursor INTEGER NOT NULL,
  PRIMARY KEY(owner_id,device_id),
  FOREIGN KEY(owner_id,device_id) REFERENCES devices(owner_id,id) ON DELETE CASCADE
) STRICT;
CREATE TABLE IF NOT EXISTS revoked_device_sessions (
  owner_id TEXT NOT NULL, session_hash TEXT NOT NULL, expires_at INTEGER NOT NULL,
  PRIMARY KEY(owner_id,session_hash)
) STRICT;
CREATE INDEX IF NOT EXISTS revoked_device_session_expiry ON revoked_device_sessions(expires_at);
CREATE TABLE IF NOT EXISTS assertion_nonces (
  owner_id TEXT NOT NULL, nonce TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY(owner_id,nonce)
) STRICT;
CREATE INDEX IF NOT EXISTS assertion_expiry ON assertion_nonces(expires_at);
CREATE TABLE IF NOT EXISTS attachment_writes (
  owner_id TEXT NOT NULL, account_id TEXT NOT NULL, id TEXT NOT NULL,
  PRIMARY KEY(owner_id,account_id,id),
  FOREIGN KEY(owner_id,account_id) REFERENCES accounts(owner_id,id) ON DELETE CASCADE
) STRICT;
CREATE TABLE IF NOT EXISTS attachments (
  owner_id TEXT NOT NULL, account_id TEXT NOT NULL, ref TEXT NOT NULL, id TEXT NOT NULL,
  filename TEXT NOT NULL, content_type TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL,
  PRIMARY KEY(owner_id,ref,id),
  FOREIGN KEY(owner_id,ref) REFERENCES messages(owner_id,ref) ON DELETE CASCADE
) STRICT;
CREATE TABLE IF NOT EXISTS source_catalog (
  owner_id TEXT NOT NULL, account_id TEXT NOT NULL, location TEXT NOT NULL, value TEXT NOT NULL,
  PRIMARY KEY(owner_id,account_id,location), FOREIGN KEY(owner_id,account_id) REFERENCES accounts(owner_id,id) ON DELETE CASCADE
) STRICT;
CREATE TABLE IF NOT EXISTS hydration_journal (
  owner_id TEXT NOT NULL, account_id TEXT NOT NULL, source_id TEXT NOT NULL, value TEXT NOT NULL,
  PRIMARY KEY(owner_id,account_id,source_id), FOREIGN KEY(owner_id,account_id) REFERENCES accounts(owner_id,id) ON DELETE CASCADE
) STRICT;
CREATE TABLE IF NOT EXISTS message_ready (
  owner_id TEXT NOT NULL, ref TEXT NOT NULL, PRIMARY KEY(owner_id,ref), FOREIGN KEY(owner_id,ref) REFERENCES messages(owner_id,ref) ON DELETE CASCADE
) STRICT;
CREATE TABLE IF NOT EXISTS notification_arrivals (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, owner_id TEXT NOT NULL, ref TEXT NOT NULL,
  UNIQUE(owner_id,ref),
  FOREIGN KEY(owner_id,ref) REFERENCES messages(owner_id,ref) ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS notification_owner_seq ON notification_arrivals(owner_id,seq);
CREATE TRIGGER IF NOT EXISTS notification_message_ready
AFTER INSERT ON message_ready
BEGIN
  INSERT INTO notification_arrivals(owner_id,ref) VALUES(new.owner_id,new.ref)
  ON CONFLICT(owner_id,ref) DO NOTHING;
END;
CREATE TABLE IF NOT EXISTS completed_sweeps (
  owner_id TEXT NOT NULL, account_id TEXT NOT NULL, id TEXT NOT NULL, targets TEXT NOT NULL,
  PRIMARY KEY(owner_id,account_id,id), FOREIGN KEY(owner_id,account_id) REFERENCES accounts(owner_id,id) ON DELETE CASCADE
) STRICT;
CREATE TABLE IF NOT EXISTS oauth_states (
  state_hash TEXT PRIMARY KEY, owner_id TEXT NOT NULL, account_id TEXT NOT NULL, expires_at INTEGER NOT NULL, envelope TEXT NOT NULL,
  FOREIGN KEY(owner_id,account_id) REFERENCES accounts(owner_id,id) ON DELETE CASCADE
) STRICT;
CREATE TABLE IF NOT EXISTS sync_baselines (
  owner_id TEXT NOT NULL, account_id TEXT NOT NULL, baseline_at INTEGER NOT NULL,
  PRIMARY KEY(owner_id,account_id), FOREIGN KEY(owner_id,account_id) REFERENCES accounts(owner_id,id) ON DELETE CASCADE
) STRICT;
PRAGMA user_version=1;
`;
