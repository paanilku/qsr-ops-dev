'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');

process.env.NODE_ENV = 'test';
process.env.SETUP_BOOTSTRAP_SECRET = 'm3-secret-123';

const { setPool } = require('../../src/db/pool');
const { createApp } = require('../../src/app');
const { createMockPool } = require('../helpers/mockPool');

function parseCookies(setCookieHeaders) {
  if (!setCookieHeaders) return '';
  return setCookieHeaders.map((c) => c.split(';')[0]).join('; ');
}

test('Milestone 3: Device Pairing, Shared PIN Mode, Idempotent Offline Sync, Revocation, and PWA Shell', async () => {
  const mockPool = createMockPool();
  setPool(mockPool);
  const app = createApp();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Setup Owner + Location + Published Template
    const setupPage = await fetch(`${baseUrl}/setup`);
    const csrf = (await setupPage.text()).match(/name="csrf-token" content="([^"]+)"/)[1];
    const c1 = parseCookies(setupPage.headers.getSetCookie());

    const setupRes = await fetch(`${baseUrl}/api/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Cookie: c1 },
      body: JSON.stringify({
        bootstrapSecret: 'm3-secret-123',
        orgName: 'TEST1',
        firstName: 'Owner',
        lastName: 'User',
        initials: 'OU',
        email: 'owner@m3.test',
        password: 'StrongPassword123!',
        pin: '1234',
      }),
    });
    assert.equal(setupRes.status, 201);
    const setupJson = await setupRes.json();
    const orgId = setupJson.organization.id;
    const cookie = parseCookies(setupRes.headers.getSetCookie()) || c1;
    const headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Cookie: cookie };

    const locRes = await fetch(`${baseUrl}/api/locations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ storeName: 'QSR Test Restaurant', storeNumber: 'TEST-001' }),
    });
    const locId = (await locRes.json()).location.id;

    // Assign Owner staff record to location for PIN/Sync tests
    const ownerStaffId = mockPool.state.staff[0].id;
    mockPool.state.staffLocations.push({
      organization_id: orgId,
      staff_id: ownerStaffId,
      location_id: locId,
      role_key: 'owner',
      is_active: true,
    });

    const tplRes = await fetch(`${baseUrl}/api/templates`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'Cooler Check',
        category: 'REFRIGERATION',
        schemaDefinition: { measurementType: 'REFRIGERATION', unit: 'C', threshold: { mode: 'MAXIMUM', max: 4 } },
      }),
    });
    const tplId = (await tplRes.json()).template.id;
    await fetch(`${baseUrl}/api/templates/${tplId}/publish`, { method: 'POST', headers });
    await fetch(`${baseUrl}/api/templates/${tplId}/assign`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ locationIds: [locId] }),
    });

    // 2. Register Device & Test Pairing Security (replay, expired, revoked)
    const regRes = await fetch(`${baseUrl}/api/devices`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ locationId: locId, deviceName: 'Line 1 Tablet', deviceMode: 'shared' }),
    });
    assert.equal(regRes.status, 201);
    const regJson = await regRes.json();
    const { pairingToken, manualCode, qrDataUrl, pairingUrl } = regJson.invitation;
    assert.ok(pairingToken);
    assert.ok(manualCode);
    assert.match(qrDataUrl, /^data:image\/png;base64,/);
    assert.ok(pairingUrl.includes(`/pair?token=${pairingToken}`));

    // Valid pairing via token
    const pairRes = await fetch(`${baseUrl}/api/devices/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Cookie: cookie },
      body: JSON.stringify({ token: pairingToken, deviceIdentifier: 'Android-Chrome-1' }),
    });
    assert.equal(pairRes.status, 200);
    const pairJson = await pairRes.json();
    assert.equal(pairJson.device.status, 'active');
    assert.ok(pairJson.deviceCredential);

    // Replay same token -> 403
    const replayRes = await fetch(`${baseUrl}/api/devices/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Cookie: cookie },
      body: JSON.stringify({ token: pairingToken }),
    });
    assert.equal(replayRes.status, 403);

    // Expired token -> 403
    const reg2 = await (
      await fetch(`${baseUrl}/api/devices`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ locationId: locId, deviceName: 'Tablet 2', deviceMode: 'shared' }),
      })
    ).json();
    mockPool.state.devicePairingTokens.find((t) => t.id === reg2.invitation.id).expires_at = new Date(Date.now() - 60000).toISOString();
    const expRes = await fetch(`${baseUrl}/api/devices/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Cookie: cookie },
      body: JSON.stringify({ manualCode: reg2.invitation.manualCode }),
    });
    assert.equal(expRes.status, 403);

    // 3. Shared Device Bootstrap & Staff PIN Auth
    const devHeaders = {
      'Content-Type': 'application/json',
      'X-CSRF-Token': csrf,
      Cookie: cookie,
      'X-Device-Id': pairJson.device.id,
      'X-Device-Credential': pairJson.deviceCredential,
    };

    const bootRes = await fetch(`${baseUrl}/api/devices/shared/bootstrap`, { headers: devHeaders });
    assert.equal(bootRes.status, 200);
    const bootJson = await bootRes.json();
    assert.equal(bootJson.staff.length, 1);
    assert.equal(bootJson.staff[0].pin_hash, undefined);
    assert.equal(bootJson.templates.length, 1);

    // 4. Idempotent Offline Sync (PASS + Duplicate Prevention + OUT_OF_RANGE Corrective Action)
    const opId1 = crypto.randomUUID();
    const opId2 = crypto.randomUUID();
    const opId3 = crypto.randomUUID();

    const syncRes1 = await fetch(`${baseUrl}/api/sync/operations`, {
      method: 'POST',
      headers: devHeaders,
      body: JSON.stringify({
        operations: [
          {
            operationId: opId1,
            organizationId: orgId,
            locationId: locId,
            staffId: ownerStaffId,
            templateId: tplId,
            reading: 2.5,
            unit: 'C',
            captureTimestamp: '2026-12-22T12:00:00Z',
          },
          {
            operationId: opId2,
            organizationId: orgId,
            locationId: locId,
            staffId: ownerStaffId,
            templateId: tplId,
            reading: 9.0,
            unit: 'C',
            captureTimestamp: '2026-12-22T12:05:00Z',
            // Missing correctiveAction -> ACTION_REQUIRED
          },
          {
            operationId: opId3,
            organizationId: orgId,
            locationId: locId,
            staffId: ownerStaffId,
            templateId: tplId,
            reading: 9.0,
            unit: 'C',
            captureTimestamp: '2026-12-22T12:06:00Z',
            correctiveAction: { actionType: 'Adjust Equipment', description: 'Adjusted cooler thermostat' },
          },
        ],
      }),
    });
    assert.equal(syncRes1.status, 200);
    const syncJson1 = await syncRes1.json();
    assert.equal(syncJson1.results[0].status, 'SYNCED');
    assert.equal(syncJson1.results[1].status, 'ACTION_REQUIRED');
    assert.equal(syncJson1.results[2].status, 'SYNCED');
    assert.equal(mockPool.state.logEntries.length, 2);
    assert.equal(mockPool.state.correctiveActions.length, 1);

    // Repeat opId1 -> ALREADY_SYNCED, zero duplicate log entries
    const syncDup = await fetch(`${baseUrl}/api/sync/operations`, {
      method: 'POST',
      headers: devHeaders,
      body: JSON.stringify({
        operations: [{ operationId: opId1, organizationId: orgId, locationId: locId, staffId: ownerStaffId, templateId: tplId, reading: 2.5, unit: 'C' }],
      }),
    });
    assert.equal(syncDup.status, 200);
    assert.equal((await syncDup.json()).results[0].status, 'ALREADY_SYNCED');
    assert.equal(mockPool.state.logEntries.length, 2);

    // 4b. Unattributed operation (missing staffId) -> ACTION_REQUIRED, then controlled recovery
    const unattrOpId = crypto.randomUUID();
    const unattrSync = await fetch(`${baseUrl}/api/sync/operations`, {
      method: 'POST',
      headers: devHeaders,
      body: JSON.stringify({
        operations: [{
          operationId: unattrOpId,
          organizationId: orgId,
          locationId: locId,
          staffId: null,
          templateId: tplId,
          reading: 3.1,
          unit: 'C',
          captureTimestamp: '2026-12-22T11:00:00Z',
        }],
      }),
    });
    assert.equal(unattrSync.status, 200);
    const unattrJson = await unattrSync.json();
    assert.equal(unattrJson.results[0].status, 'ACTION_REQUIRED');
    assert.match(unattrJson.results[0].error, /Staff identification is required/);

    // Recovery without reason -> 400
    const badRec = await fetch(`${baseUrl}/api/sync/operations/${unattrOpId}/recover`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        staffId: ownerStaffId,
        reason: '',
        operation: { organizationId: orgId, locationId: locId, templateId: tplId, reading: 3.1, unit: 'C', captureTimestamp: '2026-12-22T11:00:00Z' },
      }),
    });
    assert.equal(badRec.status, 400);

    // Valid recovery -> 200, preserves original operationId & captureTimestamp, creates OFFLINE_RECORD_RECOVERED audit
    const okRec = await fetch(`${baseUrl}/api/sync/operations/${unattrOpId}/recover`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        staffId: ownerStaffId,
        reason: 'Verified employee on shift via paper backup',
        operation: { organizationId: orgId, locationId: locId, templateId: tplId, reading: 3.1, unit: 'C', captureTimestamp: '2026-12-22T11:00:00Z' },
      }),
    });
    assert.equal(okRec.status, 200);
    assert.equal((await okRec.json()).status, 'SYNCED');
    assert.equal(mockPool.state.logEntries.length, 3);
    assert.ok(mockPool.state.auditLog.some((a) => a.action_type === 'OFFLINE_RECORD_RECOVERED'));

    // Duplicate recovery of same operationId -> ALREADY_SYNCED, zero duplicates
    const dupRec = await fetch(`${baseUrl}/api/sync/operations/${unattrOpId}/recover`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        staffId: ownerStaffId,
        reason: 'Retry recovery',
        operation: { organizationId: orgId, locationId: locId, templateId: tplId, reading: 3.1, unit: 'C', captureTimestamp: '2026-12-22T11:00:00Z' },
      }),
    });
    assert.equal(dupRec.status, 200);
    assert.equal((await dupRec.json()).status, 'ALREADY_SYNCED');
    assert.equal(mockPool.state.logEntries.length, 3);

    // Verify client scripts enforce Identify Staff First, draft preservation, and SYNCING recovery
    const offlineSyncJs = await (await fetch(`${baseUrl}/offline-sync.js`)).text();
    assert.match(offlineSyncJs, /getActiveStaffIdentity/);
    assert.match(offlineSyncJs, /Identify Staff First/);
    assert.match(offlineSyncJs, /saveLocalDraft/);
    assert.match(offlineSyncJs, /reg\.update/);
    assert.match(offlineSyncJs, /o\.syncStatus === 'SYNCING'/);
    assert.match(offlineSyncJs, /syncStartedAt/);

    // Verify service worker v3 network-first JS/CSS & no /api/ caching & no IndexedDB deletion
    const swJs = await (await fetch(`${baseUrl}/service-worker.js`)).text();
    assert.match(swJs, /CACHE_VERSION = 'v3'/);
    assert.match(swJs, /url\.pathname\.startsWith\('\/api\/'\)/);
    assert.match(swJs, /url\.pathname\.endsWith\('\.js'\)/);
    assert.doesNotMatch(swJs, /indexedDB\.deleteDatabase/i);

    // Verify kitchen-offline.js uses PIN-only identification (no pin-staff-select)
    const kitchenOfflineJs = await (await fetch(`${baseUrl}/js/kitchen-offline.js`)).text();
    assert.doesNotMatch(kitchenOfflineJs, /pin-staff-select/);
    assert.match(kitchenOfflineJs, /IDENTIFIED:/);

    // 5. Device Revocation blocks future sync (403 DEVICE_REVOKED)
    const revRes = await fetch(`${baseUrl}/api/devices/${pairJson.device.id}/revoke`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ reason: 'Tablet replaced' }),
    });
    assert.equal(revRes.status, 200);

    const revokedSync = await fetch(`${baseUrl}/api/sync/operations`, {
      method: 'POST',
      headers: devHeaders,
      body: JSON.stringify({ operations: [] }),
    });
    assert.equal(revokedSync.status, 403);

    // 6. PWA assets & UI routes return 200 with zero inline onclick=
    for (const route of ['/manifest.json', '/service-worker.js', '/offline-sync.js', '/pair', '/settings/devices', '/kitchen', '/kitchen/queue']) {
      const r = await fetch(`${baseUrl}${route}`, { headers: { Cookie: cookie } });
      assert.equal(r.status, 200, `Expected 200 for ${route}`);
      if (route !== '/manifest.json' && !route.endsWith('.js')) {
        const html = await r.text();
        assert.doesNotMatch(html, /\sonclick=/i, `Inline onclick found in ${route}`);
        if (route === '/settings/devices') {
          assert.match(html, /id="invite-qr-img"/);
          assert.match(html, /Pairing Instructions:/);
        }
        if (route === '/kitchen') {
          assert.doesNotMatch(html, /id="pin-staff-select"/, 'Kitchen UI must use PIN-only entry without employee dropdown');
          assert.match(html, /id="pin-code-input"/);
        }
      }
    }

    // 7. Staff Attribution Regression Tests (Owner AB vs PIN-authenticated Employee TE)
    const teStaffRes = await fetch(`${baseUrl}/api/staff`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        firstName: 'Test',
        lastName: 'Employee',
        initials: 'TE',
        pin: '5678',
        assignments: [{ locationId: locId, roleKey: 'staff' }],
      }),
    });
    assert.equal(teStaffRes.status, 201);
    const teStaffId = (await teStaffRes.json()).staff.id;

    const regAttr = await (
      await fetch(`${baseUrl}/api/devices`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ locationId: locId, deviceName: 'Kitchen Attribution Tablet', deviceMode: 'shared' }),
      })
    ).json();
    const pairedAttr = await (
      await fetch(`${baseUrl}/api/devices/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Cookie: cookie },
        body: JSON.stringify({ token: regAttr.invitation.pairingToken }),
      })
    ).json();
    const attrDevHeaders = {
      'Content-Type': 'application/json',
      'X-CSRF-Token': csrf,
      Cookie: cookie,
      'X-Device-Id': pairedAttr.device.id,
      'X-Device-Credential': pairedAttr.deviceCredential,
    };

    // (7a) Owner management submission (password session, no kitchen context) -> attributed to Owner AB
    const ownerSubmit = await fetch(`${baseUrl}/api/haccp/logs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ locationId: locId, templateId: tplId, reading: 2.0, unit: 'C' }),
    });
    assert.equal(ownerSubmit.status, 201);
    assert.equal((await ownerSubmit.json()).logEntry.staff_id, ownerStaffId);

    // (7b) Kitchen submission WITHOUT staff PIN authentication -> rejected with 401
    const noPinSubmit = await fetch(`${baseUrl}/api/haccp/logs`, {
      method: 'POST',
      headers: attrDevHeaders,
      body: JSON.stringify({ locationId: locId, templateId: tplId, reading: 3.5, unit: 'C', submissionContext: 'kitchen' }),
    });
    assert.equal(noPinSubmit.status, 401);

    // (7c) Device/location mismatch -> rejected with 403
    const otherLoc = await (
      await fetch(`${baseUrl}/api/locations`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ storeName: 'Other Store', storeNumber: 'TEST-002' }),
      })
    ).json();
    const mismatchSubmit = await fetch(`${baseUrl}/api/haccp/logs`, {
      method: 'POST',
      headers: attrDevHeaders,
      body: JSON.stringify({ locationId: otherLoc.location.id, templateId: tplId, reading: 3.5, unit: 'C', submissionContext: 'kitchen' }),
    });
    assert.equal(mismatchSubmit.status, 403);

    // (7d) TE authenticates with PIN-only (NO staffId sent) while Owner AB is logged in -> Kitchen submission attributed to TE!
    const pinAuthRes = await fetch(`${baseUrl}/api/devices/shared/pin-auth`, {
      method: 'POST',
      headers: attrDevHeaders,
      body: JSON.stringify({ pin: '5678' }),
    });
    assert.equal(pinAuthRes.status, 200);
    const pinAuthJson = await pinAuthRes.json();
    assert.equal(pinAuthJson.staff.id, teStaffId);
    assert.equal(pinAuthJson.staff.initials, 'TE');
    const pinCookie = parseCookies(pinAuthRes.headers.getSetCookie()) || cookie;

    // Duplicate PIN at same location is rejected on creation (409)
    const dupPinStaffRes = await fetch(`${baseUrl}/api/staff`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        firstName: 'Dup',
        lastName: 'User',
        initials: 'DU',
        pin: '5678',
        assignments: [{ locationId: locId, roleKey: 'staff' }],
      }),
    });
    assert.equal(dupPinStaffRes.status, 409);

    // Second employee SD with distinct PIN (4321) identifies SD via PIN-only
    const sdStaffRes = await fetch(`${baseUrl}/api/staff`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        firstName: 'Second',
        lastName: 'Dev',
        initials: 'SD',
        pin: '4321',
        assignments: [{ locationId: locId, roleKey: 'staff' }],
      }),
    });
    assert.equal(sdStaffRes.status, 201);
    const sdStaffId = (await sdStaffRes.json()).staff.id;
    const sdPinAuth = await fetch(`${baseUrl}/api/devices/shared/pin-auth`, {
      method: 'POST',
      headers: attrDevHeaders,
      body: JSON.stringify({ pin: '4321' }),
    });
    assert.equal(sdPinAuth.status, 200);
    assert.equal((await sdPinAuth.json()).staff.id, sdStaffId);

    // Re-identify TE for submission attribution test
    await fetch(`${baseUrl}/api/devices/shared/pin-auth`, {
      method: 'POST',
      headers: attrDevHeaders,
      body: JSON.stringify({ pin: '5678' }),
    });

    // Wrong PIN -> 401
    const wrongPinRes = await fetch(`${baseUrl}/api/devices/shared/pin-auth`, {
      method: 'POST',
      headers: attrDevHeaders,
      body: JSON.stringify({ pin: '9999' }),
    });
    assert.equal(wrongPinRes.status, 401);

    const teSubmit = await fetch(`${baseUrl}/api/haccp/logs`, {
      method: 'POST',
      headers: { ...attrDevHeaders, Cookie: pinCookie },
      body: JSON.stringify({ locationId: locId, templateId: tplId, reading: 3.5, unit: 'C', submissionContext: 'kitchen' }),
    });
    assert.equal(teSubmit.status, 201);
    const teSubmitJson = await teSubmit.json();
    assert.equal(teSubmitJson.logEntry.staff_id, teStaffId, 'Kitchen submission must be attributed to TE, not Owner AB');
    assert.equal(teSubmitJson.logEntry.device_id, pairedAttr.device.id);

    // (7e) PIN session cannot perform Owner-only admin actions (403) — including staff management!
    const pinAdminBlocked = await fetch(`${baseUrl}/api/devices/${pairedAttr.device.id}/revoke`, {
      method: 'POST',
      headers: { ...attrDevHeaders, Cookie: pinCookie },
      body: JSON.stringify({ reason: 'Should be blocked' }),
    });
    assert.equal(pinAdminBlocked.status, 403);

    const pinStaffEditBlocked = await fetch(`${baseUrl}/api/staff/${teStaffId}`, {
      method: 'PATCH',
      headers: { ...attrDevHeaders, Cookie: pinCookie },
      body: JSON.stringify({ firstName: 'Hack', lastName: 'User', initials: 'HU' }),
    });
    assert.equal(pinStaffEditBlocked.status, 403);

    // (7f) Switch staff clears PIN session -> subsequent Kitchen submission rejected with 401
    await fetch(`${baseUrl}/api/devices/shared/switch-staff`, {
      method: 'POST',
      headers: { ...attrDevHeaders, Cookie: pinCookie },
    });
    const afterSwitchSubmit = await fetch(`${baseUrl}/api/haccp/logs`, {
      method: 'POST',
      headers: { ...attrDevHeaders, Cookie: pinCookie },
      body: JSON.stringify({ locationId: locId, templateId: tplId, reading: 3.5, unit: 'C', submissionContext: 'kitchen' }),
    });
    assert.equal(afterSwitchSubmit.status, 401);

    // 8. Owner Staff Management (Edit, Reset PIN, Duplicate PIN Reject, Assignments, Cross-Org Reject, Deactivate/Reactivate)
    // Sign Owner back in with password to get a fresh password session
    const ownerRelogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Cookie: cookie },
      body: JSON.stringify({ email: 'owner@m3.test', password: 'StrongPassword123!' }),
    });
    assert.equal(ownerRelogin.status, 200);
    const ownerCookie = parseCookies(ownerRelogin.headers.getSetCookie()) || cookie;
    const ownerHeaders = { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Cookie: ownerCookie };

    // (8a) Edit staff name & initials
    const editRes = await fetch(`${baseUrl}/api/staff/${teStaffId}`, {
      method: 'PATCH',
      headers: ownerHeaders,
      body: JSON.stringify({ firstName: 'Updated', lastName: 'Employee', initials: 'UE' }),
    });
    assert.equal(editRes.status, 200);
    assert.equal((await editRes.json()).staff.initials, 'UE');

    // (8b) Reset PIN: duplicate PIN (4321 used by SD) rejected with 409, unique PIN (7788) succeeds
    const dupResetRes = await fetch(`${baseUrl}/api/staff/${teStaffId}/reset-pin`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ pin: '4321' }),
    });
    assert.equal(dupResetRes.status, 409);

    const okResetRes = await fetch(`${baseUrl}/api/staff/${teStaffId}/reset-pin`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ pin: '7788' }),
    });
    assert.equal(okResetRes.status, 200);

    // (8c) Change location assignments + reject cross-org location
    const assignOk = await fetch(`${baseUrl}/api/staff/${teStaffId}/assignments`, {
      method: 'PUT',
      headers: ownerHeaders,
      body: JSON.stringify({ assignments: [{ locationId: locId, roleKey: 'lead' }, { locationId: otherLoc.location.id, roleKey: 'staff' }] }),
    });
    assert.equal(assignOk.status, 200);

    const crossOrgAssign = await fetch(`${baseUrl}/api/staff/${teStaffId}/assignments`, {
      method: 'PUT',
      headers: ownerHeaders,
      body: JSON.stringify({ assignments: [{ locationId: crypto.randomUUID(), roleKey: 'staff' }] }),
    });
    assert.equal(crossOrgAssign.status, 403);

    // (8d) Deactivate staff -> PIN auth blocked (401), Reactivate -> PIN auth works (200)
    const deactRes = await fetch(`${baseUrl}/api/staff/${teStaffId}/status`, {
      method: 'PATCH',
      headers: ownerHeaders,
      body: JSON.stringify({ isActive: false }),
    });
    assert.equal(deactRes.status, 200);

    const deactPinRes = await fetch(`${baseUrl}/api/devices/shared/pin-auth`, {
      method: 'POST',
      headers: { ...attrDevHeaders, Cookie: ownerCookie },
      body: JSON.stringify({ pin: '7788' }),
    });
    assert.equal(deactPinRes.status, 401);

    const reactRes = await fetch(`${baseUrl}/api/staff/${teStaffId}/status`, {
      method: 'PATCH',
      headers: ownerHeaders,
      body: JSON.stringify({ isActive: true }),
    });
    assert.equal(reactRes.status, 200);

    const reactPinRes = await fetch(`${baseUrl}/api/devices/shared/pin-auth`, {
      method: 'POST',
      headers: { ...attrDevHeaders, Cookie: ownerCookie },
      body: JSON.stringify({ pin: '7788' }),
    });
    assert.equal(reactPinRes.status, 200);

    // (8e) /staff page renders Actions modals & zero inline onclick=
    const staffPageHtml = await (await fetch(`${baseUrl}/staff`, { headers: { Cookie: ownerCookie } })).text();
    assert.doesNotMatch(staffPageHtml, /\sonclick=/i);
    assert.match(staffPageHtml, /id="edit-staff-modal"/);
    assert.match(staffPageHtml, /id="reset-pin-modal"/);
    assert.match(staffPageHtml, /id="assignments-modal"/);
  } finally {
    server.close();
  }
});
