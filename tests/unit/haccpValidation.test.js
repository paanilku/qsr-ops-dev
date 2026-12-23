'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.NODE_ENV = 'test';

const { toCanonicalCelsius, evaluateThreshold } = require('../../src/services/haccpService');
const { validateTemplateSchema } = require('../../src/services/templateService');

test('toCanonicalCelsius converts C and F accurately and rejects invalid inputs', () => {
  assert.equal(toCanonicalCelsius(0, 'C'), 0);
  assert.equal(toCanonicalCelsius(32, 'F'), 0);
  assert.equal(toCanonicalCelsius(212, 'F'), 100);
  assert.equal(toCanonicalCelsius(165, 'F'), 73.8889);
  assert.throws(() => toCanonicalCelsius('abc', 'F'), /valid number/);
  assert.throws(() => toCanonicalCelsius(100, 'K'), /Unsupported temperature unit/);
});

test('evaluateThreshold validates MINIMUM, MAXIMUM, RANGE, and TARGET modes', () => {
  // MINIMUM: >= 165 F
  assert.equal(
    evaluateThreshold({ reading: 165, unit: 'F', thresholdConfig: { mode: 'MINIMUM', min: 165 }, thresholdUnit: 'F' }).resultStatus,
    'PASS'
  );
  assert.equal(
    evaluateThreshold({ reading: 164.9, unit: 'F', thresholdConfig: { mode: 'MINIMUM', min: 165 }, thresholdUnit: 'F' }).resultStatus,
    'OUT_OF_RANGE'
  );
  // Cross-unit: 75 C > 165 F (73.8889 C) -> PASS
  assert.equal(
    evaluateThreshold({ reading: 75, unit: 'C', thresholdConfig: { mode: 'MINIMUM', min: 165 }, thresholdUnit: 'F' }).resultStatus,
    'PASS'
  );

  // MAXIMUM: <= 41 F
  assert.equal(
    evaluateThreshold({ reading: 38.5, unit: 'F', thresholdConfig: { mode: 'MAXIMUM', max: 41 }, thresholdUnit: 'F' }).resultStatus,
    'PASS'
  );
  assert.equal(
    evaluateThreshold({ reading: 42, unit: 'F', thresholdConfig: { mode: 'MAXIMUM', max: 41 }, thresholdUnit: 'F' }).resultStatus,
    'OUT_OF_RANGE'
  );

  // RANGE: 33 F to 41 F
  assert.equal(
    evaluateThreshold({ reading: 36, unit: 'F', thresholdConfig: { mode: 'RANGE', min: 33, max: 41 }, thresholdUnit: 'F' }).resultStatus,
    'PASS'
  );
  assert.equal(
    evaluateThreshold({ reading: 31, unit: 'F', thresholdConfig: { mode: 'RANGE', min: 33, max: 41 }, thresholdUnit: 'F' }).resultStatus,
    'OUT_OF_RANGE'
  );

  // TARGET: 0 C +/- 2 C
  assert.equal(
    evaluateThreshold({ reading: 1.5, unit: 'C', thresholdConfig: { mode: 'TARGET', target: 0, tolerance: 2 }, thresholdUnit: 'C' }).resultStatus,
    'PASS'
  );
  assert.equal(
    evaluateThreshold({ reading: 3, unit: 'C', thresholdConfig: { mode: 'TARGET', target: 0, tolerance: 2 }, thresholdUnit: 'C' }).resultStatus,
    'OUT_OF_RANGE'
  );
});

test('evaluateThreshold rejects missing readings and unconfigured thresholds', () => {
  assert.throws(() => evaluateThreshold({ reading: '', unit: 'F', thresholdConfig: { mode: 'MINIMUM', min: 165 }, thresholdUnit: 'F' }), /required/);
  assert.throws(() => evaluateThreshold({ reading: 170, unit: 'F', thresholdConfig: null, thresholdUnit: 'F' }), /not configured/);
});

test('validateTemplateSchema validates and normalizes schema definitions', () => {
  const valid = validateTemplateSchema({
    measurementType: 'COOKING',
    unit: 'F',
    threshold: { mode: 'MINIMUM', min: 165 },
  });
  assert.equal(valid.measurementType, 'COOKING');
  assert.equal(valid.threshold.min, 165);

  assert.throws(() => validateTemplateSchema({ measurementType: 'INVALID', unit: 'F', threshold: { mode: 'MINIMUM', min: 10 } }));
  assert.throws(() => validateTemplateSchema({ measurementType: 'COOKING', unit: 'F', threshold: { mode: 'RANGE', min: 50, max: 40 } }));
});

test('004_milestone2_operational_core.sql is strictly additive and non-destructive', () => {
  const sql = fs.readFileSync(
    path.join(__dirname, '..', '..', 'src', 'migrations', '004_milestone2_operational_core.sql'),
    'utf8'
  );
  assert.match(sql, /CREATE TABLE IF NOT EXISTS content_groups/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS log_entry_revisions/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS corrective_action_history/);
  assert.doesNotMatch(sql, /\bDROP TABLE\b/i);
  assert.doesNotMatch(sql, /\bTRUNCATE\b/i);
});
