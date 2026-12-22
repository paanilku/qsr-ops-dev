-- 002_seed_roles_permissions.sql
-- Seeds system roles, permissions, and module registry contracts.
-- NOTE: Zero organizations, zero locations, zero employees, zero operational records.

INSERT INTO roles (key, display_name, description, hierarchy_level, is_system) VALUES
  ('owner',  'Owner',           'Full organization control, billing, setup, void/amend finalized records.', 100, TRUE),
  ('gm',     'General Manager', 'Manage permitted location operations, staff workflows, and corrective actions.', 80, TRUE),
  ('lead',   'Shift Lead',      'Complete operational tasks, supervise shift workflows, escalate exceptions.', 60, TRUE),
  ('staff',  'Staff',           'Complete assigned tasks, submit temperature readings and checklists.', 40, TRUE),
  ('viewer', 'Viewer',          'Read-only access to permitted operational data and reports.', 20, TRUE)
ON CONFLICT (key) DO NOTHING;

INSERT INTO permissions (key, description, category) VALUES
  ('org.manage',           'Manage organization settings and details', 'organization'),
  ('org.create',           'Create new organizations', 'organization'),
  ('location.manage',      'Create, update, and deactivate locations', 'location'),
  ('location.view',        'View assigned locations', 'location'),
  ('staff.manage',         'Create and manage staff and location assignments', 'staff'),
  ('staff.pin.reset',      'Reset staff 4-digit PINs', 'staff'),
  ('roles.view',           'View roles and permission matrix', 'security'),
  ('devices.manage',       'Register, pair, and revoke devices', 'devices'),
  ('modules.configure',    'Enable and configure store modules', 'modules'),
  ('templates.manage',     'Create, publish, and assign content templates', 'templates'),
  ('logs.submit',          'Submit operational log entries', 'operations'),
  ('logs.view',            'View operational log entries', 'operations'),
  ('logs.amend',           'Amend finalized operational records (Owner only)', 'audit'),
  ('logs.void',            'Void finalized operational records (Owner only)', 'audit'),
  ('corrective.manage',    'Create and resolve corrective actions', 'operations'),
  ('reports.view',         'View inspector reports and compliance summaries', 'reports'),
  ('reports.export',       'Export PDF and CSV compliance reports', 'reports'),
  ('audit.view',           'View append-only entry audit history', 'audit')
ON CONFLICT (key) DO NOTHING;

-- Owner: all permissions
INSERT INTO role_permissions (role_key, permission_key)
SELECT 'owner', key FROM permissions
ON CONFLICT DO NOTHING;

-- General Manager: location ops, staff workflows, corrective actions, reports (NO void/amend, NO org/role/audit-alter)
INSERT INTO role_permissions (role_key, permission_key) VALUES
  ('gm', 'location.view'),
  ('gm', 'staff.manage'),
  ('gm', 'staff.pin.reset'),
  ('gm', 'logs.submit'),
  ('gm', 'logs.view'),
  ('gm', 'corrective.manage'),
  ('gm', 'reports.view'),
  ('gm', 'reports.export')
ON CONFLICT DO NOTHING;

-- Shift Lead: operational tasks, supervise, escalate
INSERT INTO role_permissions (role_key, permission_key) VALUES
  ('lead', 'location.view'),
  ('lead', 'logs.submit'),
  ('lead', 'logs.view'),
  ('lead', 'corrective.manage')
ON CONFLICT DO NOTHING;

-- Staff: submit tasks, temps, checklists, corrective actions
INSERT INTO role_permissions (role_key, permission_key) VALUES
  ('staff', 'location.view'),
  ('staff', 'logs.submit'),
  ('staff', 'logs.view'),
  ('staff', 'corrective.manage')
ON CONFLICT DO NOTHING;

-- Viewer: read-only
INSERT INTO role_permissions (role_key, permission_key) VALUES
  ('viewer', 'location.view'),
  ('viewer', 'logs.view'),
  ('viewer', 'reports.view')
ON CONFLICT DO NOTHING;

-- Module Registry Contracts (Default Enabled vs Future Module Keys)
INSERT INTO modules (module_key, display_name, description, default_enabled, is_implemented, offline_compatible) VALUES
  ('haccp_logs',         'HACCP Temperature Logs',   'Operational temperature logging with configurable thresholds and corrective actions.', TRUE, FALSE, TRUE),
  ('inspector_pdf',      'Inspector PDF & CSV',      'Compliance reporting and historical audit exports.', TRUE, FALSE, FALSE),
  ('checklists_daily',   'Daily Checklists',         'Daily opening, mid-shift, and closing checklists.', FALSE, FALSE, TRUE),
  ('checklists_weekly',  'Weekly Checklists',        'Weekly operational and sanitation checklists.', FALSE, FALSE, TRUE),
  ('checklists_monthly', 'Monthly Checklists',       'Monthly deep clean and compliance checklists.', FALSE, FALSE, TRUE),
  ('date_labels',        'Date-Code Labels',         'Prep and shelf-life date-code label workflows.', FALSE, FALSE, TRUE),
  ('maintenance_logs',   'Equipment Maintenance',    'Preventative maintenance and equipment issue logs.', FALSE, FALSE, TRUE),
  ('fire_safety',        'Fire Safety Checks',       'Fire suppression, extinguisher, and exit inspections.', FALSE, FALSE, TRUE),
  ('sensors_247',        '24/7 Sensor Alerts',       'Automated temperature sensor monitoring and alert rules.', FALSE, FALSE, FALSE),
  ('inventory_val',      'Inventory Valuation',      'Store inventory counts and valuation workflows.', FALSE, FALSE, FALSE)
ON CONFLICT (module_key) DO NOTHING;
