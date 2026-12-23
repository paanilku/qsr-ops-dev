'use strict';

const express = require('express');
const { requireAuth, requireRole, requireLocationAccess } = require('../middleware/auth');
const { requirePairedDevice } = require('./deviceRoutes');
const { processSyncBatch, recoverSyncOperation } = require('../services/syncService');

const router = express.Router();

router.post('/api/sync/operations', requirePairedDevice, async (req, res, next) => {
  try {
    const operations = Array.isArray(req.body?.operations)
      ? req.body.operations
      : req.body?.operation
      ? [req.body.operation]
      : [];

    const outcome = await processSyncBatch({
      device: req.pairedDevice,
      operations,
    });

    return res.json(outcome);
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ error: err.message, code: err.code || null });
    }
    return next(err);
  }
});

router.post(
  '/api/sync/operations/:operationId/recover',
  requireAuth,
  requireRole(['owner', 'gm']),
  async (req, res, next) => {
    try {
      if (req.auth.authMethod === 'pin') {
        return res.status(403).json({ error: 'Four-digit PINs cannot authorize record recovery.' });
      }
      const orgId = req.auth.activeOrg.organization_id;
      const { staffId, reason, operation } = req.body || {};

      if (operation?.locationId && !req.auth.locations.some((l) => l.id === operation.locationId)) {
        return res.status(403).json({ error: 'Location access denied.' });
      }

      const result = await recoverSyncOperation({
        organizationId: orgId,
        operationId: req.params.operationId,
        staffId,
        reason,
        operation,
        actorUserId: req.auth.user.id,
      });

      return res.json(result);
    } catch (err) {
      if (err.status) {
        return res.status(err.status).json({ error: err.message });
      }
      return next(err);
    }
  }
);

module.exports = router;
