'use strict';

const config = require('../config/env');
const { getPool, withTransaction } = require('../db/pool');
const {
  hashPassword,
  hashPin,
  validatePasswordStrength,
  validatePinFormat,
  timingSafeEqualStr,
  slugify,
} = require('./cryptoService');
const { recordAuditEvent } = require('./auditService');

const SETUP_ADVISORY_LOCK_KEY = 918273645;

class SetupError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

async function isInitialized(clientOrPool) {
  const db = clientOrPool || getPool();
  const { rows: settingRows } = await db.query(
    "SELECT value FROM system_settings WHERE key = 'installation_initialized'"
  );
  if (settingRows.length > 0 && settingRows[0].value?.initialized === true) {
    return true;
  }
  const { rows: orgRows } = await db.query('SELECT COUNT(*)::int AS cnt FROM organizations');
  return orgRows[0].cnt > 0;
}

async function initializeInstallation(input) {
  const {
    bootstrapSecret,
    orgName,
    firstName,
    lastName,
    initials,
    email,
    password,
    pin,
    timezone = 'America/New_York',
  } = input || {};

  if (!config.setupBootstrapSecret) {
    throw new SetupError(
      'Server SETUP_BOOTSTRAP_SECRET is not configured. Cannot initialize installation.',
      500
    );
  }

  if (!bootstrapSecret || !timingSafeEqualStr(String(bootstrapSecret), config.setupBootstrapSecret)) {
    throw new SetupError('Invalid bootstrap secret.', 403);
  }

  if (!orgName || !firstName || !lastName || !initials || !email) {
    throw new SetupError('All organization and owner fields are required.', 400);
  }

  const normalizedEmail = String(email).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    throw new SetupError('A valid owner email address is required.', 400);
  }

  const pwCheck = validatePasswordStrength(password);
  if (!pwCheck.valid) {
    throw new SetupError(pwCheck.reason, 400);
  }

  const pinCheck = validatePinFormat(pin);
  if (!pinCheck.valid) {
    throw new SetupError(pinCheck.reason, 400);
  }

  const passwordHash = await hashPassword(password);
  const pinHash = await hashPin(pin);
  const cleanInitials = String(initials).trim().toUpperCase().slice(0, 10);
  const orgSlug = slugify(orgName);

  return withTransaction(async (client) => {
    // Prevent concurrent initialization race conditions
    await client.query('SELECT pg_advisory_xact_lock($1)', [SETUP_ADVISORY_LOCK_KEY]);

    const alreadyInit = await isInitialized(client);
    if (alreadyInit) {
      throw new SetupError('Installation is already initialized. Repeat setup is forbidden.', 403);
    }

    const { rows: orgRows } = await client.query(
      `INSERT INTO organizations (name, slug, timezone)
       VALUES ($1, $2, $3)
       RETURNING id, name, slug, timezone, created_at`,
      [String(orgName).trim(), orgSlug, String(timezone).trim()]
    );
    const organization = orgRows[0];

    const { rows: userRows } = await client.query(
      `INSERT INTO users (email, password_hash, first_name, last_name, initials)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, email, first_name, last_name, initials, created_at`,
      [normalizedEmail, passwordHash, String(firstName).trim(), String(lastName).trim(), cleanInitials]
    );
    const user = userRows[0];

    await client.query(
      `INSERT INTO organization_memberships (organization_id, user_id, role_key)
       VALUES ($1, $2, 'owner')`,
      [organization.id, user.id]
    );

    const { rows: staffRows } = await client.query(
      `INSERT INTO staff (organization_id, user_id, first_name, last_name, initials, email, pin_hash, pin_updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
       RETURNING id, organization_id, first_name, last_name, initials`,
      [
        organization.id,
        user.id,
        String(firstName).trim(),
        String(lastName).trim(),
        cleanInitials,
        normalizedEmail,
        pinHash,
      ]
    );
    const staff = staffRows[0];

    await client.query(
      `INSERT INTO system_settings (key, value, updated_at)
       VALUES ('installation_initialized', $1, NOW())`,
      [
        JSON.stringify({
          initialized: true,
          initializedAt: new Date().toISOString(),
          organizationId: organization.id,
          ownerUserId: user.id,
        }),
      ]
    );

    await recordAuditEvent(client, {
      organizationId: organization.id,
      targetTable: 'organizations',
      targetRecordId: organization.id,
      actionType: 'INSTALLATION_INITIALIZED',
      newValues: {
        organizationName: organization.name,
        ownerEmail: user.email,
        timezone: organization.timezone,
      },
      actorUserId: user.id,
      actorStaffId: staff.id,
      reason: 'First-time installation setup completed.',
    });

    return { organization, user, staff };
  });
}

module.exports = {
  SetupError,
  isInitialized,
  initializeInstallation,
};
