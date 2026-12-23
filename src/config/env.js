'use strict';

require('dotenv').config();

const crypto = require('crypto');

function parseBool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  return String(value).toLowerCase() === 'true' || value === '1';
}

function parseCookieSecure(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  const v = String(value).trim().toLowerCase();
  if (v === 'auto') return 'auto';
  return v === 'true' || v === '1';
}

function parseIntSafe(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const isTest = process.env.NODE_ENV === 'test';

const config = {
  nodeEnv: process.env.NODE_ENV || 'development',
  isProduction: process.env.NODE_ENV === 'production',
  isTest,
  port: parseIntSafe(process.env.PORT, 3000),
  appName: process.env.APP_NAME || 'QSR Operations',
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, ''),
  databaseUrl: process.env.DATABASE_URL || '',
  sessionSecret:
    process.env.SESSION_SECRET ||
    (isTest ? 'test-session-secret-not-for-production-use-only' : crypto.randomBytes(32).toString('hex')),
  cookieSecure: parseCookieSecure(process.env.COOKIE_SECURE, process.env.NODE_ENV === 'production'),
  trustProxy: parseBool(process.env.TRUST_PROXY, true),
  setupBootstrapSecret: process.env.SETUP_BOOTSTRAP_SECRET || '',
  pinMaxAttempts: parseIntSafe(process.env.PIN_MAX_ATTEMPTS, 5),
  pinLockoutMinutes: parseIntSafe(process.env.PIN_LOCKOUT_MINUTES, 15),
  loginMaxAttempts: parseIntSafe(process.env.LOGIN_MAX_ATTEMPTS, 10),
  loginLockoutMinutes: parseIntSafe(process.env.LOGIN_LOCKOUT_MINUTES, 15),
};

module.exports = config;
