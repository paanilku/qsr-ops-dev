'use strict';

const crypto = require('crypto');

/**
 * Lightweight stateful PostgreSQL Pool mock for testing Milestone 1
 * without requiring a live Postgres daemon in the sandbox.
 */
function createMockPool() {
  const state = {
    initialized: false,
    organizations: [],
    locations: [],
    users: [],
    memberships: [],
    staff: [],
    staffLocations: [],
    devices: [],
    rateLimits: new Map(),
    auditLog: [],
    roles: [
      { key: 'owner', display_name: 'Owner', description: 'Full org control', hierarchy_level: 100, permissions: ['org.manage', 'logs.void', 'logs.amend'] },
      { key: 'gm', display_name: 'General Manager', description: 'Location ops', hierarchy_level: 80, permissions: ['location.view', 'staff.manage'] },
      { key: 'lead', display_name: 'Shift Lead', description: 'Shift supervision', hierarchy_level: 60, permissions: ['location.view', 'logs.submit'] },
      { key: 'staff', display_name: 'Staff', description: 'Operational tasks', hierarchy_level: 40, permissions: ['location.view', 'logs.submit'] },
      { key: 'viewer', display_name: 'Viewer', description: 'Read-only', hierarchy_level: 20, permissions: ['location.view'] },
    ],
  };

  async function query(sql, params = []) {
    const s = sql.replace(/\s+/g, ' ').trim();

    if (s === 'SELECT 1') return { rows: [{ '?column?': 1 }] };
    if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') return { rows: [] };
    if (s.startsWith('SELECT pg_advisory_xact_lock')) return { rows: [{ pg_advisory_xact_lock: '' }] };

    if (s.includes("FROM system_settings WHERE key = 'installation_initialized'")) {
      return { rows: state.initialized ? [{ value: { initialized: true } }] : [] };
    }

    if (s.startsWith('SELECT COUNT(*)::int AS cnt FROM organizations')) {
      return { rows: [{ cnt: state.organizations.length }] };
    }

    if (s.startsWith('INSERT INTO organizations')) {
      const org = {
        id: crypto.randomUUID(),
        name: params[0],
        slug: params[1],
        timezone: params[2],
        is_active: true,
        created_at: new Date(),
      };
      state.organizations.push(org);
      return { rows: [org] };
    }

    if (s.startsWith('INSERT INTO users')) {
      const user = {
        id: crypto.randomUUID(),
        email: params[0],
        password_hash: params[1],
        first_name: params[2],
        last_name: params[3],
        initials: params[4],
        is_active: true,
        created_at: new Date(),
      };
      state.users.push(user);
      return { rows: [user] };
    }

    if (s.startsWith('INSERT INTO organization_memberships')) {
      const m = {
        id: crypto.randomUUID(),
        organization_id: params[0],
        user_id: params[1],
        role_key: params[2] || 'owner',
        is_active: true,
        created_at: new Date(),
      };
      state.memberships.push(m);
      return { rows: [m] };
    }

    if (s.startsWith('INSERT INTO staff_location_assignments')) {
      const a = {
        id: crypto.randomUUID(),
        organization_id: params[0],
        staff_id: params[1],
        location_id: params[2],
        role_key: params[3],
        is_active: true,
      };
      state.staffLocations.push(a);
      return { rows: [a] };
    }

    if (s.startsWith('INSERT INTO staff')) {
      const st = {
        id: crypto.randomUUID(),
        organization_id: params[0],
        user_id: params[1],
        first_name: params[2],
        last_name: params[3],
        initials: params[4],
        email: params[5],
        pin_hash: params[6],
        is_active: true,
        created_at: new Date(),
      };
      state.staff.push(st);
      return { rows: [st] };
    }

    if (s.startsWith("INSERT INTO system_settings (key, value")) {
      state.initialized = true;
      return { rows: [] };
    }

    if (s.startsWith('INSERT INTO entry_audit_log')) {
      const entry = {
        id: crypto.randomUUID(),
        organization_id: params[0],
        location_id: params[1],
        module_key: params[2],
        target_table: params[3],
        target_record_id: params[4],
        action_type: params[5],
        reason: params[10],
        server_timestamp: new Date(),
      };
      state.auditLog.push(entry);
      return { rows: [entry] };
    }

    if (s.includes('FROM users WHERE id = $1 AND is_active = TRUE')) {
      const u = state.users.find((x) => x.id === params[0] && x.is_active);
      return { rows: u ? [u] : [] };
    }

    if (s.includes('FROM users WHERE email = $1')) {
      const u = state.users.find((x) => x.email === params[0]);
      return { rows: u ? [u] : [] };
    }

    if (s.startsWith('UPDATE users SET last_login_at')) {
      return { rows: [] };
    }

    if (s.includes('FROM organization_memberships om JOIN organizations o')) {
      const rows = state.memberships
        .filter((m) => m.user_id === params[0] && m.is_active)
        .map((m) => {
          const o = state.organizations.find((org) => org.id === m.organization_id);
          return {
            organization_id: m.organization_id,
            role_key: m.role_key,
            organization_name: o?.name,
            slug: o?.slug,
            timezone: o?.timezone,
          };
        });
      return { rows };
    }

    if (s.includes('FROM organization_memberships WHERE user_id = $1')) {
      const rows = state.memberships.filter((m) => m.user_id === params[0] && m.is_active);
      return { rows };
    }

    if (s.includes('AS active_locations') && s.includes('AS active_staff')) {
      const orgId = params[0];
      return {
        rows: [
          {
            active_locations: state.locations.filter((l) => l.organization_id === orgId && l.is_active).length,
            active_staff: state.staff.filter((st) => st.organization_id === orgId && st.is_active).length,
            active_devices: state.devices.filter((d) => d.organization_id === orgId && d.status === 'active').length,
            open_corrective_actions: 0,
          },
        ],
      };
    }

    if (s.includes('FROM locations WHERE organization_id = $1 AND is_active = TRUE')) {
      const rows = state.locations
        .filter((l) => l.organization_id === params[0] && l.is_active)
        .map((l) => ({ ...l, role_key: 'owner' }));
      return { rows };
    }

    if (s.includes('FROM locations l JOIN staff_location_assignments')) {
      const st = state.staff.find((x) => x.user_id === params[0] && x.organization_id === params[1]);
      if (!st) return { rows: [] };
      const rows = state.staffLocations
        .filter((sla) => sla.staff_id === st.id && sla.is_active)
        .map((sla) => {
          const l = state.locations.find((loc) => loc.id === sla.location_id && loc.is_active);
          return l ? { ...l, role_key: sla.role_key } : null;
        })
        .filter(Boolean);
      return { rows };
    }

    if (s.startsWith('INSERT INTO locations')) {
      const dup = state.locations.find(
        (l) => l.organization_id === params[0] && l.store_number === params[2]
      );
      if (dup) {
        const err = new Error('duplicate key');
        err.code = '23505';
        throw err;
      }
      const loc = {
        id: crypto.randomUUID(),
        organization_id: params[0],
        store_name: params[1],
        store_number: params[2],
        brand_tag: params[3],
        timezone: params[4],
        address: params[5],
        is_active: true,
        created_at: new Date(),
      };
      state.locations.push(loc);
      return { rows: [loc] };
    }

    if (s.startsWith('INSERT INTO store_modules')) {
      return { rows: [] };
    }

    if (s.includes('SELECT id FROM locations WHERE id = $1 AND organization_id = $2')) {
      const l = state.locations.find((x) => x.id === params[0] && x.organization_id === params[1]);
      return { rows: l ? [{ id: l.id }] : [] };
    }

    if (s.includes('FROM roles r LEFT JOIN role_permissions')) {
      return { rows: state.roles };
    }

    if (s.includes('FROM devices WHERE id = $1 AND organization_id = $2 AND location_id = $3')) {
      const d = state.devices.find(
        (x) => x.id === params[0] && x.organization_id === params[1] && x.location_id === params[2]
      );
      return { rows: d ? [d] : [] };
    }

    if (s.includes('FROM auth_rate_limits WHERE rate_key = $1')) {
      const r = state.rateLimits.get(params[0]);
      return { rows: r ? [r] : [] };
    }

    if (s.startsWith('INSERT INTO auth_rate_limits')) {
      state.rateLimits.set(params[0], {
        rate_key: params[0],
        attempts: params[1],
        locked_until: params[2],
      });
      return { rows: [] };
    }

    if (s.startsWith('DELETE FROM auth_rate_limits WHERE rate_key = $1')) {
      state.rateLimits.delete(params[0]);
      return { rows: [] };
    }

    if (s.includes('FROM staff s JOIN staff_location_assignments sla')) {
      const st = state.staff.find((x) => x.id === params[0] && x.organization_id === params[1] && x.is_active);
      if (!st) return { rows: [] };
      const sla = state.staffLocations.find(
        (x) => x.staff_id === st.id && x.location_id === params[2] && x.is_active
      );
      if (!sla) return { rows: [] };
      return { rows: [{ ...st, role_key: sla.role_key }] };
    }

    return { rows: [] };
  }

  return {
    state,
    query,
    connect: async () => ({
      query,
      release: () => {},
    }),
    end: async () => {},
  };
}

module.exports = { createMockPool };
