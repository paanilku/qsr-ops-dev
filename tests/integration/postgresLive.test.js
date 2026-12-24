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
      '007_milestone45_digital_forms_foundation.sql',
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

    // 8. Migration 007 constraints: permissions, form_instances, AM/PM signatures, reminder dedup, and follow-up linkage
    const formPerms = (await pool.query(
      `SELECT role_key, permission_key FROM role_permissions WHERE permission_key IN ('forms.submit', 'forms.approve') ORDER BY role_key, permission_key`
    )).rows;
    assert.ok(formPerms.some((r) => r.role_key === 'owner' && r.permission_key === 'forms.approve'));
    assert.ok(formPerms.some((r) => r.role_key === 'gm' && r.permission_key === 'forms.approve'));
    assert.ok(formPerms.some((r) => r.role_key === 'staff' && r.permission_key === 'forms.submit'));
    assert.ok(!formPerms.some((r) => r.role_key === 'staff' && r.permission_key === 'forms.approve'));
    assert.ok(!formPerms.some((r) => r.role_key === 'inspector'));

    const verId = (await pool.query(
      'SELECT id FROM template_versions WHERE template_id = $1 ORDER BY version_number DESC LIMIT 1',
      [tpl.id]
    )).rows[0].id;

    // Verify composite template/version FK constraint exists and is validated on form_instances
    const fkCheck = (await pool.query(
      `SELECT conname, convalidated
       FROM pg_constraint
       WHERE conname = 'fk_form_instances_ver_tpl_org'
         AND conrelid = 'form_instances'::regclass`
    )).rows;
    assert.equal(
      fkCheck.length,
      1,
      'Missing fk_form_instances_ver_tpl_org (if using docker compose --profile test, recreate db_test with: docker compose --profile test down)'
    );
    assert.equal(fkCheck[0].convalidated, true, 'fk_form_instances_ver_tpl_org must be validated');

    const formInstId = (await pool.query(
      `INSERT INTO form_instances (
         organization_id, location_id, template_id, template_version_id,
         period_type, period_start_date, period_end_date, status, created_by_user_id
       ) VALUES ($1, $2, $3, $4, 'DAILY', '2026-12-23', '2026-12-23', 'IN_PROGRESS', $5)
       RETURNING id`,
      [orgId, locId, tpl.id, verId, userId]
    )).rows[0].id;

    // Duplicate active schedule rejected
    await assert.rejects(
      () => pool.query(
        `INSERT INTO form_instances (
           organization_id, location_id, template_id, template_version_id,
           period_type, period_start_date, period_end_date, status, created_by_user_id
         ) VALUES ($1, $2, $3, $4, 'DAILY', '2026-12-23', '2026-12-23', 'OPEN', $5)`,
        [orgId, locId, tpl.id, verId, userId]
      ),
      /uq_form_instances_active_schedule|unique/i
    );

    // Cross-org location reference rejected by composite FK
    const otherOrgId = (await pool.query(
      `INSERT INTO organizations (name, slug, timezone) VALUES ('Other Org', $1, 'UTC') RETURNING id`,
      [`other-org-${Date.now()}`]
    )).rows[0].id;
    await assert.rejects(
      () => pool.query(
        `INSERT INTO form_instances (
           organization_id, location_id, template_id, template_version_id,
           period_type, period_start_date, period_end_date, status, created_by_user_id
         ) VALUES ($1, $2, $3, $4, 'DAILY', '2026-12-24', '2026-12-24', 'OPEN', $5)`,
        [otherOrgId, locId, tpl.id, verId, userId]
      ),
      /fk_form_instances_loc_org|foreign key/i
    );

    // Cross-template version reference rejected (Template A + Version of Template B)
    const tplB = await createTemplate({
      organizationId: orgId,
      name: 'Other Template B',
      category: 'REFRIGERATION',
      schemaDefinition: { measurementType: 'REFRIGERATION', unit: 'C', threshold: { mode: 'MAXIMUM', max: 4 } },
      actorUserId: userId,
    });
    await publishTemplate({ organizationId: orgId, templateId: tplB.id, actorUserId: userId });
    const verBId = (await pool.query(
      'SELECT id FROM template_versions WHERE template_id = $1 ORDER BY version_number DESC LIMIT 1',
      [tplB.id]
    )).rows[0].id;

    await assert.rejects(
      () => pool.query(
        `INSERT INTO form_instances (
           organization_id, location_id, template_id, template_version_id,
           period_type, period_start_date, period_end_date, status, created_by_user_id
         ) VALUES ($1, $2, $3, $4, 'DAILY', '2026-12-25', '2026-12-25', 'OPEN', $5)`,
        [orgId, locId, tpl.id, verBId, userId]
      ),
      /fk_form_instances_ver_tpl_org|foreign key/i
    );

    // Valid template B + version B pairing succeeds and existing legitimate formInstId remains valid
    const formInstBId = (await pool.query(
      `INSERT INTO form_instances (
         organization_id, location_id, template_id, template_version_id,
         period_type, period_start_date, period_end_date, status, created_by_user_id
       ) VALUES ($1, $2, $3, $4, 'DAILY', '2026-12-25', '2026-12-25', 'OPEN', $5)
       RETURNING id`,
      [orgId, locId, tplB.id, verBId, userId]
    )).rows[0].id;
    assert.ok(formInstBId);
    const existingStillValid = (await pool.query(
      'SELECT id, template_id, template_version_id FROM form_instances WHERE id = $1',
      [formInstId]
    )).rows[0];
    assert.equal(existingStillValid.template_id, tpl.id);
    assert.equal(existingStillValid.template_version_id, verId);

    // Draft template version remains 'draft' while published version became 'published'
    const draftTpl = await createTemplate({
      organizationId: orgId,
      name: 'Draft Only Template',
      category: 'REFRIGERATION',
      schemaDefinition: { measurementType: 'REFRIGERATION', unit: 'C', threshold: { mode: 'MAXIMUM', max: 4 } },
      actorUserId: userId,
    });
    const draftVerStatus = (await pool.query(
      'SELECT status FROM template_versions WHERE template_id = $1',
      [draftTpl.id]
    )).rows[0].status;
    assert.equal(draftVerStatus, 'draft');

    // Independent AM and PM manager approvals coexist; duplicate active AM rejected; cross-org/cross-loc actor rejected
    const hashA = 'a'.repeat(64);
    const hashB = 'b'.repeat(64);
    await pool.query(
      `INSERT INTO form_signatures (
         organization_id, location_id, form_instance_id, template_version_id,
         signature_role, period_key, actor_user_id, actor_role_key, decision, document_hash
       ) VALUES ($1, $2, $3, $4, 'MANAGER_APPROVAL', 'AM', $5, 'owner', 'APPROVED', $6)`,
      [orgId, locId, formInstId, verId, userId, hashA]
    );
    await pool.query(
      `INSERT INTO form_signatures (
         organization_id, location_id, form_instance_id, template_version_id,
         signature_role, period_key, actor_user_id, actor_role_key, decision, document_hash
       ) VALUES ($1, $2, $3, $4, 'MANAGER_APPROVAL', 'PM', $5, 'owner', 'APPROVED', $6)`,
      [orgId, locId, formInstId, verId, userId, hashB]
    );
    await assert.rejects(
      () => pool.query(
        `INSERT INTO form_signatures (
           organization_id, location_id, form_instance_id, template_version_id,
           signature_role, period_key, actor_user_id, actor_role_key, decision, document_hash
         ) VALUES ($1, $2, $3, $4, 'MANAGER_APPROVAL', 'AM', $5, 'owner', 'APPROVED', $6)`,
        [orgId, locId, formInstId, verId, userId, hashA]
      ),
      /uq_form_sig_current_manager_period|unique/i
    );

    // Cross-org user signer & cross-location staff signer rejected
    const otherUserId = (await pool.query(
      `INSERT INTO users (email, password_hash, first_name, last_name, initials)
       VALUES ($1, $2, 'Other', 'User', 'OU') RETURNING id`,
      [`other-user-${Date.now()}@test.local`, await hashPassword('StrongPassword123!')]
    )).rows[0].id;
    await pool.query(
      `INSERT INTO organization_memberships (organization_id, user_id, role_key) VALUES ($1, $2, 'owner')`,
      [otherOrgId, otherUserId]
    );
    await assert.rejects(
      () => pool.query(
        `INSERT INTO form_signatures (
           organization_id, location_id, form_instance_id, template_version_id,
           signature_role, period_key, actor_user_id, actor_role_key, decision, document_hash
         ) VALUES ($1, $2, $3, $4, 'MANAGER_APPROVAL', 'WEEKLY', $5, 'owner', 'APPROVED', $6)`,
        [orgId, locId, formInstId, verId, otherUserId, hashA]
      ),
      /fk_form_sig_actor_user_org|foreign key/i
    );

    const loc2Id = (await pool.query(
      `INSERT INTO locations (organization_id, store_name, store_number, timezone)
       VALUES ($1, 'Second Store', 'S-2', 'UTC') RETURNING id`,
      [orgId]
    )).rows[0].id;
    await assert.rejects(
      () => pool.query(
        `INSERT INTO form_signatures (
           organization_id, location_id, form_instance_id, template_version_id,
           signature_role, period_key, actor_staff_id, actor_role_key, decision, document_hash
         ) VALUES ($1, $2, $3, $4, 'EMPLOYEE_ATTESTATION', 'AM', $5, 'staff', 'ATTESTED', $6)`,
        [orgId, loc2Id, formInstId, verId, staffId, hashA]
      ),
      /fk_form_sig_instance_ver|fk_form_sig_actor_staff_loc|foreign key/i
    );

    // Reminder deduplication & ON DELETE RESTRICT historical preservation
    const ruleId = (await pool.query(
      `INSERT INTO reminder_rules (
         organization_id, location_id, template_id, template_version_id,
         rule_key, period_key, reminder_type, cadence, trigger_time_local, due_time_local, applicable_role
       ) VALUES ($1, $2, $3, $4, 'cook_check', 'AM', 'DUE', 'DAILY', '12:30', '13:00', 'staff')
       RETURNING id`,
      [orgId, locId, tpl.id, verId]
    )).rows[0].id;
    await pool.query(
      `INSERT INTO reminder_events (
         organization_id, location_id, form_instance_id, reminder_rule_id,
         scheduled_occurrence, period_key, reminder_stage
       ) VALUES ($1, $2, $3, $4, '2026-12-23', 'AM', 'DUE')`,
      [orgId, locId, formInstId, ruleId]
    );
    await pool.query(
      `INSERT INTO reminder_events (
         organization_id, location_id, form_instance_id, reminder_rule_id,
         scheduled_occurrence, period_key, reminder_stage
       ) VALUES ($1, $2, $3, $4, '2026-12-23', 'PM', 'DUE')`,
      [orgId, locId, formInstId, ruleId]
    );
    await assert.rejects(
      () => pool.query(
        `INSERT INTO reminder_events (
           organization_id, location_id, form_instance_id, reminder_rule_id,
           scheduled_occurrence, period_key, reminder_stage
         ) VALUES ($1, $2, $3, $4, '2026-12-23', 'AM', 'DUE')`,
        [orgId, locId, formInstId, ruleId]
      ),
      /uq_reminder_events_dedup|unique/i
    );

    // Published template version & reminder rule with events cannot be deleted (ON DELETE RESTRICT)
    await assert.rejects(
      () => pool.query('DELETE FROM template_versions WHERE id = $1', [verId]),
      /foreign key|restrict/i
    );
    await assert.rejects(
      () => pool.query('DELETE FROM reminder_rules WHERE id = $1', [ruleId]),
      /foreign key|restrict/i
    );

    // Corrective action follow-up linkage to authoritative log_entries
    const caId = (await pool.query(
      `INSERT INTO corrective_actions (
         organization_id, location_id, log_entry_id, staff_id, action_taken, status, follow_up_log_entry_id, closed_by_user_id
       ) VALUES ($1, $2, $3, $4, 'Re-checked temp', 'RESOLVED', $3, $5)
       RETURNING id, follow_up_log_entry_id`,
      [orgId, locId, recRes.logEntryId, staffId, userId]
    )).rows[0];
    assert.equal(caId.follow_up_log_entry_id, recRes.logEntryId);

    // Migration atomicity: simulated failed transaction rolls back without partial state
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('CREATE TABLE tmp_rollback_check (id INT)');
      await assert.rejects(() => client.query('SELECT * FROM nonexistent_table_trigger_error'));
      await client.query('ROLLBACK');
      await assert.rejects(() => client.query('SELECT * FROM tmp_rollback_check'), /does not exist/);
    } finally {
      client.release();
    }
  } finally {
    await closePool();
  }
});
