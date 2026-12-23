'use strict';

const express = require('express');
const { getPool } = require('../db/pool');
const { requireAuth, requireOwner, requireRole, requireLocationAccess } = require('../middleware/auth');
const { requireModuleEnabled } = require('../services/moduleService');
const { authenticateDevice } = require('../services/deviceService');
const {
  submitHaccpLog,
  listHaccpLogs,
  getLogDetail,
  amendLogEntry,
  voidLogEntry,
  listCorrectiveActions,
  updateCorrectiveActionStatus,
} = require('../services/haccpService');

const router = express.Router();

async function resolveSubmissionActor(req, orgId, locationId) {
  const pool = getPool();
  const isKitchenContext =
    req.body?.submissionContext === 'kitchen' ||
    req.auth?.authMethod === 'pin' ||
    Boolean(req.get('X-Device-Id'));

  if (isKitchenContext) {
    // 1. Validate paired device credentials
    const deviceId = req.get('X-Device-Id') || req.auth?.deviceId;
    const deviceCred = req.get('X-Device-Credential');
    if (!deviceId || !deviceCred) {
      throw Object.assign(new Error('Paired device credentials are required for Kitchen submissions.'), { status: 401 });
    }
    const devAuth = await authenticateDevice(deviceId, deviceCred);
    if (!devAuth) {
      throw Object.assign(new Error('Invalid device credentials.'), { status: 401 });
    }
    if (devAuth.revoked) {
      throw Object.assign(new Error('Device has been revoked.'), { status: 403 });
    }
    if (devAuth.device.organization_id !== orgId || devAuth.device.location_id !== locationId) {
      throw Object.assign(new Error('Device is not bound to this organization or location.'), { status: 403 });
    }

    // 2. Require active, non-expired server-side PIN staff identity (never fall back to Owner userId!)
    if (req.auth?.pinExpired) {
      throw Object.assign(new Error('Staff PIN session has expired. Please re-identify at /kitchen.'), { status: 401 });
    }
    if (req.auth?.authMethod !== 'pin' || !req.auth?.pinStaffId) {
      throw Object.assign(new Error('Staff PIN identification is required before submitting.'), { status: 401 });
    }

    // 3. Verify staff is active and assigned to this location
    const { rows: assignRows } = await pool.query(
      `SELECT s.id FROM staff s
       JOIN staff_location_assignments sla ON sla.staff_id = s.id
       WHERE s.id = $1 AND s.organization_id = $2 AND sla.location_id = $3
         AND s.is_active = TRUE AND sla.is_active = TRUE`,
      [req.auth.pinStaffId, orgId, locationId]
    );
    if (assignRows.length === 0) {
      throw Object.assign(new Error('Authenticated staff member is not assigned to this location.'), { status: 403 });
    }

    return { staffId: req.auth.pinStaffId, deviceId: devAuth.device.id };
  }

  // Management / Owner desktop context (must be password-authenticated)
  const { rows } = await pool.query(
    'SELECT id FROM staff WHERE organization_id = $1 AND user_id = $2 AND is_active = TRUE',
    [orgId, req.auth.user.id]
  );
  if (rows.length === 0) {
    throw Object.assign(new Error('No active staff profile linked to current user.'), { status: 403 });
  }
  return { staffId: rows[0].id, deviceId: null };
}

// --- HACCP Logs ---
router.get('/api/haccp/logs', requireAuth, requireLocationAccess('locationId'), async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg?.organization_id;
    if (!orgId) return res.json({ logs: [] });
    const locationId = req.query.locationId || req.auth.activeLocation?.id || null;
    const resultStatus = req.query.resultStatus || null;
    const logs = await listHaccpLogs({ organizationId: orgId, locationId, resultStatus });
    return res.json({ logs });
  } catch (err) {
    return next(err);
  }
});

router.get('/api/haccp/logs/:logId', requireAuth, async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg.organization_id;
    const detail = await getLogDetail(orgId, req.params.logId);
    if (!detail) return res.status(404).json({ error: 'Log entry not found.' });
    return res.json(detail);
  } catch (err) {
    return next(err);
  }
});

router.post(
  '/api/haccp/logs',
  requireAuth,
  requireRole(['owner', 'gm', 'lead', 'staff']),
  requireLocationAccess('locationId'),
  requireModuleEnabled('haccp_logs'),
  async (req, res, next) => {
    try {
      const orgId = req.auth.activeOrg.organization_id;
      const locationId = req.body?.locationId || req.auth.activeLocation?.id;
      const { templateId, reading, unit, notes, equipmentId, correctiveAction, clientCapturedAt } =
        req.body || {};

      if (!locationId || !templateId) {
        return res.status(400).json({ error: 'locationId and templateId are required.' });
      }

      const actor = await resolveSubmissionActor(req, orgId, locationId);
      const result = await submitHaccpLog({
        organizationId: orgId,
        locationId,
        templateId,
        staffId: actor.staffId,
        actorUserId: req.auth.user.id,
        deviceId: actor.deviceId,
        equipmentId: equipmentId || null,
        reading,
        unit,
        notes,
        correctiveAction,
        clientCapturedAt,
      });

      return res.status(201).json(result);
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      return next(err);
    }
  }
);

// --- Owner-Only Amendments & Voids ---
router.post('/api/haccp/logs/:logId/amend', requireAuth, requireOwner(), async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg.organization_id;
    const { newReading, newUnit, notes, reason } = req.body || {};
    const updated = await amendLogEntry({
      organizationId: orgId,
      logId: req.params.logId,
      newReading,
      newUnit,
      notes,
      reason,
      actorUserId: req.auth.user.id,
    });
    return res.json({ logEntry: updated });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    return next(err);
  }
});

router.post('/api/haccp/logs/:logId/void', requireAuth, requireOwner(), async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg.organization_id;
    const { reason } = req.body || {};
    const updated = await voidLogEntry({
      organizationId: orgId,
      logId: req.params.logId,
      reason,
      actorUserId: req.auth.user.id,
    });
    return res.json({ logEntry: updated });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    return next(err);
  }
});

// --- Corrective Actions ---
router.get('/api/corrective-actions', requireAuth, requireLocationAccess('locationId'), async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg?.organization_id;
    if (!orgId) return res.json({ correctiveActions: [] });
    const locationId = req.query.locationId || req.auth.activeLocation?.id || null;
    const status = req.query.status || null;
    const correctiveActions = await listCorrectiveActions({ organizationId: orgId, locationId, status });
    return res.json({ correctiveActions });
  } catch (err) {
    return next(err);
  }
});

router.patch(
  '/api/corrective-actions/:caId/status',
  requireAuth,
  requireRole(['owner', 'gm', 'lead']),
  async (req, res, next) => {
    try {
      const orgId = req.auth.activeOrg.organization_id;
      const { status, correctedReading, correctedUnit, resolutionNotes } = req.body || {};
      const pool = getPool();
      const { rows: staffRows } = await pool.query(
        'SELECT id FROM staff WHERE organization_id = $1 AND user_id = $2 AND is_active = TRUE',
        [orgId, req.auth.user.id]
      );
      const staffId = req.auth?.pinStaffId || staffRows[0]?.id || null;
      const updated = await updateCorrectiveActionStatus({
        organizationId: orgId,
        correctiveActionId: req.params.caId,
        newStatus: status,
        correctedReading,
        correctedUnit,
        resolutionNotes,
        actorUserId: req.auth.user.id,
        actorStaffId: staffId,
      });
      return res.json({ correctiveAction: updated });
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      return next(err);
    }
  }
);

module.exports = router;
