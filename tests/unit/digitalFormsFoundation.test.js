'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { validateTemplateSchema } = require('../../src/services/templateService');
const {
  computeFormDocumentHash,
  evaluateFormApprovalState,
  buildReminderDedupKey,
} = require('../../src/services/formFoundationService');

function makeHarveysStandardSchema() {
  return {
    schemaVersion: 2,
    templateName: "Harvey's Food Safety Log",
    brand: 'harveys',
    cadence: { frequency: 'DAILY', periods: ['AM', 'PM'] },
    scheduling: { dueTimeLocal: '22:00', timezoneSource: 'location' },
    reminders: [
      {
        key: 'am_cook_due',
        period: 'AM',
        reminderType: 'DUE',
        triggerTimeLocal: '12:30',
        dueTimeLocal: '13:00',
        roles: ['staff', 'gm'],
      },
    ],
    correctiveActionPolicy: { requireOnOutOfRange: true, followUpIntervalMinutes: null },
    attribution: { requireEmployeePin: true },
    managerApproval: { requiredPeriods: ['AM', 'PM'], allowedRoles: ['owner', 'gm'], requireDrawnSignature: false },
    pdfLayout: { pageSize: 'LETTER', orientation: 'landscape' },
    sections: [
      {
        key: 'cooking_temps',
        title: 'Cooking Temperatures',
        fields: [
          {
            key: 'original_burger_cook',
            label: 'Original Burger',
            type: 'temperature',
            unit: 'F',
            precision: 0.1,
            threshold: { mode: 'MINIMUM', min: 165 },
            required: true,
            periods: ['AM', 'PM'],
          },
          {
            key: 'thermometer_ice_bath_am',
            label: 'Daily Thermometer Verification AM',
            type: 'yes_no',
            requireCorrectiveActionOnNo: true,
            required: true,
            periods: ['AM'],
          },
          {
            key: 'quat_dispenser_ppm',
            label: 'QUAT Sanitizer Concentration (From Dispenser)',
            type: 'number',
            unit: 'ppm',
            threshold: { mode: 'RANGE', min: 200, max: 400 },
            required: true,
          },
        ],
      },
    ],
  };
}

test('Schema v2 validates Harveys Standard, Harveys Plus Chicken, Subway Weekly, and Custom Brand templates', () => {
  const harveys = validateTemplateSchema(makeHarveysStandardSchema());
  assert.equal(harveys.schemaVersion, 2);
  assert.equal(harveys.brand, 'harveys');

  const harveysPlus = validateTemplateSchema({
    schemaVersion: 2,
    templateName: "Harvey's Plus Chicken Food Safety Log",
    brand: 'harveys_plus',
    cadence: { frequency: 'DAILY', periods: ['AM', 'PM'] },
    scheduling: { dueTimeLocal: '22:00', timezoneSource: 'location' },
    reminders: [],
    correctiveActionPolicy: { requireOnOutOfRange: true, followUpIntervalMinutes: null },
    attribution: { requireEmployeePin: true },
    managerApproval: { requiredPeriods: ['AM', 'PM'], allowedRoles: ['owner', 'gm'], requireDrawnSignature: false },
    pdfLayout: { pageSize: 'LETTER', orientation: 'portrait' },
    sections: [
      {
        key: 'chicken_cooking',
        title: 'Chicken CCP Cooking Log',
        fields: [
          {
            key: 'chicken_batches',
            label: 'Chicken Cooking Entries',
            type: 'repeating_table',
            minRows: 1,
            maxRows: null,
            columns: [
              { key: 'cook_time', label: 'Time', type: 'datetime', required: true },
              {
                key: 'chicken_temp',
                label: 'Temperature',
                type: 'temperature',
                unit: 'F',
                threshold: { mode: 'MINIMUM', min: 165 },
                required: true,
              },
            ],
          },
        ],
      },
    ],
  });
  assert.equal(harveysPlus.sections[0].fields[0].maxRows, null);

  const subway = validateTemplateSchema({
    schemaVersion: 2,
    templateName: 'Subway Canadian Weekly Temperature Log',
    brand: 'subway_cn',
    cadence: { frequency: 'WEEKLY', weekStartDay: 'WED', periods: ['AM', 'PM'] },
    scheduling: { dueTimeLocal: '21:00', timezoneSource: 'location' },
    reminders: [],
    correctiveActionPolicy: { requireOnOutOfRange: true, followUpIntervalMinutes: 30 },
    attribution: { requireEmployeePin: true },
    managerApproval: { requiredPeriods: ['WEEKLY'], allowedRoles: ['owner', 'gm'], requireDrawnSignature: false },
    pdfLayout: { pageSize: 'LETTER', orientation: 'portrait' },
    sections: [
      {
        key: 'sandwich_unit',
        title: 'Sandwich Unit Cold Holding',
        fields: [
          {
            key: 'steak_cold',
            label: 'Steak',
            type: 'temperature',
            unit: 'C',
            precision: 0.1,
            threshold: { mode: 'RANGE', min: 1, max: 4 },
            required: true,
          },
          {
            key: 'action_notes',
            label: 'Action Taken',
            type: 'multiline_text',
            required: false,
          },
        ],
      },
    ],
  });
  assert.equal(subway.cadence.weekStartDay, 'WED');
  assert.equal(subway.correctiveActionPolicy.followUpIntervalMinutes, 30);

  const custom = validateTemplateSchema({
    schemaVersion: 2,
    templateName: 'Custom Brand Opening Checklist',
    brand: 'custom_bistro',
    cadence: { frequency: 'DAILY', periods: ['OPEN'] },
    scheduling: { dueTimeLocal: '10:00', timezoneSource: 'organization' },
    reminders: [],
    correctiveActionPolicy: { requireOnOutOfRange: true, followUpIntervalMinutes: null },
    attribution: { requireEmployeePin: true },
    managerApproval: { requiredPeriods: ['OPEN'], allowedRoles: ['owner', 'gm'], requireDrawnSignature: true },
    pdfLayout: { pageSize: 'LETTER', orientation: 'portrait' },
    sections: [
      {
        key: 'opening',
        title: 'Opening Checks',
        fields: [
          { key: 'area', label: 'Area', type: 'dropdown', options: ['Line', 'Prep'], required: true },
          { key: 'clean_check', label: 'Sanitized', type: 'checkbox', required: true },
          { key: 'notes', label: 'Notes', type: 'text', required: false },
          { key: 'ca_ref', label: 'Corrective Action', type: 'corrective_action', required: false },
          { key: 'mgr_sig', label: 'Manager Sign-Off', type: 'digital_signature', required: true },
        ],
      },
    ],
  });
  assert.equal(custom.managerApproval.requireDrawnSignature, true);
});

test('Schema v2 rejects invalid field types, duplicate keys, invalid thresholds, schedules, reminders, and deep nesting', () => {
  const badField = makeHarveysStandardSchema();
  badField.sections[0].fields[0].type = 'script_eval';
  assert.throws(() => validateTemplateSchema(badField), /Unsupported field type/);

  const dupKey = makeHarveysStandardSchema();
  dupKey.sections[0].fields.push({ ...dupKey.sections[0].fields[0] });
  assert.throws(() => validateTemplateSchema(dupKey), /Duplicate field key/);

  const badThresh = makeHarveysStandardSchema();
  badThresh.sections[0].fields[0].threshold = { mode: 'RANGE', min: 180, max: 140 };
  assert.throws(() => validateTemplateSchema(badThresh), /min <= max/);

  const badSched = makeHarveysStandardSchema();
  badSched.scheduling.dueTimeLocal = '25:99';
  assert.throws(() => validateTemplateSchema(badSched), /HH:MM/);

  const badRem = makeHarveysStandardSchema();
  badRem.reminders[0].period = 'MIDNIGHT';
  assert.throws(() => validateTemplateSchema(badRem), /unknown period/);

  const nestedRepeating = makeHarveysStandardSchema();
  nestedRepeating.sections[0].fields = [
    {
      key: 'outer_tbl',
      label: 'Outer',
      type: 'repeating_table',
      columns: [{ key: 'inner_tbl', label: 'Inner', type: 'repeating_table', columns: [] }],
    },
  ];
  assert.throws(() => validateTemplateSchema(nestedRepeating), /Nested repeating_table/);

  // Deep object nesting > MAX_NESTING_DEPTH
  const deepSchema = makeHarveysStandardSchema();
  let cur = {};
  const root = cur;
  for (let i = 0; i < 12; i += 1) {
    cur.next = {};
    cur = cur.next;
  }
  deepSchema.extraDeep = root;
  assert.throws(() => validateTemplateSchema(deepSchema), /nesting depth/);
});

test('Schema v1 compatibility remains intact', () => {
  const v1 = validateTemplateSchema({
    measurementType: 'REFRIGERATION',
    unit: 'C',
    threshold: { mode: 'MAXIMUM', max: 4 },
  });
  assert.equal(v1.measurementType, 'REFRIGERATION');
  assert.equal(v1.threshold.max, 4);
});

test('Signature integrity: AM/PM independence, post-approval amendment staleness, and reminder deduplication', () => {
  const formInstanceId = crypto.randomUUID();
  const templateVersionId = crypto.randomUUID();
  const amEntry = {
    id: 'entry-am-1',
    form_field_key: 'burger_am',
    period_key: 'AM',
    reading_value: '170.00',
    measurement_unit: 'F',
    result_status: 'PASS',
    status: 'finalized',
    staff_id: 'staff-1',
    device_captured_at: '2026-12-23T15:00:00.000Z',
  };
  const pmEntry = {
    id: 'entry-pm-1',
    form_field_key: 'burger_pm',
    period_key: 'PM',
    reading_value: '168.00',
    measurement_unit: 'F',
    result_status: 'PASS',
    status: 'finalized',
    staff_id: 'staff-2',
    device_captured_at: '2026-12-23T22:00:00.000Z',
  };

  const amHash = computeFormDocumentHash({
    formInstanceId,
    templateVersionId,
    periodKey: 'AM',
    entries: [amEntry],
  });
  const pmHash = computeFormDocumentHash({
    formInstanceId,
    templateVersionId,
    periodKey: 'PM',
    entries: [pmEntry],
  });

  // 1. AM approved, PM still open -> overallApproved = false, AM = APPROVED, PM = PENDING
  const state1 = evaluateFormApprovalState({
    requiredPeriods: ['AM', 'PM'],
    signatures: [
      {
        id: 'sig-am-1',
        signature_role: 'MANAGER_APPROVAL',
        period_key: 'AM',
        is_current: true,
        decision: 'APPROVED',
        document_hash: amHash,
        signed_at: '2026-12-23T16:00:00.000Z',
      },
    ],
    currentHashesByPeriod: { AM: amHash, PM: pmHash },
  });
  assert.equal(state1.overallApproved, false);
  assert.equal(state1.periodStates.AM.status, 'APPROVED');
  assert.equal(state1.periodStates.PM.status, 'PENDING');

  // 2. Both AM and PM approved -> overallApproved = true
  const state2 = evaluateFormApprovalState({
    requiredPeriods: ['AM', 'PM'],
    signatures: [
      {
        id: 'sig-am-1',
        signature_role: 'MANAGER_APPROVAL',
        period_key: 'AM',
        is_current: true,
        decision: 'APPROVED',
        document_hash: amHash,
        signed_at: '2026-12-23T16:00:00.000Z',
      },
      {
        id: 'sig-pm-1',
        signature_role: 'MANAGER_APPROVAL',
        period_key: 'PM',
        is_current: true,
        decision: 'APPROVED',
        document_hash: pmHash,
        signed_at: '2026-12-23T23:00:00.000Z',
      },
    ],
    currentHashesByPeriod: { AM: amHash, PM: pmHash },
  });
  assert.equal(state2.overallApproved, true);

  // 3. Post-approval amendment to AM entry marks ONLY AM stale while PM stays APPROVED
  const amAmendedHash = computeFormDocumentHash({
    formInstanceId,
    templateVersionId,
    periodKey: 'AM',
    entries: [{ ...amEntry, reading_value: '172.00', status: 'amended' }],
    revisions: [{ id: 'rev-1', log_entry_id: 'entry-am-1', revision_number: 1 }],
  });
  const state3 = evaluateFormApprovalState({
    requiredPeriods: ['AM', 'PM'],
    signatures: [
      {
        id: 'sig-am-1',
        signature_role: 'MANAGER_APPROVAL',
        period_key: 'AM',
        is_current: true,
        decision: 'APPROVED',
        document_hash: amHash,
        signed_at: '2026-12-23T16:00:00.000Z',
      },
      {
        id: 'sig-pm-1',
        signature_role: 'MANAGER_APPROVAL',
        period_key: 'PM',
        is_current: true,
        decision: 'APPROVED',
        document_hash: pmHash,
        signed_at: '2026-12-23T23:00:00.000Z',
      },
    ],
    currentHashesByPeriod: { AM: amAmendedHash, PM: pmHash },
  });
  assert.equal(state3.overallApproved, false);
  assert.equal(state3.periodStates.AM.status, 'STALE_AFTER_AMENDMENT');
  assert.equal(state3.periodStates.PM.status, 'APPROVED');

  // 4. Reminder deduplication keys distinguish AM vs PM and stages
  const kAmDue = buildReminderDedupKey({
    organizationId: 'org-1',
    locationId: 'loc-1',
    formInstanceId,
    reminderRuleId: 'rule-1',
    scheduledOccurrence: '2026-12-23',
    periodKey: 'AM',
    reminderStage: 'DUE',
  });
  const kPmDue = buildReminderDedupKey({
    organizationId: 'org-1',
    locationId: 'loc-1',
    formInstanceId,
    reminderRuleId: 'rule-1',
    scheduledOccurrence: '2026-12-23',
    periodKey: 'PM',
    reminderStage: 'DUE',
  });
  assert.notEqual(kAmDue, kPmDue);
});
