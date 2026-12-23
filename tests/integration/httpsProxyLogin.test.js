'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.NODE_ENV = 'test';
process.env.SETUP_BOOTSTRAP_SECRET = 'https-proxy-secret';
process.env.COOKIE_SECURE = 'true';
process.env.TRUST_PROXY = 'true';

// Clear cached env/app modules so COOKIE_SECURE=true & TRUST_PROXY=true are read
delete require.cache[require.resolve('../../src/config/env')];
delete require.cache[require.resolve('../../src/app')];

const { setPool } = require('../../src/db/pool');
const { createApp } = require('../../src/app');
const { createMockPool } = require('../helpers/mockPool');

function parseCookies(setCookieHeaders) {
  if (!setCookieHeaders) return '';
  return setCookieHeaders.map((c) => c.split(';')[0]).join('; ');
}

test('HTTPS reverse-proxy login (Cloudflare Tunnel X-Forwarded-Proto: https) with Secure cookies', async () => {
  const mockPool = createMockPool();
  setPool(mockPool);
  const app = createApp();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Initialize via setup with X-Forwarded-Proto: https
    const setupPage = await fetch(`${baseUrl}/setup`, {
      headers: { 'X-Forwarded-Proto': 'https' },
    });
    const setupCookies = setupPage.headers.getSetCookie();
    assert.ok(setupCookies.length > 0, 'Session cookie should be set over proxied HTTPS');
    assert.match(setupCookies[0], /;\s*Secure/i, 'Session cookie must have Secure flag');
    const csrf1 = (await setupPage.text()).match(/name="csrf-token" content="([^"]+)"/)[1];
    const c1 = parseCookies(setupCookies);

    const setupRes = await fetch(`${baseUrl}/api/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'https',
        'X-CSRF-Token': csrf1,
        Cookie: c1,
      },
      body: JSON.stringify({
        bootstrapSecret: 'https-proxy-secret',
        orgName: 'Proxy Org',
        firstName: 'Owner',
        lastName: 'Proxy',
        initials: 'OP',
        email: 'owner@proxy.test',
        password: 'StrongPassword123!',
        pin: '1234',
      }),
    });
    assert.equal(setupRes.status, 201);

    // 2. Unproxied plain HTTP request with COOKIE_SECURE=true should NOT receive Set-Cookie
    const plainLogin = await fetch(`${baseUrl}/login`);
    assert.equal(plainLogin.headers.getSetCookie().length, 0);

    // 3. Proxied HTTPS login flow (GET /login -> POST /api/auth/login -> GET /api/auth/me)
    const loginPage = await fetch(`${baseUrl}/login`, {
      headers: { 'X-Forwarded-Proto': 'https' },
    });
    assert.equal(loginPage.status, 200);
    const loginSetCookies = loginPage.headers.getSetCookie();
    assert.ok(loginSetCookies.length > 0);
    assert.match(loginSetCookies[0], /;\s*Secure/i);
    const csrfLogin = (await loginPage.text()).match(/name="csrf-token" content="([^"]+)"/)[1];
    const cLogin = parseCookies(loginSetCookies);

    const authRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'https',
        'X-CSRF-Token': csrfLogin,
        Cookie: cLogin,
      },
      body: JSON.stringify({
        email: 'owner@proxy.test',
        password: 'StrongPassword123!',
      }),
    });
    assert.equal(authRes.status, 200);
    const authSetCookies = authRes.headers.getSetCookie();
    assert.ok(authSetCookies.length > 0, 'Authenticated session cookie must be issued over proxied HTTPS');
    assert.match(authSetCookies[0], /;\s*Secure/i);
    const cAuth = parseCookies(authSetCookies);

    // 4. Subsequent authenticated API call succeeds (200, not 401)
    const meRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: {
        'X-Forwarded-Proto': 'https',
        Cookie: cAuth,
      },
    });
    assert.equal(meRes.status, 200);
    const meJson = await meRes.json();
    assert.equal(meJson.user.email, 'owner@proxy.test');
  } finally {
    server.close();
  }
});
