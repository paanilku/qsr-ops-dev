'use strict';

const { Pool } = require('pg');
const config = require('../config/env');

let pool = null;

function getPool() {
  if (!pool) {
    if (!config.databaseUrl) {
      throw new Error('DATABASE_URL is not configured.');
    }
    pool = new Pool({
      connectionString: config.databaseUrl,
      max: 20,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
    });

    pool.on('error', (err) => {
      console.error(JSON.stringify({
        level: 'error',
        event: 'pg_pool_error',
        message: err.message,
        timestamp: new Date().toISOString(),
      }));
    });
  }
  return pool;
}

/**
 * Allows injecting a mock or test pool during unit/integration tests.
 */
function setPool(customPool) {
  pool = customPool;
}

async function closePool() {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

async function withTransaction(fn) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  getPool,
  setPool,
  closePool,
  withTransaction,
};
