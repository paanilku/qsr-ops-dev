'use strict';

const { getPool, withTransaction } = require('../db/pool');
const { submitHaccpLog } = require('./haccpService');
const { recordDeviceActivity } = require('./deviceService');
const { recordAuditEvent } = require('./auditService');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function processSyncBatch({ device, operations }) {
  if (!device || device.status !== 'active') {
    throw Object.assign(new Error('Device is not active or has been revoked.'), { status: 403, code: 'DEVICE_REVOKED' });
  }
  if (!Array.isArray(operations)) {
    throw Object.assign(new Error('operations must be an array.'), { status: 400 });
  }

  const pool = getPool();
  const results = [];
  let syncedCount = 0;

  for (const op of operations) {
    const operationId = op?.operationId;
    if (!operationId || !UUID_REGEX.test(String(operationId))) {
      results.push({
        operationId: operationId || null,
        status: 'ACTION_REQUIRED',
        error: 'Valid UUID operationId is required.',
      });
      continue;
    }

    // 1. Idempotency check in sync_operations
    const { rows: existingSync } = await pool.query(
      'SELECT operation_id, result_record_id, status FROM sync_operations WHERE operation_id = $1',
      [operationId]
    );
    if (existingSync.length > 0) {
      results.push({
        operationId,
        status: 'ALREADY_SYNCED',
        logEntryId: existingSync[0].result_record_id,
      });
      continue;
    }

    // 2. Enforce device-bound organization and location
    if (op.organizationId !== device.organization_id || op.locationId !== device.location_id) {
      results.push({
        operationId,
        status: 'ACTION_REQUIRED',
        error: 'Operation organization or location does not match paired device.',
      });
      continue;
    }

    // 3. Validate staff assignment at this location
    if (!op.staffId) {
      results.push({
        operationId,
        status: 'ACTION_REQUIRED',
        error: 'Staff identification is required.',
      });
      continue;
    }

    const { rows: staffAssign } = await pool.query(
      `SELECT s.id FROM staff s
       JOIN staff_location_assignments sla ON sla.staff_id = s.id
       WHERE s.id = $1 AND s.organization_id = $2 AND sla.location_id = $3
         AND s.is_active = TRUE AND sla.is_active = TRUE`,
      [op.staffId, device.organization_id, device.location_id]
    );
    if (staffAssign.length === 0) {
      results.push({
        operationId,
        status: 'ACTION_REQUIRED',
        error: 'Staff member is no longer active or assigned to this location.',
      });
      continue;
    }

    try {
      const submitted = await withTransaction(async (client) => {
        const res = await submitHaccpLog({
          organizationId: device.organization_id,
          locationId: device.location_id,
          templateId: op.templateId,
          staffId: op.staffId,
          deviceId: device.id,
          equipmentId: op.equipmentId || null,
          reading: op.reading,
          unit: op.unit,
          notes: op.notes || '',
          correctiveAction: op.correctiveAction || null,
          clientCapturedAt: op.captureTimestamp || new Date().toISOString(),
          syncOperationId: operationId,
          client,
        });

        await client.query(
          `INSERT INTO sync_operations (
             operation_id, organization_id, location_id, device_id, staff_id,
             module_key, status, device_captured_at, result_record_id
           ) VALUES ($1, $2, $3, $4, $5, 'haccp_logs', 'synced', $6, $7)
           ON CONFLICT (operation_id) DO NOTHING`,
          [
            operationId,
            device.organization_id,
            device.location_id,
            device.id,
            op.staffId,
            op.captureTimestamp || new Date().toISOString(),
            res.logEntry.id,
          ]
        );

        return res;
      });

      syncedCount += 1;
      results.push({
        operationId,
        status: 'SYNCED',
        logEntryId: submitted.logEntry.id,
        resultStatus: submitted.logEntry.result_status,
      });
    } catch (err) {
      const isActionRequired = err.status === 400 || err.status === 403 || err.status === 404;
      results.push({
        operationId,
        status: isActionRequired ? 'ACTION_REQUIRED' : 'FAILED',
        error: err.message,
      });
    }
  }

  if (syncedCount > 0) {
    await pool.query('UPDATE devices SET last_sync_at = NOW(), last_seen_at = NOW() WHERE id = $1', [device.id]);
    await recordDeviceActivity(pool, {
      organizationId: device.organization_id,
      locationId: device.location_id,
      deviceId: device.id,
      activityType: 'SYNC_COMPLETED',
      details: { syncedCount, totalReceived: operations.length },
    });
  }

  return { results, syncedCount };
}

async function recoverSyncOperation({
  organizationId,
  operationId,
  staffId,
  reason,
  operation,
  actorUserId,
}) {
  if (!operationId || !UUID_REGEX.test(String(operationId))) {
    throw Object.assign(new Error('Valid UUID operationId is required.'), { status: 400 });
  }
  if (!reason || String(reason).trim().length < 3) {
    throw Object.assign(new Error('A mandatory recovery reason is required.'), { status: 400 });
  }
  if (!staffId || !operation || !operation.locationId || !operation.templateId) {
    throw Object.assign(new Error('staffId and operation payload (locationId, templateId, reading, unit) are required.'), { status: 400 });
  }
  if (operation.organizationId && operation.organizationId !== organizationId) {
    throw Object.assign(new Error('Cross-organization recovery denied.'), { status: 403 });
  }

  const pool = getPool();

  // 1. Idempotency check
  const { rows: existingSync } = await pool.query(
    'SELECT operation_id, result_record_id FROM sync_operations WHERE operation_id = $1',
    [operationId]
  );
  if (existingSync.length > 0) {
    return {
      operationId,
      status: 'ALREADY_SYNCED',
      logEntryId: existingSync[0].result_record_id,
    };
  }

  // 2. Validate responsible staff member at this location
  const { rows: staffAssign } = await pool.query(
    `SELECT s.id FROM staff s
     JOIN staff_location_assignments sla ON sla.staff_id = s.id
     WHERE s.id = $1 AND s.organization_id = $2 AND sla.location_id = $3
       AND s.is_active = TRUE AND sla.is_active = TRUE`,
    [staffId, organizationId, operation.locationId]
  );
  if (staffAssign.length === 0) {
    throw Object.assign(new Error('Selected staff member is not active or assigned to this location.'), { status: 403 });
  }

  // 3. Submit log + sync_operations + audit atomically preserving original captureTimestamp & operationId
  const submitted = await withTransaction(async (client) => {
    const res = await submitHaccpLog({
      organizationId,
      locationId: operation.locationId,
      templateId: operation.templateId,
      staffId,
      actorUserId,
      deviceId: operation.deviceId || null,
      equipmentId: operation.equipmentId || null,
      reading: operation.reading,
      unit: operation.unit,
      notes: operation.notes || '',
      correctiveAction: operation.correctiveAction || null,
      clientCapturedAt: operation.captureTimestamp || new Date().toISOString(),
      syncOperationId: operationId,
      client,
    });

    await client.query(
      `INSERT INTO sync_operations (
         operation_id, organization_id, location_id, device_id, staff_id,
         module_key, status, device_captured_at, result_record_id
       ) VALUES ($1, $2, $3, $4, $5, 'haccp_logs', 'recovered', $6, $7)
       ON CONFLICT (operation_id) DO NOTHING`,
      [
        operationId,
        organizationId,
        operation.locationId,
        operation.deviceId || null,
        staffId,
        operation.captureTimestamp || new Date().toISOString(),
        res.logEntry.id,
      ]
    );

    await recordAuditEvent(client, {
      organizationId,
      locationId: operation.locationId,
      moduleKey: 'haccp_logs',
      targetTable: 'log_entries',
      targetRecordId: res.logEntry.id,
      actionType: 'OFFLINE_RECORD_RECOVERED',
      newValues: {
        operationId,
        attributedStaffId: staffId,
        originalCapturedAt: operation.captureTimestamp || null,
        recoveredAt: new Date().toISOString(),
      },
      actorUserId,
      actorStaffId: staffId,
      reason: String(reason).trim(),
    });

    return res;
  });

  return {
    operationId,
    status: 'SYNCED',
    logEntryId: submitted.logEntry.id,
  };
}

module.exports = { processSyncBatch, recoverSyncOperation };
