'use strict';

const express = require('express');
const QRCode = require('qrcode');
const config = require('../config/env');
const { requireAuth, requireOwner, requireRole, authPinByDevice } = require('../middleware/auth');
const { listAssignedTemplatesForLocation } = require('../services/templateService');
const {
  registerDevice,
  confirmPairing,
  authenticateDevice,
  listDevices,
  getDeviceActivity,
  reassignDevice,
  revokeDevice,
  revokePairingInvitation,
  listSharedDeviceStaff,
} = require('../services/deviceService');

const router = express.Router();

// Middleware for Shared/Paired Device Credential Authentication
async function requirePairedDevice(req, res, next) {
  try {
    const deviceId = req.get('X-Device-Id');
    const deviceCredential = req.get('X-Device-Credential');
    if (!deviceId || !deviceCredential) {
      return res.status(401).json({ error: 'Device credentials required.', code: 'DEVICE_AUTH_REQUIRED' });
    }
    const authResult = await authenticateDevice(deviceId, deviceCredential);
    if (!authResult) {
      return res.status(401).json({ error: 'Invalid device credentials.', code: 'DEVICE_INVALID' });
    }
    if (authResult.revoked) {
      return res.status(403).json({ error: 'This device has been revoked.', code: 'DEVICE_REVOKED' });
    }
    req.pairedDevice = authResult.device;
    return next();
  } catch (err) {
    return next(err);
  }
}

// --- Management Routes (Settings > Devices) ---
router.get('/api/devices', requireAuth, requireRole(['owner', 'gm']), async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg.organization_id;
    const locationId = req.query.locationId || null;
    const devices = await listDevices(orgId, locationId);
    return res.json({ devices });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/devices', requireAuth, requireRole(['owner', 'gm']), async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg.organization_id;
    const { locationId, deviceName, deviceMode, expiresMinutes } = req.body || {};
    const targetLocId = locationId || req.auth.activeLocation?.id;
    if (!targetLocId) {
      return res.status(400).json({ error: 'locationId is required.' });
    }
    const result = await registerDevice({
      organizationId: orgId,
      locationId: targetLocId,
      deviceName,
      deviceMode,
      expiresMinutes,
      actorUserId: req.auth.user.id,
    });

    const baseUrl = config.publicBaseUrl || (!config.isProduction ? `${req.protocol}://${req.get('host')}` : '');
    if (!baseUrl) {
      return res.status(500).json({ error: 'PUBLIC_BASE_URL must be configured in production for QR pairing.' });
    }
    const pairingUrl = `${baseUrl}${result.invitation.pairingPath}`;
    const qrDataUrl = await QRCode.toDataURL(pairingUrl, {
      width: 240,
      margin: 2,
      errorCorrectionLevel: 'M',
    });

    result.invitation.pairingUrl = pairingUrl;
    result.invitation.qrDataUrl = qrDataUrl;

    return res.status(201).json(result);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    return next(err);
  }
});

router.get('/api/devices/:deviceId/activity', requireAuth, requireRole(['owner', 'gm']), async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg.organization_id;
    const activity = await getDeviceActivity(orgId, req.params.deviceId);
    return res.json({ activity });
  } catch (err) {
    return next(err);
  }
});

router.patch('/api/devices/:deviceId/reassign', requireAuth, requireOwner(), async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg.organization_id;
    const { locationId } = req.body || {};
    const device = await reassignDevice({
      organizationId: orgId,
      deviceId: req.params.deviceId,
      newLocationId: locationId,
      actorUserId: req.auth.user.id,
    });
    return res.json({ device });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    return next(err);
  }
});

router.post('/api/devices/:deviceId/revoke', requireAuth, requireOwner(), async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg.organization_id;
    const { reason } = req.body || {};
    const device = await revokeDevice({
      organizationId: orgId,
      deviceId: req.params.deviceId,
      reason,
      actorUserId: req.auth.user.id,
    });
    return res.json({ device });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    return next(err);
  }
});

router.post('/api/devices/invitations/:tokenId/revoke', requireAuth, requireOwner(), async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg.organization_id;
    const revoked = await revokePairingInvitation({
      organizationId: orgId,
      tokenId: req.params.tokenId,
      actorUserId: req.auth.user.id,
    });
    return res.json({ revoked });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    return next(err);
  }
});

// --- Pairing Confirmation (QR Token or Manual Code) ---
router.post('/api/devices/pair', async (req, res, next) => {
  try {
    const { token, manualCode, deviceIdentifier } = req.body || {};
    const result = await confirmPairing({
      token,
      manualCode,
      deviceIdentifier,
      rateLimitKey: req.ip || 'unknown',
    });
    return res.status(200).json(result);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    return next(err);
  }
});

// --- Shared Device Mode Bootstrap & Staff PIN Identification ---
router.get('/api/devices/shared/bootstrap', requirePairedDevice, async (req, res, next) => {
  try {
    const d = req.pairedDevice;
    const [staff, templates] = await Promise.all([
      listSharedDeviceStaff(d.organization_id, d.location_id),
      listAssignedTemplatesForLocation(d.organization_id, d.location_id),
    ]);
    return res.json({
      device: {
        id: d.id,
        deviceName: d.device_name,
        deviceMode: d.device_mode,
        organizationId: d.organization_id,
        organizationName: d.organization_name,
        locationId: d.location_id,
        storeName: d.store_name,
        storeNumber: d.store_number,
      },
      staff,
      templates,
    });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/devices/shared/pin-auth', requirePairedDevice, async (req, res, next) => {
  try {
    const d = req.pairedDevice;
    const { pin } = req.body || {};
    const result = await authPinByDevice({
      organizationId: d.organization_id,
      locationId: d.location_id,
      pin,
      deviceId: d.id,
    });

    if (!result.ok) {
      return res.status(result.status).json({ error: result.error, lockedUntil: result.lockedUntil });
    }

    req.session.authMethod = 'pin';
    req.session.staffId = result.staff.id;
    req.session.deviceId = d.id;
    req.session.activeOrgId = d.organization_id;
    req.session.activeLocationId = d.location_id;
    req.session.pinExpiresAt = Date.now() + 30 * 60 * 1000;

    return res.json({
      staff: result.staff,
      expiresAt: new Date(req.session.pinExpiresAt).toISOString(),
    });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/devices/shared/switch-staff', (req, res) => {
  if (req.session) {
    delete req.session.staffId;
    delete req.session.pinExpiresAt;
  }
  return res.json({ message: 'Staff session cleared.' });
});

module.exports = {
  router,
  requirePairedDevice,
};
