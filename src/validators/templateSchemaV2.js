'use strict';

const VALID_FIELD_TYPES = new Set([
  'temperature',
  'number',
  'text',
  'multiline_text',
  'dropdown',
  'checkbox',
  'yes_no',
  'datetime',
  'repeating_table',
  'corrective_action',
  'digital_signature',
]);

const VALID_THRESHOLD_MODES = new Set(['MINIMUM', 'MAXIMUM', 'RANGE', 'TARGET']);
const VALID_UNITS = new Set(['C', 'F']);
const VALID_FREQUENCIES = new Set(['DAILY', 'WEEKLY']);
const VALID_WEEK_DAYS = new Set(['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']);
const VALID_REMINDER_TYPES = new Set([
  'UPCOMING',
  'DUE',
  'OVERDUE',
  'CORRECTIVE_ACTION_FOLLOWUP',
  'SIGNATURE_PENDING',
]);

const MAX_SCHEMA_BYTES = 256 * 1024;
const MAX_NESTING_DEPTH = 10;
const MAX_SECTIONS = 30;
const MAX_FIELDS_PER_SECTION = 100;
const TIME_HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;

function assertSchemaError(msg) {
  const err = new Error(msg);
  err.status = 400;
  throw err;
}

function measureDepth(node, current = 1) {
  if (current > MAX_NESTING_DEPTH) {
    assertSchemaError(`Schema nesting depth exceeds maximum allowed (${MAX_NESTING_DEPTH}).`);
  }
  if (!node || typeof node !== 'object') return current;
  let max = current;
  const children = Array.isArray(node) ? node : Object.values(node);
  for (const child of children) {
    if (child && typeof child === 'object') {
      const d = measureDepth(child, current + 1);
      if (d > max) max = d;
    }
  }
  return max;
}

function validateThreshold(threshold, contextLabel) {
  if (!threshold || typeof threshold !== 'object') {
    assertSchemaError(`${contextLabel}: threshold configuration is required.`);
  }
  const mode = String(threshold.mode || '').toUpperCase();
  if (!VALID_THRESHOLD_MODES.has(mode)) {
    assertSchemaError(`${contextLabel}: threshold mode must be MINIMUM, MAXIMUM, RANGE, or TARGET.`);
  }

  const min = threshold.min !== undefined && threshold.min !== null && threshold.min !== '' ? Number(threshold.min) : null;
  const max = threshold.max !== undefined && threshold.max !== null && threshold.max !== '' ? Number(threshold.max) : null;
  const target = threshold.target !== undefined && threshold.target !== null && threshold.target !== '' ? Number(threshold.target) : null;
  const tolerance = threshold.tolerance !== undefined && threshold.tolerance !== null && threshold.tolerance !== '' ? Number(threshold.tolerance) : 0;

  if (mode === 'MINIMUM' && !Number.isFinite(min)) {
    assertSchemaError(`${contextLabel}: MINIMUM threshold requires numeric min.`);
  }
  if (mode === 'MAXIMUM' && !Number.isFinite(max)) {
    assertSchemaError(`${contextLabel}: MAXIMUM threshold requires numeric max.`);
  }
  if (mode === 'RANGE' && (!Number.isFinite(min) || !Number.isFinite(max) || min > max)) {
    assertSchemaError(`${contextLabel}: RANGE threshold requires numeric min <= max.`);
  }
  if (mode === 'TARGET' && (!Number.isFinite(target) || !Number.isFinite(tolerance) || tolerance < 0)) {
    assertSchemaError(`${contextLabel}: TARGET threshold requires numeric target and non-negative tolerance.`);
  }

  return { mode, min, max, target, tolerance };
}

function validateField(field, seenFieldKeys, { allowRepeating = true, contextLabel = 'field' } = {}) {
  if (!field || typeof field !== 'object') {
    assertSchemaError(`${contextLabel}: field definition must be an object.`);
  }

  const key = String(field.key || '').trim();
  if (!KEY_RE.test(key)) {
    assertSchemaError(`${contextLabel}: invalid field key "${key}".`);
  }
  if (seenFieldKeys.has(key)) {
    assertSchemaError(`Duplicate field key "${key}" detected.`);
  }
  seenFieldKeys.add(key);

  const label = String(field.label || '').trim();
  if (!label) {
    assertSchemaError(`${contextLabel} (${key}): field label is required.`);
  }

  const type = String(field.type || '').trim();
  if (!VALID_FIELD_TYPES.has(type)) {
    assertSchemaError(`Unsupported field type "${type}" on field "${key}".`);
  }

  if (type === 'repeating_table' && !allowRepeating) {
    assertSchemaError(`Nested repeating_table is not allowed (field "${key}").`);
  }

  const normalized = {
    key,
    label,
    type,
    required: Boolean(field.required),
    periods: Array.isArray(field.periods) ? field.periods.map((p) => String(p).trim()).filter(Boolean) : null,
  };

  if (type === 'temperature') {
    const unit = String(field.unit || '').toUpperCase();
    if (!VALID_UNITS.has(unit)) {
      assertSchemaError(`Temperature field "${key}" must specify unit C or F.`);
    }
    normalized.unit = unit;
    normalized.precision = field.precision !== undefined ? Number(field.precision) : 0.1;
    if (!Number.isFinite(normalized.precision) || normalized.precision <= 0) {
      assertSchemaError(`Temperature field "${key}" precision must be a positive number.`);
    }
    if (field.threshold) {
      normalized.threshold = validateThreshold(field.threshold, `Temperature field "${key}"`);
    }
  } else if (type === 'number') {
    if (field.unit !== undefined) normalized.unit = String(field.unit).trim();
    if (field.min !== undefined && field.min !== null) {
      const minVal = Number(field.min);
      if (!Number.isFinite(minVal)) assertSchemaError(`Number field "${key}" min must be numeric.`);
      normalized.min = minVal;
    }
    if (field.max !== undefined && field.max !== null) {
      const maxVal = Number(field.max);
      if (!Number.isFinite(maxVal)) assertSchemaError(`Number field "${key}" max must be numeric.`);
      normalized.max = maxVal;
    }
    if (normalized.min !== undefined && normalized.max !== undefined && normalized.min > normalized.max) {
      assertSchemaError(`Number field "${key}" requires min <= max.`);
    }
    if (field.threshold) {
      normalized.threshold = validateThreshold(field.threshold, `Number field "${key}"`);
    }
  } else if (type === 'dropdown') {
    if (!Array.isArray(field.options) || field.options.length === 0) {
      assertSchemaError(`Dropdown field "${key}" requires a non-empty options array.`);
    }
    normalized.options = field.options.map((opt) => {
      if (typeof opt === 'string') return { value: opt, label: opt };
      if (!opt || !opt.value) assertSchemaError(`Dropdown field "${key}" option requires value.`);
      return { value: String(opt.value), label: String(opt.label || opt.value) };
    });
  } else if (type === 'yes_no') {
    normalized.requireCorrectiveActionOnNo = Boolean(field.requireCorrectiveActionOnNo);
  } else if (type === 'repeating_table') {
    if (!Array.isArray(field.columns) || field.columns.length === 0) {
      assertSchemaError(`Repeating table "${key}" requires a non-empty columns array.`);
    }
    const minRows = field.minRows !== undefined ? Number(field.minRows) : 0;
    const maxRows = field.maxRows !== undefined && field.maxRows !== null ? Number(field.maxRows) : null;
    if (!Number.isInteger(minRows) || minRows < 0) {
      assertSchemaError(`Repeating table "${key}" minRows must be a non-negative integer.`);
    }
    if (maxRows !== null && (!Number.isInteger(maxRows) || maxRows < minRows)) {
      assertSchemaError(`Repeating table "${key}" maxRows must be null or integer >= minRows.`);
    }
    normalized.minRows = minRows;
    normalized.maxRows = maxRows;
    normalized.columns = field.columns.map((col) =>
      validateField(col, seenFieldKeys, { allowRepeating: false, contextLabel: `Column in "${key}"` })
    );
  }

  return normalized;
}

function validateTemplateSchemaV2(schema) {
  if (!schema || typeof schema !== 'object') {
    assertSchemaError('Template schema v2 definition is required.');
  }

  const serializedSize = Buffer.byteLength(JSON.stringify(schema), 'utf8');
  if (serializedSize > MAX_SCHEMA_BYTES) {
    assertSchemaError(`Schema size (${serializedSize} bytes) exceeds maximum (${MAX_SCHEMA_BYTES} bytes).`);
  }
  measureDepth(schema);

  const templateName = String(schema.templateName || '').trim();
  if (!templateName || templateName.length > 150) {
    assertSchemaError('Schema v2 templateName is required (1-150 chars).');
  }

  const brand = String(schema.brand || '').trim();
  if (!brand || brand.length > 80) {
    assertSchemaError('Schema v2 brand is required (1-80 chars).');
  }

  // Cadence & periods
  const cadence = schema.cadence;
  if (!cadence || typeof cadence !== 'object') {
    assertSchemaError('Schema v2 cadence configuration is required.');
  }
  const frequency = String(cadence.frequency || '').toUpperCase();
  if (!VALID_FREQUENCIES.has(frequency)) {
    assertSchemaError('Cadence frequency must be DAILY or WEEKLY.');
  }
  let weekStartDay = null;
  if (frequency === 'WEEKLY') {
    weekStartDay = String(cadence.weekStartDay || '').toUpperCase();
    if (!VALID_WEEK_DAYS.has(weekStartDay)) {
      assertSchemaError('WEEKLY cadence requires valid weekStartDay (SUN..SAT).');
    }
  }
  if (!Array.isArray(cadence.periods) || cadence.periods.length === 0) {
    assertSchemaError('Cadence periods must be a non-empty array.');
  }
  const periodSet = new Set();
  const periods = cadence.periods.map((p) => {
    const pk = String(p || '').trim();
    if (!KEY_RE.test(pk)) {
      assertSchemaError(`Invalid cadence period key "${pk}".`);
    }
    if (periodSet.has(pk)) {
      assertSchemaError(`Duplicate cadence period key "${pk}".`);
    }
    periodSet.add(pk);
    return pk;
  });

  // Scheduling
  const scheduling = schema.scheduling;
  if (!scheduling || typeof scheduling !== 'object' || !TIME_HHMM_RE.test(String(scheduling.dueTimeLocal || ''))) {
    assertSchemaError('Schema v2 scheduling.dueTimeLocal must be valid HH:MM (24-hour).');
  }
  const timezoneSource = String(scheduling.timezoneSource || 'location');
  if (!['location', 'organization'].includes(timezoneSource)) {
    assertSchemaError('scheduling.timezoneSource must be location or organization.');
  }

  // Reminders
  const reminders = Array.isArray(schema.reminders) ? schema.reminders : [];
  if (reminders.length > 50) {
    assertSchemaError('Maximum 50 reminder rules allowed per template.');
  }
  const seenRuleKeys = new Set();
  const normalizedReminders = reminders.map((r, idx) => {
    if (!r || typeof r !== 'object') {
      assertSchemaError(`Reminder rule at index ${idx} must be an object.`);
    }
    const key = String(r.key || '').trim();
    if (!KEY_RE.test(key)) assertSchemaError(`Invalid reminder rule key "${key}".`);
    if (seenRuleKeys.has(key)) assertSchemaError(`Duplicate reminder rule key "${key}".`);
    seenRuleKeys.add(key);

    const period = String(r.period || 'ALL').trim();
    if (period !== 'ALL' && !periodSet.has(period)) {
      assertSchemaError(`Reminder rule "${key}" references unknown period "${period}".`);
    }
    const reminderType = String(r.reminderType || '').toUpperCase();
    if (!VALID_REMINDER_TYPES.has(reminderType)) {
      assertSchemaError(`Reminder rule "${key}" has invalid reminderType "${reminderType}".`);
    }
    if (!TIME_HHMM_RE.test(String(r.triggerTimeLocal || '')) || !TIME_HHMM_RE.test(String(r.dueTimeLocal || ''))) {
      assertSchemaError(`Reminder rule "${key}" requires valid HH:MM triggerTimeLocal and dueTimeLocal.`);
    }
    if (!Array.isArray(r.roles) || r.roles.length === 0) {
      assertSchemaError(`Reminder rule "${key}" requires a non-empty roles array.`);
    }
    return {
      key,
      period,
      reminderType,
      triggerTimeLocal: String(r.triggerTimeLocal),
      dueTimeLocal: String(r.dueTimeLocal),
      roles: r.roles.map((role) => String(role).trim()).filter(Boolean),
    };
  });

  // Corrective Action Policy
  const caPolicy = schema.correctiveActionPolicy || {};
  const followUpInterval =
    caPolicy.followUpIntervalMinutes !== undefined && caPolicy.followUpIntervalMinutes !== null
      ? Number(caPolicy.followUpIntervalMinutes)
      : null;
  if (followUpInterval !== null && (!Number.isInteger(followUpInterval) || followUpInterval <= 0)) {
    assertSchemaError('correctiveActionPolicy.followUpIntervalMinutes must be null or a positive integer.');
  }

  // Attribution & Manager Approval
  const attribution = {
    requireEmployeePin: schema.attribution?.requireEmployeePin !== false,
  };

  const approval = schema.managerApproval;
  if (!approval || typeof approval !== 'object' || !Array.isArray(approval.requiredPeriods)) {
    assertSchemaError('Schema v2 managerApproval.requiredPeriods array is required.');
  }
  for (const ap of approval.requiredPeriods) {
    if (ap !== 'ALL' && ap !== 'WEEKLY' && !periodSet.has(ap)) {
      assertSchemaError(`managerApproval.requiredPeriods references unknown period "${ap}".`);
    }
  }
  if (!Array.isArray(approval.allowedRoles) || approval.allowedRoles.length === 0) {
    assertSchemaError('Schema v2 managerApproval.allowedRoles must be a non-empty array.');
  }

  // PDF Layout
  const pdfLayout = schema.pdfLayout || { pageSize: 'LETTER', orientation: 'portrait' };
  if (String(pdfLayout.pageSize || 'LETTER').toUpperCase() !== 'LETTER') {
    assertSchemaError('pdfLayout.pageSize must be LETTER.');
  }
  if (!['portrait', 'landscape'].includes(String(pdfLayout.orientation || 'portrait'))) {
    assertSchemaError('pdfLayout.orientation must be portrait or landscape.');
  }

  // Sections & Fields
  if (!Array.isArray(schema.sections) || schema.sections.length === 0) {
    assertSchemaError('Schema v2 requires at least one section.');
  }
  if (schema.sections.length > MAX_SECTIONS) {
    assertSchemaError(`Maximum ${MAX_SECTIONS} sections allowed.`);
  }

  const seenSectionKeys = new Set();
  const seenFieldKeys = new Set();
  const normalizedSections = schema.sections.map((sec) => {
    if (!sec || typeof sec !== 'object') {
      assertSchemaError('Section must be an object.');
    }
    const secKey = String(sec.key || '').trim();
    if (!KEY_RE.test(secKey)) assertSchemaError(`Invalid section key "${secKey}".`);
    if (seenSectionKeys.has(secKey)) assertSchemaError(`Duplicate section key "${secKey}".`);
    seenSectionKeys.add(secKey);

    const title = String(sec.title || '').trim();
    if (!title) assertSchemaError(`Section "${secKey}" requires a title.`);

    if (!Array.isArray(sec.fields) || sec.fields.length === 0) {
      assertSchemaError(`Section "${secKey}" must contain at least one field.`);
    }
    if (sec.fields.length > MAX_FIELDS_PER_SECTION) {
      assertSchemaError(`Section "${secKey}" exceeds maximum ${MAX_FIELDS_PER_SECTION} fields.`);
    }

    const fields = sec.fields.map((f) =>
      validateField(f, seenFieldKeys, { allowRepeating: true, contextLabel: `Section "${secKey}"` })
    );

    return {
      key: secKey,
      title,
      description: sec.description ? String(sec.description).trim() : '',
      fields,
    };
  });

  return {
    schemaVersion: 2,
    templateName,
    brand,
    cadence: { frequency, weekStartDay, periods },
    scheduling: { dueTimeLocal: String(scheduling.dueTimeLocal), timezoneSource },
    reminders: normalizedReminders,
    correctiveActionPolicy: {
      requireOnOutOfRange: caPolicy.requireOnOutOfRange !== false,
      followUpIntervalMinutes: followUpInterval,
    },
    attribution,
    managerApproval: {
      requiredPeriods: approval.requiredPeriods.map((p) => String(p).trim()),
      allowedRoles: approval.allowedRoles.map((r) => String(r).trim()),
      requireDrawnSignature: Boolean(approval.requireDrawnSignature),
    },
    pdfLayout: {
      pageSize: 'LETTER',
      orientation: String(pdfLayout.orientation || 'portrait'),
      showBrandDisclaimer: pdfLayout.showBrandDisclaimer !== false,
    },
    sections: normalizedSections,
  };
}

module.exports = {
  VALID_FIELD_TYPES,
  VALID_THRESHOLD_MODES,
  VALID_FREQUENCIES,
  VALID_REMINDER_TYPES,
  MAX_NESTING_DEPTH,
  MAX_SCHEMA_BYTES,
  validateTemplateSchemaV2,
};
