-- 004_milestone2_operational_core.sql
-- Additive Milestone 2 schema for Content Groups, Versioned Templates,
-- Equipment, HACCP Temperature Logs, Corrective Action History, and Owner Revisions.
-- Preserves all existing Milestone 1 tables, data, and audit triggers.

-- 1. Content Groups (Organization-level reusable template collections)
CREATE TABLE IF NOT EXISTS content_groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  name VARCHAR(150) NOT NULL,
  description TEXT,
  status VARCHAR(30) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by_user_id UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_content_groups_org ON content_groups(organization_id);

-- 2. Enhance content_templates with Content Group linkage and description
ALTER TABLE content_templates
  ADD COLUMN IF NOT EXISTS content_group_id UUID REFERENCES content_groups(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS description TEXT,
  ADD COLUMN IF NOT EXISTS current_version_id UUID;

CREATE INDEX IF NOT EXISTS idx_templates_group ON content_templates(content_group_id);

-- 3. Optional Equipment per Location
CREATE TABLE IF NOT EXISTS equipment (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  location_id UUID NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  name VARCHAR(150) NOT NULL,
  equipment_type VARCHAR(80) NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_equipment_org_loc ON equipment(organization_id, location_id);

-- 4. Enhance log_entries with canonical HACCP temperature & amendment/void metadata
ALTER TABLE log_entries
  ADD COLUMN IF NOT EXISTS template_id UUID REFERENCES content_templates(id),
  ADD COLUMN IF NOT EXISTS equipment_id UUID REFERENCES equipment(id),
  ADD COLUMN IF NOT EXISTS measurement_type VARCHAR(50),
  ADD COLUMN IF NOT EXISTS canonical_reading NUMERIC(10, 4),
  ADD COLUMN IF NOT EXISTS canonical_unit VARCHAR(10) DEFAULT 'C',
  ADD COLUMN IF NOT EXISTS result_status VARCHAR(30) CHECK (result_status IN ('PASS', 'OUT_OF_RANGE')),
  ADD COLUMN IF NOT EXISTS corrective_action_status VARCHAR(30),
  ADD COLUMN IF NOT EXISTS amended_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS amended_by_user_id UUID REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS voided_by_user_id UUID REFERENCES users(id);

CREATE INDEX IF NOT EXISTS idx_log_entries_template ON log_entries(template_id);
CREATE INDEX IF NOT EXISTS idx_log_entries_result_status ON log_entries(organization_id, location_id, result_status);

-- 5. Controlled Revision History for Owner Amendments (preserves original evidence)
CREATE TABLE IF NOT EXISTS log_entry_revisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  location_id UUID NOT NULL REFERENCES locations(id) ON DELETE RESTRICT,
  log_entry_id UUID NOT NULL REFERENCES log_entries(id) ON DELETE RESTRICT,
  revision_number INTEGER NOT NULL,
  previous_values JSONB NOT NULL,
  new_values JSONB NOT NULL,
  reason TEXT NOT NULL,
  actor_user_id UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (log_entry_id, revision_number)
);
CREATE INDEX IF NOT EXISTS idx_log_revisions_entry ON log_entry_revisions(log_entry_id);

-- 6. Enhance corrective_actions for Milestone 2 workflow
ALTER TABLE corrective_actions
  ADD COLUMN IF NOT EXISTS action_type VARCHAR(100),
  ADD COLUMN IF NOT EXISTS original_reading NUMERIC(10, 2),
  ADD COLUMN IF NOT EXISTS original_unit VARCHAR(10),
  ADD COLUMN IF NOT EXISTS corrected_reading NUMERIC(10, 2),
  ADD COLUMN IF NOT EXISTS corrected_unit VARCHAR(10),
  ADD COLUMN IF NOT EXISTS follow_up_required BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS follow_up_due_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS resolution_notes TEXT,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE corrective_actions DROP CONSTRAINT IF EXISTS corrective_actions_status_check;
ALTER TABLE corrective_actions
  ADD CONSTRAINT corrective_actions_status_check
  CHECK (status IN ('OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED', 'open', 'in_progress', 'resolved', 'closed', 'escalated'));

-- 7. Corrective Action Status Change History (append-only)
CREATE TABLE IF NOT EXISTS corrective_action_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  location_id UUID NOT NULL REFERENCES locations(id) ON DELETE RESTRICT,
  corrective_action_id UUID NOT NULL REFERENCES corrective_actions(id) ON DELETE RESTRICT,
  previous_status VARCHAR(30),
  new_status VARCHAR(30) NOT NULL,
  notes TEXT,
  actor_user_id UUID REFERENCES users(id),
  actor_staff_id UUID REFERENCES staff(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ca_history_ca ON corrective_action_history(corrective_action_id);

-- 8. Mark haccp_logs implemented in module registry & backfill store_modules for existing locations
UPDATE modules SET is_implemented = TRUE WHERE module_key = 'haccp_logs';

INSERT INTO store_modules (organization_id, location_id, module_key, is_enabled)
SELECT l.organization_id, l.id, m.module_key, m.default_enabled
FROM locations l
CROSS JOIN modules m
ON CONFLICT (location_id, module_key) DO NOTHING;
