-- Apply once to the initialized D1 database. Keep the latest revision after ack.
CREATE TABLE IF NOT EXISTS owner_sync (owner_id INTEGER PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 1, suspended INTEGER NOT NULL CHECK(suspended IN (0,1)), pending INTEGER NOT NULL DEFAULT 1, attempted INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS owner_sync_pending ON owner_sync(pending,attempted,owner_id);
CREATE TRIGGER IF NOT EXISTS owner_sync_update AFTER UPDATE OF status,is_del ON user WHEN OLD.status<>NEW.status OR OLD.is_del<>NEW.is_del BEGIN INSERT INTO owner_sync(owner_id,suspended) VALUES(NEW.user_id,NEW.status<>0 OR NEW.is_del<>0) ON CONFLICT(owner_id) DO UPDATE SET suspended=excluded.suspended,revision=revision+1,pending=1,attempted=0; END;
CREATE TRIGGER IF NOT EXISTS owner_sync_delete AFTER DELETE ON user BEGIN INSERT INTO owner_sync(owner_id,suspended) VALUES(OLD.user_id,1) ON CONFLICT(owner_id) DO UPDATE SET suspended=1,revision=revision+1,pending=1,attempted=0; END;
INSERT OR IGNORE INTO owner_sync(owner_id,suspended) SELECT user_id,1 FROM user WHERE status<>0 OR is_del<>0;
