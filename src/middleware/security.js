'use strict';

const crypto = require('crypto');
const helmet = require('helmet');
const { timingSafeEqualStr } = require('../services/cryptoService');

function securityHeaders() {
  return helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com'],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
    frameguard: { action: 'deny' },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  });
}

function ensureCsrfToken(req, res, next) {
  if (req.session && !req.session.csrfToken) {
    req.session.csrfToken = crypto.randomBytes(32).toString('hex');
  }
  res.locals.csrfToken = req.session ? req.session.csrfToken : '';
  next();
}

function csrfProtection(req, res, next) {
  const safeMethods = ['GET', 'HEAD', 'OPTIONS'];
  if (safeMethods.includes(req.method)) {
    return next();
  }

  if (req.path === '/health' || req.path === '/api/health') {
    return next();
  }

  const sessionToken = req.session && req.session.csrfToken;
  const providedToken =
    req.get('X-CSRF-Token') ||
    (req.body && typeof req.body._csrf === 'string' ? req.body._csrf : '');

  if (!sessionToken || !providedToken || !timingSafeEqualStr(sessionToken, providedToken)) {
    if (req.path.startsWith('/api/') || req.accepts('json') === 'json') {
      return res.status(403).json({ error: 'Invalid or missing CSRF token.' });
    }
    return res.status(403).send('Forbidden: Invalid or missing CSRF token.');
  }

  return next();
}

module.exports = {
  securityHeaders,
  ensureCsrfToken,
  csrfProtection,
};
