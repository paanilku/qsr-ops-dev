'use strict';

const { getPool } = require('../db/pool');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_RESULT_STATUSES = new Set(['PASS', 'OUT_OF_RANGE']);
const VALID_RECORD_STATUSES = new Set(['finalized', 'amended', 'voided']);
const MAX_RANGE_DAYS = 90;
const DEFAULT_RANGE_DAYS = 30;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

const SAFE_AUDIT_KEYS = new Set([
  'reading_value',
  'measurement_unit',
  'canonical_reading',
  'result_status',
  'status',
  'action_type',
  'action_taken',
  'resolution_notes',
  'location_id',
  'store_name',
  'store_number',
  'is_active',
  'is_enabled',
  'device_id',
  'device_name',
  'device_mode',
  'templateId',
  'versionId',
  'versionNumber',
  'operationId',
  'attributedStaffId',
  'originalCapturedAt',
  'recoveredAt',
  'organizationName',
  'timezone',
  'first_name',
  'last_name',
  'initials',
]);

function redactAuditPayload(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  for (const [key, val] of Object.entries(raw)) {
    if (SAFE_AUDIT_KEYS.has(key)) {
      out[key] = val;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function parseReportFilters(query = {}) {
  const {
    locationId = null,
    staffId = null,
    startDate = null,
    endDate = null,
    resultStatus = null,
    recordStatus = null,
    moduleKey = null,
    limit = DEFAULT_LIMIT,
    offset = 0,
  } = query;

  if (locationId && !UUID_REGEX.test(String(locationId))) {
    throw Object.assign(new Error('Invalid locationId UUID.'), { status: 400 });
  }
  if (staffId && !UUID_REGEX.test(String(staffId))) {
    throw Object.assign(new Error('Invalid staffId UUID.'), { status: 400 });
  }

  const end = endDate ? new Date(String(endDate)) : new Date();
  if (Number.isNaN(end.getTime())) {
    throw Object.assign(new Error('Invalid endDate.'), { status: 400 });
  }

  const start = startDate
    ? new Date(String(startDate))
    : new Date(end.getTime() - DEFAULT_RANGE_DAYS * 24 * 60 * 60 * 1000);
  if (Number.isNaN(start.getTime())) {
    throw Object.assign(new Error('Invalid startDate.'), { status: 400 });
  }

  if (start > end) {
    throw Object.assign(new Error('startDate must be before or equal to endDate.'), { status: 400 });
  }

  const maxMs = MAX_RANGE_DAYS * 24 * 60 * 60 * 1000;
  if (end.getTime() - start.getTime() > maxMs) {
    throw Object.assign(new Error(`Date range cannot exceed ${MAX_RANGE_DAYS} days.`), { status: 400 });
  }

  let cleanResultStatus = null;
  if (resultStatus) {
    const upper = String(resultStatus).toUpperCase();
    if (!VALID_RESULT_STATUSES.has(upper)) {
      throw Object.assign(new Error('resultStatus must be PASS or OUT_OF_RANGE.'), { status: 400 });
    }
    cleanResultStatus = upper;
  }

  let cleanRecordStatus = null;
  if (recordStatus) {
    const lower = String(recordStatus).toLowerCase();
    if (!VALID_RECORD_STATUSES.has(lower)) {
      throw Object.assign(new Error('recordStatus must be finalized, amended, or voided.'), { status: 400 });
    }
    cleanRecordStatus = lower;
  }

  let cleanModuleKey = null;
  if (moduleKey) {
    if (!/^[a-z0-9_]{2,80}$/i.test(String(moduleKey))) {
      throw Object.assign(new Error('Invalid moduleKey.'), { status: 400 });
    }
    cleanModuleKey = String(moduleKey).toLowerCase();
  }

  const parsedLimit = Number.parseInt(limit, 10);
  if (!Number.isFinite(parsedLimit) || parsedLimit < 1) {
    throw Object.assign(new Error('limit must be a positive integer.'), { status: 400 });
  }
  const safeLimit = Math.min(parsedLimit, MAX_LIMIT);

  const parsedOffset = Number.parseInt(offset, 10);
  if (!Number.isFinite(parsedOffset) || parsedOffset < 0) {
    throw Object.assign(new Error('offset must be a non-negative integer.'), { status: 400 });
  }

  return {
    locationId: locationId || null,
    staffId: staffId || null,
    startDate: start.toISOString(),
    endDate: end.toISOString(),
    resultStatus: cleanResultStatus,
    recordStatus: cleanRecordStatus,
    moduleKey: cleanModuleKey,
    limit: safeLimit,
    offset: parsedOffset,
  };
}

async function getComplianceSummary({ organizationId, authorizedLocationIds, reportingTimezone = 'UTC', filters }) {
  if (!authorizedLocationIds || authorizedLocationIds.length === 0) {
    return {
      totalReadings: 0,
      activeReadings: 0,
      passCount: 0,
      outOfRangeCount: 0,
      voidedCount: 0,
      amendedCount: 0,
      activeCompliancePassPercentage: null,
      openCorrectiveActions: 0,
      resolvedCorrectiveActions: 0,
      denominatorRule: 'Excludes voided records (activeReadings = passCount + outOfRangeCount)',
      startDate: filters.startDate,
      endDate: filters.endDate,
      reportingTimezone,
    };
  }

  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT
       COUNT(*)::int AS total_readings,
       COUNT(*) FILTER (WHERE le.status != 'voided')::int AS active_readings,
       COUNT(*) FILTER (WHERE le.status != 'voided' AND le.result_status = 'PASS')::int AS pass_count,
       COUNT(*) FILTER (WHERE le.status != 'voided' AND le.result_status = 'OUT_OF_RANGE')::int AS out_of_range_count,
       COUNT(*) FILTER (WHERE le.status = 'voided')::int AS voided_count,
       COUNT(*) FILTER (WHERE le.status = 'amended')::int AS amended_count,
       COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM log_entry_revisions ler WHERE ler.log_entry_id = le.id))::int AS records_with_amendment_history
     FROM log_entries le
     WHERE le.organization_id = $1
       AND le.location_id = ANY($2::uuid[])
       AND le.server_received_at >= $3
       AND le.server_received_at <= $4
       AND ($5::uuid IS NULL OR le.staff_id = $5)
       AND ($6::text IS NULL OR le.module_key = $6)`,
    [
      organizationId,
      authorizedLocationIds,
      filters.startDate,
      filters.endDate,
      filters.staffId,
      filters.moduleKey,
    ]
  );

  const { rows: caRows } = await pool.query(
    `SELECT
       COUNT(*) FILTER (WHERE UPPER(ca.status) IN ('OPEN', 'IN_PROGRESS', 'ESCALATED'))::int AS open_ca,
       COUNT(*) FILTER (WHERE UPPER(ca.status) IN ('RESOLVED', 'CLOSED'))::int AS resolved_ca
     FROM corrective_actions ca
     WHERE ca.organization_id = $1
       AND ca.location_id = ANY($2::uuid[])
       AND ca.created_at >= $3
       AND ca.created_at <= $4
       AND ($5::uuid IS NULL OR ca.staff_id = $5)`,
    [
      organizationId,
      authorizedLocationIds,
      filters.startDate,
      filters.endDate,
      filters.staffId,
    ]
  );

  const s = rows[0] || {
    total_readings: 0,
    active_readings: 0,
    pass_count: 0,
    out_of_range_count: 0,
    voided_count: 0,
    amended_count: 0,
    records_with_amendment_history: 0,
  };
  const ca = caRows[0] || { open_ca: 0, resolved_ca: 0 };
  const passPct =
    s.active_readings > 0 ? Math.round((s.pass_count / s.active_readings) * 10000) / 100 : null;

  return {
    totalReadings: s.total_readings,
    activeReadings: s.active_readings,
    passCount: s.pass_count,
    outOfRangeCount: s.out_of_range_count,
    voidedCount: s.voided_count,
    amendedCount: s.amended_count,
    recordsWithAmendmentHistory: s.records_with_amendment_history,
    activeCompliancePassPercentage: passPct,
    openCorrectiveActions: ca.open_ca,
    resolvedCorrectiveActions: ca.resolved_ca,
    denominatorRule: 'Excludes voided records (activeReadings = passCount + outOfRangeCount)',
    startDate: filters.startDate,
    endDate: filters.endDate,
    reportingTimezone,
  };
}

async function getTemperatureReport({ organizationId, authorizedLocationIds, reportingTimezone = 'UTC', filters }) {
  if (!authorizedLocationIds || authorizedLocationIds.length === 0) {
    return { rows: [], pagination: { limit: filters.limit, offset: filters.offset, count: 0 }, reportingTimezone };
  }

  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT le.id AS log_entry_id,
            le.organization_id,
            le.location_id,
            l.store_name AS location_name,
            l.store_number,
            COALESCE(l.timezone, o.timezone) AS location_timezone,
            COALESCE(ct.name, le.task_type) AS template_name,
            tv.version_number AS template_version,
            COALESCE(s.first_name || ' ' || s.last_name, 'Unknown') AS staff_name,
            s.initials AS staff_initials,
            le.device_id,
            COALESCE(
              (SELECT (ler.previous_values->>'reading_value')::numeric
               FROM log_entry_revisions ler
               WHERE ler.log_entry_id = le.id AND ler.revision_number = 1),
              le.reading_value
            ) AS original_reading,
            COALESCE(
              (SELECT ler.previous_values->>'measurement_unit'
               FROM log_entry_revisions ler
               WHERE ler.log_entry_id = le.id AND ler.revision_number = 1),
              le.measurement_unit
            ) AS original_unit,
            le.reading_value AS current_reading,
            le.measurement_unit AS current_unit,
            le.canonical_reading AS canonical_celsius,
            le.result_status,
            le.status AS record_status,
            ((le.status = 'amended') OR EXISTS (SELECT 1 FROM log_entry_revisions ler WHERE ler.log_entry_id = le.id)) AS is_amended,
            (SELECT COUNT(*)::int FROM log_entry_revisions ler WHERE ler.log_entry_id = le.id) AS amendment_count,
            (SELECT ler.reason FROM log_entry_revisions ler WHERE ler.log_entry_id = le.id ORDER BY ler.revision_number DESC LIMIT 1) AS latest_amendment_reason,
            (le.status = 'voided') AS is_voided,
            le.device_captured_at,
            le.server_received_at,
            (le.sync_operation_id IS NOT NULL) AS is_offline_sync,
            le.sync_operation_id
     FROM log_entries le
     JOIN organizations o ON o.id = le.organization_id
     JOIN locations l ON l.id = le.location_id
     LEFT JOIN content_templates ct ON ct.id = le.template_id
     LEFT JOIN template_versions tv ON tv.id = le.template_version_id
     LEFT JOIN staff s ON s.id = le.staff_id
     WHERE le.organization_id = $1
       AND le.location_id = ANY($2::uuid[])
       AND le.server_received_at >= $3
       AND le.server_received_at <= $4
       AND ($5::uuid IS NULL OR le.staff_id = $5)
       AND ($6::text IS NULL OR le.result_status = $6)
       AND ($7::text IS NULL OR le.status = $7)
       AND ($8::text IS NULL OR le.module_key = $8)
     ORDER BY le.server_received_at DESC, le.id DESC
     LIMIT $9 OFFSET $10`,
    [
      organizationId,
      authorizedLocationIds,
      filters.startDate,
      filters.endDate,
      filters.staffId,
      filters.resultStatus,
      filters.recordStatus,
      filters.moduleKey,
      filters.limit,
      filters.offset,
    ]
  );

  return {
    rows,
    pagination: { limit: filters.limit, offset: filters.offset, count: rows.length },
    startDate: filters.startDate,
    endDate: filters.endDate,
    reportingTimezone,
  };
}

async function getCorrectiveActionReport({ organizationId, authorizedLocationIds, reportingTimezone = 'UTC', filters }) {
  if (!authorizedLocationIds || authorizedLocationIds.length === 0) {
    return { rows: [], pagination: { limit: filters.limit, offset: filters.offset, count: 0 }, reportingTimezone };
  }

  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT ca.id AS corrective_action_id,
            ca.log_entry_id,
            ca.location_id,
            l.store_name AS location_name,
            l.store_number,
            COALESCE(l.timezone, o.timezone) AS location_timezone,
            COALESCE(s.first_name || ' ' || s.last_name, 'Unknown') AS employee_name,
            s.initials AS employee_initials,
            ca.action_type,
            ca.action_taken,
            ca.original_reading,
            ca.original_unit,
            ca.corrected_reading,
            ca.corrected_unit,
            ca.status AS current_status,
            ca.follow_up_required,
            ca.follow_up_due_at,
            ca.resolution_notes,
            ca.created_at,
            ca.resolved_at,
            (SELECT COUNT(*)::int FROM corrective_action_history cah WHERE cah.corrective_action_id = ca.id) AS history_count
     FROM corrective_actions ca
     JOIN organizations o ON o.id = ca.organization_id
     JOIN locations l ON l.id = ca.location_id
     LEFT JOIN staff s ON s.id = ca.staff_id
     WHERE ca.organization_id = $1
       AND ca.location_id = ANY($2::uuid[])
       AND ca.created_at >= $3
       AND ca.created_at <= $4
       AND ($5::uuid IS NULL OR ca.staff_id = $5)
     ORDER BY ca.created_at DESC, ca.id DESC
     LIMIT $6 OFFSET $7`,
    [
      organizationId,
      authorizedLocationIds,
      filters.startDate,
      filters.endDate,
      filters.staffId,
      filters.limit,
      filters.offset,
    ]
  );

  return {
    rows,
    pagination: { limit: filters.limit, offset: filters.offset, count: rows.length },
    startDate: filters.startDate,
    endDate: filters.endDate,
    reportingTimezone,
  };
}

async function getAuditReport({ organizationId, authorizedLocationIds, reportingTimezone = 'UTC', filters }) {
  if (!authorizedLocationIds || authorizedLocationIds.length === 0) {
    return { rows: [], pagination: { limit: filters.limit, offset: filters.offset, count: 0 }, reportingTimezone };
  }

  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT eal.id AS audit_event_id,
            eal.organization_id,
            eal.location_id,
            l.store_name AS location_name,
            l.store_number,
            COALESCE(l.timezone, o.timezone) AS location_timezone,
            eal.module_key,
            eal.action_type,
            eal.target_table,
            eal.target_record_id,
            eal.actor_user_id,
            eal.actor_staff_id,
            u.first_name || ' ' || u.last_name AS actor_user_name,
            u.initials AS actor_user_initials,
            s.first_name || ' ' || s.last_name AS actor_staff_name,
            s.initials AS actor_staff_initials,
            eal.reason,
            eal.original_values,
            eal.new_values,
            eal.server_timestamp
     FROM entry_audit_log eal
     JOIN organizations o ON o.id = eal.organization_id
     LEFT JOIN locations l ON l.id = eal.location_id
     LEFT JOIN users u ON u.id = eal.actor_user_id
     LEFT JOIN staff s ON s.id = eal.actor_staff_id
     WHERE eal.organization_id = $1
       AND (eal.location_id IS NULL OR eal.location_id = ANY($2::uuid[]))
       AND eal.server_timestamp >= $3
       AND eal.server_timestamp <= $4
       AND ($5::text IS NULL OR eal.module_key = $5)
     ORDER BY eal.server_timestamp DESC, eal.id DESC
     LIMIT $6 OFFSET $7`,
    [
      organizationId,
      authorizedLocationIds,
      filters.startDate,
      filters.endDate,
      filters.moduleKey,
      filters.limit,
      filters.offset,
    ]
  );

  const sanitized = rows.map((r) => {
    const actorName = r.actor_staff_name || r.actor_user_name || null;
    const actorInitials = r.actor_staff_initials || r.actor_user_initials || null;
    return {
      audit_event_id: r.audit_event_id,
      organization_id: r.organization_id,
      location_id: r.location_id,
      location_name: r.location_name,
      store_number: r.store_number || null,
      location_timezone: r.location_timezone,
      module_key: r.module_key,
      action_type: r.action_type,
      target_table: r.target_table,
      target_record_id: r.target_record_id,
      actor_user_id: r.actor_user_id || null,
      actor_staff_id: r.actor_staff_id || null,
      actor_user_name: r.actor_user_name,
      actor_user_initials: r.actor_user_initials,
      actor_staff_name: r.actor_staff_name,
      actor_staff_initials: r.actor_staff_initials,
      actor_name: actorName,
      actor_initials: actorInitials,
      reason: r.reason,
      original_values: redactAuditPayload(r.original_values),
      new_values: redactAuditPayload(r.new_values),
      server_timestamp: r.server_timestamp,
    };
  });

  return {
    rows: sanitized,
    pagination: { limit: filters.limit, offset: filters.offset, count: sanitized.length },
    startDate: filters.startDate,
    endDate: filters.endDate,
    reportingTimezone,
  };
}

module.exports = {
  parseReportFilters,
  redactAuditPayload,
  getComplianceSummary,
  getTemperatureReport,
  getCorrectiveActionReport,
  getAuditReport,
};
