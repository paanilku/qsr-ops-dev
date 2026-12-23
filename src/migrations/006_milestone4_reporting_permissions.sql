-- 006_milestone4_reporting_permissions.sql
-- Additive Milestone 4 schema: Inspector role, GM audit.view permission,
-- inspector_pdf module activation status, and reporting performance indexes.
-- Preserves all existing data, roles, assignments, and entry_audit_log immutability.

-- 1. Dedicated Inspector Role (read-only compliance & reporting)
INSERT INTO roles (key, display_name, description, hierarchy_level, is_system) VALUES
  ('inspector', 'Inspector', 'Read-only compliance inspection, reporting, export, and audit trail review for assigned locations.', 30, TRUE)
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions (role_key, permission_key) VALUES
  ('inspector', 'location.view'),
  ('inspector', 'logs.view'),
  ('inspector', 'reports.view'),
  ('inspector', 'reports.export'),
  ('inspector', 'audit.view')
ON CONFLICT DO NOTHING;

-- 2. Grant audit.view to existing GM role (scoped to authorized org & assigned locations)
INSERT INTO role_permissions (role_key, permission_key) VALUES
  ('gm', 'audit.view')
ON CONFLICT DO NOTHING;

-- 3. Mark inspector_pdf module implemented in registry (preserves store_modules activation)
UPDATE modules SET is_implemented = TRUE WHERE module_key = 'inspector_pdf';

-- 4. Reporting performance indexes
CREATE INDEX IF NOT EXISTS idx_log_entries_org_loc_received
  ON log_entries(organization_id, location_id, server_received_at DESC);

CREATE INDEX IF NOT EXISTS idx_log_entries_org_received
  ON log_entries(organization_id, server_received_at DESC);

CREATE INDEX IF NOT EXISTS idx_ca_org_loc_created
  ON corrective_actions(organization_id, location_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_org_ts
  ON entry_audit_log(organization_id, server_timestamp DESC);

CREATE INDEX IF NOT EXISTS idx_audit_org_loc_ts
  ON entry_audit_log(organization_id, location_id, server_timestamp DESC);
