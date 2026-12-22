-- 003_audit_immutability.sql
-- Enforces append-only protection on entry_audit_log at the database level.

CREATE OR REPLACE FUNCTION prevent_audit_log_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'entry_audit_log is append-only; UPDATE and DELETE operations are prohibited';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_prevent_audit_log_update ON entry_audit_log;
CREATE TRIGGER trg_prevent_audit_log_update
  BEFORE UPDATE ON entry_audit_log
  FOR EACH ROW
  EXECUTE FUNCTION prevent_audit_log_mutation();

DROP TRIGGER IF EXISTS trg_prevent_audit_log_delete ON entry_audit_log;
CREATE TRIGGER trg_prevent_audit_log_delete
  BEFORE DELETE ON entry_audit_log
  FOR EACH ROW
  EXECUTE FUNCTION prevent_audit_log_mutation();
