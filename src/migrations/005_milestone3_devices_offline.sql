-- 005_milestone3_devices_offline.sql
-- Additive Milestone 3 schema for Android Device Pairing, Shared/Personal Device Modes,
-- Device Activity History, and Idempotent Offline Synchronization.
-- Preserves all existing Milestone 1 and 2 tables, data, and audit triggers.

-- 1. Enhance devices table
ALTER TABLE devices
  ADD COLUMN IF NOT EXISTS device_identifier VARCHAR(120),
  ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS assigned_user_id UUID REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS revoked_by_user_id UUID REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS revoked_reason TEXT;

-- 2. Enhance device_pairing_tokens with manual code & revocation support
ALTER TABLE device_pairing_tokens
  ADD COLUMN IF NOT EXISTS manual_code_hash TEXT,
  ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS revoked_by_user_id UUID REFERENCES users(id);

CREATE INDEX IF NOT EXISTS idx_pairing_manual_hash ON device_pairing_tokens(manual_code_hash);

-- 3. Device Activity History (append-only)
CREATE TABLE IF NOT EXISTS device_activity_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  location_id UUID NOT NULL REFERENCES locations(id) ON DELETE RESTRICT,
  device_id UUID NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  activity_type VARCHAR(60) NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  actor_user_id UUID REFERENCES users(id),
  actor_staff_id UUID REFERENCES staff(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_device_activity_device ON device_activity_history(device_id, created_at DESC);

-- 4. Enhance sync_operations and enforce DB-level idempotency on log_entries.sync_operation_id
ALTER TABLE sync_operations
  ADD COLUMN IF NOT EXISTS result_payload JSONB,
  ADD COLUMN IF NOT EXISTS error_message TEXT,
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE UNIQUE INDEX IF NOT EXISTS uq_log_entries_sync_op
  ON log_entries(sync_operation_id)
  WHERE sync_operation_id IS NOT NULL;
