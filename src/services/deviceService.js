'use strict';

const crypto = require('crypto');
const { getPool, withTransaction } = require('../db/pool');
const { recordAuditEvent } = require('./auditService');

const PAIRING_RATE_MAX = 10;
const PAIRING_LOCKOUT_MINUTES = 15;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function hashSecret(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function generateManualCode() {
  const bytes = crypto.randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i++) {
    out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    if (i === 3) out += '-';
  }
  return out;
}

function normalizeManualCode(code) {
  return String(code || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

async function recordDeviceActivity(client, { organizationId, locationId, deviceId, activityType, details = {}, actorUserId = null, actorStaffId = null }) {
  await client.query(
    `INSERT INTO device_activity_history (
       organization_id, location_id, device_id, activity_type, details, actor_user_id, actor_staff_id
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [organizationId, locationId, deviceId, activityType, JSON.stringify(details), actorUserId, actorStaffId]
  );
}

async function registerDevice({
  organizationId,
  locationId,
  deviceName,
  deviceMode = 'shared',
  assignedUserId = null,
  expiresMinutes = 15,
  actorUserId,
}) {
  if (!deviceName || String(deviceName).trim().length < 2) {
    throw Object.assign(new Error('Device name is required.'), { status: 400 });
  }
  const mode = String(deviceMode).toLowerCase();
  if (mode !== 'shared' && mode !== 'personal') {
    throw Object.assign(new Error('Device mode must be shared or personal.'), { status: 400 });
  }

  return withTransaction(async (client) => {
    const { rows: locRows } = await client.query(
      'SELECT id, store_name FROM locations WHERE id = $1 AND organization_id = $2 AND is_active = TRUE',
      [locationId, organizationId]
    );
    if (locRows.length === 0) {
      throw Object.assign(new Error('Active location not found in organization.'), { status: 403 });
    }

    const { rows: devRows } = await client.query(
      `INSERT INTO devices (
         organization_id, location_id, device_name, device_mode, assigned_user_id, status
       ) VALUES ($1, $2, $3, $4, $5, 'pending')
       RETURNING *`,
      [organizationId, locationId, String(deviceName).trim(), mode, assignedUserId || null]
    );
    const device = devRows[0];

    const pairingToken = crypto.randomBytes(32).toString('hex');
    const manualCode = generateManualCode();
    const expiresAt = new Date(Date.now() + Math.max(1, Number(expiresMinutes) || 15) * 60 * 1000);

    const { rows: tokenRows } = await client.query(
      `INSERT INTO device_pairing_tokens (
         organization_id, device_id, token_hash, manual_code_hash, expires_at, created_by_user_id
       ) VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, expires_at, created_at`,
      [
        organizationId,
        device.id,
        hashSecret(pairingToken),
        hashSecret(normalizeManualCode(manualCode)),
        expiresAt.toISOString(),
        actorUserId,
      ]
    );

    await recordDeviceActivity(client, {
      organizationId,
      locationId,
      deviceId: device.id,
      activityType: 'DEVICE_REGISTERED',
      details: { deviceName: device.device_name, deviceMode: mode, tokenId: tokenRows[0].id },
      actorUserId,
    });

    await recordAuditEvent(client, {
      organizationId,
      locationId,
      targetTable: 'devices',
      targetRecordId: device.id,
      actionType: 'DEVICE_REGISTERED',
      newValues: { id: device.id, device_name: device.device_name, device_mode: mode },
      actorUserId,
    });

    return {
      device,
      invitation: {
        id: tokenRows[0].id,
        pairingToken,
        manualCode,
        pairingPath: `/pair?token=${pairingToken}`,
        expiresAt: tokenRows[0].expires_at,
      },
    };
  });
}

async function confirmPairing({ token = null, manualCode = null, deviceIdentifier = null, rateLimitKey = 'global' }) {
  if (!token && !manualCode) {
    throw Object.assign(new Error('Pairing token or manual code is required.'), { status: 400 });
  }

  const pool = getPool();
  const rateKey = `pair:${rateLimitKey}`;
  const { rows: rateRows } = await pool.query(
    'SELECT attempts, locked_until FROM auth_rate_limits WHERE rate_key = $1',
    [rateKey]
  );
  const rate = rateRows[0];
  if (rate && rate.locked_until && new Date(rate.locked_until) > new Date()) {
    throw Object.assign(new Error('Too many pairing attempts. Try again later.'), { status: 429 });
  }

  const lookupCol = token ? 'token_hash' : 'manual_code_hash';
  const lookupHash = token ? hashSecret(String(token).trim()) : hashSecret(normalizeManualCode(manualCode));

  try {
    const result = await withTransaction(async (client) => {
      const { rows: tokenRows } = await client.query(
        `SELECT dpt.*, d.organization_id, d.location_id, d.device_name, d.device_mode, d.status AS device_status,
                o.name AS organization_name, l.store_name, l.store_number
         FROM device_pairing_tokens dpt
         JOIN devices d ON d.id = dpt.device_id
         JOIN organizations o ON o.id = d.organization_id
         JOIN locations l ON l.id = d.location_id
         WHERE dpt.${lookupCol} = $1
         FOR UPDATE OF dpt`,
        [lookupHash]
      );

      if (tokenRows.length === 0) {
        throw Object.assign(new Error('Invalid pairing token or code.'), { status: 404 });
      }
      const row = tokenRows[0];

      if (row.revoked_at) {
        throw Object.assign(new Error('Pairing invitation has been revoked.'), { status: 403 });
      }
      if (row.used_at) {
        throw Object.assign(new Error('Pairing token has already been used.'), { status: 403 });
      }
      if (new Date(row.expires_at) <= new Date()) {
        throw Object.assign(new Error('Pairing token has expired.'), { status: 403 });
      }
      if (row.device_status === 'revoked') {
        throw Object.assign(new Error('Device has been revoked.'), { status: 403 });
      }

      const deviceCredential = crypto.randomBytes(32).toString('hex');
      const credHash = hashSecret(deviceCredential);

      await client.query('UPDATE device_pairing_tokens SET used_at = NOW() WHERE id = $1', [row.id]);

      const { rows: devRows } = await client.query(
        `UPDATE devices
         SET status = 'active',
             device_token_hash = $1,
             device_identifier = COALESCE($2, device_identifier),
             last_seen_at = NOW(),
             updated_at = NOW()
         WHERE id = $3
         RETURNING id, organization_id, location_id, device_name, device_mode, status, device_identifier`,
        [credHash, deviceIdentifier ? String(deviceIdentifier).trim().slice(0, 120) : null, row.device_id]
      );

      await recordDeviceActivity(client, {
        organizationId: row.organization_id,
        locationId: row.location_id,
        deviceId: row.device_id,
        activityType: 'DEVICE_PAIRED',
        details: { deviceIdentifier: deviceIdentifier || null },
      });

      await recordAuditEvent(client, {
        organizationId: row.organization_id,
        locationId: row.location_id,
        targetTable: 'devices',
        targetRecordId: row.device_id,
        actionType: 'DEVICE_PAIRED',
        newValues: { device_id: row.device_id, status: 'active' },
      });

      return {
        device: devRows[0],
        deviceCredential,
        organization: { id: row.organization_id, name: row.organization_name },
        location: { id: row.location_id, store_name: row.store_name, store_number: row.store_number },
      };
    });

    await pool.query('DELETE FROM auth_rate_limits WHERE rate_key = $1', [rateKey]);
    return result;
  } catch (err) {
    if (err.status === 404 || err.status === 403) {
      const prev = rate && (!rate.locked_until || new Date(rate.locked_until) <= new Date()) ? rate.attempts : 0;
      const next = prev + 1;
      const lockedUntil = next >= PAIRING_RATE_MAX ? new Date(Date.now() + PAIRING_LOCKOUT_MINUTES * 60 * 1000) : null;
      await pool.query(
        `INSERT INTO auth_rate_limits (rate_key, attempts, locked_until, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (rate_key) DO UPDATE SET attempts = EXCLUDED.attempts, locked_until = EXCLUDED.locked_until, updated_at = NOW()`,
        [rateKey, next, lockedUntil]
      );
    }
    throw err;
  }
}

async function authenticateDevice(deviceId, deviceCredential) {
  if (!deviceId || !deviceCredential) return null;
  const pool = getPool();
  const credHash = hashSecret(deviceCredential);
  const { rows } = await pool.query(
    `SELECT d.*, l.store_name, l.store_number, o.name AS organization_name
     FROM devices d
     JOIN locations l ON l.id = d.location_id
     JOIN organizations o ON o.id = d.organization_id
     WHERE d.id = $1 AND l.is_active = TRUE AND o.is_active = TRUE`,
    [deviceId]
  );
  if (rows.length === 0) return null;
  const device = rows[0];
  if (device.status === 'revoked') return { revoked: true, device };
  if (device.device_token_hash !== credHash || device.status !== 'active') return null;
  await pool.query('UPDATE devices SET last_seen_at = NOW() WHERE id = $1', [device.id]);
  return { revoked: false, device };
}

async function listDevices(organizationId, locationId = null) {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT d.id, d.organization_id, d.location_id, d.device_name, d.device_mode,
            d.device_identifier, d.status, d.last_seen_at, d.last_sync_at, d.revoked_at, d.revoked_reason, d.created_at,
            l.store_name, l.store_number
     FROM devices d
     JOIN locations l ON l.id = d.location_id
     WHERE d.organization_id = $1
       AND ($2::uuid IS NULL OR d.location_id = $2)
     ORDER BY d.created_at DESC`,
    [organizationId, locationId]
  );
  return rows;
}

async function getDeviceActivity(organizationId, deviceId) {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT * FROM device_activity_history
     WHERE organization_id = $1 AND device_id = $2
     ORDER BY created_at DESC
     LIMIT 50`,
    [organizationId, deviceId]
  );
  return rows;
}

async function reassignDevice({ organizationId, deviceId, newLocationId, actorUserId }) {
  return withTransaction(async (client) => {
    const { rows: locRows } = await client.query(
      'SELECT id FROM locations WHERE id = $1 AND organization_id = $2 AND is_active = TRUE',
      [newLocationId, organizationId]
    );
    if (locRows.length === 0) {
      throw Object.assign(new Error('Target location not found in active organization.'), { status: 403 });
    }
    const { rows: devRows } = await client.query(
      `UPDATE devices
       SET location_id = $1, updated_at = NOW()
       WHERE id = $2 AND organization_id = $3 AND status != 'revoked'
       RETURNING *`,
      [newLocationId, deviceId, organizationId]
    );
    if (devRows.length === 0) {
      throw Object.assign(new Error('Active/pending device not found.'), { status: 404 });
    }

    await recordDeviceActivity(client, {
      organizationId,
      locationId: newLocationId,
      deviceId,
      activityType: 'DEVICE_REASSIGNED',
      details: { newLocationId },
      actorUserId,
    });
    await recordAuditEvent(client, {
      organizationId,
      locationId: newLocationId,
      targetTable: 'devices',
      targetRecordId: deviceId,
      actionType: 'DEVICE_REASSIGNED',
      newValues: { location_id: newLocationId },
      actorUserId,
    });
    return devRows[0];
  });
}

async function revokeDevice({ organizationId, deviceId, reason = 'Revoked by Owner', actorUserId }) {
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      `UPDATE devices
       SET status = 'revoked',
           device_token_hash = NULL,
           revoked_at = NOW(),
           revoked_by_user_id = $1,
           revoked_reason = $2,
           updated_at = NOW()
       WHERE id = $3 AND organization_id = $4
       RETURNING *`,
      [actorUserId, String(reason || 'Revoked by Owner').trim(), deviceId, organizationId]
    );
    if (rows.length === 0) {
      throw Object.assign(new Error('Device not found.'), { status: 404 });
    }
    const dev = rows[0];
    await recordDeviceActivity(client, {
      organizationId,
      locationId: dev.location_id,
      deviceId,
      activityType: 'DEVICE_REVOKED',
      details: { reason: dev.revoked_reason },
      actorUserId,
    });
    await recordAuditEvent(client, {
      organizationId,
      locationId: dev.location_id,
      targetTable: 'devices',
      targetRecordId: deviceId,
      actionType: 'DEVICE_REVOKED',
      newValues: { status: 'revoked' },
      actorUserId,
      reason: dev.revoked_reason,
    });
    return dev;
  });
}

async function revokePairingInvitation({ organizationId, tokenId, actorUserId }) {
  const pool = getPool();
  const { rows } = await pool.query(
    `UPDATE device_pairing_tokens
     SET revoked_at = NOW(), revoked_by_user_id = $1
     WHERE id = $2 AND organization_id = $3 AND used_at IS NULL
     RETURNING id, device_id`,
    [actorUserId, tokenId, organizationId]
  );
  if (rows.length === 0) {
    throw Object.assign(new Error('Unused pairing invitation not found.'), { status: 404 });
  }
  return rows[0];
}

async function listSharedDeviceStaff(organizationId, locationId) {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT s.id, s.first_name, s.last_name, s.initials, sla.role_key
     FROM staff s
     JOIN staff_location_assignments sla ON sla.staff_id = s.id
     WHERE s.organization_id = $1
       AND sla.location_id = $2
       AND s.is_active = TRUE
       AND sla.is_active = TRUE
       AND s.pin_hash IS NOT NULL
     ORDER BY s.first_name ASC, s.last_name ASC`,
    [organizationId, locationId]
  );
  return rows;
}

module.exports = {
  hashSecret,
  generateManualCode,
  normalizeManualCode,
  recordDeviceActivity,
  registerDevice,
  confirmPairing,
  authenticateDevice,
  listDevices,
  getDeviceActivity,
  reassignDevice,
  revokeDevice,
  revokePairingInvitation,
  listSharedDeviceStaff,
};
