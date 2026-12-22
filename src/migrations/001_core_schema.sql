-- 001_core_schema.sql
-- QSR Operations Core PostgreSQL 16 Schema
-- All tenant data is strictly scoped by organization_id and location_id.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Organizations
CREATE TABLE IF NOT EXISTS organizations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(150) NOT NULL,
  slug VARCHAR(150) NOT NULL UNIQUE,
  timezone VARCHAR(100) NOT NULL DEFAULT 'America/New_York',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Locations
CREATE TABLE IF NOT EXISTS locations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  store_name VARCHAR(150) NOT NULL,
  store_number VARCHAR(50) NOT NULL,
  brand_tag VARCHAR(100),
  timezone VARCHAR(100) NOT NULL DEFAULT 'America/New_York',
  address TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, store_number)
);
CREATE INDEX IF NOT EXISTS idx_locations_org ON locations(organization_id);

-- 3. Users (Authentication accounts)
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email VARCHAR(255) NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  first_name VARCHAR(100) NOT NULL,
  last_name VARCHAR(100) NOT NULL,
  initials VARCHAR(10) NOT NULL,
  mfa_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  mfa_secret TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. Roles & Permissions
CREATE TABLE IF NOT EXISTS roles (
  key VARCHAR(50) PRIMARY KEY,
  display_name VARCHAR(100) NOT NULL,
  description TEXT NOT NULL,
  hierarchy_level INTEGER NOT NULL,
  is_system BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS permissions (
  key VARCHAR(100) PRIMARY KEY,
  description TEXT NOT NULL,
  category VARCHAR(50) NOT NULL
);

CREATE TABLE IF NOT EXISTS role_permissions (
  role_key VARCHAR(50) NOT NULL REFERENCES roles(key) ON DELETE CASCADE,
  permission_key VARCHAR(100) NOT NULL REFERENCES permissions(key) ON DELETE CASCADE,
  PRIMARY KEY (role_key, permission_key)
);

-- 5. Organization Memberships
CREATE TABLE IF NOT EXISTS organization_memberships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_key VARCHAR(50) NOT NULL REFERENCES roles(key),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_org_memberships_user ON organization_memberships(user_id);
CREATE INDEX IF NOT EXISTS idx_org_memberships_org ON organization_memberships(organization_id);

-- 6. Staff (Operational identities within an organization, may or may not have a user login)
CREATE TABLE IF NOT EXISTS staff (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  first_name VARCHAR(100) NOT NULL,
  last_name VARCHAR(100) NOT NULL,
  initials VARCHAR(10) NOT NULL,
  email VARCHAR(255),
  pin_hash TEXT,
  pin_updated_at TIMESTAMPTZ,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_staff_org ON staff(organization_id);

-- 7. Staff Location Assignments (supports different roles per location)
CREATE TABLE IF NOT EXISTS staff_location_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  staff_id UUID NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  location_id UUID NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  role_key VARCHAR(50) NOT NULL REFERENCES roles(key),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (staff_id, location_id)
);
CREATE INDEX IF NOT EXISTS idx_staff_loc_org ON staff_location_assignments(organization_id);
CREATE INDEX IF NOT EXISTS idx_staff_loc_location ON staff_location_assignments(location_id);

-- 8. Devices & Pairing Tokens
CREATE TABLE IF NOT EXISTS devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  location_id UUID NOT NULL REFERENCES locations(id) ON DELETE RESTRICT,
  device_name VARCHAR(150) NOT NULL,
  device_mode VARCHAR(30) NOT NULL CHECK (device_mode IN ('shared', 'personal')),
  device_token_hash TEXT,
  status VARCHAR(30) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'revoked')),
  last_sync_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_devices_org_loc ON devices(organization_id, location_id);

CREATE TABLE IF NOT EXISTS device_pairing_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  device_id UUID NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_by_user_id UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 9. Module Registry & Store Activation
CREATE TABLE IF NOT EXISTS modules (
  module_key VARCHAR(80) PRIMARY KEY,
  display_name VARCHAR(120) NOT NULL,
  description TEXT NOT NULL,
  default_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  is_implemented BOOLEAN NOT NULL DEFAULT FALSE,
  dependencies JSONB NOT NULL DEFAULT '[]'::jsonb,
  permissions JSONB NOT NULL DEFAULT '[]'::jsonb,
  navigation JSONB NOT NULL DEFAULT '{}'::jsonb,
  offline_compatible BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS store_modules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  location_id UUID NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  module_key VARCHAR(80) NOT NULL REFERENCES modules(module_key),
  is_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (location_id, module_key)
);
CREATE INDEX IF NOT EXISTS idx_store_modules_org ON store_modules(organization_id);

-- 10. Content Group Templates
CREATE TABLE IF NOT EXISTS content_templates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  module_key VARCHAR(80) NOT NULL REFERENCES modules(module_key),
  name VARCHAR(150) NOT NULL,
  category VARCHAR(80) NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'disabled', 'archived')),
  created_by_user_id UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_templates_org ON content_templates(organization_id);

CREATE TABLE IF NOT EXISTS template_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  template_id UUID NOT NULL REFERENCES content_templates(id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL,
  schema_definition JSONB NOT NULL,
  published_at TIMESTAMPTZ,
  created_by_user_id UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (template_id, version_number)
);

CREATE TABLE IF NOT EXISTS template_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  template_id UUID NOT NULL REFERENCES content_templates(id) ON DELETE CASCADE,
  location_id UUID NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (template_id, location_id)
);

-- 11. Operational Log Entries & Corrective Actions
CREATE TABLE IF NOT EXISTS log_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  location_id UUID NOT NULL REFERENCES locations(id) ON DELETE RESTRICT,
  module_key VARCHAR(80) NOT NULL REFERENCES modules(module_key),
  template_version_id UUID REFERENCES template_versions(id),
  staff_id UUID REFERENCES staff(id),
  device_id UUID REFERENCES devices(id),
  task_type VARCHAR(100) NOT NULL,
  reading_value NUMERIC(10, 2),
  measurement_unit VARCHAR(10),
  configured_threshold JSONB,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_exception BOOLEAN NOT NULL DEFAULT FALSE,
  status VARCHAR(30) NOT NULL DEFAULT 'finalized' CHECK (status IN ('finalized', 'amended', 'voided')),
  device_captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  server_received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sync_operation_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_log_entries_org_loc ON log_entries(organization_id, location_id);
CREATE INDEX IF NOT EXISTS idx_log_entries_sync_op ON log_entries(sync_operation_id);

CREATE TABLE IF NOT EXISTS corrective_actions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  location_id UUID NOT NULL REFERENCES locations(id) ON DELETE RESTRICT,
  log_entry_id UUID NOT NULL REFERENCES log_entries(id) ON DELETE RESTRICT,
  staff_id UUID REFERENCES staff(id),
  action_taken TEXT NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'escalated')),
  resolved_by_staff_id UUID REFERENCES staff(id),
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_corrective_org_loc ON corrective_actions(organization_id, location_id);

-- 12. Append-Only Audit Log
CREATE TABLE IF NOT EXISTS entry_audit_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID REFERENCES organizations(id) ON DELETE RESTRICT,
  location_id UUID REFERENCES locations(id) ON DELETE RESTRICT,
  module_key VARCHAR(80),
  target_table VARCHAR(100) NOT NULL,
  target_record_id UUID,
  action_type VARCHAR(50) NOT NULL,
  original_values JSONB,
  new_values JSONB,
  actor_user_id UUID REFERENCES users(id),
  actor_staff_id UUID REFERENCES staff(id),
  reason TEXT,
  server_timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_audit_org ON entry_audit_log(organization_id);
CREATE INDEX IF NOT EXISTS idx_audit_target ON entry_audit_log(target_record_id);

-- 13. Idempotent Offline Sync Operations
CREATE TABLE IF NOT EXISTS sync_operations (
  operation_id UUID PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  location_id UUID NOT NULL REFERENCES locations(id) ON DELETE RESTRICT,
  device_id UUID REFERENCES devices(id),
  staff_id UUID REFERENCES staff(id),
  module_key VARCHAR(80) NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'processed',
  device_captured_at TIMESTAMPTZ NOT NULL,
  server_received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  result_record_id UUID
);

-- 14. System Settings (global installation state, e.g., setup lock)
CREATE TABLE IF NOT EXISTS system_settings (
  key VARCHAR(120) PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 15. Server-side Sessions & Auth Rate Limits
CREATE TABLE IF NOT EXISTS user_sessions (
  sid VARCHAR(255) PRIMARY KEY,
  sess JSONB NOT NULL,
  expire TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_sessions_expire ON user_sessions(expire);

CREATE TABLE IF NOT EXISTS auth_rate_limits (
  rate_key VARCHAR(255) PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
