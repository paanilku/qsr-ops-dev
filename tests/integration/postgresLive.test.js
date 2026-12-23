'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { runMigrations } = require('../../src/db/migrate');

const dbUrl = process.env.DATABASE_URL;
const shouldRunLivePg = Boolean(dbUrl && process.env.RUN_PG_LIVE_TESTS === '1');

test('Live PostgreSQL migrations & audit immutability', { skip: !shouldRunLivePg }, async () => {
  // Safety guard: refuse to run against a non-test database if it already has non-test data unless explicitly qsr_ops_test
  assert.match(dbUrl, /qsr_ops_test/, 'Live PostgreSQL tests must target the disposable qsr_ops_test database.');

  const pool = new Pool({ connectionString: dbUrl });
  try {
    await runMigrations(pool);
    const { rows } = await pool.query('SELECT version FROM schema_migrations ORDER BY version ASC');
    const versions = rows.map((r) => r.version);
    assert.deepEqual(versions, [
      '001_core_schema.sql',
      '002_seed_roles_permissions.sql',
      '003_audit_immutability.sql',
      '004_milestone2_operational_core.sql',
    ]);

    // Verify entry_audit_log rejects UPDATE and DELETE at DB trigger level
    const { rows: inserted } = await pool.query(
      `INSERT INTO entry_audit_log (target_table, action_type, reason)
       VALUES ('test_probe', 'TEST_EVENT', 'Verify trigger')
       RETURNING id`
    );
    await assert.rejects(
      () => pool.query('UPDATE entry_audit_log SET reason = $1 WHERE id = $2', ['tamper', inserted[0].id]),
      /append-only/
    );
    await assert.rejects(
      () => pool.query('DELETE FROM entry_audit_log WHERE id = $1', [inserted[0].id]),
      /append-only/
    );
  } finally {
    await pool.end();
  }
});
