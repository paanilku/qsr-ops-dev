'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');

process.env.NODE_ENV = 'test';
process.env.SETUP_BOOTSTRAP_SECRET = 'm4-export-secret';

const { setPool } = require('../../src/db/pool');
const { createApp } = require('../../src/app');
const { createMockPool } = require('../helpers/mockPool');

function parseCookies(setCookieHeaders) {
  if (!setCookieHeaders) return '';
  return setCookieHeaders.map((c) => c.split(';')[0]).join('; ');
}

async function loginAs(baseUrl, email, password) {
  const loginPage = await fetch(`${baseUrl}/login`);
  const csrf = (await loginPage.text()).match(/name="csrf-token" content="([^"]+)"/)[1];
  const cookie = parseCookies(loginPage.headers.getSetCookie());
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Cookie: cookie },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(res.status, 200);
  return {
    csrf,
    cookie: parseCookies(res.headers.getSetCookie()) || cookie,
  };
}

test('Milestone 4 Phase 5: PDF & CSV Compliance Exports, RBAC, Location Scoping, Sanitization, and UI', async () => {
  const mockPool = createMockPool();
  setPool(mockPool);
  const app = createApp();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Unauthenticated export requests -> 401
    assert.equal((await fetch(`${baseUrl}/api/reports/export/pdf`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/reports/export/csv?type=temperatures`)).status, 401);

    // 2. Setup Owner + 2 Locations + Template
    const setupPage = await fetch(`${baseUrl}/setup`);
    const csrf = (await setupPage.text()).match(/name="csrf-token" content="([^"]+)"/)[1];
    const c1 = parseCookies(setupPage.headers.getSetCookie());

    const setupRes = await fetch(`${baseUrl}/api/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Cookie: c1 },
      body: JSON.stringify({
        bootstrapSecret: 'm4-export-secret',
        orgName: 'Export Org',
        firstName: 'Owner',
        lastName: 'Admin',
        initials: 'OA',
        email: 'owner@export.test',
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
      body: JSON.stringify({ storeName: 'Store One', storeNumber: 'E-1', timezone: 'America/New_York' }),
    })).json()).location;

    const loc2 = (await (await fetch(`${baseUrl}/api/locations`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ storeName: 'Store Two', storeNumber: 'E-2', timezone: 'America/Chicago' }),
    })).json()).location;

    const tpl = (await (await fetch(`${baseUrl}/api/templates`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({
        name: 'Cooler Check',
        category: 'REFRIGERATION',
        schemaDefinition: { measurementType: 'REFRIGERATION', unit: 'C', threshold: { mode: 'MAXIMUM', max: 5 } },
      }),
    })).json()).template;

    await fetch(`${baseUrl}/api/templates/${tpl.id}/publish`, { method: 'POST', headers: ownerHeaders });
    await fetch(`${baseUrl}/api/templates/${tpl.id}/assign`, {
      method: 'PUT',
      headers: ownerHeaders,
      body: JSON.stringify({ locationIds: [loc1.id, loc2.id] }),
    });

    // 3. Submit PASS, OUT_OF_RANGE (triggers corrective action), and VOIDED readings
    const passRes = await fetch(`${baseUrl}/api/haccp/logs`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({
        templateId: tpl.id,
        locationId: loc1.id,
        reading: 2.5,
        unit: 'C',
      }),
    });
    assert.equal(passRes.status, 201);

    const oorRes = await fetch(`${baseUrl}/api/haccp/logs`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({
        templateId: tpl.id,
        locationId: loc1.id,
        reading: 9.0,
        unit: 'C',
        correctiveAction: {
          actionType: 'Discard Product',
          description: '=SUM(1,2) Discarded unsafe batch',
        },
      }),
    });
    assert.equal(oorRes.status, 201);
    const oorEntry = (await oorRes.json()).logEntry;

    // Amend the reading twice before voiding to verify distinct-record counting and history retention
    const amendRes1 = await fetch(`${baseUrl}/api/haccp/logs/${oorEntry.id}/amend`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ newReading: 7.5, newUnit: 'C', reason: 'First owner revision' }),
    });
    assert.equal(amendRes1.status, 200);

    const amendRes2 = await fetch(`${baseUrl}/api/haccp/logs/${oorEntry.id}/amend`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ newReading: 7.0, newUnit: 'C', reason: 'Owner amendment verification' }),
    });
    assert.equal(amendRes2.status, 200);

    const voidRes = await fetch(`${baseUrl}/api/haccp/logs/${oorEntry.id}/void`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ reason: '@cmd Duplicate test entry' }),
    });
    assert.equal(voidRes.status, 200);

    // 4. Create Inspector (loc1 only), GM (loc1 only), Viewer (loc1 only), Staff (PIN)
    for (const u of [
      { firstName: 'Health', lastName: 'Inspector', initials: 'HI', email: 'insp@export.test', roleKey: 'inspector', pin: '2222' },
      { firstName: 'General', lastName: 'Manager', initials: 'GM', email: 'gm@export.test', roleKey: 'gm', pin: '3333' },
      { firstName: 'Read', lastName: 'Viewer', initials: 'RV', email: 'viewer@export.test', roleKey: 'viewer', pin: '4444' },
      { firstName: 'Kitchen', lastName: 'Staff', initials: 'KS', email: 'staff@export.test', roleKey: 'staff', pin: '5555' },
    ]) {
      const r = await fetch(`${baseUrl}/api/staff`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({
          firstName: u.firstName,
          lastName: u.lastName,
          initials: u.initials,
          email: u.email,
          pin: u.pin,
          password: 'StrongPassword123!',
          assignments: [{ locationId: loc1.id, roleKey: u.roleKey }],
        }),
      });
      assert.equal(r.status, 201);
    }

    // 5. Owner PDF & CSV exports
    const ownerPdfRes = await fetch(`${baseUrl}/api/reports/export/pdf?locationId=${loc1.id}`, {
      headers: { Cookie: ownerCookie },
    });
    assert.equal(ownerPdfRes.status, 200);
    assert.match(ownerPdfRes.headers.get('content-type') || '', /application\/pdf/);
    const pdfBuf = Buffer.from(await ownerPdfRes.arrayBuffer());
    assert.ok(pdfBuf.subarray(0, 7).toString('ascii').startsWith('%PDF-1.'));

    const ownerTempCsvRes = await fetch(`${baseUrl}/api/reports/export/csv?type=temperatures&locationId=${loc1.id}`, {
      headers: { Cookie: ownerCookie },
    });
    assert.equal(ownerTempCsvRes.status, 200);
    assert.match(ownerTempCsvRes.headers.get('content-type') || '', /text\/csv/);
    const tempCsv = await ownerTempCsvRes.text();
    assert.ok(tempCsv.includes('Log Entry ID'));
    assert.ok(tempCsv.toLowerCase().includes('voided'));
    assert.ok(tempCsv.includes(',voided,YES,2,YES,'));
    assert.ok(tempCsv.includes('PASS'));

    // Summary API distinguishes current amendedCount (0) vs recordsWithAmendmentHistory (1)
    const sumRes = await fetch(`${baseUrl}/api/reports/summary?locationId=${loc1.id}`, {
      headers: { Cookie: ownerCookie },
    });
    assert.equal(sumRes.status, 200);
    const sumJson = await sumRes.json();
    assert.equal(sumJson.amendedCount, 0);
    assert.equal(sumJson.recordsWithAmendmentHistory, 1);
    assert.equal(sumJson.voidedCount, 1);
    assert.equal(sumJson.activeCompliancePassPercentage, 100);

    const ownerCaCsvRes = await fetch(`${baseUrl}/api/reports/export/csv?type=corrective-actions&locationId=${loc1.id}`, {
      headers: { Cookie: ownerCookie },
    });
    assert.equal(ownerCaCsvRes.status, 200);
    const caCsv = await ownerCaCsvRes.text();
    assert.ok(caCsv.includes("'=SUM(1,2) Discarded unsafe batch"));

    const ownerAuditCsvRes = await fetch(`${baseUrl}/api/reports/export/csv?type=audit&locationId=${loc1.id}`, {
      headers: { Cookie: ownerCookie },
    });
    assert.equal(ownerAuditCsvRes.status, 200);
    const auditCsv = await ownerAuditCsvRes.text();
    assert.ok(auditCsv.includes("'@cmd Duplicate test entry"));
    assert.ok(auditCsv.includes(',Store One,E-1,'));
    assert.ok(auditCsv.includes(',Owner Admin,OA,'));
    assert.ok(!auditCsv.includes('password_hash'));
    assert.ok(!auditCsv.includes('pin_hash'));

    // 6. Inspector & GM location-scoped exports
    const inspSession = await loginAs(baseUrl, 'insp@export.test', 'StrongPassword123!');
    assert.equal(
      (await fetch(`${baseUrl}/api/reports/export/pdf?locationId=${loc1.id}`, { headers: { Cookie: inspSession.cookie } })).status,
      200
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/reports/export/pdf?locationId=${loc2.id}`, { headers: { Cookie: inspSession.cookie } })).status,
      403
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/reports/export/csv?type=audit&locationId=${loc1.id}`, { headers: { Cookie: inspSession.cookie } })).status,
      200
    );

    const gmSession = await loginAs(baseUrl, 'gm@export.test', 'StrongPassword123!');
    assert.equal(
      (await fetch(`${baseUrl}/api/reports/export/csv?type=temperatures&locationId=${loc1.id}`, { headers: { Cookie: gmSession.cookie } })).status,
      200
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/reports/export/csv?type=temperatures&locationId=${loc2.id}`, { headers: { Cookie: gmSession.cookie } })).status,
      403
    );

    // 7. Viewer denied exports (403) & export buttons hidden on /inspector
    const viewerSession = await loginAs(baseUrl, 'viewer@export.test', 'StrongPassword123!');
    assert.equal(
      (await fetch(`${baseUrl}/api/reports/export/pdf?locationId=${loc1.id}`, { headers: { Cookie: viewerSession.cookie } })).status,
      403
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/reports/export/csv?type=temperatures&locationId=${loc1.id}`, { headers: { Cookie: viewerSession.cookie } })).status,
      403
    );
    const viewerHtml = await (await fetch(`${baseUrl}/inspector`, { headers: { Cookie: viewerSession.cookie } })).text();
    assert.ok(viewerHtml.includes('data-can-export="false"'));
    assert.ok(!viewerHtml.includes('id="insp-export-pdf-btn"'));

    const inspHtml = await (await fetch(`${baseUrl}/inspector`, { headers: { Cookie: inspSession.cookie } })).text();
    assert.ok(inspHtml.includes('data-can-export="true"'));
    assert.ok(inspHtml.includes('Records With Amendment History'));
    assert.ok(inspHtml.includes('id="kpi-amend-history"'));
    assert.ok(inspHtml.includes('id="insp-export-pdf-btn"'));
    assert.ok(inspHtml.includes('id="insp-export-audit-csv-btn"'));
    assert.ok(!/onclick=/i.test(inspHtml));

    // 8. Filter & type validation
    assert.equal(
      (await fetch(`${baseUrl}/api/reports/export/csv?type=unknown`, { headers: { Cookie: ownerCookie } })).status,
      400
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/reports/export/pdf?staffId=not-a-uuid`, { headers: { Cookie: ownerCookie } })).status,
      400
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/reports/export/pdf?locationId=not-a-uuid`, { headers: { Cookie: ownerCookie } })).status,
      403
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/reports/export/pdf?startDate=2026-01-01&endDate=2026-06-01`, { headers: { Cookie: ownerCookie } })).status,
      400
    );

    // 9. PIN-only Kitchen session rejected (403)
    const regPinDev = await (
      await fetch(`${baseUrl}/api/devices`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ locationId: loc1.id, deviceName: 'Tablet 1', deviceMode: 'shared' }),
      })
    ).json();
    const pairedPinDev = await (
      await fetch(`${baseUrl}/api/devices/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Cookie: ownerCookie },
        body: JSON.stringify({ token: regPinDev.invitation.pairingToken }),
      })
    ).json();
    const pinSession = await loginAs(baseUrl, 'owner@export.test', 'StrongPassword123!');
    const pinAuth = await fetch(`${baseUrl}/api/devices/shared/pin-auth`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': pinSession.csrf,
        Cookie: pinSession.cookie,
        'X-Device-Id': pairedPinDev.device.id,
        'X-Device-Credential': pairedPinDev.deviceCredential,
      },
      body: JSON.stringify({ pin: '5555' }),
    });
    assert.equal(pinAuth.status, 200);

    assert.equal(
      (await fetch(`${baseUrl}/api/reports/export/pdf`, { headers: { Cookie: pinSession.cookie } })).status,
      403
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/reports/export/csv?type=temperatures`, { headers: { Cookie: pinSession.cookie } })).status,
      403
    );

    // 10. Cross-org isolation: explicit foreign organizationId returns 403
    assert.equal(
      (await fetch(`${baseUrl}/api/reports/export/pdf?organizationId=${crypto.randomUUID()}`, { headers: { Cookie: ownerCookie } })).status,
      403
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/reports/export/csv?type=temperatures&organizationId=${crypto.randomUUID()}`, { headers: { Cookie: ownerCookie } })).status,
      403
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
