'use strict';

const session = require('express-session');
const { getPool } = require('../db/pool');

class PgSessionStore extends session.Store {
  constructor(options = {}) {
    super(options);
    this.ttlSeconds = options.ttlSeconds || 60 * 60 * 8; // 8 hours
  }

  async get(sid, cb) {
    try {
      const pool = getPool();
      const { rows } = await pool.query(
        'SELECT sess FROM user_sessions WHERE sid = $1 AND expire > NOW()',
        [sid]
      );
      if (rows.length === 0) return cb(null, null);
      return cb(null, rows[0].sess);
    } catch (err) {
      return cb(err);
    }
  }

  async set(sid, sess, cb) {
    try {
      const pool = getPool();
      const maxAgeMs = sess?.cookie?.maxAge || this.ttlSeconds * 1000;
      const expire = new Date(Date.now() + maxAgeMs);
      await pool.query(
        `INSERT INTO user_sessions (sid, sess, expire)
         VALUES ($1, $2, $3)
         ON CONFLICT (sid) DO UPDATE SET sess = EXCLUDED.sess, expire = EXCLUDED.expire`,
        [sid, JSON.stringify(sess), expire]
      );
      return cb(null);
    } catch (err) {
      return cb(err);
    }
  }

  async destroy(sid, cb) {
    try {
      const pool = getPool();
      await pool.query('DELETE FROM user_sessions WHERE sid = $1', [sid]);
      return cb(null);
    } catch (err) {
      return cb(err);
    }
  }

  async touch(sid, sess, cb) {
    try {
      const pool = getPool();
      const maxAgeMs = sess?.cookie?.maxAge || this.ttlSeconds * 1000;
      const expire = new Date(Date.now() + maxAgeMs);
      await pool.query(
        'UPDATE user_sessions SET expire = $2 WHERE sid = $1',
        [sid, expire]
      );
      return cb(null);
    } catch (err) {
      return cb(err);
    }
  }
}

module.exports = { PgSessionStore };
