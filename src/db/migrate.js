'use strict';

const fs = require('fs');
const path = require('path');
const { getPool, closePool } = require('./pool');

const MIGRATIONS_DIR = path.join(__dirname, '..', 'migrations');

async function ensureMigrationsTable(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version VARCHAR(255) PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

async function runMigrations(customPool) {
  const pool = customPool || getPool();
  const client = await pool.connect();
  const applied = [];

  try {
    await ensureMigrationsTable(client);

    const files = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.sql'))
      .sort();

    const { rows: existingRows } = await client.query('SELECT version FROM schema_migrations');
    const existingSet = new Set(existingRows.map((r) => r.version));

    for (const file of files) {
      if (existingSet.has(file)) {
        continue;
      }

      const fullPath = path.join(MIGRATIONS_DIR, file);
      const sql = fs.readFileSync(fullPath, 'utf8');

      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
        await client.query('COMMIT');
        applied.push(file);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${err.message}`);
      }
    }

    return applied;
  } finally {
    client.release();
  }
}

if (require.main === module) {
  runMigrations()
    .then((applied) => {
      console.log(JSON.stringify({
        level: 'info',
        event: 'migrations_complete',
        applied,
        timestamp: new Date().toISOString(),
      }));
      return closePool();
    })
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(JSON.stringify({
        level: 'error',
        event: 'migrations_failed',
        message: err.message,
        timestamp: new Date().toISOString(),
      }));
      process.exit(1);
    });
}

module.exports = { runMigrations };
