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
    devicePairingTokens: [],
    deviceActivity: [],
    syncOperations: [],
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
      { key: 'owner', display_name: 'Owner', description: 'Full org control', hierarchy_level: 100, permissions: ['org.manage', 'org.create', 'location.manage', 'location.view', 'staff.manage', 'staff.pin.reset', 'roles.view', 'devices.manage', 'modules.configure', 'templates.manage', 'logs.submit', 'logs.view', 'logs.amend', 'logs.void', 'corrective.manage', 'reports.view', 'reports.export', 'audit.view'] },
      { key: 'gm', display_name: 'General Manager', description: 'Location ops', hierarchy_level: 80, permissions: ['location.view', 'staff.manage', 'staff.pin.reset', 'logs.submit', 'logs.view', 'corrective.manage', 'reports.view', 'reports.export', 'audit.view'] },
      { key: 'lead', display_name: 'Shift Lead', description: 'Shift supervision', hierarchy_level: 60, permissions: ['location.view', 'logs.submit', 'logs.view', 'corrective.manage'] },
      { key: 'staff', display_name: 'Staff', description: 'Operational tasks', hierarchy_level: 40, permissions: ['location.view', 'logs.submit', 'logs.view', 'corrective.manage'] },
      { key: 'inspector', display_name: 'Inspector', description: 'Read-only compliance inspection', hierarchy_level: 30, permissions: ['location.view', 'logs.view', 'reports.view', 'reports.export', 'audit.view'] },
      { key: 'viewer', display_name: 'Viewer', description: 'Read-only', hierarchy_level: 20, permissions: ['location.view', 'logs.view', 'reports.view'] },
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
        actor_user_id: params[8] || null,
        actor_staff_id: params[9] || null,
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

    if (s.includes('FROM locations WHERE id = $1 AND organization_id = $2 AND is_active = TRUE')) {
      const l = state.locations.find((x) => x.id === params[0] && x.organization_id === params[1] && x.is_active);
      return { rows: l ? [l] : [] };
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

    if (s.includes('FROM template_assignments ta JOIN content_templates ct')) {
      const assignedIds = new Set(
        state.templateAssignments
          .filter((a) => a.organization_id === params[0] && a.location_id === params[1] && a.is_active)
          .map((a) => a.template_id)
      );
      const rows = state.templates
        .filter((t) => assignedIds.has(t.id) && t.status === 'published')
        .map((t) => {
          const tv = state.templateVersions.find((v) => v.id === t.current_version_id);
          return {
            id: t.id,
            name: t.name,
            category: t.category,
            description: t.description,
            module_key: t.module_key,
            content_group_id: t.content_group_id,
            version_id: tv?.id,
            version_number: tv?.version_number,
            schema_definition: tv?.schema_definition,
            published_at: tv?.published_at,
          };
        });
      return { rows };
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

    if (s.includes('FROM log_entry_revisions ler') && !s.includes('FROM log_entries le')) {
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

    if (s.includes('COUNT(*)::int AS total_readings') && s.includes('FROM log_entries le')) {
      const orgId = params[0];
      const locIds = new Set(params[1] || []);
      const start = new Date(params[2]);
      const end = new Date(params[3]);
      const staffFilter = params[4];
      const modFilter = params[5];
      const filtered = state.logEntries.filter(
        (le) =>
          le.organization_id === orgId &&
          locIds.has(le.location_id) &&
          new Date(le.server_received_at) >= start &&
          new Date(le.server_received_at) <= end &&
          (!staffFilter || le.staff_id === staffFilter) &&
          (!modFilter || le.module_key === modFilter)
      );
      const active = filtered.filter((le) => le.status !== 'voided');
      return {
        rows: [
          {
            total_readings: filtered.length,
            active_readings: active.length,
            pass_count: active.filter((le) => le.result_status === 'PASS').length,
            out_of_range_count: active.filter((le) => le.result_status === 'OUT_OF_RANGE').length,
            voided_count: filtered.filter((le) => le.status === 'voided').length,
            amended_count: filtered.filter((le) => le.status === 'amended').length,
            records_with_amendment_history: filtered.filter((le) =>
              state.logRevisions.some((r) => r.log_entry_id === le.id)
            ).length,
          },
        ],
      };
    }

    if (s.includes('AS open_ca') && s.includes('FROM corrective_actions ca')) {
      const orgId = params[0];
      const locIds = new Set(params[1] || []);
      const filtered = state.correctiveActions.filter(
        (ca) => ca.organization_id === orgId && locIds.has(ca.location_id)
      );
      return {
        rows: [
          {
            open_ca: filtered.filter((ca) => ['OPEN', 'IN_PROGRESS', 'ESCALATED'].includes(String(ca.status).toUpperCase())).length,
            resolved_ca: filtered.filter((ca) => ['RESOLVED', 'CLOSED'].includes(String(ca.status).toUpperCase())).length,
          },
        ],
      };
    }

    if (s.includes('le.id AS log_entry_id') && s.includes('FROM log_entries le')) {
      const orgId = params[0];
      const locIds = new Set(params[1] || []);
      const limit = params[8] || 50;
      const offset = params[9] || 0;
      const rows = state.logEntries
        .filter((le) => le.organization_id === orgId && locIds.has(le.location_id))
        .slice(offset, offset + limit)
        .map((le) => {
          const rev1 = state.logRevisions.find((r) => r.log_entry_id === le.id && r.revision_number === 1);
          const loc = state.locations.find((l) => l.id === le.location_id);
          const st = state.staff.find((x) => x.id === le.staff_id);
          return {
            log_entry_id: le.id,
            organization_id: le.organization_id,
            location_id: le.location_id,
            location_name: loc?.store_name || '',
            store_number: loc?.store_number || '',
            location_timezone: loc?.timezone || 'UTC',
            template_name: le.task_type,
            template_version: 1,
            staff_name: st ? `${st.first_name} ${st.last_name}` : 'Unknown',
            staff_initials: st?.initials || null,
            device_id: le.device_id || null,
            original_reading: rev1 ? rev1.previous_values.reading_value : le.reading_value,
            original_unit: rev1 ? rev1.previous_values.measurement_unit : le.measurement_unit,
            current_reading: le.reading_value,
            current_unit: le.measurement_unit,
            canonical_celsius: le.canonical_reading,
            result_status: le.result_status,
            record_status: le.status,
            is_amended: le.status === 'amended' || state.logRevisions.some((r) => r.log_entry_id === le.id),
            amendment_count: state.logRevisions.filter((r) => r.log_entry_id === le.id).length,
            latest_amendment_reason:
              state.logRevisions
                .filter((r) => r.log_entry_id === le.id)
                .sort((a, b) => (b.revision_number || 0) - (a.revision_number || 0))[0]?.reason || null,
            is_voided: le.status === 'voided',
            device_captured_at: le.device_captured_at,
            server_received_at: le.server_received_at,
            is_offline_sync: Boolean(le.sync_operation_id),
            sync_operation_id: le.sync_operation_id || null,
          };
        });
      return { rows };
    }

    if (s.includes('ca.id AS corrective_action_id') && s.includes('FROM corrective_actions ca')) {
      const orgId = params[0];
      const locIds = new Set(params[1] || []);
      const rows = state.correctiveActions
        .filter((ca) => ca.organization_id === orgId && locIds.has(ca.location_id))
        .map((ca) => {
          const loc = state.locations.find((l) => l.id === ca.location_id);
          const st = state.staff.find((x) => x.id === ca.staff_id);
          return {
            corrective_action_id: ca.id,
            log_entry_id: ca.log_entry_id,
            location_id: ca.location_id,
            location_name: loc?.store_name || '',
            store_number: loc?.store_number || '',
            location_timezone: loc?.timezone || 'UTC',
            employee_name: st ? `${st.first_name} ${st.last_name}` : 'Unknown',
            employee_initials: st?.initials || null,
            action_type: ca.action_type,
            action_taken: ca.action_taken,
            current_status: ca.status,
            follow_up_required: ca.follow_up_required,
            follow_up_due_at: ca.follow_up_due_at || null,
            resolution_notes: ca.resolution_notes || null,
            created_at: ca.created_at,
            resolved_at: ca.resolved_at || null,
            history_count: state.caHistory.filter((h) => h.corrective_action_id === ca.id).length,
          };
        });
      return { rows };
    }

    if (s.includes('eal.id AS audit_event_id') && s.includes('FROM entry_audit_log eal')) {
      const orgId = params[0];
      const locIds = new Set(params[1] || []);
      const rows = state.auditLog
        .filter((a) => a.organization_id === orgId && (!a.location_id || locIds.has(a.location_id)))
        .map((a) => {
          const loc = a.location_id ? state.locations.find((l) => l.id === a.location_id) : null;
          const user = a.actor_user_id ? state.users.find((u) => u.id === a.actor_user_id) : null;
          const st = a.actor_staff_id ? state.staff.find((x) => x.id === a.actor_staff_id) : null;
          return {
            audit_event_id: a.id,
            organization_id: a.organization_id,
            location_id: a.location_id,
            location_name: loc?.store_name || null,
            store_number: loc?.store_number || null,
            location_timezone: loc?.timezone || 'UTC',
            module_key: a.module_key,
            action_type: a.action_type,
            target_table: a.target_table,
            target_record_id: a.target_record_id,
            actor_user_id: a.actor_user_id || null,
            actor_staff_id: a.actor_staff_id || null,
            actor_user_name: user ? `${user.first_name} ${user.last_name}` : null,
            actor_user_initials: user?.initials || null,
            actor_staff_name: st ? `${st.first_name} ${st.last_name}` : null,
            actor_staff_initials: st?.initials || null,
            reason: a.reason,
            original_values: a.original_values || null,
            new_values: a.new_values || null,
            server_timestamp: a.server_timestamp,
          };
        });
      return { rows };
    }

    if (s.includes('SELECT 1 FROM role_permissions WHERE role_key = $1 AND permission_key = $2')) {
      const role = state.roles.find((r) => r.key === params[0]);
      const has = role && role.permissions.includes(params[1]);
      return { rows: has ? [{ '?column?': 1 }] : [] };
    }

    if (s.includes('FROM roles r LEFT JOIN role_permissions')) {
      return { rows: state.roles };
    }

    if (s.startsWith('INSERT INTO devices')) {
      const d = {
        id: crypto.randomUUID(),
        organization_id: params[0],
        location_id: params[1],
        device_name: params[2],
        device_mode: params[3],
        assigned_user_id: params[4],
        status: 'pending',
        device_token_hash: null,
        device_identifier: null,
        last_seen_at: null,
        last_sync_at: null,
        created_at: new Date(),
      };
      state.devices.push(d);
      return { rows: [d] };
    }

    if (s.startsWith('INSERT INTO device_pairing_tokens')) {
      const t = {
        id: crypto.randomUUID(),
        organization_id: params[0],
        device_id: params[1],
        token_hash: params[2],
        manual_code_hash: params[3],
        expires_at: params[4],
        used_at: null,
        revoked_at: null,
        created_at: new Date(),
      };
      state.devicePairingTokens.push(t);
      return { rows: [t] };
    }

    if (s.startsWith('INSERT INTO device_activity_history')) {
      state.deviceActivity.push({
        id: crypto.randomUUID(),
        organization_id: params[0],
        location_id: params[1],
        device_id: params[2],
        activity_type: params[3],
        details: JSON.parse(params[4]),
        created_at: new Date(),
      });
      return { rows: [] };
    }

    if (s.includes('FROM device_pairing_tokens dpt JOIN devices d')) {
      const isToken = s.includes('dpt.token_hash = $1');
      const t = state.devicePairingTokens.find((x) => (isToken ? x.token_hash === params[0] : x.manual_code_hash === params[0]));
      if (!t) return { rows: [] };
      const d = state.devices.find((x) => x.id === t.device_id);
      const o = state.organizations.find((x) => x.id === d.organization_id);
      const l = state.locations.find((x) => x.id === d.location_id);
      return {
        rows: [{
          ...t,
          organization_id: d.organization_id,
          location_id: d.location_id,
          device_name: d.device_name,
          device_mode: d.device_mode,
          device_status: d.status,
          organization_name: o?.name,
          store_name: l?.store_name,
          store_number: l?.store_number,
        }],
      };
    }

    if (s.startsWith('UPDATE device_pairing_tokens SET used_at = NOW()')) {
      const t = state.devicePairingTokens.find((x) => x.id === params[0]);
      if (t) t.used_at = new Date();
      return { rows: [] };
    }

    if (s.startsWith('UPDATE device_pairing_tokens SET revoked_at = NOW()')) {
      const t = state.devicePairingTokens.find((x) => x.id === params[1] && x.organization_id === params[2] && !x.used_at);
      if (t) t.revoked_at = new Date();
      return { rows: t ? [{ id: t.id, device_id: t.device_id }] : [] };
    }

    if (s.startsWith("UPDATE devices SET status = 'active'")) {
      const d = state.devices.find((x) => x.id === params[2]);
      if (d) {
        d.status = 'active';
        d.device_token_hash = params[0];
        d.device_identifier = params[1] || d.device_identifier;
        d.last_seen_at = new Date();
      }
      return { rows: d ? [d] : [] };
    }

    if (s.includes('FROM devices d JOIN locations l ON l.id = d.location_id JOIN organizations o')) {
      const d = state.devices.find((x) => x.id === params[0]);
      if (!d) return { rows: [] };
      const l = state.locations.find((x) => x.id === d.location_id && x.is_active);
      const o = state.organizations.find((x) => x.id === d.organization_id && x.is_active);
      if (!l || !o) return { rows: [] };
      return { rows: [{ ...d, store_name: l.store_name, store_number: l.store_number, organization_name: o.name }] };
    }

    if (s.startsWith('UPDATE devices SET last_seen_at = NOW()')) {
      return { rows: [] };
    }

    if (s.startsWith('UPDATE devices SET last_sync_at = NOW()')) {
      const d = state.devices.find((x) => x.id === params[0]);
      if (d) d.last_sync_at = new Date();
      return { rows: [] };
    }

    if (s.startsWith("UPDATE devices SET status = 'revoked'")) {
      const d = state.devices.find((x) => x.id === params[2] && x.organization_id === params[3]);
      if (d) {
        d.status = 'revoked';
        d.device_token_hash = null;
        d.revoked_at = new Date();
        d.revoked_reason = params[1];
      }
      return { rows: d ? [d] : [] };
    }

    if (s.includes('FROM devices d JOIN locations l ON l.id = d.location_id WHERE d.organization_id = $1')) {
      return {
        rows: state.devices
          .filter((d) => d.organization_id === params[0] && (!params[1] || d.location_id === params[1]))
          .map((d) => {
            const l = state.locations.find((x) => x.id === d.location_id);
            return { ...d, store_name: l?.store_name, store_number: l?.store_number };
          }),
      };
    }

    if (s.includes('FROM sync_operations WHERE operation_id = $1')) {
      const op = state.syncOperations.find((x) => x.operation_id === params[0]);
      return { rows: op ? [op] : [] };
    }

    if (s.startsWith('INSERT INTO sync_operations')) {
      if (!state.syncOperations.some((x) => x.operation_id === params[0])) {
        state.syncOperations.push({
          operation_id: params[0],
          organization_id: params[1],
          location_id: params[2],
          device_id: params[3],
          staff_id: params[4],
          status: 'synced',
          result_record_id: params[6],
        });
      }
      return { rows: [] };
    }

    if (s.includes('SELECT id, first_name, last_name, initials, is_active FROM staff WHERE id = $1')) {
      const st = state.staff.find((x) => x.id === params[0] && x.organization_id === params[1]);
      return { rows: st ? [st] : [] };
    }

    if (s.includes('SELECT id, is_active FROM staff WHERE id = $1 AND organization_id = $2')) {
      const st = state.staff.find((x) => x.id === params[0] && x.organization_id === params[1]);
      return { rows: st ? [st] : [] };
    }

    if (s.includes('SELECT id FROM staff WHERE id = $1 AND organization_id = $2')) {
      const st = state.staff.find((x) => x.id === params[0] && x.organization_id === params[1]);
      return { rows: st ? [{ id: st.id }] : [] };
    }

    if (s.startsWith('UPDATE staff SET first_name = $1')) {
      const st = state.staff.find((x) => x.id === params[3] && x.organization_id === params[4]);
      if (st) {
        st.first_name = params[0];
        st.last_name = params[1];
        st.initials = params[2];
      }
      return { rows: st ? [st] : [] };
    }

    if (s.startsWith('UPDATE staff SET pin_hash = $1')) {
      const st = state.staff.find((x) => x.id === params[1] && x.organization_id === params[2]);
      if (st) { st.pin_hash = params[0]; }
      return { rows: st ? [st] : [] };
    }

    if (s.startsWith('UPDATE staff SET is_active = $1')) {
      const st = state.staff.find((x) => x.id === params[1] && x.organization_id === params[2]);
      if (st) { st.is_active = params[0]; }
      return { rows: st ? [st] : [] };
    }

    if (s.startsWith('UPDATE staff_location_assignments SET is_active = FALSE')) {
      state.staffLocations.filter((a) => a.staff_id === params[0] && a.organization_id === params[1]).forEach((a) => { a.is_active = false; });
      return { rows: [] };
    }

    if (s.startsWith('INSERT INTO staff_location_assignments')) {
      const existing = state.staffLocations.find((a) => a.staff_id === params[1] && a.location_id === params[2]);
      if (existing) {
        existing.role_key = params[3];
        existing.is_active = true;
      } else {
        state.staffLocations.push({ id: crypto.randomUUID(), organization_id: params[0], staff_id: params[1], location_id: params[2], role_key: params[3], is_active: true });
      }
      return { rows: [] };
    }

    if (s.includes('SELECT DISTINCT s.id, s.pin_hash FROM staff s')) {
      const orgId = params[0];
      const excludeStaffId = params[1];
      const myLocs = new Set(state.staffLocations.filter((a) => a.staff_id === excludeStaffId && a.is_active).map((a) => a.location_id));
      const rows = state.staff.filter((st) => {
        if (st.organization_id !== orgId || st.id === excludeStaffId || !st.is_active || !st.pin_hash) return false;
        return state.staffLocations.some((a) => a.staff_id === st.id && a.is_active && myLocs.has(a.location_id));
      });
      return { rows };
    }

    if (s.includes('FROM staff s LEFT JOIN staff_location_assignments')) {
      const rows = state.staff
        .filter((st) => st.organization_id === params[0])
        .map((st) => ({
          ...st,
          assignments: state.staffLocations
            .filter((a) => a.staff_id === st.id && a.is_active)
            .map((a) => {
              const l = state.locations.find((loc) => loc.id === a.location_id);
              return { location_id: a.location_id, role_key: a.role_key, store_name: l?.store_name || '' };
            }),
        }));
      return { rows };
    }

    if (s.includes('FROM staff s JOIN staff_location_assignments sla') && s.includes('s.pin_hash IS NOT NULL')) {
      // Used by both listSharedDeviceStaff and authPinByDevice / PIN uniqueness check
      const orgId = params[0];
      const locId = params[1];
      const rows = state.staff
        .filter((st) => {
          if (st.organization_id !== orgId || !st.is_active || !st.pin_hash) return false;
          return state.staffLocations.some((a) => a.staff_id === st.id && a.location_id === locId && a.is_active);
        })
        .map((st) => {
          const sla = state.staffLocations.find((a) => a.staff_id === st.id && a.location_id === locId && a.is_active);
          return {
            id: st.id,
            first_name: st.first_name,
            last_name: st.last_name,
            initials: st.initials,
            pin_hash: s.includes('s.pin_hash') && !s.includes('s.id, s.first_name, s.last_name, s.initials, sla.role_key') ? st.pin_hash : undefined,
            role_key: sla?.role_key || 'staff',
          };
        });
      return { rows };
    }

    if (s.includes('SELECT s.id FROM staff s JOIN staff_location_assignments sla')) {
      const st = state.staff.find((x) => x.id === params[0] && x.organization_id === params[1] && x.is_active);
      const sla = st && state.staffLocations.find((a) => a.staff_id === st.id && a.location_id === params[2] && a.is_active);
      return { rows: sla ? [{ id: st.id }] : [] };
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
