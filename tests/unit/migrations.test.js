'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const MIGRATIONS_DIR = path.join(__dirname, '..', '..', 'src', 'migrations');

test('SQL migrations exist in ordered sequence', () => {
  const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  assert.deepEqual(files, [
    '001_core_schema.sql',
    '002_seed_roles_permissions.sql',
    '003_audit_immutability.sql',
    '004_milestone2_operational_core.sql',
    '005_milestone3_devices_offline.sql',
    '006_milestone4_reporting_permissions.sql',
  ]);
});

test('001_core_schema.sql defines all required core tables', () => {
  const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, '001_core_schema.sql'), 'utf8');
  const requiredTables = [
    'organizations',
    'locations',
    'users',
    'organization_memberships',
    'staff',
    'staff_location_assignments',
    'roles',
    'permissions',
    'devices',
    'device_pairing_tokens',
    'modules',
    'store_modules',
    'content_templates',
    'template_versions',
    'template_assignments',
    'log_entries',
    'corrective_actions',
    'entry_audit_log',
    'sync_operations',
    'system_settings',
  ];

  for (const table of requiredTables) {
    assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`), `Missing table: ${table}`);
  }
});

test('002_seed_roles_permissions.sql seeds 5 roles and zero tenant data', () => {
  const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, '002_seed_roles_permissions.sql'), 'utf8');
  for (const role of ['owner', 'gm', 'lead', 'staff', 'viewer']) {
    assert.match(sql, new RegExp(`'${role}'`), `Missing role: ${role}`);
  }
  assert.doesNotMatch(sql, /INSERT INTO organizations/i);
  assert.doesNotMatch(sql, /INSERT INTO locations/i);
  assert.doesNotMatch(sql, /INSERT INTO users/i);
  assert.doesNotMatch(sql, /INSERT INTO staff/i);
});

test('003_audit_immutability.sql protects entry_audit_log from UPDATE and DELETE', () => {
  const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, '003_audit_immutability.sql'), 'utf8');
  assert.match(sql, /BEFORE UPDATE ON entry_audit_log/);
  assert.match(sql, /BEFORE DELETE ON entry_audit_log/);
});

test('006_milestone4_reporting_permissions.sql is additive, seeds inspector & gm audit.view, and adds indexes', () => {
  const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, '006_milestone4_reporting_permissions.sql'), 'utf8');
  assert.doesNotMatch(sql, /\bDROP\b/i);
  assert.doesNotMatch(sql, /\bTRUNCATE\b/i);
  assert.doesNotMatch(sql, /\bDELETE\b/i);
  assert.match(sql, /'inspector'/);
  for (const perm of ['location.view', 'logs.view', 'reports.view', 'reports.export', 'audit.view']) {
    assert.match(sql, new RegExp(`\\('inspector',\\s*'${perm}'\\)`));
  }
  assert.doesNotMatch(sql, /\('inspector',\s*'logs\.amend'\)/);
  assert.doesNotMatch(sql, /\('inspector',\s*'logs\.void'\)/);
  assert.doesNotMatch(sql, /\('inspector',\s*'staff\.manage'\)/);
  assert.doesNotMatch(sql, /\('inspector',\s*'devices\.manage'\)/);
  assert.match(sql, /\('gm',\s*'audit\.view'\)/);
  assert.match(sql, /UPDATE modules SET is_implemented = TRUE WHERE module_key = 'inspector_pdf'/);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS idx_log_entries_org_loc_received/);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS idx_audit_org_ts/);
});
