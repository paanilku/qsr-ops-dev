'use strict';

const { getPool, withTransaction } = require('../db/pool');
const { recordAuditEvent } = require('./auditService');
const { isModuleEnabled } = require('./moduleService');

const VALID_CA_STATUSES = new Set(['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED']);

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

function toCanonicalCelsius(value, unit) {
  const num = Number(value);
  if (!Number.isFinite(num)) {
    throw Object.assign(new Error('Temperature reading must be a valid number.'), { status: 400 });
  }
  const u = String(unit || '').toUpperCase();
  if (u === 'C') return round4(num);
  if (u === 'F') return round4(((num - 32) * 5) / 9);
  throw Object.assign(new Error('Unsupported temperature unit. Use C or F.'), { status: 400 });
}

function evaluateThreshold({ reading, unit, thresholdConfig, thresholdUnit }) {
  if (reading === undefined || reading === null || reading === '') {
    throw Object.assign(new Error('Temperature reading is required.'), { status: 400 });
  }
  const numericReading = Number(reading);
  if (!Number.isFinite(numericReading)) {
    throw Object.assign(new Error('Temperature reading must be a valid number.'), { status: 400 });
  }

  const enteredUnit = String(unit || '').toUpperCase();
  if (enteredUnit !== 'C' && enteredUnit !== 'F') {
    throw Object.assign(new Error('Unsupported temperature unit. Use C or F.'), { status: 400 });
  }

  if (!thresholdConfig || !thresholdConfig.mode) {
    throw Object.assign(new Error('Template threshold is not configured.'), { status: 400 });
  }

  const baseUnit = String(thresholdUnit || enteredUnit).toUpperCase();
  const canonicalReading = toCanonicalCelsius(numericReading, enteredUnit);
  const mode = String(thresholdConfig.mode).toUpperCase();

  let pass = false;
  if (mode === 'MINIMUM') {
    if (!Number.isFinite(Number(thresholdConfig.min))) {
      throw Object.assign(new Error('MINIMUM threshold is missing min value.'), { status: 400 });
    }
    const minC = toCanonicalCelsius(thresholdConfig.min, baseUnit);
    pass = canonicalReading >= minC;
  } else if (mode === 'MAXIMUM') {
    if (!Number.isFinite(Number(thresholdConfig.max))) {
      throw Object.assign(new Error('MAXIMUM threshold is missing max value.'), { status: 400 });
    }
    const maxC = toCanonicalCelsius(thresholdConfig.max, baseUnit);
    pass = canonicalReading <= maxC;
  } else if (mode === 'RANGE') {
    if (!Number.isFinite(Number(thresholdConfig.min)) || !Number.isFinite(Number(thresholdConfig.max))) {
      throw Object.assign(new Error('RANGE threshold requires min and max values.'), { status: 400 });
    }
    const minC = toCanonicalCelsius(thresholdConfig.min, baseUnit);
    const maxC = toCanonicalCelsius(thresholdConfig.max, baseUnit);
    pass = canonicalReading >= minC && canonicalReading <= maxC;
  } else if (mode === 'TARGET') {
    if (!Number.isFinite(Number(thresholdConfig.target))) {
      throw Object.assign(new Error('TARGET threshold requires target value.'), { status: 400 });
    }
    const targetC = toCanonicalCelsius(thresholdConfig.target, baseUnit);
    const tolDelta = Number(thresholdConfig.tolerance || 0);
    const tolC = baseUnit === 'F' ? round4((tolDelta * 5) / 9) : round4(tolDelta);
    pass = Math.abs(canonicalReading - targetC) <= tolC;
  } else {
    throw Object.assign(new Error(`Unsupported threshold mode: ${mode}`), { status: 400 });
  }

  return {
    enteredReading: numericReading,
    enteredUnit,
    canonicalReading,
    canonicalUnit: 'C',
    resultStatus: pass ? 'PASS' : 'OUT_OF_RANGE',
  };
}

async function submitHaccpLog({
  organizationId,
  locationId,
  templateId,
  staffId,
  actorUserId = null,
  deviceId = null,
  equipmentId = null,
  reading,
  unit,
  notes = '',
  correctiveAction = null,
  clientCapturedAt = null,
  syncOperationId = null,
  client: externalClient = null,
}) {
  const runInTx = async (client) => {
    // 1. Validate active location in organization
    const { rows: locRows } = await client.query(
      'SELECT id FROM locations WHERE id = $1 AND organization_id = $2 AND is_active = TRUE',
      [locationId, organizationId]
    );
    if (locRows.length === 0) {
      throw Object.assign(new Error('Location is inactive or not found in organization.'), { status: 403 });
    }

    // 2. Enforce module activation on server
    const moduleActive = await isModuleEnabled(client, organizationId, locationId, 'haccp_logs');
    if (!moduleActive) {
      throw Object.assign(new Error('Module "haccp_logs" is disabled for this location.'), { status: 403 });
    }

    // 3. Validate published template assigned to location
    const { rows: tplRows } = await client.query(
      `SELECT ct.id, ct.name, ct.module_key, ct.status,
              tv.id AS version_id, tv.version_number, tv.schema_definition
       FROM content_templates ct
       JOIN template_versions tv ON tv.id = ct.current_version_id
       JOIN template_assignments ta ON ta.template_id = ct.id AND ta.location_id = $2 AND ta.is_active = TRUE
       WHERE ct.id = $1 AND ct.organization_id = $3 AND ct.status = 'published'`,
      [templateId, locationId, organizationId]
    );
    if (tplRows.length === 0) {
      throw Object.assign(
        new Error('Template is not published or not assigned to this location.'),
        { status: 403 }
      );
    }
    const template = tplRows[0];
    const schema = template.schema_definition;

    // 4. Validate staff member belongs to organization
    const { rows: staffRows } = await client.query(
      'SELECT id FROM staff WHERE id = $1 AND organization_id = $2 AND is_active = TRUE',
      [staffId, organizationId]
    );
    if (staffRows.length === 0) {
      throw Object.assign(new Error('Valid active staff member is required.'), { status: 403 });
    }

    // 5. Evaluate reading against template's configured threshold
    const evaluation = evaluateThreshold({
      reading,
      unit,
      thresholdConfig: schema.threshold,
      thresholdUnit: schema.unit,
    });

    const isException = evaluation.resultStatus === 'OUT_OF_RANGE';
    if (isException) {
      if (
        !correctiveAction ||
        !correctiveAction.actionType ||
        !correctiveAction.description ||
        String(correctiveAction.description).trim().length < 3
      ) {
        throw Object.assign(
          new Error('Out-of-range temperature requires a corrective action type and description.'),
          { status: 400 }
        );
      }
    }

    const caStatus = isException ? 'OPEN' : null;
    const captureTs = clientCapturedAt ? new Date(clientCapturedAt) : new Date();
    const safeCaptureTs = Number.isNaN(captureTs.getTime()) ? new Date() : captureTs;

    // 6. Insert log_entries (server_received_at uses NOW())
    const { rows: logRows } = await client.query(
      `INSERT INTO log_entries (
         organization_id, location_id, module_key, template_id, template_version_id,
         staff_id, device_id, equipment_id, task_type, measurement_type,
         reading_value, measurement_unit, canonical_reading, canonical_unit,
         configured_threshold, payload, is_exception, result_status, corrective_action_status,
         status, device_captured_at, server_received_at, sync_operation_id
       ) VALUES (
         $1, $2, 'haccp_logs', $3, $4,
         $5, $6, $7, $8, $9,
         $10, $11, $12, $13,
         $14, $15, $16, $17, $18,
         'finalized', $19, NOW(), $20
       )
       RETURNING *`,
      [
        organizationId,
        locationId,
        template.id,
        template.version_id,
        staffId,
        deviceId,
        equipmentId,
        template.name,
        schema.measurementType,
        evaluation.enteredReading,
        evaluation.enteredUnit,
        evaluation.canonicalReading,
        evaluation.canonicalUnit,
        JSON.stringify({ ...schema.threshold, unit: schema.unit }),
        JSON.stringify({ notes: String(notes || '').trim(), templateVersion: template.version_number }),
        isException,
        evaluation.resultStatus,
        caStatus,
        safeCaptureTs.toISOString(),
        syncOperationId,
      ]
    );
    const createdLog = logRows[0];

    let createdCa = null;
    if (isException) {
      const { rows: caRows } = await client.query(
        `INSERT INTO corrective_actions (
           organization_id, location_id, log_entry_id, staff_id,
           action_type, action_taken, original_reading, original_unit,
           status, follow_up_required, follow_up_due_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'OPEN', $9, $10)
         RETURNING *`,
        [
          organizationId,
          locationId,
          createdLog.id,
          staffId,
          String(correctiveAction.actionType).trim(),
          String(correctiveAction.description).trim(),
          evaluation.enteredReading,
          evaluation.enteredUnit,
          Boolean(correctiveAction.followUpRequired),
          correctiveAction.followUpDueAt || null,
        ]
      );
      createdCa = caRows[0];

      await client.query(
        `INSERT INTO corrective_action_history (
           organization_id, location_id, corrective_action_id, previous_status, new_status, notes, actor_user_id, actor_staff_id
         ) VALUES ($1, $2, $3, NULL, 'OPEN', $4, $5, $6)`,
        [
          organizationId,
          locationId,
          createdCa.id,
          String(correctiveAction.description).trim(),
          actorUserId,
          staffId,
        ]
      );

      await recordAuditEvent(client, {
        organizationId,
        locationId,
        moduleKey: 'haccp_logs',
        targetTable: 'corrective_actions',
        targetRecordId: createdCa.id,
        actionType: 'CORRECTIVE_ACTION_CREATED',
        newValues: createdCa,
        actorUserId,
        actorStaffId: staffId,
      });
    }

    await recordAuditEvent(client, {
      organizationId,
      locationId,
      moduleKey: 'haccp_logs',
      targetTable: 'log_entries',
      targetRecordId: createdLog.id,
      actionType: 'HACCP_LOG_SUBMITTED',
      newValues: createdLog,
      actorUserId,
      actorStaffId: staffId,
    });

    return { logEntry: createdLog, correctiveAction: createdCa };
  };
  return externalClient ? runInTx(externalClient) : withTransaction(runInTx);
}

async function listHaccpLogs({ organizationId, locationId = null, resultStatus = null, limit = 100 }) {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT le.*,
            l.store_name, l.store_number,
            ct.name AS template_name,
            tv.version_number AS template_version_number,
            s.first_name || ' ' || s.last_name AS staff_name,
            s.initials AS staff_initials,
            (SELECT COUNT(*)::int FROM log_entry_revisions ler WHERE ler.log_entry_id = le.id) AS revision_count,
            COALESCE(
              (SELECT (ler.previous_values->>'reading_value')::numeric FROM log_entry_revisions ler WHERE ler.log_entry_id = le.id AND ler.revision_number = 1),
              le.reading_value
            ) AS original_reading_value,
            COALESCE(
              (SELECT ler.previous_values->>'measurement_unit' FROM log_entry_revisions ler WHERE ler.log_entry_id = le.id AND ler.revision_number = 1),
              le.measurement_unit
            ) AS original_measurement_unit
     FROM log_entries le
     JOIN locations l ON l.id = le.location_id
     LEFT JOIN content_templates ct ON ct.id = le.template_id
     LEFT JOIN template_versions tv ON tv.id = le.template_version_id
     LEFT JOIN staff s ON s.id = le.staff_id
     WHERE le.organization_id = $1
       AND ($2::uuid IS NULL OR le.location_id = $2)
       AND ($3::text IS NULL OR le.result_status = $3)
     ORDER BY le.server_received_at DESC
     LIMIT $4`,
    [organizationId, locationId, resultStatus, limit]
  );
  return rows;
}

async function getLogDetail(organizationId, logId) {
  const pool = getPool();
  const { rows: logRows } = await pool.query(
    `SELECT le.*, l.store_name, ct.name AS template_name, tv.version_number,
            s.first_name || ' ' || s.last_name AS staff_name, s.initials AS staff_initials
     FROM log_entries le
     JOIN locations l ON l.id = le.location_id
     LEFT JOIN content_templates ct ON ct.id = le.template_id
     LEFT JOIN template_versions tv ON tv.id = le.template_version_id
     LEFT JOIN staff s ON s.id = le.staff_id
     WHERE le.id = $1 AND le.organization_id = $2`,
    [logId, organizationId]
  );
  if (logRows.length === 0) return null;

  const { rows: revisions } = await pool.query(
    `SELECT ler.*, u.first_name || ' ' || u.last_name AS actor_name
     FROM log_entry_revisions ler
     JOIN users u ON u.id = ler.actor_user_id
     WHERE ler.log_entry_id = $1
     ORDER BY ler.revision_number ASC`,
    [logId]
  );

  const { rows: auditEvents } = await pool.query(
    `SELECT * FROM entry_audit_log
     WHERE target_record_id = $1 AND organization_id = $2
     ORDER BY server_timestamp ASC`,
    [logId, organizationId]
  );

  const { rows: correctiveActions } = await pool.query(
    `SELECT * FROM corrective_actions WHERE log_entry_id = $1 AND organization_id = $2`,
    [logId, organizationId]
  );

  return {
    logEntry: logRows[0],
    revisions,
    auditEvents,
    correctiveActions,
  };
}

async function amendLogEntry({ organizationId, logId, newReading, newUnit, notes, reason, actorUserId }) {
  if (!reason || String(reason).trim().length < 3) {
    throw Object.assign(new Error('A mandatory reason is required to amend a finalized record.'), { status: 400 });
  }

  return withTransaction(async (client) => {
    const { rows: existingRows } = await client.query(
      'SELECT * FROM log_entries WHERE id = $1 AND organization_id = $2 FOR UPDATE',
      [logId, organizationId]
    );
    if (existingRows.length === 0) {
      throw Object.assign(new Error('Log entry not found.'), { status: 404 });
    }
    const existing = existingRows[0];
    if (existing.status === 'voided') {
      throw Object.assign(new Error('Cannot amend a voided record.'), { status: 409 });
    }

    const evaluation = evaluateThreshold({
      reading: newReading,
      unit: newUnit || existing.measurement_unit,
      thresholdConfig: existing.configured_threshold,
      thresholdUnit: existing.configured_threshold?.unit || existing.measurement_unit,
    });

    const { rows: revCountRows } = await client.query(
      'SELECT COALESCE(MAX(revision_number), 0)::int AS max_rev FROM log_entry_revisions WHERE log_entry_id = $1',
      [logId]
    );
    const nextRev = revCountRows[0].max_rev + 1;

    const previousValues = {
      reading_value: existing.reading_value,
      measurement_unit: existing.measurement_unit,
      canonical_reading: existing.canonical_reading,
      result_status: existing.result_status,
      payload: existing.payload,
      status: existing.status,
    };

    const nextPayload = Object.assign({}, existing.payload || {}, notes !== undefined ? { notes: String(notes).trim() } : {});

    const { rows: updatedRows } = await client.query(
      `UPDATE log_entries
       SET reading_value = $1,
           measurement_unit = $2,
           canonical_reading = $3,
           result_status = $4,
           is_exception = $5,
           payload = $6,
           status = 'amended',
           amended_at = NOW(),
           amended_by_user_id = $7
       WHERE id = $8 AND organization_id = $9
       RETURNING *`,
      [
        evaluation.enteredReading,
        evaluation.enteredUnit,
        evaluation.canonicalReading,
        evaluation.resultStatus,
        evaluation.resultStatus === 'OUT_OF_RANGE',
        JSON.stringify(nextPayload),
        actorUserId,
        logId,
        organizationId,
      ]
    );

    const newValues = {
      reading_value: updatedRows[0].reading_value,
      measurement_unit: updatedRows[0].measurement_unit,
      canonical_reading: updatedRows[0].canonical_reading,
      result_status: updatedRows[0].result_status,
      payload: updatedRows[0].payload,
      status: updatedRows[0].status,
    };

    await client.query(
      `INSERT INTO log_entry_revisions (
         organization_id, location_id, log_entry_id, revision_number,
         previous_values, new_values, reason, actor_user_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        organizationId,
        existing.location_id,
        logId,
        nextRev,
        JSON.stringify(previousValues),
        JSON.stringify(newValues),
        String(reason).trim(),
        actorUserId,
      ]
    );

    await recordAuditEvent(client, {
      organizationId,
      locationId: existing.location_id,
      moduleKey: existing.module_key,
      targetTable: 'log_entries',
      targetRecordId: logId,
      actionType: 'OWNER_AMEND',
      originalValues: previousValues,
      newValues,
      actorUserId,
      reason: String(reason).trim(),
    });

    return updatedRows[0];
  });
}

async function voidLogEntry({ organizationId, logId, reason, actorUserId }) {
  if (!reason || String(reason).trim().length < 3) {
    throw Object.assign(new Error('A mandatory reason is required to void a finalized record.'), { status: 400 });
  }

  return withTransaction(async (client) => {
    const { rows: existingRows } = await client.query(
      'SELECT * FROM log_entries WHERE id = $1 AND organization_id = $2 FOR UPDATE',
      [logId, organizationId]
    );
    if (existingRows.length === 0) {
      throw Object.assign(new Error('Log entry not found.'), { status: 404 });
    }
    const existing = existingRows[0];
    if (existing.status === 'voided') {
      throw Object.assign(new Error('Record is already voided.'), { status: 409 });
    }

    const { rows: updatedRows } = await client.query(
      `UPDATE log_entries
       SET status = 'voided',
           voided_at = NOW(),
           voided_by_user_id = $1
       WHERE id = $2 AND organization_id = $3
       RETURNING *`,
      [actorUserId, logId, organizationId]
    );

    await recordAuditEvent(client, {
      organizationId,
      locationId: existing.location_id,
      moduleKey: existing.module_key,
      targetTable: 'log_entries',
      targetRecordId: logId,
      actionType: 'OWNER_VOID',
      originalValues: { status: existing.status, reading_value: existing.reading_value, measurement_unit: existing.measurement_unit },
      newValues: { status: 'voided' },
      actorUserId,
      reason: String(reason).trim(),
    });

    return updatedRows[0];
  });
}

async function listCorrectiveActions({ organizationId, locationId = null, status = null }) {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT ca.*,
            l.store_name, l.store_number,
            le.task_type AS template_name,
            le.reading_value, le.measurement_unit, le.status AS log_status,
            s.first_name || ' ' || s.last_name AS staff_name, s.initials AS staff_initials
     FROM corrective_actions ca
     JOIN locations l ON l.id = ca.location_id
     JOIN log_entries le ON le.id = ca.log_entry_id
     LEFT JOIN staff s ON s.id = ca.staff_id
     WHERE ca.organization_id = $1
       AND ($2::uuid IS NULL OR ca.location_id = $2)
       AND ($3::text IS NULL OR UPPER(ca.status) = UPPER($3))
     ORDER BY ca.created_at DESC`,
    [organizationId, locationId, status]
  );
  return rows;
}

async function updateCorrectiveActionStatus({
  organizationId,
  correctiveActionId,
  newStatus,
  correctedReading = null,
  correctedUnit = null,
  resolutionNotes = '',
  actorUserId = null,
  actorStaffId = null,
}) {
  const upperStatus = String(newStatus || '').toUpperCase();
  if (!VALID_CA_STATUSES.has(upperStatus)) {
    throw Object.assign(new Error('Status must be OPEN, IN_PROGRESS, RESOLVED, or CLOSED.'), { status: 400 });
  }

  return withTransaction(async (client) => {
    const { rows: existingRows } = await client.query(
      'SELECT * FROM corrective_actions WHERE id = $1 AND organization_id = $2 FOR UPDATE',
      [correctiveActionId, organizationId]
    );
    if (existingRows.length === 0) {
      throw Object.assign(new Error('Corrective action not found.'), { status: 404 });
    }
    const existing = existingRows[0];

    const isResolved = upperStatus === 'RESOLVED' || upperStatus === 'CLOSED';
    const { rows: updatedRows } = await client.query(
      `UPDATE corrective_actions
       SET status = $1,
           corrected_reading = COALESCE($2, corrected_reading),
           corrected_unit = COALESCE($3, corrected_unit),
           resolution_notes = COALESCE(NULLIF($4, ''), resolution_notes),
           resolved_at = CASE WHEN $5 THEN COALESCE(resolved_at, NOW()) ELSE resolved_at END,
           updated_at = NOW()
       WHERE id = $6 AND organization_id = $7
       RETURNING *`,
      [
        upperStatus,
        correctedReading !== null && correctedReading !== '' ? Number(correctedReading) : null,
        correctedUnit || null,
        String(resolutionNotes || '').trim(),
        isResolved,
        correctiveActionId,
        organizationId,
      ]
    );

    await client.query(
      `UPDATE log_entries SET corrective_action_status = $1 WHERE id = $2`,
      [upperStatus, existing.log_entry_id]
    );

    await client.query(
      `INSERT INTO corrective_action_history (
         organization_id, location_id, corrective_action_id, previous_status, new_status, notes, actor_user_id, actor_staff_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        organizationId,
        existing.location_id,
        correctiveActionId,
        existing.status,
        upperStatus,
        String(resolutionNotes || '').trim(),
        actorUserId,
        actorStaffId,
      ]
    );

    await recordAuditEvent(client, {
      organizationId,
      locationId: existing.location_id,
      moduleKey: 'haccp_logs',
      targetTable: 'corrective_actions',
      targetRecordId: correctiveActionId,
      actionType: 'CORRECTIVE_ACTION_STATUS_CHANGED',
      originalValues: { status: existing.status },
      newValues: { status: upperStatus, resolutionNotes },
      actorUserId,
      actorStaffId,
    });

    return updatedRows[0];
  });
}

module.exports = {
  toCanonicalCelsius,
  evaluateThreshold,
  submitHaccpLog,
  listHaccpLogs,
  getLogDetail,
  amendLogEntry,
  voidLogEntry,
  listCorrectiveActions,
  updateCorrectiveActionStatus,
};
