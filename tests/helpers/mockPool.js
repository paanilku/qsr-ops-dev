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
    contentGroups: [],
    templates: [],
    templateVersions: [],
    templateAssignments: [],
    storeModules: [],
    logEntries: [],
    logRevisions: [],
    correctiveActions: [],
    caHistory: [],
    modules: [
      { module_key: 'haccp_logs', display_name: 'HACCP Temperature Logs', description: 'Temps', default_enabled: true, is_implemented: true, dependencies: [], offline_compatible: true },
      { module_key: 'inspector_pdf', display_name: 'Inspector PDF & CSV', description: 'Reports', default_enabled: true, is_implemented: false, dependencies: [], offline_compatible: false },
    ],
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
      if (params.length >= 4) {
        const idx = state.storeModules.findIndex((m) => m.location_id === params[1] && m.module_key === params[2]);
        const row = { id: crypto.randomUUID(), organization_id: params[0], location_id: params[1], module_key: params[2], is_enabled: params[3], updated_at: new Date() };
        if (idx >= 0) state.storeModules[idx] = { ...state.storeModules[idx], is_enabled: params[3] };
        else state.storeModules.push(row);
        return { rows: [idx >= 0 ? state.storeModules[idx] : row] };
      }
      // Backfill from SELECT
      for (const m of state.modules) {
        if (!state.storeModules.some((sm) => sm.location_id === params[1] && sm.module_key === m.module_key)) {
          state.storeModules.push({ id: crypto.randomUUID(), organization_id: params[0], location_id: params[1], module_key: m.module_key, is_enabled: m.default_enabled, updated_at: new Date() });
        }
      }
      return { rows: [] };
    }

    if (s.includes('SELECT sm.is_enabled FROM store_modules sm')) {
      const loc = state.locations.find((l) => l.id === params[1] && l.organization_id === params[0] && l.is_active);
      if (!loc) return { rows: [] };
      const sm = state.storeModules.find((m) => m.organization_id === params[0] && m.location_id === params[1] && m.module_key === params[2]);
      return { rows: sm ? [{ is_enabled: sm.is_enabled }] : [] };
    }

    if (s.includes('FROM modules m LEFT JOIN store_modules sm')) {
      const rows = state.modules.map((m) => {
        const sm = state.storeModules.find((x) => x.organization_id === params[0] && x.location_id === params[1] && x.module_key === m.module_key);
        return { ...m, is_enabled: sm ? sm.is_enabled : m.default_enabled, updated_at: sm?.updated_at || null };
      });
      return { rows };
    }

    if (s.includes('FROM modules WHERE module_key = $1')) {
      const m = state.modules.find((x) => x.module_key === params[0]);
      return { rows: m ? [m] : [] };
    }

    if (s.includes('SELECT is_enabled FROM store_modules WHERE location_id = $1 AND module_key = $2')) {
      const sm = state.storeModules.find((x) => x.location_id === params[0] && x.module_key === params[1]);
      return { rows: sm ? [sm] : [] };
    }

    if (s.includes('SELECT id FROM locations WHERE id = $1 AND organization_id = $2 AND is_active = TRUE')) {
      const l = state.locations.find((x) => x.id === params[0] && x.organization_id === params[1] && x.is_active);
      return { rows: l ? [{ id: l.id }] : [] };
    }

    if (s.startsWith('INSERT INTO content_groups')) {
      const cg = { id: crypto.randomUUID(), organization_id: params[0], name: params[1], description: params[2], status: 'active', created_at: new Date(), updated_at: new Date() };
      state.contentGroups.push(cg);
      return { rows: [cg] };
    }

    if (s.includes('FROM content_groups cg WHERE cg.organization_id = $1')) {
      return { rows: state.contentGroups.filter((g) => g.organization_id === params[0]).map((g) => ({ ...g, template_count: state.templates.filter((t) => t.content_group_id === g.id).length })) };
    }

    if (s.includes('SELECT id FROM content_groups WHERE id = $1 AND organization_id = $2')) {
      const g = state.contentGroups.find((x) => x.id === params[0] && x.organization_id === params[1]);
      return { rows: g ? [{ id: g.id }] : [] };
    }

    if (s.startsWith('INSERT INTO content_templates')) {
      const t = { id: crypto.randomUUID(), organization_id: params[0], content_group_id: params[1], module_key: params[2], name: params[3], category: params[4], description: params[5], status: 'draft', current_version_id: null, created_at: new Date(), updated_at: new Date() };
      state.templates.push(t);
      return { rows: [t] };
    }

    if (s.startsWith('INSERT INTO template_versions')) {
      const v = { id: crypto.randomUUID(), organization_id: params[0], template_id: params[1], version_number: params.length === 4 ? 1 : params[2], schema_definition: JSON.parse(params.length === 4 ? params[2] : params[3]), published_at: null, created_at: new Date() };
      state.templateVersions.push(v);
      return { rows: [v] };
    }

    if (s.includes('SELECT * FROM content_templates WHERE id = $1 AND organization_id = $2')) {
      const t = state.templates.find((x) => x.id === params[0] && x.organization_id === params[1]);
      return { rows: t ? [t] : [] };
    }

    if (s.includes('FROM template_versions WHERE template_id = $1 ORDER BY version_number DESC LIMIT 1')) {
      const vs = state.templateVersions.filter((v) => v.template_id === params[0]).sort((a, b) => b.version_number - a.version_number);
      return { rows: vs.length ? [vs[0]] : [] };
    }

    if (s.startsWith('UPDATE template_versions SET published_at = NOW()')) {
      const v = state.templateVersions.find((x) => x.id === params[0]);
      if (v) v.published_at = new Date();
      return { rows: [] };
    }

    if (s.startsWith("UPDATE content_templates SET status = 'published'")) {
      const t = state.templates.find((x) => x.id === params[1]);
      if (t) { t.status = 'published'; t.current_version_id = params[0]; }
      return { rows: t ? [t] : [] };
    }

    if (s.startsWith('SELECT COALESCE(MAX(version_number), 0)::int AS max_ver FROM template_versions')) {
      const vs = state.templateVersions.filter((v) => v.template_id === params[0]);
      const max_ver = vs.reduce((m, v) => Math.max(m, v.version_number), 0);
      return { rows: [{ max_ver }] };
    }

    if (s.startsWith("UPDATE content_templates SET status = 'draft'")) {
      const t = state.templates.find((x) => x.id === params[0]);
      if (t) t.status = 'draft';
      return { rows: [] };
    }

    if (s.startsWith('UPDATE template_assignments SET is_active = FALSE')) {
      state.templateAssignments.filter((a) => a.template_id === params[0]).forEach((a) => { a.is_active = false; });
      return { rows: [] };
    }

    if (s.startsWith('INSERT INTO template_assignments')) {
      const existing = state.templateAssignments.find((a) => a.template_id === params[1] && a.location_id === params[2]);
      if (existing) existing.is_active = true;
      else state.templateAssignments.push({ id: crypto.randomUUID(), organization_id: params[0], template_id: params[1], location_id: params[2], is_active: true });
      return { rows: [] };
    }

    if (s.includes('FROM content_templates ct JOIN template_versions tv')) {
      const t = state.templates.find((x) => x.id === params[0] && x.organization_id === params[2] && x.status === 'published');
      if (!t) return { rows: [] };
      const assigned = state.templateAssignments.some((a) => a.template_id === t.id && a.location_id === params[1] && a.is_active);
      if (!assigned) return { rows: [] };
      const tv = state.templateVersions.find((v) => v.id === t.current_version_id);
      return { rows: tv ? [{ ...t, version_id: tv.id, version_number: tv.version_number, schema_definition: tv.schema_definition }] : [] };
    }

    if (s.includes('SELECT id FROM staff WHERE id = $1 AND organization_id = $2 AND is_active = TRUE')) {
      const st = state.staff.find((x) => x.id === params[0] && x.organization_id === params[1] && x.is_active);
      return { rows: st ? [{ id: st.id }] : [] };
    }

    if (s.includes('SELECT id FROM staff WHERE organization_id = $1 AND user_id = $2 AND is_active = TRUE')) {
      const st = state.staff.find((x) => x.organization_id === params[0] && x.user_id === params[1] && x.is_active);
      return { rows: st ? [{ id: st.id }] : [] };
    }

    if (s.startsWith('INSERT INTO log_entries')) {
      const le = {
        id: crypto.randomUUID(),
        organization_id: params[0],
        location_id: params[1],
        module_key: 'haccp_logs',
        template_id: params[2],
        template_version_id: params[3],
        staff_id: params[4],
        device_id: params[5],
        equipment_id: params[6],
        task_type: params[7],
        measurement_type: params[8],
        reading_value: params[9],
        measurement_unit: params[10],
        canonical_reading: params[11],
        canonical_unit: params[12],
        configured_threshold: JSON.parse(params[13]),
        payload: JSON.parse(params[14]),
        is_exception: params[15],
        result_status: params[16],
        corrective_action_status: params[17],
        status: 'finalized',
        device_captured_at: params[18],
        server_received_at: new Date(),
      };
      state.logEntries.push(le);
      return { rows: [le] };
    }

    if (s.startsWith('INSERT INTO corrective_actions')) {
      const ca = {
        id: crypto.randomUUID(),
        organization_id: params[0],
        location_id: params[1],
        log_entry_id: params[2],
        staff_id: params[3],
        action_type: params[4],
        action_taken: params[5],
        original_reading: params[6],
        original_unit: params[7],
        status: 'OPEN',
        follow_up_required: params[8],
        created_at: new Date(),
      };
      state.correctiveActions.push(ca);
      return { rows: [ca] };
    }

    if (s.startsWith('INSERT INTO corrective_action_history')) {
      state.caHistory.push({ id: crypto.randomUUID(), corrective_action_id: params[2], previous_status: params[3], new_status: params[4] });
      return { rows: [] };
    }

    if (s.includes('SELECT * FROM log_entries WHERE id = $1 AND organization_id = $2 FOR UPDATE')) {
      const le = state.logEntries.find((x) => x.id === params[0] && x.organization_id === params[1]);
      return { rows: le ? [le] : [] };
    }

    if (s.includes('SELECT COALESCE(MAX(revision_number), 0)::int AS max_rev FROM log_entry_revisions')) {
      const revs = state.logRevisions.filter((r) => r.log_entry_id === params[0]);
      return { rows: [{ max_rev: revs.reduce((m, r) => Math.max(m, r.revision_number), 0) }] };
    }

    if (s.startsWith('UPDATE log_entries SET reading_value = $1')) {
      const le = state.logEntries.find((x) => x.id === params[7] && x.organization_id === params[8]);
      if (le) {
        le.reading_value = params[0];
        le.measurement_unit = params[1];
        le.canonical_reading = params[2];
        le.result_status = params[3];
        le.is_exception = params[4];
        le.payload = JSON.parse(params[5]);
        le.status = 'amended';
        le.amended_at = new Date();
        le.amended_by_user_id = params[6];
      }
      return { rows: le ? [le] : [] };
    }

    if (s.startsWith('INSERT INTO log_entry_revisions')) {
      state.logRevisions.push({ id: crypto.randomUUID(), log_entry_id: params[2], revision_number: params[3], previous_values: JSON.parse(params[4]), new_values: JSON.parse(params[5]), reason: params[6] });
      return { rows: [] };
    }

    if (s.startsWith("UPDATE log_entries SET status = 'voided'")) {
      const le = state.logEntries.find((x) => x.id === params[1] && x.organization_id === params[2]);
      if (le) { le.status = 'voided'; le.voided_at = new Date(); le.voided_by_user_id = params[0]; }
      return { rows: le ? [le] : [] };
    }

    if (s.includes('SELECT * FROM corrective_actions WHERE id = $1 AND organization_id = $2 FOR UPDATE')) {
      const ca = state.correctiveActions.find((x) => x.id === params[0] && x.organization_id === params[1]);
      return { rows: ca ? [ca] : [] };
    }

    if (s.startsWith('UPDATE corrective_actions SET status = $1')) {
      const ca = state.correctiveActions.find((x) => x.id === params[5] && x.organization_id === params[6]);
      if (ca) { ca.status = params[0]; ca.resolution_notes = params[3]; }
      return { rows: ca ? [ca] : [] };
    }

    if (s.startsWith('UPDATE log_entries SET corrective_action_status = $1')) {
      const le = state.logEntries.find((x) => x.id === params[1]);
      if (le) le.corrective_action_status = params[0];
      return { rows: [] };
    }

    if (s.includes('FROM log_entries le JOIN locations l')) {
      if (s.includes('WHERE le.id = $1 AND le.organization_id = $2')) {
        const le = state.logEntries.find((x) => x.id === params[0] && x.organization_id === params[1]);
        return { rows: le ? [le] : [] };
      }
      const rows = state.logEntries
        .filter((le) => le.organization_id === params[0] && (!params[1] || le.location_id === params[1]))
        .map((le) => {
          const rev1 = state.logRevisions.find((r) => r.log_entry_id === le.id && r.revision_number === 1);
          const loc = state.locations.find((l) => l.id === le.location_id);
          return {
            ...le,
            store_name: loc?.store_name || '',
            store_number: loc?.store_number || '',
            revision_count: state.logRevisions.filter((r) => r.log_entry_id === le.id).length,
            original_reading_value: rev1 ? rev1.previous_values.reading_value : le.reading_value,
            original_measurement_unit: rev1 ? rev1.previous_values.measurement_unit : le.measurement_unit,
          };
        });
      return { rows };
    }

    if (s.includes('FROM log_entry_revisions ler')) {
      const revs = state.logRevisions
        .filter((r) => r.log_entry_id === params[0])
        .map((r) => ({ ...r, created_at: new Date(), actor_name: 'Owner User' }));
      return { rows: revs };
    }

    if (s.includes('FROM entry_audit_log WHERE target_record_id = $1')) {
      return { rows: state.auditLog.filter((a) => a.target_record_id === params[0]) };
    }

    if (s.includes('FROM corrective_actions WHERE log_entry_id = $1')) {
      return { rows: state.correctiveActions.filter((ca) => ca.log_entry_id === params[0]) };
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
