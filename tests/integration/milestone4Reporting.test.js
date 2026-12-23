'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');

process.env.NODE_ENV = 'test';
process.env.SETUP_BOOTSTRAP_SECRET = 'm4-report-secret';

const { setPool } = require('../../src/db/pool');
const { createApp } = require('../../src/app');
const { createMockPool } = require('../helpers/mockPool');
const { redactAuditPayload, parseReportFilters } = require('../../src/services/reportService');

function parseCookies(setCookieHeaders) {
  if (!setCookieHeaders) return '';
  return setCookieHeaders.map((c) => c.split(';')[0]).join('; ');
}

test('reportService unit checks: filter validation & audit secret redaction', () => {
  assert.throws(() => parseReportFilters({ locationId: 'not-a-uuid' }), /Invalid locationId/);
  assert.throws(() => parseReportFilters({ startDate: 'bad-date' }), /Invalid startDate/);
  assert.throws(
    () => parseReportFilters({ startDate: '2026-01-01', endDate: '2026-06-01' }),
    /cannot exceed 90 days/
  );
  assert.throws(() => parseReportFilters({ limit: '0' }), /positive integer/);

  const clamped = parseReportFilters({ limit: '500' });
  assert.equal(clamped.limit, 200);

  const redacted = redactAuditPayload({
    reading_value: 3.5,
    measurement_unit: 'C',
    password_hash: '$2a$12$secret',
    pin_hash: '$2a$12$pinsecret',
    device_token_hash: 'abc123',
    session: { token: 'xyz' },
  });
  assert.equal(redacted.reading_value, 3.5);
  assert.equal(redacted.password_hash, undefined);
  assert.equal(redacted.pin_hash, undefined);
  assert.equal(redacted.device_token_hash, undefined);
  assert.equal(redacted.session, undefined);
});

test('Milestone 4 Phase 3: Read-Only Reporting APIs, RBAC, Location Scoping, Void/Amend Math, and Redaction', async () => {
  const mockPool = createMockPool();
  setPool(mockPool);
  const app = createApp();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Unauthenticated -> 401
    const unauthRes = await fetch(`${baseUrl}/api/reports/summary`);
    assert.equal(unauthRes.status, 401);

    // 2. Setup Owner + 2 Locations + Published Template
    const setupPage = await fetch(`${baseUrl}/setup`);
    const csrf = (await setupPage.text()).match(/name="csrf-token" content="([^"]+)"/)[1];
    const c1 = parseCookies(setupPage.headers.getSetCookie());

    const setupRes = await fetch(`${baseUrl}/api/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Cookie: c1 },
      body: JSON.stringify({
        bootstrapSecret: 'm4-report-secret',
        orgName: 'Report Org',
        firstName: 'Owner',
        lastName: 'User',
        initials: 'OU',
        email: 'owner@report.test',
        password: 'StrongPassword123!',
        pin: '1234',
      }),
    });
    assert.equal(setupRes.status, 201);
    const orgId = (await setupRes.json()).organization.id;
    const ownerCookie = parseCookies(setupRes.headers.getSetCookie()) || c1;
    const ownerHeaders = { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Cookie: ownerCookie };

    const loc1 = (await (await fetch(`${baseUrl}/api/locations`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ storeName: 'Store One', storeNumber: 'S-1', timezone: 'America/New_York' }),
    })).json()).location;

    const loc2 = (await (await fetch(`${baseUrl}/api/locations`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ storeName: 'Store Two', storeNumber: 'S-2', timezone: 'America/Chicago' }),
    })).json()).location;

    const tpl = (await (await fetch(`${baseUrl}/api/templates`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({
        name: 'Cooler C',
        category: 'REFRIGERATION',
        schemaDefinition: { measurementType: 'REFRIGERATION', unit: 'C', threshold: { mode: 'MAXIMUM', max: 4 } },
      }),
    })).json()).template;
    await fetch(`${baseUrl}/api/templates/${tpl.id}/publish`, { method: 'POST', headers: ownerHeaders });
    await fetch(`${baseUrl}/api/templates/${tpl.id}/assign`, {
      method: 'PUT',
      headers: ownerHeaders,
      body: JSON.stringify({ locationIds: [loc1.id, loc2.id] }),
    });

    // 3. Submit: (a) PASS at Store 1, (b) OUT_OF_RANGE at Store 1 (then amended), (c) PASS at Store 1 (then voided), (d) PASS at Store 2
    const passLog = (await (await fetch(`${baseUrl}/api/haccp/logs`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ locationId: loc1.id, templateId: tpl.id, reading: 2.0, unit: 'C' }),
    })).json()).logEntry;
    assert.ok(passLog?.id, 'passLog should be created');

    const outLog = (await (await fetch(`${baseUrl}/api/haccp/logs`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({
        locationId: loc1.id,
        templateId: tpl.id,
        reading: 8.0,
        unit: 'C',
        correctiveAction: { actionType: 'Adjust Equipment', description: 'Lowered thermostat' },
      }),
    })).json()).logEntry;

    await fetch(`${baseUrl}/api/haccp/logs/${outLog.id}/amend`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ newReading: 6.0, newUnit: 'C', reason: 'Probe recheck' }),
    });

    const voidLog = (await (await fetch(`${baseUrl}/api/haccp/logs`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ locationId: loc1.id, templateId: tpl.id, reading: 1.5, unit: 'C' }),
    })).json()).logEntry;

    await fetch(`${baseUrl}/api/haccp/logs/${voidLog.id}/void`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ reason: 'Duplicate check' }),
    });

    await fetch(`${baseUrl}/api/haccp/logs`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ locationId: loc2.id, templateId: tpl.id, reading: 3.0, unit: 'C' }),
    });

    // 4. Owner summary for Store 1: 3 total, 2 active (1 PASS, 1 OUT_OF_RANGE), 1 voided (excluded from denominator -> 50% pass!), 1 amended
    const sumRes = await fetch(`${baseUrl}/api/reports/summary?locationId=${loc1.id}`, { headers: { Cookie: ownerCookie } });
    assert.equal(sumRes.status, 200);
    const sumJson = await sumRes.json();
    assert.equal(sumJson.totalReadings, 3, JSON.stringify({ sumJson, entriesCount: mockPool.state.logEntries.length }));
    assert.equal(sumJson.activeReadings, 2);
    assert.equal(sumJson.passCount, 1);
    assert.equal(sumJson.outOfRangeCount, 1);
    assert.equal(sumJson.voidedCount, 1);
    assert.equal(sumJson.amendedCount, 1);
    assert.equal(sumJson.activeCompliancePassPercentage, 50);
    assert.equal(sumJson.openCorrectiveActions, 1);
    assert.equal(sumJson.reportingTimezone, 'America/New_York');

    // 5. Temperature history includes voided & amended with original reading preserved
    const tempRes = await fetch(`${baseUrl}/api/reports/temperatures?locationId=${loc1.id}`, { headers: { Cookie: ownerCookie } });
    assert.equal(tempRes.status, 200);
    const tempJson = await tempRes.json();
    assert.equal(tempJson.rows.length, 3);
    const amendedRow = tempJson.rows.find((r) => r.log_entry_id === outLog.id);
    assert.equal(amendedRow.original_reading, 8.0);
    assert.equal(amendedRow.current_reading, 6.0);
    assert.equal(amendedRow.is_amended, true);
    const voidedRow = tempJson.rows.find((r) => r.log_entry_id === voidLog.id);
    assert.equal(voidedRow.is_voided, true);

    // 6. Corrective actions & Audit trail endpoints
    const caRes = await fetch(`${baseUrl}/api/reports/corrective-actions?locationId=${loc1.id}`, { headers: { Cookie: ownerCookie } });
    assert.equal(caRes.status, 200);
    assert.equal((await caRes.json()).rows.length, 1);

    // Inject a sensitive field in mock audit entry to verify redaction
    mockPool.state.auditLog[0].new_values = { reading_value: 2.0, password_hash: 'SECRET_HASH', pin_hash: 'SECRET_PIN' };
    const auditRes = await fetch(`${baseUrl}/api/reports/audit?locationId=${loc1.id}`, { headers: { Cookie: ownerCookie } });
    assert.equal(auditRes.status, 200);
    const auditJson = await auditRes.json();
    assert.ok(auditJson.rows.length >= 1);
    for (const row of auditJson.rows) {
      if (row.new_values) {
        assert.equal(row.new_values.password_hash, undefined);
        assert.equal(row.new_values.pin_hash, undefined);
      }
    }

    // 7. Cross-org & invalid filter rejections
    assert.equal((await fetch(`${baseUrl}/api/reports/summary?organizationId=${crypto.randomUUID()}`, { headers: { Cookie: ownerCookie } })).status, 403);
    assert.equal((await fetch(`${baseUrl}/api/reports/temperatures?staffId=bad`, { headers: { Cookie: ownerCookie } })).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/reports/temperatures?locationId=${crypto.randomUUID()}`, { headers: { Cookie: ownerCookie } })).status, 403);

    // 8. Inspector user assigned ONLY to Store 1 -> allowed Store 1, denied Store 2 (403)
    await fetch(`${baseUrl}/api/staff`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({
        firstName: 'State',
        lastName: 'Inspector',
        initials: 'SI',
        email: 'inspector@report.test',
        password: 'StrongPassword123!',
        assignments: [{ locationId: loc1.id, roleKey: 'inspector' }],
      }),
    });

    const inspPage = await fetch(`${baseUrl}/login`);
    const inspCsrf = (await inspPage.text()).match(/name="csrf-token" content="([^"]+)"/)[1];
    const inspPageCookie = parseCookies(inspPage.headers.getSetCookie());
    const inspLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': inspCsrf, Cookie: inspPageCookie },
      body: JSON.stringify({ email: 'inspector@report.test', password: 'StrongPassword123!' }),
    });
    assert.equal(inspLogin.status, 200);
    const inspCookie = parseCookies(inspLogin.headers.getSetCookie()) || inspPageCookie;

    assert.equal((await fetch(`${baseUrl}/api/reports/summary?locationId=${loc1.id}`, { headers: { Cookie: inspCookie } })).status, 200);
    assert.equal((await fetch(`${baseUrl}/api/reports/audit?locationId=${loc1.id}`, { headers: { Cookie: inspCookie } })).status, 200);
    assert.equal((await fetch(`${baseUrl}/api/reports/summary?locationId=${loc2.id}`, { headers: { Cookie: inspCookie } })).status, 403);

    // 9. Viewer user assigned to Store 1 -> reports.view allowed (200), audit.view denied (403)
    await fetch(`${baseUrl}/api/staff`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({
        firstName: 'Read',
        lastName: 'Viewer',
        initials: 'RV',
        email: 'viewer@report.test',
        password: 'StrongPassword123!',
        assignments: [{ locationId: loc1.id, roleKey: 'viewer' }],
      }),
    });
    const viewPage = await fetch(`${baseUrl}/login`);
    const viewCsrf = (await viewPage.text()).match(/name="csrf-token" content="([^"]+)"/)[1];
    const viewPageCookie = parseCookies(viewPage.headers.getSetCookie());
    const viewLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': viewCsrf, Cookie: viewPageCookie },
      body: JSON.stringify({ email: 'viewer@report.test', password: 'StrongPassword123!' }),
    });
    const viewCookie = parseCookies(viewLogin.headers.getSetCookie()) || viewPageCookie;
    assert.equal((await fetch(`${baseUrl}/api/reports/temperatures?locationId=${loc1.id}`, { headers: { Cookie: viewCookie } })).status, 200);
    assert.equal((await fetch(`${baseUrl}/api/reports/audit?locationId=${loc1.id}`, { headers: { Cookie: viewCookie } })).status, 403);

    // 10. Inspector Dashboard UI (GET /inspector) RBAC, Audit Visibility, Location Isolation, and CSP
    const unauthDash = await fetch(`${baseUrl}/inspector`, { redirect: 'manual' });
    assert.equal(unauthDash.status, 302);

    const ownerDash = await fetch(`${baseUrl}/inspector`, { headers: { Cookie: ownerCookie } });
    assert.equal(ownerDash.status, 200);
    const ownerDashHtml = await ownerDash.text();
    assert.doesNotMatch(ownerDashHtml, /\sonclick=/i);
    assert.match(ownerDashHtml, /data-can-view-audit="true"/);
    assert.match(ownerDashHtml, /id="insp-section-audit"/);
    assert.match(ownerDashHtml, /<script src="\/js\/inspector\.js"><\/script>/);
    assert.match(ownerDashHtml, /Voided records are excluded from active compliance calculations/);

    const inspDash = await fetch(`${baseUrl}/inspector`, { headers: { Cookie: inspCookie } });
    assert.equal(inspDash.status, 200);
    const inspDashHtml = await inspDash.text();
    assert.match(inspDashHtml, /data-can-view-audit="true"/);
    assert.match(inspDashHtml, /Store One/);
    assert.doesNotMatch(inspDashHtml, /Store Two/);

    const viewDash = await fetch(`${baseUrl}/inspector`, { headers: { Cookie: viewCookie } });
    assert.equal(viewDash.status, 200);
    const viewDashHtml = await viewDash.text();
    assert.match(viewDashHtml, /data-can-view-audit="false"/);
    assert.doesNotMatch(viewDashHtml, /id="insp-section-audit"/);

    // PIN-only session cannot access /inspector (403)
    const pinStaff = (await (await fetch(`${baseUrl}/api/staff`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({
        firstName: 'Pin',
        lastName: 'Worker',
        initials: 'PW',
        pin: '2468',
        assignments: [{ locationId: loc1.id, roleKey: 'staff' }],
      }),
    })).json()).staff;
    const regPinDev = await (
      await fetch(`${baseUrl}/api/devices`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ locationId: loc1.id, deviceName: 'Insp Test Tablet', deviceMode: 'shared' }),
      })
    ).json();
    const pairedPinDev = await (
      await fetch(`${baseUrl}/api/devices/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Cookie: ownerCookie },
        body: JSON.stringify({ token: regPinDev.invitation.pairingToken }),
      })
    ).json();
    const pinPage = await fetch(`${baseUrl}/login`);
    const pinCsrf = (await pinPage.text()).match(/name="csrf-token" content="([^"]+)"/)[1];
    const pinPageCookie = parseCookies(pinPage.headers.getSetCookie());
    const pinLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': pinCsrf, Cookie: pinPageCookie },
      body: JSON.stringify({ email: 'owner@report.test', password: 'StrongPassword123!' }),
    });
    const pinSessCookie = parseCookies(pinLoginRes.headers.getSetCookie()) || pinPageCookie;
    const pinAuth = await fetch(`${baseUrl}/api/devices/shared/pin-auth`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': pinCsrf,
        Cookie: pinSessCookie,
        'X-Device-Id': pairedPinDev.device.id,
        'X-Device-Credential': pairedPinDev.deviceCredential,
      },
      body: JSON.stringify({ pin: '2468' }),
    });
    assert.equal(pinAuth.status, 200);
    assert.equal((await pinAuth.clone().json()).staff.id, pinStaff.id);
    const pinDash = await fetch(`${baseUrl}/inspector`, { headers: { Cookie: pinSessCookie } });
    assert.equal(pinDash.status, 403);

    const inspJsRes = await fetch(`${baseUrl}/js/inspector.js`);
    assert.equal(inspJsRes.status, 200);
  } finally {
    server.close();
  }
});
