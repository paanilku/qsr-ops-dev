'use strict';

const { getPool } = require('../db/pool');

/**
 * Append-only audit log writer.
 * All modules MUST use this centralized service for entry_audit_log.
 */
async function recordAuditEvent(clientOrPool, event) {
  const db = clientOrPool || getPool();
  const {
    organizationId = null,
    locationId = null,
    moduleKey = null,
    targetTable,
    targetRecordId = null,
    actionType,
    originalValues = null,
    newValues = null,
    actorUserId = null,
    actorStaffId = null,
    reason = null,
  } = event;

  if (!targetTable || !actionType) {
    throw new Error('recordAuditEvent requires targetTable and actionType.');
  }

  const sql = `
    INSERT INTO entry_audit_log (
      organization_id,
      location_id,
      module_key,
      target_table,
      target_record_id,
      action_type,
      original_values,
      new_values,
      actor_user_id,
      actor_staff_id,
      reason
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    RETURNING id, server_timestamp
  `;

  const params = [
    organizationId,
    locationId,
    moduleKey,
    targetTable,
    targetRecordId,
    actionType,
    originalValues ? JSON.stringify(originalValues) : null,
    newValues ? JSON.stringify(newValues) : null,
    actorUserId,
    actorStaffId,
    reason,
  ];

  const { rows } = await db.query(sql, params);
  return rows[0];
}

/**
 * Centralized safe log entry submission contract.
 * Enforces organization, location, and audit integration.
 */
async function submitLogEntrySafe(clientOrPool, entry) {
  const db = clientOrPool || getPool();
  const {
    organizationId,
    locationId,
    moduleKey,
    templateVersionId = null,
    staffId = null,
    deviceId = null,
    taskType,
    readingValue = null,
    measurementUnit = null,
    configuredThreshold = null,
    payload = {},
    isException = false,
    deviceCapturedAt = new Date().toISOString(),
    syncOperationId = null,
  } = entry;

  if (!organizationId || !locationId || !moduleKey || !taskType) {
    throw new Error('submitLogEntrySafe requires organizationId, locationId, moduleKey, and taskType.');
  }

  const sql = `
    INSERT INTO log_entries (
      organization_id,
      location_id,
      module_key,
      template_version_id,
      staff_id,
      device_id,
      task_type,
      reading_value,
      measurement_unit,
      configured_threshold,
      payload,
      is_exception,
      device_captured_at,
      sync_operation_id
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
    RETURNING *
  `;

  const params = [
    organizationId,
    locationId,
    moduleKey,
    templateVersionId,
    staffId,
    deviceId,
    taskType,
    readingValue,
    measurementUnit,
    configuredThreshold ? JSON.stringify(configuredThreshold) : null,
    JSON.stringify(payload),
    Boolean(isException),
    deviceCapturedAt,
    syncOperationId,
  ];

  const { rows } = await db.query(sql, params);
  const created = rows[0];

  await recordAuditEvent(db, {
    organizationId,
    locationId,
    moduleKey,
    targetTable: 'log_entries',
    targetRecordId: created.id,
    actionType: 'CREATE',
    newValues: created,
    actorStaffId: staffId,
  });

  return created;
}

module.exports = {
  recordAuditEvent,
  submitLogEntrySafe,
};
