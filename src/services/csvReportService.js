const reportService = require('./reportService');

const MAX_CSV_ROWS = 5000;
const CSV_BATCH_SIZE = 200;

const VALID_CSV_TYPES = new Set(['temperatures', 'corrective-actions', 'audit']);

/**
 * Neutralize potential spreadsheet formula injection in untrusted text fields
 * and encode a single CSV cell per RFC 4180.
 */
function escapeCsvCell(value, { isText = true } = {}) {
  if (value === null || value === undefined) {
    return '';
  }

  let str = String(value).replace(/\0/g, '');

  if (isText) {
    // Neutralize leading =, +, -, @, tab, or CR (even after leading control chars)
    if (/^[\t\r]/.test(str) || /^[\x00-\x20]*[=+\-@]/.test(str)) {
      str = `'${str}`;
    }
  }

  if (/[",\r\n]/.test(str) || /^\s|\s$/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }

  return str;
}

function formatCsvRow(cells) {
  return `${cells.map((cell) => {
    if (cell && typeof cell === 'object' && Object.prototype.hasOwnProperty.call(cell, 'value')) {
      return escapeCsvCell(cell.value, { isText: cell.isText !== false });
    }
    return escapeCsvCell(cell, { isText: true });
  }).join(',')}\r\n`;
}

function formatTimestamp(ts) {
  if (!ts) return '';
  const d = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  return d.toISOString();
}

function createLimitError(total, maxRows) {
  const err = new Error(
    `CSV export limit exceeded: ${total} matching rows found, maximum ${maxRows} rows allowed. Narrow your date range or filters.`
  );
  err.status = 413;
  return err;
}

const CSV_DEFINITIONS = {
  temperatures: {
    headers: [
      'Log Entry ID',
      'Location',
      'Store Number',
      'Template Name',
      'Template Version',
      'Staff Name',
      'Staff Initials',
      'Device ID',
      'Original Reading',
      'Original Unit',
      'Current Reading',
      'Current Unit',
      'Canonical Celsius',
      'Result Status',
      'Record Status',
      'Amended',
      'Amendment Count',
      'Voided',
      'Device Captured At (UTC)',
      'Server Received At (UTC)',
      'Offline Sync',
      'Sync Operation ID',
      'Reporting Timezone',
    ],
    fetchPage: (params) => reportService.getTemperatureReport(params),
    mapRow: (row, reportingTimezone) => {
      const hasAmendmentHistory = Boolean(row.is_amended || Number(row.amendment_count || 0) > 0);
      const isVoided = Boolean(row.is_voided || String(row.record_status || '').toLowerCase() === 'voided');
      return [
        { value: row.log_entry_id },
        { value: row.location_name },
        { value: row.store_number },
        { value: row.template_name },
        { value: row.template_version, isText: false },
        { value: row.staff_name },
        { value: row.staff_initials },
        { value: row.device_id || '' },
        { value: row.original_reading, isText: false },
        { value: row.original_unit },
        { value: row.current_reading, isText: false },
        { value: row.current_unit },
        { value: row.canonical_celsius, isText: false },
        { value: row.result_status },
        { value: row.record_status },
        { value: hasAmendmentHistory ? 'YES' : 'NO' },
        { value: row.amendment_count ?? 0, isText: false },
        { value: isVoided ? 'YES' : 'NO' },
        { value: formatTimestamp(row.device_captured_at) },
        { value: formatTimestamp(row.server_received_at) },
        { value: row.is_offline_sync ? 'YES' : 'NO' },
        { value: row.sync_operation_id || '' },
        { value: row.location_timezone || reportingTimezone || 'UTC' },
      ];
    },
  },
  'corrective-actions': {
    headers: [
      'Corrective Action ID',
      'Log Entry ID',
      'Location',
      'Store Number',
      'Employee Name',
      'Employee Initials',
      'Action Type',
      'Action Taken',
      'Original Reading',
      'Original Unit',
      'Corrected Reading',
      'Corrected Unit',
      'Current Status',
      'Follow-Up Required',
      'Follow-Up Due At (UTC)',
      'Resolution Notes',
      'Created At (UTC)',
      'Resolved At (UTC)',
      'History Count',
      'Reporting Timezone',
    ],
    fetchPage: (params) => reportService.getCorrectiveActionReport(params),
    mapRow: (row, reportingTimezone) => [
      { value: row.corrective_action_id },
      { value: row.log_entry_id },
      { value: row.location_name },
      { value: row.store_number },
      { value: row.employee_name },
      { value: row.employee_initials },
      { value: row.action_type },
      { value: row.action_taken },
      { value: row.original_reading ?? '', isText: false },
      { value: row.original_unit || '' },
      { value: row.corrected_reading ?? '', isText: false },
      { value: row.corrected_unit || '' },
      { value: row.current_status },
      { value: row.follow_up_required ? 'YES' : 'NO' },
      { value: formatTimestamp(row.follow_up_due_at) },
      { value: row.resolution_notes || '' },
      { value: formatTimestamp(row.created_at) },
      { value: formatTimestamp(row.resolved_at) },
      { value: row.history_count ?? 0, isText: false },
      { value: row.location_timezone || reportingTimezone || 'UTC' },
    ],
  },
  audit: {
    headers: [
      'Audit Event ID',
      'Organization ID',
      'Location',
      'Store Number',
      'Action Type',
      'Target Table',
      'Target Record ID',
      'Actor Name',
      'Actor Initials',
      'Reason',
      'Server Timestamp (UTC)',
      'Original Values',
      'New Values',
      'Reporting Timezone',
    ],
    fetchPage: (params) => reportService.getAuditReport(params),
    mapRow: (row, reportingTimezone) => {
      const actorName = row.actor_staff_name || row.actor_user_name || row.actor_name || null;
      const actorInitials = row.actor_staff_initials || row.actor_user_initials || row.actor_initials || '';
      const resolvedActorName = actorName || (!row.actor_user_id && !row.actor_staff_id ? 'System' : 'Unattributed');
      const locationName = row.location_id ? row.location_name || '' : 'Organization-level';
      const storeNumber = row.location_id ? row.store_number || '' : 'Organization-level';

      return [
        { value: row.audit_event_id },
        { value: row.organization_id },
        { value: locationName },
        { value: storeNumber },
        { value: row.action_type },
        { value: row.target_table },
        { value: row.target_record_id },
        { value: resolvedActorName },
        { value: actorName ? actorInitials : '' },
        { value: row.reason || '' },
        { value: formatTimestamp(row.server_timestamp) },
        { value: row.original_values ? JSON.stringify(row.original_values) : '' },
        { value: row.new_values ? JSON.stringify(row.new_values) : '' },
        { value: row.location_timezone || reportingTimezone || 'UTC' },
      ];
    },
  },
};

/**
 * Stream a bounded UTF-8 CSV report to a writable stream (e.g. Express Response).
 * Checks total count on the first batch and rejects before writing headers if
 * the dataset exceeds MAX_CSV_ROWS so responses are never silently truncated.
 */
async function streamCsvReport({
  type,
  organizationId,
  authorizedLocationIds,
  reportingTimezone,
  filters,
  writable,
  onHeadersReady,
  maxRows = MAX_CSV_ROWS,
  batchSize = CSV_BATCH_SIZE,
  reportServiceOverride = null,
}) {
  if (!VALID_CSV_TYPES.has(type)) {
    const err = new Error('Invalid CSV report type. Expected temperatures, corrective-actions, or audit.');
    err.status = 400;
    throw err;
  }

  const def = CSV_DEFINITIONS[type];
  const fetchFn = reportServiceOverride
    ? (params) => {
        if (type === 'temperatures') return reportServiceOverride.getTemperatureReport(params);
        if (type === 'corrective-actions') return reportServiceOverride.getCorrectiveActionReport(params);
        return reportServiceOverride.getAuditReport(params);
      }
    : def.fetchPage;

  let offset = 0;
  let headersWritten = false;
  let totalExported = 0;

  while (true) {
    const pageFilters = {
      ...filters,
      limit: batchSize,
      offset,
    };

    const result = await fetchFn({
      organizationId,
      authorizedLocationIds,
      reportingTimezone,
      filters: pageFilters,
    });

    const total = Number(result?.pagination?.total ?? result?.rows?.length ?? 0);
    if (total > maxRows) {
      throw createLimitError(total, maxRows);
    }

    if (!headersWritten) {
      if (typeof onHeadersReady === 'function') {
        onHeadersReady();
      }
      // UTF-8 BOM for clean Excel Unicode handling
      writable.write('\uFEFF');
      writable.write(formatCsvRow(def.headers));
      headersWritten = true;
    }

    const rows = result.rows || [];
    for (const row of rows) {
      writable.write(formatCsvRow(def.mapRow(row, result.reportingTimezone || reportingTimezone)));
      totalExported += 1;
    }

    if (!result.pagination?.hasMore || rows.length === 0) {
      break;
    }

    offset += batchSize;
    if (offset >= maxRows) {
      break;
    }
  }

  return { totalExported };
}

module.exports = {
  MAX_CSV_ROWS,
  CSV_BATCH_SIZE,
  VALID_CSV_TYPES,
  escapeCsvCell,
  formatCsvRow,
  streamCsvReport,
};
