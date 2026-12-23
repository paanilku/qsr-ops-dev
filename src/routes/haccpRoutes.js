'use strict';

const express = require('express');
const { getPool } = require('../db/pool');
const { requireAuth, requireOwner, requireRole, requireLocationAccess } = require('../middleware/auth');
const { requireModuleEnabled } = require('../services/moduleService');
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

async function resolveStaffId(req, requestedStaffId) {
  const orgId = req.auth.activeOrg.organization_id;
  const pool = getPool();
  const role = req.auth.activeOrg.role_key;

  if (requestedStaffId && (role === 'owner' || role === 'gm')) {
    return requestedStaffId;
  }

  const { rows } = await pool.query(
    'SELECT id FROM staff WHERE organization_id = $1 AND user_id = $2 AND is_active = TRUE',
    [orgId, req.auth.user.id]
  );
  if (rows.length === 0) {
    throw Object.assign(new Error('No active staff profile linked to current user.'), { status: 403 });
  }
  return rows[0].id;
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
      const { templateId, reading, unit, notes, equipmentId, correctiveAction, clientCapturedAt, staffId } =
        req.body || {};

      if (!locationId || !templateId) {
        return res.status(400).json({ error: 'locationId and templateId are required.' });
      }

      const resolvedStaffId = await resolveStaffId(req, staffId);
      const result = await submitHaccpLog({
        organizationId: orgId,
        locationId,
        templateId,
        staffId: resolvedStaffId,
        actorUserId: req.auth.user.id,
        deviceId: req.auth.deviceId || null,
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
      const staffId = await resolveStaffId(req, null).catch(() => null);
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
