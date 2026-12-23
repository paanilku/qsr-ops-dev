'use strict';

const config = require('../config/env');
const { getPool } = require('../db/pool');
const { verifyPin, validatePinFormat } = require('../services/cryptoService');
const { recordAuditEvent } = require('../services/auditService');

/**
 * Loads the authenticated user's session and active organization/location context.
 */
async function loadAuthContext(req, res, next) {
  req.auth = null;
  res.locals.auth = null;

  if (!req.session || !req.session.userId) {
    return next();
  }

  try {
    const pool = getPool();
    const { rows: userRows } = await pool.query(
      `SELECT id, email, first_name, last_name, initials, is_active
       FROM users
       WHERE id = $1 AND is_active = TRUE`,
      [req.session.userId]
    );

    if (userRows.length === 0) {
      req.session.destroy(() => {});
      return next();
    }

    const user = userRows[0];

    const { rows: memberships } = await pool.query(
      `SELECT om.organization_id, om.role_key, o.name AS organization_name, o.slug, o.timezone
       FROM organization_memberships om
       JOIN organizations o ON o.id = om.organization_id
       WHERE om.user_id = $1 AND om.is_active = TRUE AND o.is_active = TRUE
       ORDER BY o.created_at ASC`,
      [user.id]
    );

    let activeOrg = null;
    if (memberships.length > 0) {
      activeOrg =
        memberships.find((m) => m.organization_id === req.session.activeOrgId) ||
        memberships[0];
      req.session.activeOrgId = activeOrg.organization_id;
    }

    let activeLocation = null;
    let locations = [];
    if (activeOrg) {
      if (activeOrg.role_key === 'owner') {
        const { rows } = await pool.query(
          `SELECT id, store_name, store_number, brand_tag, timezone, is_active, 'owner' AS role_key
           FROM locations
           WHERE organization_id = $1 AND is_active = TRUE
           ORDER BY store_name ASC`,
          [activeOrg.organization_id]
        );
        locations = rows;
      } else {
        const { rows } = await pool.query(
          `SELECT l.id, l.store_name, l.store_number, l.brand_tag, l.timezone, l.is_active, sla.role_key
           FROM locations l
           JOIN staff_location_assignments sla ON sla.location_id = l.id
           JOIN staff s ON s.id = sla.staff_id
           WHERE s.user_id = $1 AND l.organization_id = $2 AND l.is_active = TRUE AND sla.is_active = TRUE AND s.is_active = TRUE
           ORDER BY l.store_name ASC`,
          [user.id, activeOrg.organization_id]
        );
        locations = rows;
      }

      if (locations.length > 0) {
        activeLocation =
          locations.find((l) => l.id === req.session.activeLocationId) || locations[0];
        req.session.activeLocationId = activeLocation.id;
      }
    }

    let pinStaffId = req.session.staffId || null;
    let pinExpired = false;
    if (req.session.authMethod === 'pin' && req.session.pinExpiresAt && Date.now() > req.session.pinExpiresAt) {
      pinStaffId = null;
      pinExpired = true;
      delete req.session.staffId;
      delete req.session.pinExpiresAt;
    }

    req.auth = {
      user,
      memberships,
      activeOrg,
      locations,
      activeLocation,
      authMethod: req.session.authMethod || 'password',
      deviceId: req.session.deviceId || null,
      pinStaffId,
      pinExpired,
    };
    res.locals.auth = req.auth;
    return next();
  } catch (err) {
    return next(err);
  }
}

function requireAuth(req, res, next) {
  if (!req.auth || !req.auth.user) {
    if (req.path.startsWith('/api/')) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    return res.redirect('/login');
  }
  return next();
}

/**
 * Centralized Owner-only guard.
 * Rejects PIN-based sessions from remote administrative actions.
 */
function requireOwner() {
  return (req, res, next) => {
    if (!req.auth || !req.auth.user || !req.auth.activeOrg) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    if (req.auth.authMethod === 'pin') {
      return res.status(403).json({
        error: 'Four-digit PINs cannot authorize administrative actions.',
      });
    }
    if (req.auth.activeOrg.role_key !== 'owner') {
      return res.status(403).json({ error: 'Owner authorization required.' });
    }
    return next();
  };
}

/**
 * Centralized role guard for active organization or active location.
 */
function requireRole(allowedRoles) {
  const allowed = new Set(allowedRoles);
  return (req, res, next) => {
    if (!req.auth || !req.auth.activeOrg) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    const orgRole = req.auth.activeOrg.role_key;
    const locRole = req.auth.activeLocation ? req.auth.activeLocation.role_key : null;

    if (allowed.has(orgRole) || (locRole && allowed.has(locRole))) {
      return next();
    }
    return res.status(403).json({ error: 'Insufficient role permissions.' });
  };
}

/**
 * Resolves the authorized location IDs for the current user within their active organization.
 * - Owner: all active locations in active organization (or specific requestedLocationId if valid).
 * - GM / Inspector / Viewer / Lead / Staff: strictly assigned active locations only.
 */
function resolveAuthorizedLocationIds(req, requestedLocationId = null) {
  if (!req.auth || !req.auth.activeOrg) {
    throw Object.assign(new Error('Authentication required.'), { status: 401 });
  }
  const authorizedIds = (req.auth.locations || []).map((l) => l.id);
  if (requestedLocationId) {
    if (!authorizedIds.includes(requestedLocationId)) {
      throw Object.assign(new Error('Location access denied.'), { status: 403 });
    }
    return [requestedLocationId];
  }
  return authorizedIds;
}

/**
 * Centralized server-side permission guard backed by roles & role_permissions.
 * Rejects unauthenticated requests (401), PIN-only sessions (403),
 * cross-organization requests (403), and unauthorized locations/permissions (403).
 */
function requirePermission(permissionKey) {
  return async (req, res, next) => {
    try {
      if (!req.auth || !req.auth.user || !req.auth.activeOrg) {
        return res.status(401).json({ error: 'Authentication required.' });
      }
      if (req.auth.authMethod === 'pin') {
        return res.status(403).json({
          error: 'Four-digit PINs cannot authorize reporting or administrative actions.',
        });
      }

      const orgId = req.auth.activeOrg.organization_id;
      const requestedOrgId =
        req.params?.orgId || req.body?.organizationId || req.query?.organizationId;
      if (requestedOrgId && requestedOrgId !== orgId) {
        return res.status(403).json({ error: 'Cross-organization access denied.' });
      }

      const requestedLocId =
        req.params?.locationId || req.body?.locationId || req.query?.locationId;
      let effectiveRole = req.auth.activeOrg.role_key;

      if (requestedLocId) {
        const loc = (req.auth.locations || []).find((l) => l.id === requestedLocId);
        if (!loc) {
          return res.status(403).json({ error: 'Location access denied.' });
        }
        if (effectiveRole !== 'owner') {
          effectiveRole = loc.role_key;
        }
      }

      const pool = getPool();
      const { rows } = await pool.query(
        'SELECT 1 FROM role_permissions WHERE role_key = $1 AND permission_key = $2',
        [effectiveRole, permissionKey]
      );
      if (rows.length === 0) {
        return res.status(403).json({ error: `Permission "${permissionKey}" required.` });
      }

      req.authorizedLocationIds = resolveAuthorizedLocationIds(req, requestedLocId || null);
      return next();
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      return next(err);
    }
  };
}

/**
 * Enforces strict organization isolation on requests specifying orgId.
 */
function requireOrgAccess(paramName = 'orgId') {
  return (req, res, next) => {
    if (!req.auth || !req.auth.activeOrg) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    const requestedOrgId =
      req.params[paramName] || req.body?.organizationId || req.query?.organizationId;
    if (!requestedOrgId) {
      return next();
    }
    const hasMembership = req.auth.memberships.some(
      (m) => m.organization_id === requestedOrgId
    );
    if (!hasMembership) {
      return res.status(403).json({ error: 'Cross-organization access denied.' });
    }
    return next();
  };
}

/**
 * Enforces strict location access within the active organization.
 */
function requireLocationAccess(paramName = 'locationId') {
  return (req, res, next) => {
    if (!req.auth || !req.auth.activeOrg) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    const requestedLocId =
      req.params[paramName] || req.body?.locationId || req.query?.locationId;
    if (!requestedLocId) {
      return next();
    }
    const hasLocation = req.auth.locations.some((l) => l.id === requestedLocId);
    if (!hasLocation) {
      return res.status(403).json({ error: 'Location access denied.' });
    }
    return next();
  };
}

/**
 * Centralized PIN verification service with rate limiting, lockout, device binding, and audit logging.
 */
async function authPin({ organizationId, locationId, staffId, pin, deviceId }) {
  const pool = getPool();
  const pinCheck = validatePinFormat(pin);
  if (!pinCheck.valid) {
    return { ok: false, status: 400, error: pinCheck.reason };
  }

  if (!organizationId || !locationId || !staffId || !deviceId) {
    return {
      ok: false,
      status: 400,
      error: 'organizationId, locationId, staffId, and deviceId are required for PIN authentication.',
    };
  }

  // 1. Verify device binding (device must be active and bound to org + location)
  const { rows: deviceRows } = await pool.query(
    `SELECT id, status FROM devices
     WHERE id = $1 AND organization_id = $2 AND location_id = $3`,
    [deviceId, organizationId, locationId]
  );
  if (deviceRows.length === 0 || deviceRows[0].status !== 'active') {
    await recordAuditEvent(pool, {
      organizationId,
      locationId,
      targetTable: 'devices',
      targetRecordId: deviceId,
      actionType: 'PIN_AUTH_DEVICE_REJECTED',
      actorStaffId: staffId,
      reason: 'Unregistered or revoked device attempted PIN auth.',
    });
    return { ok: false, status: 403, error: 'Device is not active or not bound to this location.' };
  }

  // 2. Check rate limit / lockout
  const rateKey = `pin:${organizationId}:${staffId}`;
  const { rows: rateRows } = await pool.query(
    'SELECT attempts, locked_until FROM auth_rate_limits WHERE rate_key = $1',
    [rateKey]
  );
  const rate = rateRows[0];
  if (rate && rate.locked_until && new Date(rate.locked_until) > new Date()) {
    return {
      ok: false,
      status: 429,
      error: 'PIN temporarily locked due to too many failed attempts. Try again later.',
      lockedUntil: rate.locked_until,
    };
  }

  // 3. Verify staff membership and PIN hash
  const { rows: staffRows } = await pool.query(
    `SELECT s.id, s.first_name, s.last_name, s.initials, s.pin_hash, sla.role_key
     FROM staff s
     JOIN staff_location_assignments sla ON sla.staff_id = s.id
     WHERE s.id = $1 AND s.organization_id = $2 AND s.is_active = TRUE
       AND sla.location_id = $3 AND sla.is_active = TRUE`,
    [staffId, organizationId, locationId]
  );

  if (staffRows.length === 0 || !staffRows[0].pin_hash) {
    return { ok: false, status: 401, error: 'Invalid staff PIN.' };
  }

  const staff = staffRows[0];
  const matched = await verifyPin(pin, staff.pin_hash);

  if (!matched) {
    const prevAttempts = rate && (!rate.locked_until || new Date(rate.locked_until) <= new Date())
      ? rate.attempts
      : 0;
    const nextAttempts = prevAttempts + 1;
    const lockedUntil =
      nextAttempts >= config.pinMaxAttempts
        ? new Date(Date.now() + config.pinLockoutMinutes * 60 * 1000)
        : null;

    await pool.query(
      `INSERT INTO auth_rate_limits (rate_key, attempts, locked_until, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (rate_key) DO UPDATE
       SET attempts = EXCLUDED.attempts, locked_until = EXCLUDED.locked_until, updated_at = NOW()`,
      [rateKey, nextAttempts, lockedUntil]
    );

    await recordAuditEvent(pool, {
      organizationId,
      locationId,
      targetTable: 'staff',
      targetRecordId: staff.id,
      actionType: lockedUntil ? 'PIN_LOCKED_OUT' : 'PIN_AUTH_FAILED',
      actorStaffId: staff.id,
      reason: `Failed PIN attempt ${nextAttempts}/${config.pinMaxAttempts}`,
    });

    if (lockedUntil) {
      return {
        ok: false,
        status: 429,
        error: 'PIN temporarily locked due to too many failed attempts.',
        lockedUntil,
      };
    }
    return { ok: false, status: 401, error: 'Invalid staff PIN.' };
  }

  // Clear rate limit on success
  await pool.query('DELETE FROM auth_rate_limits WHERE rate_key = $1', [rateKey]);
  await recordAuditEvent(pool, {
    organizationId,
    locationId,
    targetTable: 'staff',
    targetRecordId: staff.id,
    actionType: 'PIN_AUTH_SUCCESS',
    actorStaffId: staff.id,
  });

  return {
    ok: true,
    staff: {
      id: staff.id,
      firstName: staff.first_name,
      lastName: staff.last_name,
      initials: staff.initials,
      roleKey: staff.role_key,
    },
  };
}

/**
 * PIN-only authentication for Shared Kitchen Devices.
 * Resolves employee strictly from (organizationId, locationId, deviceId, pin).
 * Never trusts client-supplied staffId and rejects duplicate PINs (409).
 */
async function authPinByDevice({ organizationId, locationId, pin, deviceId }) {
  const pool = getPool();
  const pinCheck = validatePinFormat(pin);
  if (!pinCheck.valid) {
    return { ok: false, status: 400, error: pinCheck.reason };
  }
  if (!organizationId || !locationId || !deviceId) {
    return { ok: false, status: 400, error: 'organizationId, locationId, and deviceId are required.' };
  }

  // 1. Verify active device binding
  const { rows: deviceRows } = await pool.query(
    `SELECT id, status FROM devices
     WHERE id = $1 AND organization_id = $2 AND location_id = $3`,
    [deviceId, organizationId, locationId]
  );
  if (deviceRows.length === 0 || deviceRows[0].status !== 'active') {
    await recordAuditEvent(pool, {
      organizationId,
      locationId,
      targetTable: 'devices',
      targetRecordId: deviceId,
      actionType: 'PIN_AUTH_DEVICE_REJECTED',
      reason: 'Unregistered or revoked device attempted PIN-only auth.',
    });
    return { ok: false, status: 403, error: 'Device is not active or not bound to this location.' };
  }

  // 2. Device-scoped brute-force rate limiting
  const rateKey = `pin_device:${organizationId}:${locationId}:${deviceId}`;
  const { rows: rateRows } = await pool.query(
    'SELECT attempts, locked_until FROM auth_rate_limits WHERE rate_key = $1',
    [rateKey]
  );
  const rate = rateRows[0];
  if (rate && rate.locked_until && new Date(rate.locked_until) > new Date()) {
    return {
      ok: false,
      status: 429,
      error: 'Device PIN entry temporarily locked due to too many failed attempts.',
      lockedUntil: rate.locked_until,
    };
  }

  // 3. Query all active staff assigned to this location with a PIN hash
  const { rows: candidates } = await pool.query(
    `SELECT s.id, s.first_name, s.last_name, s.initials, s.pin_hash, sla.role_key
     FROM staff s
     JOIN staff_location_assignments sla ON sla.staff_id = s.id
     WHERE s.organization_id = $1
       AND sla.location_id = $2
       AND s.is_active = TRUE
       AND sla.is_active = TRUE
       AND s.pin_hash IS NOT NULL`,
    [organizationId, locationId]
  );

  // Check all candidates to detect duplicate PIN conflicts without picking ambiguously
  const matches = [];
  for (const c of candidates) {
    if (await verifyPin(pin, c.pin_hash)) {
      matches.push(c);
    }
  }

  if (matches.length > 1) {
    await recordAuditEvent(pool, {
      organizationId,
      locationId,
      targetTable: 'devices',
      targetRecordId: deviceId,
      actionType: 'PIN_DUPLICATE_CONFLICT',
      reason: `Duplicate PIN conflict across ${matches.length} staff members at location.`,
    });
    return {
      ok: false,
      status: 409,
      error: 'Duplicate PIN conflict detected at this location. Owner must reset conflicting PINs.',
    };
  }

  if (matches.length === 0) {
    const prevAttempts = rate && (!rate.locked_until || new Date(rate.locked_until) <= new Date())
      ? rate.attempts
      : 0;
    const nextAttempts = prevAttempts + 1;
    const lockedUntil =
      nextAttempts >= config.pinMaxAttempts
        ? new Date(Date.now() + config.pinLockoutMinutes * 60 * 1000)
        : null;

    await pool.query(
      `INSERT INTO auth_rate_limits (rate_key, attempts, locked_until, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (rate_key) DO UPDATE
       SET attempts = EXCLUDED.attempts, locked_until = EXCLUDED.locked_until, updated_at = NOW()`,
      [rateKey, nextAttempts, lockedUntil]
    );

    await recordAuditEvent(pool, {
      organizationId,
      locationId,
      targetTable: 'devices',
      targetRecordId: deviceId,
      actionType: lockedUntil ? 'PIN_LOCKED_OUT' : 'PIN_AUTH_FAILED',
      reason: `Failed PIN-only attempt ${nextAttempts}/${config.pinMaxAttempts}`,
    });

    if (lockedUntil) {
      return {
        ok: false,
        status: 429,
        error: 'Device PIN entry temporarily locked due to too many failed attempts.',
        lockedUntil,
      };
    }
    return { ok: false, status: 401, error: 'Invalid staff PIN.' };
  }

  const staff = matches[0];
  await pool.query('DELETE FROM auth_rate_limits WHERE rate_key = $1', [rateKey]);
  await recordAuditEvent(pool, {
    organizationId,
    locationId,
    targetTable: 'staff',
    targetRecordId: staff.id,
    actionType: 'PIN_AUTH_SUCCESS',
    actorStaffId: staff.id,
  });

  return {
    ok: true,
    staff: {
      id: staff.id,
      firstName: staff.first_name,
      lastName: staff.last_name,
      initials: staff.initials,
      roleKey: staff.role_key,
    },
  };
}

module.exports = {
  loadAuthContext,
  requireAuth,
  requireOwner,
  requireRole,
  requirePermission,
  resolveAuthorizedLocationIds,
  requireOrgAccess,
  requireLocationAccess,
  authPin,
  authPinByDevice,
};
