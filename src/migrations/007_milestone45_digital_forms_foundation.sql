-- 007_milestone45_digital_forms_foundation.sql
-- Additive Milestone 4.5.2 foundation for Multi-Brand Digital Food Safety Forms:
-- - Composite tenant/location/template-version uniqueness constraints for strict DB-level isolation
-- - Template lifecycle status support (draft, review, published, superseded, archived)
-- - Daily & weekly form_instances
-- - Independent AM/PM & employee form_signatures with org/location signer constraints
-- - Configurable reminder_rules & deduplicated reminder_events (ON DELETE RESTRICT for evidence preservation)
-- - Nullable form linkage on log_entries & authoritative follow-up log_entry linkage on corrective_actions
-- - Minimal form permissions (forms.submit, forms.approve)

-- 1. Permissions for form submission and manager approval
INSERT INTO permissions (key, description, category) VALUES
  ('forms.submit',  'Submit digital food safety form measurements and attestations', 'operations'),
  ('forms.approve', 'Digitally approve or reject completed food safety form periods', 'operations')
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions (role_key, permission_key) VALUES
  ('owner', 'forms.submit'),
  ('owner', 'forms.approve'),
  ('gm',    'forms.submit'),
  ('gm',    'forms.approve'),
  ('lead',  'forms.submit'),
  ('staff', 'forms.submit')
ON CONFLICT DO NOTHING;

-- 2. Composite unique keys on existing tables to enforce DB-level org, location, and template-version isolation
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_locations_id_org') THEN
    ALTER TABLE locations ADD CONSTRAINT uq_locations_id_org UNIQUE (id, organization_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_content_templates_id_org') THEN
    ALTER TABLE content_templates ADD CONSTRAINT uq_content_templates_id_org UNIQUE (id, organization_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_template_versions_id_org') THEN
    ALTER TABLE template_versions ADD CONSTRAINT uq_template_versions_id_org UNIQUE (id, organization_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_template_versions_id_tpl_org') THEN
    ALTER TABLE template_versions ADD CONSTRAINT uq_template_versions_id_tpl_org UNIQUE (id, template_id, organization_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_log_entries_id_org_loc') THEN
    ALTER TABLE log_entries ADD CONSTRAINT uq_log_entries_id_org_loc UNIQUE (id, organization_id, location_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_devices_id_org_loc') THEN
    ALTER TABLE devices ADD CONSTRAINT uq_devices_id_org_loc UNIQUE (id, organization_id, location_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_org_memberships_user_org') THEN
    ALTER TABLE organization_memberships ADD CONSTRAINT uq_org_memberships_user_org UNIQUE (user_id, organization_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_staff_loc_staff_loc_org') THEN
    ALTER TABLE staff_location_assignments ADD CONSTRAINT uq_staff_loc_staff_loc_org UNIQUE (staff_id, location_id, organization_id);
  END IF;
END $$;

-- 3. Extend template lifecycle statuses without breaking existing v1 records
ALTER TABLE content_templates DROP CONSTRAINT IF EXISTS content_templates_status_check;
ALTER TABLE content_templates
  ADD CONSTRAINT content_templates_status_check
  CHECK (status IN ('draft', 'review', 'published', 'superseded', 'disabled', 'archived'));

ALTER TABLE template_versions
  ADD COLUMN IF NOT EXISTS status VARCHAR(30) NOT NULL DEFAULT 'draft'
  CHECK (status IN ('draft', 'review', 'published', 'superseded', 'archived'));

UPDATE template_versions
SET status = 'published'
WHERE published_at IS NOT NULL AND status = 'draft';

-- 4. Daily & Weekly Form Instances
CREATE TABLE IF NOT EXISTS form_instances (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  location_id UUID NOT NULL,
  template_id UUID NOT NULL,
  template_version_id UUID NOT NULL,
  period_type VARCHAR(20) NOT NULL CHECK (period_type IN ('DAILY', 'WEEKLY')),
  period_start_date DATE NOT NULL,
  period_end_date DATE NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'OPEN'
    CHECK (status IN ('OPEN', 'IN_PROGRESS', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'VOIDED')),
  created_by_user_id UUID REFERENCES users(id),
  created_by_staff_id UUID REFERENCES staff(id),
  submitted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (period_end_date >= period_start_date),
  CONSTRAINT uq_form_instances_id_org_loc UNIQUE (id, organization_id, location_id),
  CONSTRAINT uq_form_instances_id_org_loc_ver UNIQUE (id, organization_id, location_id, template_version_id),
  CONSTRAINT fk_form_instances_loc_org
    FOREIGN KEY (location_id, organization_id) REFERENCES locations(id, organization_id) ON DELETE RESTRICT,
  CONSTRAINT fk_form_instances_tpl_org
    FOREIGN KEY (template_id, organization_id) REFERENCES content_templates(id, organization_id) ON DELETE RESTRICT,
  CONSTRAINT fk_form_instances_ver_tpl_org
    FOREIGN KEY (template_version_id, template_id, organization_id)
    REFERENCES template_versions(id, template_id, organization_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_form_instances_active_schedule
  ON form_instances(organization_id, location_id, template_id, period_type, period_start_date)
  WHERE status != 'VOIDED';

CREATE INDEX IF NOT EXISTS idx_form_instances_org_loc_date
  ON form_instances(organization_id, location_id, period_start_date DESC);

-- 5. Form Signatures (Employee Attestations & Independent AM/PM Manager Approvals)
CREATE TABLE IF NOT EXISTS form_signatures (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  location_id UUID NOT NULL,
  form_instance_id UUID NOT NULL,
  template_version_id UUID NOT NULL,
  signature_role VARCHAR(40) NOT NULL CHECK (signature_role IN ('EMPLOYEE_ATTESTATION', 'MANAGER_APPROVAL')),
  period_key VARCHAR(40) NOT NULL DEFAULT 'ALL',
  actor_user_id UUID REFERENCES users(id),
  actor_staff_id UUID REFERENCES staff(id),
  actor_role_key VARCHAR(50),
  device_id UUID,
  decision VARCHAR(30) NOT NULL CHECK (decision IN ('ATTESTED', 'APPROVED', 'REJECTED')),
  document_hash CHAR(64) NOT NULL,
  is_current BOOLEAN NOT NULL DEFAULT TRUE,
  superseded_reason TEXT,
  superseded_at TIMESTAMPTZ,
  drawn_signature_svg TEXT,
  signed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (actor_user_id IS NOT NULL OR actor_staff_id IS NOT NULL),
  CONSTRAINT fk_form_sig_instance_ver
    FOREIGN KEY (form_instance_id, organization_id, location_id, template_version_id)
    REFERENCES form_instances(id, organization_id, location_id, template_version_id) ON DELETE RESTRICT,
  CONSTRAINT fk_form_sig_actor_user_org
    FOREIGN KEY (actor_user_id, organization_id)
    REFERENCES organization_memberships(user_id, organization_id) ON DELETE RESTRICT,
  CONSTRAINT fk_form_sig_actor_staff_loc
    FOREIGN KEY (actor_staff_id, location_id, organization_id)
    REFERENCES staff_location_assignments(staff_id, location_id, organization_id) ON DELETE RESTRICT,
  CONSTRAINT fk_form_sig_device
    FOREIGN KEY (device_id, organization_id, location_id)
    REFERENCES devices(id, organization_id, location_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_form_sig_current_manager_period
  ON form_signatures(form_instance_id, signature_role, period_key)
  WHERE is_current = TRUE AND signature_role = 'MANAGER_APPROVAL';

CREATE INDEX IF NOT EXISTS idx_form_signatures_instance
  ON form_signatures(form_instance_id, period_key, signed_at DESC);

-- 6. Reminder Rules (Configurable per Template & Location; soft-disabled via is_enabled)
CREATE TABLE IF NOT EXISTS reminder_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  location_id UUID,
  template_id UUID NOT NULL,
  template_version_id UUID,
  rule_key VARCHAR(80) NOT NULL,
  period_key VARCHAR(40) NOT NULL DEFAULT 'ALL',
  reminder_type VARCHAR(40) NOT NULL
    CHECK (reminder_type IN ('UPCOMING', 'DUE', 'OVERDUE', 'CORRECTIVE_ACTION_FOLLOWUP', 'SIGNATURE_PENDING')),
  cadence VARCHAR(20) NOT NULL CHECK (cadence IN ('DAILY', 'WEEKLY')),
  trigger_time_local TIME NOT NULL,
  due_time_local TIME NOT NULL,
  applicable_role VARCHAR(50) NOT NULL REFERENCES roles(key),
  is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_reminder_rules_id_org UNIQUE (id, organization_id),
  CONSTRAINT fk_reminder_rules_loc_org
    FOREIGN KEY (location_id, organization_id) REFERENCES locations(id, organization_id) ON DELETE RESTRICT,
  CONSTRAINT fk_reminder_rules_tpl_org
    FOREIGN KEY (template_id, organization_id) REFERENCES content_templates(id, organization_id) ON DELETE RESTRICT,
  CONSTRAINT fk_reminder_rules_ver_tpl_org
    FOREIGN KEY (template_version_id, template_id, organization_id)
    REFERENCES template_versions(id, template_id, organization_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_reminder_rules_scope
  ON reminder_rules(
    organization_id,
    COALESCE(location_id, '00000000-0000-0000-0000-000000000000'::uuid),
    template_id,
    rule_key,
    period_key,
    reminder_type
  );

-- 7. Reminder Events (Deterministic Deduplication; ON DELETE RESTRICT preserves historical compliance evidence)
CREATE TABLE IF NOT EXISTS reminder_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  location_id UUID NOT NULL,
  form_instance_id UUID,
  reminder_rule_id UUID NOT NULL,
  scheduled_occurrence DATE NOT NULL,
  period_key VARCHAR(40) NOT NULL DEFAULT 'ALL',
  reminder_stage VARCHAR(40) NOT NULL
    CHECK (reminder_stage IN ('UPCOMING', 'DUE', 'OVERDUE', 'CORRECTIVE_ACTION_FOLLOWUP', 'SIGNATURE_PENDING')),
  event_status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE'
    CHECK (event_status IN ('ACTIVE', 'COMPLETED', 'MISSED', 'ACKNOWLEDGED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  acknowledged_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  CONSTRAINT fk_reminder_events_loc_org
    FOREIGN KEY (location_id, organization_id) REFERENCES locations(id, organization_id) ON DELETE RESTRICT,
  CONSTRAINT fk_reminder_events_instance
    FOREIGN KEY (form_instance_id, organization_id, location_id)
    REFERENCES form_instances(id, organization_id, location_id) ON DELETE RESTRICT,
  CONSTRAINT fk_reminder_events_rule
    FOREIGN KEY (reminder_rule_id, organization_id)
    REFERENCES reminder_rules(id, organization_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_reminder_events_dedup
  ON reminder_events(
    organization_id,
    location_id,
    COALESCE(form_instance_id, '00000000-0000-0000-0000-000000000000'::uuid),
    reminder_rule_id,
    scheduled_occurrence,
    period_key,
    reminder_stage
  );

CREATE INDEX IF NOT EXISTS idx_reminder_events_active
  ON reminder_events(organization_id, location_id, event_status, scheduled_occurrence DESC);

-- 8. Additive Form Linkage on log_entries (preserves all existing records)
ALTER TABLE log_entries
  ADD COLUMN IF NOT EXISTS form_instance_id UUID,
  ADD COLUMN IF NOT EXISTS form_field_key VARCHAR(120),
  ADD COLUMN IF NOT EXISTS period_key VARCHAR(40);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_log_entries_form_instance') THEN
    ALTER TABLE log_entries
      ADD CONSTRAINT fk_log_entries_form_instance
      FOREIGN KEY (form_instance_id, organization_id, location_id)
      REFERENCES form_instances(id, organization_id, location_id) ON DELETE RESTRICT;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_log_entries_form_instance
  ON log_entries(form_instance_id, period_key, form_field_key)
  WHERE form_instance_id IS NOT NULL;

-- 9. Authoritative Follow-Up log_entry Linkage on corrective_actions (no duplicate reading/staff/time columns)
ALTER TABLE corrective_actions
  ADD COLUMN IF NOT EXISTS follow_up_log_entry_id UUID,
  ADD COLUMN IF NOT EXISTS closed_by_user_id UUID REFERENCES users(id);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_ca_follow_up_log_entry') THEN
    ALTER TABLE corrective_actions
      ADD CONSTRAINT fk_ca_follow_up_log_entry
      FOREIGN KEY (follow_up_log_entry_id, organization_id, location_id)
      REFERENCES log_entries(id, organization_id, location_id) ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_ca_closed_by_user_org') THEN
    ALTER TABLE corrective_actions
      ADD CONSTRAINT fk_ca_closed_by_user_org
      FOREIGN KEY (closed_by_user_id, organization_id)
      REFERENCES organization_memberships(user_id, organization_id) ON DELETE RESTRICT;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_ca_follow_up_log_entry
  ON corrective_actions(follow_up_log_entry_id)
  WHERE follow_up_log_entry_id IS NOT NULL;
