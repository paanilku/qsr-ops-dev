'use strict';

const path = require('path');
const express = require('express');
const session = require('express-session');
const cookieParser = require('cookie-parser');

const config = require('./config/env');
const { getPool } = require('./db/pool');
const { PgSessionStore } = require('./db/sessionStore');
const { securityHeaders, ensureCsrfToken, csrfProtection } = require('./middleware/security');
const { loadAuthContext } = require('./middleware/auth');
const { renderBaseLayout, escapeHtml } = require('./utils/viewEngine');

const setupRoutes = require('./routes/setupRoutes');
const authRoutes = require('./routes/authRoutes');
const orgRoutes = require('./routes/orgRoutes');
const moduleRoutes = require('./routes/moduleRoutes');
const contentRoutes = require('./routes/contentRoutes');
const haccpRoutes = require('./routes/haccpRoutes');
const { router: deviceRoutes } = require('./routes/deviceRoutes');
const syncRoutes = require('./routes/syncRoutes');
const reportRoutes = require('./routes/reportRoutes');
const viewRoutes = require('./routes/viewRoutes');

function createApp({ sessionStore } = {}) {
  const app = express();

  if (config.trustProxy) {
    app.set('trust proxy', 1);
  }

  // Minimal template engine for error/login/setup HTML pages
  app.engine('html', (filePath, options, callback) => {
    const fs = require('fs');
    fs.readFile(filePath, 'utf8', (err, content) => {
      if (err) return callback(err);
      let rendered = content;
      for (const [k, v] of Object.entries(options)) {
        if (typeof v === 'string' || typeof v === 'number') {
          rendered = rendered.replaceAll(`{{${k}}}`, escapeHtml(v));
        }
      }
      return callback(null, rendered);
    });
  });
  app.set('views', path.join(__dirname, '..', 'views'));
  app.set('view engine', 'html');

  app.use(securityHeaders());
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: false, limit: '1mb' }));
  app.use(cookieParser());

  app.use(express.static(path.join(__dirname, '..', 'public')));

  // Health Check (before session/CSRF)
  const healthHandler = async (req, res) => {
    try {
      const pool = getPool();
      await pool.query('SELECT 1');
      return res.json({ status: 'ok', database: 'connected', timestamp: new Date().toISOString() });
    } catch (err) {
      return res.status(503).json({ status: 'degraded', database: 'disconnected' });
    }
  };
  app.get('/health', healthHandler);
  app.get('/api/health', healthHandler);

  const store =
    sessionStore ||
    (config.isTest ? new session.MemoryStore() : new PgSessionStore());

  app.use(
    session({
      name: 'qsr_ops.sid',
      secret: config.sessionSecret,
      store,
      proxy: config.trustProxy,
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: config.cookieSecure,
        maxAge: 8 * 60 * 60 * 1000, // 8 hours
      },
    })
  );

  app.use(ensureCsrfToken);
  app.use(csrfProtection);
  app.use(loadAuthContext);

  app.use(setupRoutes);
  app.use(authRoutes);
  app.use(orgRoutes);
  app.use(moduleRoutes);
  app.use(contentRoutes);
  app.use(haccpRoutes);
  app.use(deviceRoutes);
  app.use(syncRoutes);
  app.use(reportRoutes);
  app.use(viewRoutes);

  // 404 Handler
  app.use((req, res) => {
    if (req.path.startsWith('/api/')) {
      return res.status(404).json({ error: 'Not found.' });
    }
    return res.status(404).send(
      renderBaseLayout({
        title: 'Not Found — QSR Operations',
        csrfToken: res.locals.csrfToken,
        bodyHtml: `<div class="auth-shell"><div class="auth-card"><h1>404 — Page Not Found</h1><p style="color:var(--text-secondary);">The requested page does not exist.</p><a href="/" class="btn btn-primary">Return Home</a></div></div>`,
      })
    );
  });

  // Global Error Handler
  app.use((err, req, res, _next) => {
    console.error(JSON.stringify({
      level: 'error',
      event: 'unhandled_error',
      path: req.path,
      message: err.message,
      timestamp: new Date().toISOString(),
    }));
    if (req.path.startsWith('/api/')) {
      return res.status(err.status || 500).json({
        error: config.isProduction ? 'Internal server error.' : err.message,
      });
    }
    return res.status(err.status || 500).send(
      renderBaseLayout({
        title: 'Error — QSR Operations',
        csrfToken: res.locals.csrfToken || '',
        bodyHtml: `<div class="auth-shell"><div class="auth-card"><h1>Error</h1><p style="color:var(--error-text);">${escapeHtml(
          config.isProduction ? 'An unexpected error occurred.' : err.message
        )}</p><a href="/" class="btn btn-primary">Return Home</a></div></div>`,
      })
    );
  });

  return app;
}

module.exports = { createApp };
