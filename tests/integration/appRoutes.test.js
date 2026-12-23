'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.NODE_ENV = 'test';
process.env.SETUP_BOOTSTRAP_SECRET = 'integration-secret-123';

const { setPool } = require('../../src/db/pool');
const { createApp } = require('../../src/app');
const { createMockPool } = require('../helpers/mockPool');

function parseCookies(setCookieHeaders) {
  if (!setCookieHeaders) return '';
  return setCookieHeaders.map((c) => c.split(';')[0]).join('; ');
}

test('Integration: health, setup, login, location creation, roles, and logout', async () => {
  const mockPool = createMockPool();
  setPool(mockPool);
  const app = createApp();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Health check
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.status, 'ok');

    // 2. Uninitialized root redirects to /setup
    const rootRes = await fetch(`${baseUrl}/`, { redirect: 'manual' });
    assert.equal(rootRes.status, 302);
    assert.equal(rootRes.headers.get('location'), '/setup');

    // 3. Complete setup
    const setupPage = await fetch(`${baseUrl}/setup`);
    const html = await setupPage.text();
    const csrfToken = html.match(/name="csrf-token" content="([^"]+)"/)[1];
    const cookie = parseCookies(setupPage.headers.getSetCookie());

    const setupRes = await fetch(`${baseUrl}/api/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrfToken,
        Cookie: cookie,
      },
      body: JSON.stringify({
        bootstrapSecret: 'integration-secret-123',
        orgName: 'Integration Burgers',
        firstName: 'Alex',
        lastName: 'Owner',
        initials: 'AO',
        email: 'alex@integration.test',
        password: 'StrongPassword123!',
        pin: '5678',
      }),
    });
    assert.equal(setupRes.status, 201);
    const authCookie = parseCookies(setupRes.headers.getSetCookie()) || cookie;

    // 4. Verify /locations page uses CSP-safe modal triggers (no inline onclick) and /dashboard shows 0 locations
    const locPageBefore = await fetch(`${baseUrl}/locations`, { headers: { Cookie: authCookie } });
    assert.equal(locPageBefore.status, 200);
    const locHtmlBefore = await locPageBefore.text();
    assert.doesNotMatch(locHtmlBefore, /\sonclick=/i, 'Inline onclick attributes are blocked by CSP');
    assert.match(locHtmlBefore, /data-open-modal="add-location-modal"/);
    assert.match(locHtmlBefore, /data-close-modal="add-location-modal"/);

    const dashBefore = await fetch(`${baseUrl}/dashboard`, { headers: { Cookie: authCookie } });
    assert.equal(dashBefore.status, 200);
    const dashHtmlBefore = await dashBefore.text();
    assert.match(dashHtmlBefore, /Active Locations<\/div><div class="metric-value">0<\/div>/);

    // 5. Create a location as Owner
    const locRes = await fetch(`${baseUrl}/api/locations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrfToken,
        Cookie: authCookie,
      },
      body: JSON.stringify({
        storeName: 'Downtown Store',
        storeNumber: '101',
        brandTag: 'Flagship',
        timezone: 'America/New_York',
      }),
    });
    const locJson = await locRes.json();
    assert.equal(locRes.status, 201, `Expected 201, got ${locRes.status}: ${JSON.stringify(locJson)}`);
    assert.equal(locJson.location.store_name, 'Downtown Store');

    // 6. Verify /locations renders the new location and /dashboard count updates to 1
    const locPageAfter = await fetch(`${baseUrl}/locations`, { headers: { Cookie: authCookie } });
    assert.equal(locPageAfter.status, 200);
    const locHtmlAfter = await locPageAfter.text();
    assert.match(locHtmlAfter, /Downtown Store/);
    assert.match(locHtmlAfter, />101</);

    const dashAfter = await fetch(`${baseUrl}/dashboard`, { headers: { Cookie: authCookie } });
    assert.equal(dashAfter.status, 200);
    const dashHtmlAfter = await dashAfter.text();
    assert.match(dashHtmlAfter, /Active Locations<\/div><div class="metric-value">1<\/div>/);

    // 7. Staff & PINs page regression: loads /js/staff.js, no synchronous QSROps call, Add Staff works
    const staffPage = await fetch(`${baseUrl}/staff`, { headers: { Cookie: authCookie } });
    assert.equal(staffPage.status, 200);
    const staffHtml = await staffPage.text();
    assert.doesNotMatch(staffHtml, /\sonclick=/i);
    assert.match(staffHtml, /<script src="\/js\/staff\.js"><\/script>/);

    const staffJs = await (await fetch(`${baseUrl}/js/staff.js`)).text();
    assert.match(staffJs, /DOMContentLoaded/);

    const addStaffRes = await fetch(`${baseUrl}/api/staff`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrfToken,
        Cookie: authCookie,
      },
      body: JSON.stringify({
        firstName: 'Sam',
        lastName: 'Cook',
        initials: 'SC',
        pin: '4321',
        assignments: [{ locationId: locJson.location.id, roleKey: 'staff' }],
      }),
    });
    assert.equal(addStaffRes.status, 201);

    const listStaffRes = await fetch(`${baseUrl}/api/staff`, { headers: { Cookie: authCookie } });
    assert.equal(listStaffRes.status, 200);
    const listStaffJson = await listStaffRes.json();
    assert.ok(listStaffJson.staff.some((s) => s.initials === 'SC'));

    // 5. Fetch roles
    const rolesRes = await fetch(`${baseUrl}/api/roles`, {
      headers: { Cookie: authCookie },
    });
    assert.equal(rolesRes.status, 200);
    const rolesJson = await rolesRes.json();
    assert.equal(rolesJson.roles.length, 5);

    // 6. Logout
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: {
        'X-CSRF-Token': csrfToken,
        Cookie: authCookie,
      },
    });
    assert.equal(logoutRes.status, 200);
  } finally {
    server.close();
  }
});
