'use strict';

const config = require('./config/env');
const { createApp } = require('./app');
const { closePool } = require('./db/pool');
const { runMigrations } = require('./db/migrate');

async function start() {
  try {
    const applied = await runMigrations();
    console.log(JSON.stringify({
      level: 'info',
      event: 'startup_migrations',
      applied,
      timestamp: new Date().toISOString(),
    }));
  } catch (err) {
    console.error(JSON.stringify({
      level: 'error',
      event: 'startup_migration_failed',
      message: err.message,
      timestamp: new Date().toISOString(),
    }));
    process.exit(1);
  }

  const app = createApp();
  const server = app.listen(config.port, '0.0.0.0', () => {
    console.log(JSON.stringify({
      level: 'info',
      event: 'server_started',
      port: config.port,
      env: config.nodeEnv,
      timestamp: new Date().toISOString(),
    }));
  });

  const shutdown = async (signal) => {
    console.log(JSON.stringify({
      level: 'info',
      event: 'shutdown_initiated',
      signal,
      timestamp: new Date().toISOString(),
    }));
    server.close(async () => {
      await closePool();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

start();
