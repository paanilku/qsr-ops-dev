'use strict';

const express = require('express');
const config = require('../config/env');
const { getPool } = require('../db/pool');
const { verifyPassword } = require('../services/cryptoService');
const { recordAuditEvent } = require('../services/auditService');
const { isInitialized } = require('../services/setupService');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

router.get('/login', async (req, res, next) => {
  try {
    const initialized = await isInitialized();
    if (!initialized) {
      return res.redirect('/setup');
    }
    if (req.auth && req.auth.user) {
      return res.redirect('/dashboard');
    }
    return res.render('pages/login', {
      title: 'Sign In — QSR Operations',
      csrfToken: res.locals.csrfToken,
    });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/auth/login', async (req, res, next) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    const pool = getPool();
    const rateKey = `login:${normalizedEmail}`;

    const { rows: rateRows } = await pool.query(
      'SELECT attempts, locked_until FROM auth_rate_limits WHERE rate_key = $1',
      [rateKey]
    );
    const rate = rateRows[0];
    if (rate && rate.locked_until && new Date(rate.locked_until) > new Date()) {
      return res.status(429).json({
        error: 'Account temporarily locked due to too many failed login attempts.',
        lockedUntil: rate.locked_until,
      });
    }

    const { rows: userRows } = await pool.query(
      `SELECT id, email, password_hash, first_name, last_name, initials, is_active
       FROM users
       WHERE email = $1`,
      [normalizedEmail]
    );

    const user = userRows[0];
    const valid = user && user.is_active && (await verifyPassword(password, user.password_hash));

    if (!valid) {
      const prevAttempts = rate && (!rate.locked_until || new Date(rate.locked_until) <= new Date())
        ? rate.attempts
        : 0;
      const nextAttempts = prevAttempts + 1;
      const lockedUntil =
        nextAttempts >= config.loginMaxAttempts
          ? new Date(Date.now() + config.loginLockoutMinutes * 60 * 1000)
          : null;

      await pool.query(
        `INSERT INTO auth_rate_limits (rate_key, attempts, locked_until, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (rate_key) DO UPDATE
         SET attempts = EXCLUDED.attempts, locked_until = EXCLUDED.locked_until, updated_at = NOW()`,
        [rateKey, nextAttempts, lockedUntil]
      );

      return res.status(lockedUntil ? 429 : 401).json({
        error: lockedUntil
          ? 'Too many failed login attempts. Try again later.'
          : 'Invalid email or password.',
      });
    }

    await pool.query('DELETE FROM auth_rate_limits WHERE rate_key = $1', [rateKey]);
    await pool.query('UPDATE users SET last_login_at = NOW() WHERE id = $1', [user.id]);

    const { rows: memberships } = await pool.query(
      `SELECT organization_id, role_key
       FROM organization_memberships
       WHERE user_id = $1 AND is_active = TRUE
       ORDER BY created_at ASC`,
      [user.id]
    );

    const primaryOrg = memberships[0] || null;

    if (primaryOrg) {
      await recordAuditEvent(pool, {
        organizationId: primaryOrg.organization_id,
        targetTable: 'users',
        targetRecordId: user.id,
        actionType: 'USER_LOGIN',
        actorUserId: user.id,
      });
    }

    req.session.regenerate((regenErr) => {
      if (regenErr) return next(regenErr);
      req.session.userId = user.id;
      req.session.activeOrgId = primaryOrg ? primaryOrg.organization_id : null;
      req.session.authMethod = 'password';
      req.session.csrfToken = res.locals.csrfToken;

      const redirect =
        primaryOrg && primaryOrg.role_key === 'owner'
          ? '/dashboard'
          : primaryOrg && primaryOrg.role_key === 'gm'
          ? '/manager'
          : '/kitchen';

      return req.session.save((saveErr) => {
        if (saveErr) return next(saveErr);
        return res.json({
          message: 'Signed in successfully.',
          redirect,
          user: {
            id: user.id,
            email: user.email,
            firstName: user.first_name,
            lastName: user.last_name,
            initials: user.initials,
          },
        });
      });
    });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/auth/logout', (req, res) => {
  req.session.destroy(() => {
    res.clearCookie('qsr_ops.sid');
    res.json({ message: 'Signed out.', redirect: '/login' });
  });
});

router.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({
    user: req.auth.user,
    activeOrg: req.auth.activeOrg,
    activeLocation: req.auth.activeLocation,
    locations: req.auth.locations,
    memberships: req.auth.memberships,
  });
});

router.post('/api/auth/switch-org', requireAuth, (req, res) => {
  const { organizationId } = req.body || {};
  const found = req.auth.memberships.find((m) => m.organization_id === organizationId);
  if (!found) {
    return res.status(403).json({ error: 'Organization access denied.' });
  }
  req.session.activeOrgId = found.organization_id;
  req.session.activeLocationId = null;
  return res.json({ message: 'Active organization switched.', activeOrg: found });
});

router.post('/api/auth/switch-location', requireAuth, (req, res) => {
  const { locationId } = req.body || {};
  const found = req.auth.locations.find((l) => l.id === locationId);
  if (!found) {
    return res.status(403).json({ error: 'Location access denied.' });
  }
  req.session.activeLocationId = found.id;
  return res.json({ message: 'Active location switched.', activeLocation: found });
});

module.exports = router;
