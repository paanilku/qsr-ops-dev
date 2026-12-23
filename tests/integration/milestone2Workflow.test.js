'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.NODE_ENV = 'test';
process.env.SETUP_BOOTSTRAP_SECRET = 'm2-secret-123';

const { setPool } = require('../../src/db/pool');
const { createApp } = require('../../src/app');
const { createMockPool } = require('../helpers/mockPool');

function parseCookies(setCookieHeaders) {
  if (!setCookieHeaders) return '';
  return setCookieHeaders.map((c) => c.split(';')[0]).join('; ');
}

test('Milestone 2 E2E Workflow: Content Groups, Templates, Module Activation, HACCP, Corrective Actions, Owner Amend/Void', async () => {
  const mockPool = createMockPool();
  setPool(mockPool);
  const app = createApp();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Setup Owner + Org + Location
    const setupPage = await fetch(`${baseUrl}/setup`);
    const csrf = (await setupPage.text()).match(/name="csrf-token" content="([^"]+)"/)[1];
    const c1 = parseCookies(setupPage.headers.getSetCookie());

    const setupRes = await fetch(`${baseUrl}/api/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Cookie: c1 },
      body: JSON.stringify({
        bootstrapSecret: 'm2-secret-123',
        orgName: 'TEST1',
        firstName: 'Owner',
        lastName: 'User',
        initials: 'OU',
        email: 'owner@test1.local',
        password: 'StrongPassword123!',
        pin: '1234',
      }),
    });
    assert.equal(setupRes.status, 201);
    const cookie = parseCookies(setupRes.headers.getSetCookie()) || c1;
    const headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Cookie: cookie };

    const locRes = await fetch(`${baseUrl}/api/locations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ storeName: 'QSR Test Restaurant', storeNumber: 'TEST-001', brandTag: 'TEST' }),
    });
    assert.equal(locRes.status, 201);
    const locId = (await locRes.json()).location.id;

    // 2. Create Content Group + Template + Publish + Assign + Immutable Edit Check
    const cgRes = await fetch(`${baseUrl}/api/content-groups`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Food Safety', description: 'Core HACCP checks' }),
    });
    assert.equal(cgRes.status, 201);
    const cgId = (await cgRes.json()).contentGroup.id;

    const tplRes = await fetch(`${baseUrl}/api/templates`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        contentGroupId: cgId,
        name: 'Cooking Temperature Log',
        category: 'COOKING',
        schemaDefinition: {
          measurementType: 'COOKING',
          unit: 'F',
          threshold: { mode: 'MINIMUM', min: 165 },
        },
      }),
    });
    assert.equal(tplRes.status, 201);
    const tplId = (await tplRes.json()).template.id;

    // Publish
    const pubRes = await fetch(`${baseUrl}/api/templates/${tplId}/publish`, { method: 'POST', headers });
    assert.equal(pubRes.status, 200);

    // Editing published template directly must fail (409)
    const editPubRes = await fetch(`${baseUrl}/api/templates/${tplId}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ name: 'Hacked' }),
    });
    assert.equal(editPubRes.status, 409);

    // Assign to location
    const assignRes = await fetch(`${baseUrl}/api/templates/${tplId}/assign`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ locationIds: [locId] }),
    });
    assert.equal(assignRes.status, 200);

    // 3. Submit PASS HACCP reading
    const passRes = await fetch(`${baseUrl}/api/haccp/logs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ locationId: locId, templateId: tplId, reading: 170, unit: 'F' }),
    });
    assert.equal(passRes.status, 201);
    const passJson = await passRes.json();
    assert.equal(passJson.logEntry.result_status, 'PASS');

    // 4. Submit OUT_OF_RANGE without corrective action -> 400
    const missingCaRes = await fetch(`${baseUrl}/api/haccp/logs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ locationId: locId, templateId: tplId, reading: 150, unit: 'F' }),
    });
    assert.equal(missingCaRes.status, 400);

    // 5. Submit OUT_OF_RANGE with corrective action -> 201 + OPEN CA
    const failRes = await fetch(`${baseUrl}/api/haccp/logs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        locationId: locId,
        templateId: tplId,
        reading: 150,
        unit: 'F',
        correctiveAction: { actionType: 'Recheck Temperature', description: 'Returned chicken to grill' },
      }),
    });
    assert.equal(failRes.status, 201);
    const failJson = await failRes.json();
    assert.equal(failJson.logEntry.result_status, 'OUT_OF_RANGE');
    assert.equal(failJson.correctiveAction.status, 'OPEN');

    // 6. Update Corrective Action status -> IN_PROGRESS -> RESOLVED
    const caId = failJson.correctiveAction.id;
    const caUpd = await fetch(`${baseUrl}/api/corrective-actions/${caId}/status`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ status: 'RESOLVED', correctedReading: 172, correctedUnit: 'F', resolutionNotes: 'Reached 172F' }),
    });
    assert.equal(caUpd.status, 200);
    assert.equal((await caUpd.json()).correctiveAction.status, 'RESOLVED');

    // 7. Owner Amend & Void
    const logId = failJson.logEntry.id;
    // Missing reason -> 400
    const badAmend = await fetch(`${baseUrl}/api/haccp/logs/${logId}/amend`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ newReading: 155, newUnit: 'F', reason: '' }),
    });
    assert.equal(badAmend.status, 400);

    // Valid Amend -> 200 + revision preserved
    const okAmend = await fetch(`${baseUrl}/api/haccp/logs/${logId}/amend`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ newReading: 155, newUnit: 'F', reason: 'Probe calibration offset' }),
    });
    assert.equal(okAmend.status, 200);
    assert.equal((await okAmend.json()).logEntry.status, 'amended');
    assert.equal(mockPool.state.logRevisions.length, 1);
    assert.equal(mockPool.state.logRevisions[0].previous_values.reading_value, 150);

    // Valid Void -> 200
    const okVoid = await fetch(`${baseUrl}/api/haccp/logs/${logId}/void`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ reason: 'Duplicate entry' }),
    });
    assert.equal(okVoid.status, 200);
    assert.equal((await okVoid.json()).logEntry.status, 'voided');

    // 8. Disable haccp_logs module -> new submission rejected with 403
    const modRes = await fetch(`${baseUrl}/api/locations/${locId}/modules/haccp_logs`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ isEnabled: false }),
    });
    assert.equal(modRes.status, 200);

    const blockedRes = await fetch(`${baseUrl}/api/haccp/logs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ locationId: locId, templateId: tplId, reading: 170, unit: 'F' }),
    });
    assert.equal(blockedRes.status, 403);

    // 9. Regression: Amendment UI elements, Celsius unit preservation, and audit detail retrieval
    const haccpPage = await fetch(`${baseUrl}/haccp`, { headers: { Cookie: cookie } });
    assert.equal(haccpPage.status, 200);
    const haccpHtml = await haccpPage.text();
    assert.doesNotMatch(haccpHtml, /\sonclick=/i);
    assert.match(haccpHtml, /id="amend-original-summary"/);
    assert.match(haccpHtml, /id="amend-original-reading"/);
    assert.match(haccpHtml, /id="amend-record-meta"/);
    assert.match(haccpHtml, /id="log-detail-modal"/);
    assert.match(haccpHtml, /id="void-record-meta"/);
    assert.match(haccpHtml, /id="void-original-reading"/);
    assert.match(haccpHtml, /id="void-current-reading"/);
    assert.match(haccpHtml, /id="void-current-status"/);
    assert.match(haccpHtml, /Voiding this record marks it VOIDED/);

    // Re-enable haccp_logs and test Celsius template amendment & audit history
    await fetch(`${baseUrl}/api/locations/${locId}/modules/haccp_logs`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ isEnabled: true }),
    });
    const cTplRes = await fetch(`${baseUrl}/api/templates`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        contentGroupId: cgId,
        name: 'Walk-in Cooler C',
        category: 'REFRIGERATION',
        schemaDefinition: {
          measurementType: 'REFRIGERATION',
          unit: 'C',
          threshold: { mode: 'MAXIMUM', max: 4 },
        },
      }),
    });
    const cTplId = (await cTplRes.json()).template.id;
    await fetch(`${baseUrl}/api/templates/${cTplId}/publish`, { method: 'POST', headers });
    await fetch(`${baseUrl}/api/templates/${cTplId}/assign`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ locationIds: [locId] }),
    });

    const cLogRes = await fetch(`${baseUrl}/api/haccp/logs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ locationId: locId, templateId: cTplId, reading: 3.2, unit: 'C' }),
    });
    assert.equal(cLogRes.status, 201);
    const cLogId = (await cLogRes.json()).logEntry.id;

    // Invalid unit rejected
    const badUnitAmend = await fetch(`${baseUrl}/api/haccp/logs/${cLogId}/amend`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ newReading: 2.5, newUnit: 'K', reason: 'Test' }),
    });
    assert.equal(badUnitAmend.status, 400);

    // Valid Celsius amendment
    const cAmendRes = await fetch(`${baseUrl}/api/haccp/logs/${cLogId}/amend`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ newReading: 2.8, newUnit: 'C', reason: 'Thermometer re-read' }),
    });
    assert.equal(cAmendRes.status, 200);
    const cAmendJson = await cAmendRes.json();
    assert.equal(cAmendJson.logEntry.status, 'amended');
    assert.equal(cAmendJson.logEntry.measurement_unit, 'C');

    // Detail endpoint exposes both original and corrected values in revisions & auditEvents
    const detailRes = await fetch(`${baseUrl}/api/haccp/logs/${cLogId}`, { headers: { Cookie: cookie } });
    assert.equal(detailRes.status, 200);
    const detailJson = await detailRes.json();
    assert.equal(detailJson.revisions.length, 1);
    assert.equal(detailJson.revisions[0].previous_values.reading_value, 3.2);
    assert.equal(detailJson.revisions[0].previous_values.measurement_unit, 'C');
    assert.equal(detailJson.revisions[0].new_values.reading_value, 2.8);
    assert.equal(detailJson.revisions[0].new_values.measurement_unit, 'C');
    assert.ok(detailJson.auditEvents.some((e) => e.action_type === 'OWNER_AMEND'));

    // 10. Void modal regression: list returns both original and current reading, void preserves record & audit
    const listAfterAmend = await fetch(`${baseUrl}/api/haccp/logs?locationId=${locId}`, { headers: { Cookie: cookie } });
    const listJson = await listAfterAmend.json();
    const amendedRow = listJson.logs.find((x) => x.id === cLogId);
    assert.equal(amendedRow.original_reading_value, 3.2);
    assert.equal(amendedRow.reading_value, 2.8);
    assert.equal(amendedRow.status, 'amended');

    // Empty void reason rejected
    const badVoid = await fetch(`${baseUrl}/api/haccp/logs/${cLogId}/void`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ reason: ' ' }),
    });
    assert.equal(badVoid.status, 400);

    // Valid void marks VOIDED without deleting record or revisions
    const cVoidRes = await fetch(`${baseUrl}/api/haccp/logs/${cLogId}/void`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ reason: 'Confirmed test entry void' }),
    });
    assert.equal(cVoidRes.status, 200);
    const cVoidDetail = await (await fetch(`${baseUrl}/api/haccp/logs/${cLogId}`, { headers: { Cookie: cookie } })).json();
    assert.equal(cVoidDetail.logEntry.status, 'voided');
    assert.equal(cVoidDetail.revisions.length, 1);
    assert.ok(cVoidDetail.auditEvents.some((e) => e.action_type === 'OWNER_VOID'));
  } finally {
    server.close();
  }
});
