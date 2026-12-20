-- Operator-applied. Missing rows are existing mail awaiting lazy backfill.
CREATE TABLE IF NOT EXISTS unified_reader_v1(email_id INTEGER PRIMARY KEY, revision TEXT NOT NULL DEFAULT (hex(randomblob(16))), visible TEXT);
CREATE TRIGGER IF NOT EXISTS reader_insert_v1 AFTER INSERT ON email BEGIN INSERT OR REPLACE INTO unified_reader_v1(email_id) VALUES(NEW.email_id); END;
CREATE TRIGGER IF NOT EXISTS reader_update_v1 AFTER UPDATE OF content,is_del,type,user_id,account_id,email_id ON email BEGIN DELETE FROM unified_reader_v1 WHERE email_id=OLD.email_id; INSERT OR REPLACE INTO unified_reader_v1(email_id) VALUES(NEW.email_id); END;
CREATE TRIGGER IF NOT EXISTS reader_delete_v1 AFTER DELETE ON email BEGIN DELETE FROM unified_reader_v1 WHERE email_id=OLD.email_id; END;
