'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const { setPool, closePool } = require('../../src/db/pool');
const { runMigrations } = require('../../src/db/migrate');
const { hashPassword, hashPin } = require('../../src/services/cryptoService');
const { createTemplate, publishTemplate, assignTemplateToLocations } = require('../../src/services/templateService');
const { registerDevice, confirmPairing, revokeDevice } = require('../../src/services/deviceService');
const { processSyncBatch, recoverSyncOperation } = require('../../src/services/syncService');

const dbUrl = process.env.DATABASE_URL;
const shouldRunLivePg = Boolean(dbUrl && process.env.RUN_PG_LIVE_TESTS === '1');

test('Live PostgreSQL: migrations, audit immutability, offline sync integrity, idempotency, recovery, and revocation', { skip: !shouldRunLivePg }, async () => {
  // Safety guard: refuse to run against a non-test database
  assert.match(dbUrl, /qsr_ops_test/, 'Live PostgreSQL tests must target the disposable qsr_ops_test database.');

  const pool = new Pool({ connectionString: dbUrl });
  setPool(pool);

  try {
    await runMigrations(pool);
    const { rows } = await pool.query('SELECT version FROM schema_migrations ORDER BY version ASC');
    const versions = rows.map((r) => r.version);
    assert.deepEqual(versions, [
      '001_core_schema.sql',
      '002_seed_roles_permissions.sql',
      '003_audit_immutability.sql',
      '004_milestone2_operational_core.sql',
      '005_milestone3_devices_offline.sql',
      '006_milestone4_reporting_permissions.sql',
    ]);

    // Verify Inspector role, GM audit.view, and inspector_pdf module in live PostgreSQL
    const inspPerms = (await pool.query(
      `SELECT permission_key FROM role_permissions WHERE role_key = 'inspector' ORDER BY permission_key`
    )).rows.map((r) => r.permission_key);
    assert.deepEqual(inspPerms, ['audit.view', 'location.view', 'logs.view', 'reports.export', 'reports.view']);

    const gmAudit = (await pool.query(
      `SELECT 1 FROM role_permissions WHERE role_key = 'gm' AND permission_key = 'audit.view'`
    )).rows;
    assert.equal(gmAudit.length, 1);

    const inspMod = (await pool.query(
      `SELECT is_implemented FROM modules WHERE module_key = 'inspector_pdf'`
    )).rows;
    assert.equal(inspMod[0].is_implemented, true);

    // 1. Verify entry_audit_log rejects UPDATE and DELETE at DB trigger level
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

    // 2. Seed isolated test org, user, location, staff, template, and paired device
    const orgId = (await pool.query(
      `INSERT INTO organizations (name, slug, timezone) VALUES ('PG Test Org', $1, 'UTC') RETURNING id`,
      [`pg-test-${Date.now()}`]
    )).rows[0].id;

    const userId = (await pool.query(
      `INSERT INTO users (email, password_hash, first_name, last_name, initials)
       VALUES ($1, $2, 'PG', 'Owner', 'PO') RETURNING id`,
      [`pg-owner-${Date.now()}@test.local`, await hashPassword('StrongPassword123!')]
    )).rows[0].id;

    await pool.query(
      `INSERT INTO organization_memberships (organization_id, user_id, role_key) VALUES ($1, $2, 'owner')`,
      [orgId, userId]
    );

    const locId = (await pool.query(
      `INSERT INTO locations (organization_id, store_name, store_number) VALUES ($1, 'PG Store', 'PG-001') RETURNING id`,
      [orgId]
    )).rows[0].id;

    await pool.query(
      `INSERT INTO store_modules (organization_id, location_id, module_key, is_enabled)
       SELECT $1, $2, module_key, default_enabled FROM modules ON CONFLICT DO NOTHING`,
      [orgId, locId]
    );

    const staffId = (await pool.query(
      `INSERT INTO staff (organization_id, user_id, first_name, last_name, initials, pin_hash)
       VALUES ($1, $2, 'PG', 'Staff', 'PS', $3) RETURNING id`,
      [orgId, userId, await hashPin('1234')]
    )).rows[0].id;

    await pool.query(
      `INSERT INTO staff_location_assignments (organization_id, staff_id, location_id, role_key)
       VALUES ($1, $2, $3, 'staff')`,
      [orgId, staffId, locId]
    );

    const tpl = await createTemplate({
      organizationId: orgId,
      name: 'PG Cooler Check',
      category: 'REFRIGERATION',
      schemaDefinition: { measurementType: 'REFRIGERATION', unit: 'C', threshold: { mode: 'MAXIMUM', max: 4 } },
      actorUserId: userId,
    });
    await publishTemplate({ organizationId: orgId, templateId: tpl.id, actorUserId: userId });
    await assignTemplateToLocations({ organizationId: orgId, templateId: tpl.id, locationIds: [locId], actorUserId: userId });

    const reg = await registerDevice({
      organizationId: orgId,
      locationId: locId,
      deviceName: 'PG Tablet',
      deviceMode: 'shared',
      actorUserId: userId,
    });
    const paired = await confirmPairing({ token: reg.invitation.pairingToken, deviceIdentifier: 'PG-Android' });

    // 3. Offline operation accepted -> sync_operations created & log_entries.sync_operation_id populated
    const opId = crypto.randomUUID();
    const syncRes = await processSyncBatch({
      device: paired.device,
      operations: [{
        operationId: opId,
        organizationId: orgId,
        locationId: locId,
        staffId,
        templateId: tpl.id,
        reading: 3.0,
        unit: 'C',
        captureTimestamp: '2026-12-23T10:00:00Z',
      }],
    });
    assert.equal(syncRes.results[0].status, 'SYNCED');

    const syncRows = (await pool.query('SELECT * FROM sync_operations WHERE operation_id = $1', [opId])).rows;
    assert.equal(syncRows.length, 1);

    const logRows = (await pool.query('SELECT * FROM log_entries WHERE sync_operation_id = $1', [opId])).rows;
    assert.equal(logRows.length, 1);
    assert.equal(Number(logRows[0].reading_value), 3.0);

    // 4. Duplicate operation acknowledged idempotently -> zero duplicate log_entries
    const dupRes = await processSyncBatch({
      device: paired.device,
      operations: [{
        operationId: opId,
        organizationId: orgId,
        locationId: locId,
        staffId,
        templateId: tpl.id,
        reading: 3.0,
        unit: 'C',
        captureTimestamp: '2026-12-23T10:00:00Z',
      }],
    });
    assert.equal(dupRes.results[0].status, 'ALREADY_SYNCED');
    assert.equal((await pool.query('SELECT * FROM log_entries WHERE sync_operation_id = $1', [opId])).rows.length, 1);

    // 5. Missing staffId -> ACTION_REQUIRED, zero rows created
    const missingOpId = crypto.randomUUID();
    const missingRes = await processSyncBatch({
      device: paired.device,
      operations: [{
        operationId: missingOpId,
        organizationId: orgId,
        locationId: locId,
        staffId: null,
        templateId: tpl.id,
        reading: 3.5,
        unit: 'C',
      }],
    });
    assert.equal(missingRes.results[0].status, 'ACTION_REQUIRED');
    assert.equal((await pool.query('SELECT * FROM sync_operations WHERE operation_id = $1', [missingOpId])).rows.length, 0);

    // 6. Controlled recovery -> atomic log_entries + sync_operations + OFFLINE_RECORD_RECOVERED audit
    const recRes = await recoverSyncOperation({
      organizationId: orgId,
      operationId: missingOpId,
      staffId,
      reason: 'Recovered after shift lead verification',
      operation: {
        organizationId: orgId,
        locationId: locId,
        templateId: tpl.id,
        reading: 3.5,
        unit: 'C',
        captureTimestamp: '2026-12-23T09:50:00Z',
      },
      actorUserId: userId,
    });
    assert.equal(recRes.status, 'SYNCED');
    assert.equal((await pool.query('SELECT * FROM sync_operations WHERE operation_id = $1', [missingOpId])).rows.length, 1);
    assert.equal((await pool.query('SELECT * FROM log_entries WHERE sync_operation_id = $1', [missingOpId])).rows.length, 1);
    const auditRec = await pool.query(
      `SELECT * FROM entry_audit_log WHERE target_record_id = $1 AND action_type = 'OFFLINE_RECORD_RECOVERED'`,
      [recRes.logEntryId]
    );
    assert.equal(auditRec.rows.length, 1);

    // 7. Device revocation blocks future sync
    const revokedDev = await revokeDevice({ organizationId: orgId, deviceId: paired.device.id, reason: 'Lost', actorUserId: userId });
    await assert.rejects(
      () => processSyncBatch({ device: revokedDev, operations: [] }),
      /revoked/i
    );
  } finally {
    await closePool();
  }
});
