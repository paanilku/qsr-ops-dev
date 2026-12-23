'use strict';

const express = require('express');
const { getPool, withTransaction } = require('../db/pool');
const {
  requireAuth,
  requireOwner,
  requireRole,
  requireLocationAccess,
} = require('../middleware/auth');
const {
  hashPassword,
  hashPin,
  verifyPin,
  validatePasswordStrength,
  validatePinFormat,
  slugify,
} = require('../services/cryptoService');
const { recordAuditEvent } = require('../services/auditService');

const router = express.Router();

// --- Organizations ---
router.get('/api/organizations', requireAuth, (req, res) => {
  res.json({ organizations: req.auth.memberships });
});

router.post('/api/organizations', requireAuth, requireOwner(), async (req, res, next) => {
  try {
    const { name, timezone = 'America/New_York' } = req.body || {};
    if (!name || String(name).trim().length < 2) {
      return res.status(400).json({ error: 'Organization name is required.' });
    }

    const cleanName = String(name).trim();
    const slug = `${slugify(cleanName)}-${Date.now().toString(36)}`;

    const created = await withTransaction(async (client) => {
      const { rows: orgRows } = await client.query(
        `INSERT INTO organizations (name, slug, timezone)
         VALUES ($1, $2, $3)
         RETURNING *`,
        [cleanName, slug, String(timezone).trim()]
      );
      const org = orgRows[0];

      await client.query(
        `INSERT INTO organization_memberships (organization_id, user_id, role_key)
         VALUES ($1, $2, 'owner')`,
        [org.id, req.auth.user.id]
      );

      await client.query(
        `INSERT INTO staff (organization_id, user_id, first_name, last_name, initials, email)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          org.id,
          req.auth.user.id,
          req.auth.user.first_name,
          req.auth.user.last_name,
          req.auth.user.initials,
          req.auth.user.email,
        ]
      );

      await recordAuditEvent(client, {
        organizationId: org.id,
        targetTable: 'organizations',
        targetRecordId: org.id,
        actionType: 'CREATE',
        newValues: org,
        actorUserId: req.auth.user.id,
      });

      return org;
    });

    return res.status(201).json({ organization: created });
  } catch (err) {
    return next(err);
  }
});

// --- Locations ---
router.get('/api/locations', requireAuth, (req, res) => {
  res.json({ locations: req.auth.locations });
});

router.post('/api/locations', requireAuth, requireOwner(), async (req, res, next) => {
  try {
    const {
      storeName,
      storeNumber,
      brandTag = '',
      timezone,
      address = '',
    } = req.body || {};

    if (!storeName || !storeNumber) {
      return res.status(400).json({ error: 'Store name and store number are required.' });
    }

    const orgId = req.auth.activeOrg.organization_id;
    const locTimezone = timezone || req.auth.activeOrg.timezone || 'America/New_York';

    const location = await withTransaction(async (client) => {
      const { rows } = await client.query(
        `INSERT INTO locations (organization_id, store_name, store_number, brand_tag, timezone, address)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [
          orgId,
          String(storeName).trim(),
          String(storeNumber).trim(),
          brandTag ? String(brandTag).trim() : null,
          String(locTimezone).trim(),
          address ? String(address).trim() : null,
        ]
      );
      const created = rows[0];

      // Initialize store_modules from module registry defaults
      await client.query(
        `INSERT INTO store_modules (organization_id, location_id, module_key, is_enabled)
         SELECT $1, $2, module_key, default_enabled
         FROM modules
         ON CONFLICT (location_id, module_key) DO NOTHING`,
        [orgId, created.id]
      );

      await recordAuditEvent(client, {
        organizationId: orgId,
        locationId: created.id,
        targetTable: 'locations',
        targetRecordId: created.id,
        actionType: 'CREATE',
        newValues: created,
        actorUserId: req.auth.user.id,
      });

      return created;
    });

    return res.status(201).json({ location });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Store number already exists in this organization.' });
    }
    return next(err);
  }
});

router.patch(
  '/api/locations/:locationId',
  requireAuth,
  requireOwner(),
  requireLocationAccess('locationId'),
  async (req, res, next) => {
    try {
      const { locationId } = req.params;
      const orgId = req.auth.activeOrg.organization_id;
      const { storeName, brandTag, timezone, address, isActive } = req.body || {};

      const updated = await withTransaction(async (client) => {
        const { rows: existingRows } = await client.query(
          'SELECT * FROM locations WHERE id = $1 AND organization_id = $2',
          [locationId, orgId]
        );
        if (existingRows.length === 0) return null;
        const original = existingRows[0];

        const { rows } = await client.query(
          `UPDATE locations
           SET store_name = COALESCE($1, store_name),
               brand_tag = COALESCE($2, brand_tag),
               timezone = COALESCE($3, timezone),
               address = COALESCE($4, address),
               is_active = COALESCE($5, is_active),
               updated_at = NOW()
           WHERE id = $6 AND organization_id = $7
           RETURNING *`,
          [
            storeName !== undefined ? String(storeName).trim() : null,
            brandTag !== undefined ? String(brandTag).trim() : null,
            timezone !== undefined ? String(timezone).trim() : null,
            address !== undefined ? String(address).trim() : null,
            typeof isActive === 'boolean' ? isActive : null,
            locationId,
            orgId,
          ]
        );

        await recordAuditEvent(client, {
          organizationId: orgId,
          locationId,
          targetTable: 'locations',
          targetRecordId: locationId,
          actionType: 'UPDATE',
          originalValues: original,
          newValues: rows[0],
          actorUserId: req.auth.user.id,
        });

        return rows[0];
      });

      if (!updated) {
        return res.status(404).json({ error: 'Location not found.' });
      }
      return res.json({ location: updated });
    } catch (err) {
      return next(err);
    }
  }
);

// --- Staff & Assignments ---
router.get('/api/staff', requireAuth, requireRole(['owner', 'gm']), async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg.organization_id;
    const pool = getPool();
    const { rows } = await pool.query(
      `SELECT s.id, s.organization_id, s.user_id, s.first_name, s.last_name, s.initials,
              s.email, s.is_active, s.pin_updated_at, s.created_at,
              COALESCE(
                json_agg(
                  json_build_object(
                    'location_id', sla.location_id,
                    'role_key', sla.role_key,
                    'store_name', l.store_name
                  )
                ) FILTER (WHERE sla.id IS NOT NULL),
                '[]'::json
              ) AS assignments
       FROM staff s
       LEFT JOIN staff_location_assignments sla ON sla.staff_id = s.id AND sla.is_active = TRUE
       LEFT JOIN locations l ON l.id = sla.location_id
       WHERE s.organization_id = $1
       GROUP BY s.id
       ORDER BY s.last_name ASC, s.first_name ASC`,
      [orgId]
    );
    return res.json({ staff: rows });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/staff', requireAuth, requireRole(['owner', 'gm']), async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg.organization_id;
    const {
      firstName,
      lastName,
      initials,
      email = null,
      password = null,
      pin = null,
      assignments = [], // [{ locationId, roleKey }]
    } = req.body || {};

    if (!firstName || !lastName || !initials) {
      return res.status(400).json({ error: 'First name, last name, and initials are required.' });
    }

    const validRoles = new Set(['owner', 'gm', 'lead', 'staff', 'inspector', 'viewer']);
    const actorIsOwner = req.auth.activeOrg.role_key === 'owner';

    for (const a of assignments) {
      if (!validRoles.has(a.roleKey)) {
        return res.status(400).json({ error: `Invalid role: ${a.roleKey}` });
      }
      if (a.roleKey === 'owner' && !actorIsOwner) {
        return res.status(403).json({ error: 'Only an Owner can assign the owner role.' });
      }
    }

    let pinHash = null;
    if (pin) {
      const pinCheck = validatePinFormat(pin);
      if (!pinCheck.valid) return res.status(400).json({ error: pinCheck.reason });

      // Enforce unique PINs within each assigned location
      const pool = getPool();
      for (const a of assignments) {
        const { rows: existingPins } = await pool.query(
          `SELECT s.id, s.pin_hash
           FROM staff s
           JOIN staff_location_assignments sla ON sla.staff_id = s.id
           WHERE s.organization_id = $1 AND sla.location_id = $2
             AND s.is_active = TRUE AND sla.is_active = TRUE AND s.pin_hash IS NOT NULL`,
          [orgId, a.locationId]
        );
        for (const row of existingPins) {
          if (await verifyPin(pin, row.pin_hash)) {
            return res.status(409).json({
              error: 'This 4-digit PIN is already assigned to another active employee at this location.',
            });
          }
        }
      }

      pinHash = await hashPin(pin);
    }

    let passwordHash = null;
    if (password) {
      const pwCheck = validatePasswordStrength(password);
      if (!pwCheck.valid) return res.status(400).json({ error: pwCheck.reason });
      if (!email) return res.status(400).json({ error: 'Email is required when setting a password.' });
      passwordHash = await hashPassword(password);
    }

    const created = await withTransaction(async (client) => {
      let userId = null;
      const cleanEmail = email ? String(email).trim().toLowerCase() : null;

      if (cleanEmail && passwordHash) {
        const { rows: userRows } = await client.query(
          `INSERT INTO users (email, password_hash, first_name, last_name, initials)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING id`,
          [
            cleanEmail,
            passwordHash,
            String(firstName).trim(),
            String(lastName).trim(),
            String(initials).trim().toUpperCase().slice(0, 10),
          ]
        );
        userId = userRows[0].id;

        const orgRole = assignments[0]?.roleKey || 'staff';
        await client.query(
          `INSERT INTO organization_memberships (organization_id, user_id, role_key)
           VALUES ($1, $2, $3)`,
          [orgId, userId, orgRole]
        );
      }

      const { rows: staffRows } = await client.query(
        `INSERT INTO staff (organization_id, user_id, first_name, last_name, initials, email, pin_hash, pin_updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id, organization_id, user_id, first_name, last_name, initials, email, is_active, created_at`,
        [
          orgId,
          userId,
          String(firstName).trim(),
          String(lastName).trim(),
          String(initials).trim().toUpperCase().slice(0, 10),
          cleanEmail,
          pinHash,
          pinHash ? new Date() : null,
        ]
      );
      const staff = staffRows[0];

      for (const a of assignments) {
        // Ensure location belongs to this organization
        const { rows: locCheck } = await client.query(
          'SELECT id FROM locations WHERE id = $1 AND organization_id = $2',
          [a.locationId, orgId]
        );
        if (locCheck.length === 0) {
          throw Object.assign(new Error('Invalid location assignment for organization.'), { status: 403 });
        }

        await client.query(
          `INSERT INTO staff_location_assignments (organization_id, staff_id, location_id, role_key)
           VALUES ($1, $2, $3, $4)`,
          [orgId, staff.id, a.locationId, a.roleKey]
        );
      }

      await recordAuditEvent(client, {
        organizationId: orgId,
        targetTable: 'staff',
        targetRecordId: staff.id,
        actionType: 'CREATE',
        newValues: { ...staff, assignments },
        actorUserId: req.auth.user.id,
      });

      return staff;
    });

    return res.status(201).json({ staff: created });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    if (err.code === '23505') return res.status(409).json({ error: 'Email already exists.' });
    return next(err);
  }
});

router.post('/api/staff/:staffId/reset-pin', requireAuth, requireRole(['owner', 'gm']), async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg.organization_id;
    const { staffId } = req.params;
    const { pin } = req.body || {};

    const pinCheck = validatePinFormat(pin);
    if (!pinCheck.valid) {
      return res.status(400).json({ error: pinCheck.reason });
    }

    const pool = getPool();
    // Enforce unique PINs within any location this staff member is assigned to
    const { rows: peerPins } = await pool.query(
      `SELECT DISTINCT s.id, s.pin_hash
       FROM staff s
       JOIN staff_location_assignments sla ON sla.staff_id = s.id
       WHERE s.organization_id = $1
         AND s.id != $2
         AND s.is_active = TRUE
         AND sla.is_active = TRUE
         AND s.pin_hash IS NOT NULL
         AND sla.location_id IN (
           SELECT location_id FROM staff_location_assignments WHERE staff_id = $2 AND is_active = TRUE
         )`,
      [orgId, staffId]
    );
    for (const row of peerPins) {
      if (await verifyPin(pin, row.pin_hash)) {
        return res.status(409).json({
          error: 'This 4-digit PIN is already assigned to another active employee at this location.',
        });
      }
    }

    const pinHash = await hashPin(pin);
    const { rows } = await pool.query(
      `UPDATE staff
       SET pin_hash = $1, pin_updated_at = NOW(), updated_at = NOW()
       WHERE id = $2 AND organization_id = $3
       RETURNING id, first_name, last_name, initials`,
      [pinHash, staffId, orgId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Staff member not found in active organization.' });
    }

    await pool.query('DELETE FROM auth_rate_limits WHERE rate_key = $1', [`pin:${orgId}:${staffId}`]);
    await pool.query("DELETE FROM user_sessions WHERE sess->>'staffId' = $1", [staffId]).catch(() => {});

    await recordAuditEvent(pool, {
      organizationId: orgId,
      targetTable: 'staff',
      targetRecordId: staffId,
      actionType: 'PIN_RESET',
      actorUserId: req.auth.user.id,
      reason: 'Staff PIN reset by authorized manager/owner.',
    });

    return res.json({ message: 'Staff PIN reset successfully.', staff: rows[0] });
  } catch (err) {
    return next(err);
  }
});

router.patch('/api/staff/:staffId', requireAuth, requireOwner(), async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg.organization_id;
    const { staffId } = req.params;
    const { firstName, lastName, initials } = req.body || {};

    if (!firstName || !lastName || !initials) {
      return res.status(400).json({ error: 'First name, last name, and initials are required.' });
    }

    const updated = await withTransaction(async (client) => {
      const { rows: prevRows } = await client.query(
        'SELECT id, first_name, last_name, initials, is_active FROM staff WHERE id = $1 AND organization_id = $2',
        [staffId, orgId]
      );
      if (prevRows.length === 0) return null;

      const { rows } = await client.query(
        `UPDATE staff
         SET first_name = $1,
             last_name = $2,
             initials = $3,
             updated_at = NOW()
         WHERE id = $4 AND organization_id = $5
         RETURNING id, organization_id, user_id, first_name, last_name, initials, email, is_active, updated_at`,
        [
          String(firstName).trim(),
          String(lastName).trim(),
          String(initials).trim().toUpperCase().slice(0, 10),
          staffId,
          orgId,
        ]
      );

      await recordAuditEvent(client, {
        organizationId: orgId,
        targetTable: 'staff',
        targetRecordId: staffId,
        actionType: 'STAFF_UPDATED',
        originalValues: prevRows[0],
        newValues: rows[0],
        actorUserId: req.auth.user.id,
      });

      return rows[0];
    });

    if (!updated) {
      return res.status(404).json({ error: 'Staff member not found in active organization.' });
    }
    return res.json({ staff: updated });
  } catch (err) {
    return next(err);
  }
});

router.put('/api/staff/:staffId/assignments', requireAuth, requireOwner(), async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg.organization_id;
    const { staffId } = req.params;
    const { assignments = [] } = req.body || {};

    if (!Array.isArray(assignments)) {
      return res.status(400).json({ error: 'assignments must be an array.' });
    }

    const validRoles = new Set(['owner', 'gm', 'lead', 'staff', 'inspector', 'viewer']);
    for (const a of assignments) {
      if (!a.locationId || !validRoles.has(a.roleKey)) {
        return res.status(400).json({ error: 'Each assignment requires a valid locationId and roleKey.' });
      }
    }

    const updated = await withTransaction(async (client) => {
      const { rows: staffRows } = await client.query(
        'SELECT id FROM staff WHERE id = $1 AND organization_id = $2',
        [staffId, orgId]
      );
      if (staffRows.length === 0) return null;

      for (const a of assignments) {
        const { rows: locCheck } = await client.query(
          'SELECT id FROM locations WHERE id = $1 AND organization_id = $2',
          [a.locationId, orgId]
        );
        if (locCheck.length === 0) {
          throw Object.assign(new Error('Cross-organization or invalid location assignment denied.'), { status: 403 });
        }
      }

      await client.query(
        'UPDATE staff_location_assignments SET is_active = FALSE, updated_at = NOW() WHERE staff_id = $1 AND organization_id = $2',
        [staffId, orgId]
      );

      for (const a of assignments) {
        await client.query(
          `INSERT INTO staff_location_assignments (organization_id, staff_id, location_id, role_key, is_active)
           VALUES ($1, $2, $3, $4, TRUE)
           ON CONFLICT (staff_id, location_id)
           DO UPDATE SET role_key = EXCLUDED.role_key, is_active = TRUE, updated_at = NOW()`,
          [orgId, staffId, a.locationId, a.roleKey]
        );
      }

      await recordAuditEvent(client, {
        organizationId: orgId,
        targetTable: 'staff_location_assignments',
        targetRecordId: staffId,
        actionType: 'STAFF_ASSIGNMENTS_UPDATED',
        newValues: { assignments },
        actorUserId: req.auth.user.id,
      });

      return assignments;
    });

    if (!updated) {
      return res.status(404).json({ error: 'Staff member not found in active organization.' });
    }
    return res.json({ staffId, assignments: updated });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    return next(err);
  }
});

router.patch('/api/staff/:staffId/status', requireAuth, requireOwner(), async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg.organization_id;
    const { staffId } = req.params;
    const { isActive } = req.body || {};

    if (typeof isActive !== 'boolean') {
      return res.status(400).json({ error: 'isActive (boolean) is required.' });
    }

    const updated = await withTransaction(async (client) => {
      const { rows: prevRows } = await client.query(
        'SELECT id, is_active FROM staff WHERE id = $1 AND organization_id = $2',
        [staffId, orgId]
      );
      if (prevRows.length === 0) return null;

      const { rows } = await client.query(
        `UPDATE staff
         SET is_active = $1, updated_at = NOW()
         WHERE id = $2 AND organization_id = $3
         RETURNING id, first_name, last_name, initials, is_active, updated_at`,
        [isActive, staffId, orgId]
      );

      if (!isActive) {
        await client.query("DELETE FROM user_sessions WHERE sess->>'staffId' = $1", [staffId]).catch(() => {});
      }

      await recordAuditEvent(client, {
        organizationId: orgId,
        targetTable: 'staff',
        targetRecordId: staffId,
        actionType: isActive ? 'STAFF_ACTIVATED' : 'STAFF_DEACTIVATED',
        originalValues: { is_active: prevRows[0].is_active },
        newValues: { is_active: isActive },
        actorUserId: req.auth.user.id,
      });

      return rows[0];
    });

    if (!updated) {
      return res.status(404).json({ error: 'Staff member not found in active organization.' });
    }
    return res.json({ staff: updated });
  } catch (err) {
    return next(err);
  }
});

// --- Roles & Permissions ---
router.get('/api/roles', requireAuth, async (req, res, next) => {
  try {
    const pool = getPool();
    const { rows } = await pool.query(
      `SELECT r.key, r.display_name, r.description, r.hierarchy_level,
              COALESCE(
                json_agg(rp.permission_key ORDER BY rp.permission_key)
                FILTER (WHERE rp.permission_key IS NOT NULL),
                '[]'::json
              ) AS permissions
       FROM roles r
       LEFT JOIN role_permissions rp ON rp.role_key = r.key
       GROUP BY r.key
       ORDER BY r.hierarchy_level DESC`
    );
    return res.json({ roles: rows });
  } catch (err) {
    return next(err);
  }
});

// --- Real DB Dashboard Metrics ---
router.get('/api/dashboard/metrics', requireAuth, async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg?.organization_id;
    const locId = req.auth.activeLocation?.id || null;
    if (!orgId) {
      return res.json({ metrics: null });
    }

    const pool = getPool();
    const { rows } = await pool.query(
      `SELECT
        (SELECT COUNT(*)::int FROM locations WHERE organization_id = $1 AND is_active = TRUE) AS active_locations,
        (SELECT COUNT(*)::int FROM staff WHERE organization_id = $1 AND is_active = TRUE) AS active_staff,
        (SELECT COUNT(*)::int FROM devices WHERE organization_id = $1 AND status = 'active' AND ($2::uuid IS NULL OR location_id = $2)) AS active_devices,
        (SELECT COUNT(*)::int FROM corrective_actions WHERE organization_id = $1 AND status IN ('open', 'escalated') AND ($2::uuid IS NULL OR location_id = $2)) AS open_corrective_actions,
        (SELECT COUNT(*)::int FROM log_entries WHERE organization_id = $1 AND is_exception = TRUE AND ($2::uuid IS NULL OR location_id = $2)) AS temp_exceptions,
        (SELECT COUNT(*)::int FROM log_entries WHERE organization_id = $1 AND created_at >= CURRENT_DATE AND ($2::uuid IS NULL OR location_id = $2)) AS completed_today`,
      [orgId, locId]
    );

    return res.json({ metrics: rows[0] });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
