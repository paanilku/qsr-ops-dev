'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.NODE_ENV = 'test';
process.env.SETUP_BOOTSTRAP_SECRET = 'test-bootstrap-secret-xyz';
process.env.PIN_MAX_ATTEMPTS = '3';
process.env.PIN_LOCKOUT_MINUTES = '15';

const { setPool } = require('../../src/db/pool');
const { createApp } = require('../../src/app');
const { createMockPool } = require('../helpers/mockPool');
const { hashPin } = require('../../src/services/cryptoService');
const { authPin, requireOwner, requireOrgAccess, requireLocationAccess } = require('../../src/middleware/auth');

function parseCookies(setCookieHeaders) {
  if (!setCookieHeaders) return '';
  return setCookieHeaders.map((c) => c.split(';')[0]).join('; ');
}

async function startTestServer() {
  const mockPool = createMockPool();
  setPool(mockPool);
  const app = createApp();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}`, mockPool };
}

test('Setup wizard security: invalid secret rejected, valid setup succeeds, repeat setup returns 403', async () => {
  const { server, baseUrl, mockPool } = await startTestServer();
  try {
    // 1. Fetch /setup to obtain session cookie & CSRF token
    const setupPage = await fetch(`${baseUrl}/setup`);
    assert.equal(setupPage.status, 200);
    const html = await setupPage.text();
    const csrfMatch = html.match(/name="csrf-token" content="([^"]+)"/);
    assert.ok(csrfMatch, 'CSRF token should be present on /setup');
    const csrfToken = csrfMatch[1];
    const cookie = parseCookies(setupPage.headers.getSetCookie());

    // 2. CSRF protection rejects POST without token
    const noCsrfRes = await fetch(`${baseUrl}/api/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({}),
    });
    assert.equal(noCsrfRes.status, 403);

    // 3. Wrong bootstrap secret returns 403
    const badSecretRes = await fetch(`${baseUrl}/api/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrfToken,
        Cookie: cookie,
      },
      body: JSON.stringify({
        bootstrapSecret: 'wrong-secret',
        orgName: 'Test Org',
        firstName: 'Jane',
        lastName: 'Doe',
        initials: 'JD',
        email: 'jane@example.com',
        password: 'StrongPassword123!',
        pin: '1234',
      }),
    });
    assert.equal(badSecretRes.status, 403);
    assert.equal(mockPool.state.organizations.length, 0);

    // 4. Valid setup succeeds with 201
    const okRes = await fetch(`${baseUrl}/api/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrfToken,
        Cookie: cookie,
      },
      body: JSON.stringify({
        bootstrapSecret: 'test-bootstrap-secret-xyz',
        orgName: 'Test Hospitality',
        firstName: 'Jane',
        lastName: 'Doe',
        initials: 'JD',
        email: 'jane@example.com',
        password: 'StrongPassword123!',
        pin: '1234',
        timezone: 'America/New_York',
      }),
    });
    assert.equal(okRes.status, 201);
    assert.equal(mockPool.state.organizations.length, 1);
    assert.equal(mockPool.state.auditLog[0].action_type, 'INSTALLATION_INITIALIZED');

    // 5. Repeat GET /setup and POST /api/setup return 403
    const repeatGet = await fetch(`${baseUrl}/setup`);
    assert.equal(repeatGet.status, 403);

    const repeatPost = await fetch(`${baseUrl}/api/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrfToken,
        Cookie: cookie,
      },
      body: JSON.stringify({ bootstrapSecret: 'test-bootstrap-secret-xyz' }),
    });
    assert.equal(repeatPost.status, 403);
  } finally {
    server.close();
  }
});

test('Authorization guards: requireOwner rejects PIN sessions and non-owners; org/location isolation enforced', () => {
  const resMock = () => {
    const out = { statusCode: 200, body: null };
    return {
      out,
      status(code) { out.statusCode = code; return this; },
      json(data) { out.body = data; return this; },
    };
  };

  // PIN session rejected by requireOwner
  const r1 = resMock();
  requireOwner()(
    { auth: { user: { id: 'u1' }, activeOrg: { organization_id: 'o1', role_key: 'owner' }, authMethod: 'pin' } },
    r1,
    () => { throw new Error('Should not call next'); }
  );
  assert.equal(r1.out.statusCode, 403);

  // GM rejected by requireOwner
  const r2 = resMock();
  requireOwner()(
    { auth: { user: { id: 'u1' }, activeOrg: { organization_id: 'o1', role_key: 'gm' }, authMethod: 'password' } },
    r2,
    () => { throw new Error('Should not call next'); }
  );
  assert.equal(r2.out.statusCode, 403);

  // Cross-organization access rejected
  const r3 = resMock();
  requireOrgAccess('orgId')(
    { params: { orgId: 'org-other' }, auth: { activeOrg: { organization_id: 'org-1' }, memberships: [{ organization_id: 'org-1' }] } },
    r3,
    () => { throw new Error('Should not call next'); }
  );
  assert.equal(r3.out.statusCode, 403);

  // Unauthorized location access rejected
  const r4 = resMock();
  requireLocationAccess('locationId')(
    { params: { locationId: 'loc-other' }, auth: { activeOrg: { organization_id: 'org-1' }, locations: [{ id: 'loc-1' }] } },
    r4,
    () => { throw new Error('Should not call next'); }
  );
  assert.equal(r4.out.statusCode, 403);
});

test('authPin enforces device binding, rate limiting, and temporary lockout', async () => {
  const mockPool = createMockPool();
  setPool(mockPool);

  const orgId = '11111111-1111-1111-1111-111111111111';
  const locId = '22222222-2222-2222-2222-222222222222';
  const staffId = '33333333-3333-3333-3333-333333333333';
  const deviceId = '44444444-4444-4444-4444-444444444444';

  mockPool.state.staff.push({
    id: staffId,
    organization_id: orgId,
    first_name: 'Sam',
    last_name: 'Cook',
    initials: 'SC',
    pin_hash: await hashPin('4321'),
    is_active: true,
  });
  mockPool.state.staffLocations.push({
    organization_id: orgId,
    staff_id: staffId,
    location_id: locId,
    role_key: 'staff',
    is_active: true,
  });

  // 1. Unregistered device rejected
  const noDev = await authPin({ organizationId: orgId, locationId: locId, staffId, pin: '4321', deviceId });
  assert.equal(noDev.ok, false);
  assert.equal(noDev.status, 403);

  // Register active device
  mockPool.state.devices.push({
    id: deviceId,
    organization_id: orgId,
    location_id: locId,
    status: 'active',
  });

  // 2. Wrong PIN 3 times triggers lockout (429)
  const f1 = await authPin({ organizationId: orgId, locationId: locId, staffId, pin: '0000', deviceId });
  assert.equal(f1.status, 401);
  const f2 = await authPin({ organizationId: orgId, locationId: locId, staffId, pin: '0000', deviceId });
  assert.equal(f2.status, 401);
  const f3 = await authPin({ organizationId: orgId, locationId: locId, staffId, pin: '0000', deviceId });
  assert.equal(f3.status, 429);

  // 3. Even correct PIN is blocked during lockout
  const blocked = await authPin({ organizationId: orgId, locationId: locId, staffId, pin: '4321', deviceId });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 429);
});
