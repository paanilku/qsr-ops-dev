'use strict';

const express = require('express');
const { isInitialized, initializeInstallation, SetupError } = require('../services/setupService');

const router = express.Router();

router.get('/setup', async (req, res, next) => {
  try {
    const initialized = await isInitialized();
    if (initialized) {
      return res.status(403).render('pages/error', {
        title: 'Setup Locked',
        statusCode: 403,
        message: 'This installation has already been initialized. Public setup is permanently closed.',
      });
    }
    return res.render('pages/setup', {
      title: 'First-Time Setup — QSR Operations',
      csrfToken: res.locals.csrfToken,
    });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/setup', async (req, res, next) => {
  try {
    const initialized = await isInitialized();
    if (initialized) {
      return res.status(403).json({
        error: 'Installation is already initialized. Repeat setup is forbidden.',
      });
    }

    const result = await initializeInstallation(req.body);

    req.session.regenerate((regenErr) => {
      if (regenErr) return next(regenErr);
      req.session.userId = result.user.id;
      req.session.activeOrgId = result.organization.id;
      req.session.authMethod = 'password';
      req.session.csrfToken = res.locals.csrfToken;
      return req.session.save((saveErr) => {
        if (saveErr) return next(saveErr);
        return res.status(201).json({
          message: 'Installation initialized successfully.',
          organization: result.organization,
          user: result.user,
          redirect: '/dashboard',
        });
      });
    });
  } catch (err) {
    if (err instanceof SetupError) {
      return res.status(err.status).json({ error: err.message });
    }
    return next(err);
  }
});

module.exports = router;
