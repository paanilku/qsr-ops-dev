'use strict';

const express = require('express');
const { requireAuth, requireOwner, requireLocationAccess } = require('../middleware/auth');
const { listModulesForLocation, setLocationModule } = require('../services/moduleService');

const router = express.Router();

router.get('/api/modules', requireAuth, requireLocationAccess('locationId'), async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg?.organization_id;
    const locationId = req.query.locationId || req.auth.activeLocation?.id;
    if (!orgId || !locationId) {
      return res.json({ modules: [] });
    }
    const modules = await listModulesForLocation(orgId, locationId);
    return res.json({ modules, locationId });
  } catch (err) {
    return next(err);
  }
});

router.put(
  '/api/locations/:locationId/modules/:moduleKey',
  requireAuth,
  requireOwner(),
  requireLocationAccess('locationId'),
  async (req, res, next) => {
    try {
      const orgId = req.auth.activeOrg.organization_id;
      const { locationId, moduleKey } = req.params;
      const { isEnabled } = req.body || {};

      if (typeof isEnabled !== 'boolean') {
        return res.status(400).json({ error: 'isEnabled (boolean) is required.' });
      }

      const updated = await setLocationModule({
        organizationId: orgId,
        locationId,
        moduleKey,
        isEnabled,
        actorUserId: req.auth.user.id,
      });

      return res.json({ storeModule: updated });
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      return next(err);
    }
  }
);

module.exports = router;
