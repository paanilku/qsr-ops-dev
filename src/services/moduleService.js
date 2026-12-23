'use strict';

const { getPool, withTransaction } = require('../db/pool');
const { recordAuditEvent } = require('./auditService');

async function isModuleEnabled(clientOrPool, organizationId, locationId, moduleKey) {
  const db = clientOrPool || getPool();
  if (!organizationId || !locationId || !moduleKey) return false;

  const { rows } = await db.query(
    `SELECT sm.is_enabled
     FROM store_modules sm
     JOIN locations l ON l.id = sm.location_id
     WHERE sm.organization_id = $1
       AND sm.location_id = $2
       AND sm.module_key = $3
       AND l.organization_id = $1
       AND l.is_active = TRUE`,
    [organizationId, locationId, moduleKey]
  );

  return rows.length > 0 && rows[0].is_enabled === true;
}

function requireModuleEnabled(moduleKey) {
  return async (req, res, next) => {
    try {
      const orgId = req.auth?.activeOrg?.organization_id;
      const locationId =
        req.params?.locationId ||
        req.body?.locationId ||
        req.query?.locationId ||
        req.auth?.activeLocation?.id;

      if (!orgId || !locationId) {
        return res.status(400).json({ error: 'Active organization and location are required.' });
      }

      const enabled = await isModuleEnabled(null, orgId, locationId, moduleKey);
      if (!enabled) {
        return res.status(403).json({
          error: `Module "${moduleKey}" is disabled for this location.`,
        });
      }
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

async function listModulesForLocation(organizationId, locationId) {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT m.module_key, m.display_name, m.description, m.default_enabled,
            m.is_implemented, m.dependencies, m.offline_compatible,
            COALESCE(sm.is_enabled, m.default_enabled) AS is_enabled,
            sm.updated_at
     FROM modules m
     LEFT JOIN store_modules sm
       ON sm.module_key = m.module_key
      AND sm.location_id = $2
      AND sm.organization_id = $1
     ORDER BY m.is_implemented DESC, m.display_name ASC`,
    [organizationId, locationId]
  );
  return rows;
}

async function setLocationModule({ organizationId, locationId, moduleKey, isEnabled, actorUserId }) {
  return withTransaction(async (client) => {
    const { rows: locRows } = await client.query(
      'SELECT id FROM locations WHERE id = $1 AND organization_id = $2',
      [locationId, organizationId]
    );
    if (locRows.length === 0) {
      throw Object.assign(new Error('Location not found in active organization.'), { status: 404 });
    }

    const { rows: modRows } = await client.query(
      'SELECT module_key, display_name, dependencies FROM modules WHERE module_key = $1',
      [moduleKey]
    );
    if (modRows.length === 0) {
      throw Object.assign(new Error('Module not found in registry.'), { status: 404 });
    }

    const { rows: prevRows } = await client.query(
      'SELECT is_enabled FROM store_modules WHERE location_id = $1 AND module_key = $2',
      [locationId, moduleKey]
    );
    const previousState = prevRows.length > 0 ? prevRows[0].is_enabled : null;

    const { rows: upserted } = await client.query(
      `INSERT INTO store_modules (organization_id, location_id, module_key, is_enabled, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (location_id, module_key)
       DO UPDATE SET is_enabled = EXCLUDED.is_enabled, updated_at = NOW()
       RETURNING *`,
      [organizationId, locationId, moduleKey, Boolean(isEnabled)]
    );

    await recordAuditEvent(client, {
      organizationId,
      locationId,
      moduleKey,
      targetTable: 'store_modules',
      targetRecordId: upserted[0].id,
      actionType: isEnabled ? 'MODULE_ENABLED' : 'MODULE_DISABLED',
      originalValues: { is_enabled: previousState },
      newValues: { is_enabled: Boolean(isEnabled) },
      actorUserId,
      reason: `Owner ${isEnabled ? 'enabled' : 'disabled'} module ${moduleKey} for location.`,
    });

    return upserted[0];
  });
}

module.exports = {
  isModuleEnabled,
  requireModuleEnabled,
  listModulesForLocation,
  setLocationModule,
};
