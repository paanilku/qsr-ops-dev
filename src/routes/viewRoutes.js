'use strict';

const express = require('express');
const { isInitialized } = require('../services/setupService');
const { requireAuth, requireRole, requirePermission } = require('../middleware/auth');
const { renderBaseLayout, renderAppShell, escapeHtml } = require('../utils/viewEngine');
const { getPool } = require('../db/pool');

const router = express.Router();

router.get('/', async (req, res, next) => {
  try {
    const initialized = await isInitialized();
    if (!initialized) return res.redirect('/setup');
    if (!req.auth || !req.auth.user) return res.redirect('/login');
    const role = req.auth.activeOrg?.role_key;
    if (role === 'owner') return res.redirect('/dashboard');
    if (role === 'gm') return res.redirect('/manager');
    if (role === 'inspector' || role === 'viewer') return res.redirect('/inspector');
    return res.redirect('/kitchen');
  } catch (err) {
    return next(err);
  }
});

router.get('/dashboard', requireAuth, async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg?.organization_id;
    const pool = getPool();
    const { rows } = orgId
      ? await pool.query(
          `SELECT
            (SELECT COUNT(*)::int FROM locations WHERE organization_id = $1 AND is_active = TRUE) AS active_locations,
            (SELECT COUNT(*)::int FROM staff WHERE organization_id = $1 AND is_active = TRUE) AS active_staff,
            (SELECT COUNT(*)::int FROM devices WHERE organization_id = $1 AND status = 'active') AS active_devices,
            (SELECT COUNT(*)::int FROM corrective_actions WHERE organization_id = $1 AND UPPER(status) IN ('OPEN', 'IN_PROGRESS', 'ESCALATED')) AS open_corrective_actions,
            (SELECT COUNT(*)::int FROM log_entries WHERE organization_id = $1 AND status != 'voided' AND server_received_at >= CURRENT_DATE) AS logs_today,
            (SELECT COUNT(*)::int FROM log_entries WHERE organization_id = $1 AND status != 'voided' AND result_status = 'OUT_OF_RANGE') AS out_of_range_readings,
            (SELECT COUNT(*)::int FROM corrective_actions WHERE organization_id = $1 AND follow_up_required = TRUE AND UPPER(status) IN ('OPEN', 'IN_PROGRESS')) AS pending_follow_ups`,
          [orgId]
        )
      : { rows: [{ active_locations: 0, active_staff: 0, active_devices: 0, open_corrective_actions: 0, logs_today: 0, out_of_range_readings: 0, pending_follow_ups: 0 }] };

    const m = rows[0];
    const contentHtml = `
      <div class="page-header">
        <h1 class="page-title">Organization Dashboard</h1>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <a href="/haccp" class="btn btn-primary">Temperature Logs</a>
          <a href="/locations" class="btn btn-secondary">Manage Locations</a>
        </div>
      </div>
      <div class="grid-cards">
        <div class="card"><div class="metric-label">Active Locations</div><div class="metric-value">${m.active_locations}</div></div>
        <div class="card"><div class="metric-label">Active Staff</div><div class="metric-value">${m.active_staff}</div></div>
        <div class="card"><div class="metric-label">Active Devices</div><div class="metric-value">${m.active_devices}</div></div>
        <div class="card"><div class="metric-label">Open Corrective Actions</div><div class="metric-value">${m.open_corrective_actions}</div></div>
        <div class="card"><div class="metric-label">Temperature Logs Today</div><div class="metric-value">${m.logs_today ?? 0}</div></div>
        <div class="card"><div class="metric-label">Out-of-Range Readings</div><div class="metric-value">${m.out_of_range_readings ?? 0}</div></div>
        <div class="card"><div class="metric-label">Pending Follow-Ups</div><div class="metric-value">${m.pending_follow_ups ?? 0}</div></div>
      </div>
      <div class="card">
        <div class="card-header"><h2 class="card-title">Operational Workflows</h2></div>
        <p style="color:var(--text-secondary);margin:0;">
          Organize reusable templates in <a href="/content-groups">Content Groups</a>, manage store modules in <a href="/settings/modules">Settings &gt; Modules</a>, log temperatures in <a href="/haccp">Temperature Logs</a>, and track exceptions in <a href="/corrective-actions">Corrective Actions</a>.
        </p>
      </div>
    `;
    return res.send(
      renderAppShell({
        title: 'Owner Dashboard — QSR Operations',
        csrfToken: res.locals.csrfToken,
        auth: req.auth,
        activeNav: 'dashboard',
        contentHtml,
      })
    );
  } catch (err) {
    return next(err);
  }
});

router.get('/manager', requireAuth, requireRole(['owner', 'gm', 'lead']), async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg?.organization_id;
    const loc = req.auth.activeLocation;
    const locLabel = loc ? `${loc.store_name} (#${loc.store_number})` : 'No Location Selected';
    const pool = getPool();

    let m = { logs_today: 0, exceptions_count: 0, open_ca: 0, follow_ups: 0 };
    let recentLogs = [];

    if (orgId && loc) {
      const { rows } = await pool.query(
        `SELECT
          (SELECT COUNT(*)::int FROM log_entries WHERE organization_id = $1 AND location_id = $2 AND status != 'voided' AND server_received_at >= CURRENT_DATE) AS logs_today,
          (SELECT COUNT(*)::int FROM log_entries WHERE organization_id = $1 AND location_id = $2 AND status != 'voided' AND result_status = 'OUT_OF_RANGE') AS exceptions_count,
          (SELECT COUNT(*)::int FROM corrective_actions WHERE organization_id = $1 AND location_id = $2 AND UPPER(status) IN ('OPEN', 'IN_PROGRESS', 'ESCALATED')) AS open_ca,
          (SELECT COUNT(*)::int FROM corrective_actions WHERE organization_id = $1 AND location_id = $2 AND follow_up_required = TRUE AND UPPER(status) IN ('OPEN', 'IN_PROGRESS')) AS follow_ups`,
        [orgId, loc.id]
      );
      if (rows[0]) m = rows[0];

      const { rows: logRows } = await pool.query(
        `SELECT le.task_type, le.reading_value, le.measurement_unit, le.result_status, le.status, le.server_received_at
         FROM log_entries le
         WHERE le.organization_id = $1 AND le.location_id = $2
         ORDER BY le.server_received_at DESC
         LIMIT 5`,
        [orgId, loc.id]
      );
      recentLogs = logRows;
    }

    const recentHtml = recentLogs.length
      ? `<div class="table-wrap"><table class="table">
          <thead><tr><th>Check</th><th>Reading</th><th>Result</th><th>Status</th><th>Received</th></tr></thead>
          <tbody>${recentLogs
            .map(
              (l) => `<tr>
                <td><strong>${escapeHtml(l.task_type)}</strong></td>
                <td class="mono">${escapeHtml(l.reading_value)} &deg;${escapeHtml(l.measurement_unit)}</td>
                <td><span class="badge ${l.result_status === 'PASS' ? 'badge-success' : 'badge-error'}">${escapeHtml(l.result_status || 'PASS')}</span></td>
                <td><span class="badge badge-neutral">${escapeHtml(String(l.status || 'finalized').toUpperCase())}</span></td>
                <td class="mono">${new Date(l.server_received_at).toLocaleString()}</td>
              </tr>`
            )
            .join('')}</tbody>
        </table></div>`
      : '<div class="empty-state">No temperature checks recorded for this location yet.</div>';

    const contentHtml = `
      <div class="page-header">
        <h1 class="page-title">Manager Dashboard — ${escapeHtml(locLabel)}</h1>
        <a href="/haccp" class="btn btn-primary">Log Temperature</a>
      </div>
      <div class="grid-cards">
        <div class="card"><div class="metric-label">Temperature Logs Today</div><div class="metric-value">${m.logs_today}</div></div>
        <div class="card"><div class="metric-label">Out-of-Range Exceptions</div><div class="metric-value">${m.exceptions_count}</div></div>
        <div class="card"><div class="metric-label">Open Corrective Actions</div><div class="metric-value">${m.open_ca}</div></div>
        <div class="card"><div class="metric-label">Outstanding Follow-Ups</div><div class="metric-value">${m.follow_ups}</div></div>
      </div>
      <div class="card">
        <div class="card-header"><h2 class="card-title">Recently Completed Checks</h2></div>
        ${recentHtml}
      </div>
    `;
    return res.send(
      renderAppShell({
        title: 'Manager Dashboard — QSR Operations',
        csrfToken: res.locals.csrfToken,
        auth: req.auth,
        activeNav: 'manager',
        contentHtml,
      })
    );
  } catch (err) {
    return next(err);
  }
});

router.get('/locations', requireAuth, requireRole(['owner']), (req, res) => {
  const rowsHtml = req.auth.locations
    .map(
      (l) => `<tr>
        <td><strong>${escapeHtml(l.store_name)}</strong></td>
        <td class="mono">${escapeHtml(l.store_number)}</td>
        <td>${escapeHtml(l.brand_tag || '—')}</td>
        <td class="mono">${escapeHtml(l.timezone)}</td>
        <td><span class="badge ${l.is_active ? 'badge-success' : 'badge-neutral'}">${l.is_active ? 'Active' : 'Inactive'}</span></td>
      </tr>`
    )
    .join('');

  const contentHtml = `
    <div class="page-header">
      <h1 class="page-title">Locations</h1>
      <button type="button" id="open-add-location-btn" class="btn btn-primary" data-open-modal="add-location-modal">+ Add Location</button>
    </div>
    ${
      req.auth.locations.length === 0
        ? '<div class="empty-state">No locations yet. Click <strong>+ Add Location</strong> to create your first store.</div>'
        : `<div class="table-wrap"><table class="table">
            <thead><tr><th>Store Name</th><th>Store #</th><th>Brand Tag</th><th>Timezone</th><th>Status</th></tr></thead>
            <tbody>${rowsHtml}</tbody>
          </table></div>`
    }
    <div id="add-location-modal" class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="add-loc-title">
      <div class="modal">
        <h2 id="add-loc-title" class="card-title" style="margin-bottom:16px;">Add Location</h2>
        <form id="add-location-form">
          <div class="form-group"><label class="form-label" for="loc-name">Store Name</label><input id="loc-name" class="input" required></div>
          <div class="form-group"><label class="form-label" for="loc-number">Store Number</label><input id="loc-number" class="input mono" required></div>
          <div class="form-group"><label class="form-label" for="loc-brand">Brand Tag (Optional)</label><input id="loc-brand" class="input"></div>
          <div class="form-group"><label class="form-label" for="loc-tz">Timezone</label><input id="loc-tz" class="input" value="America/New_York" required></div>
          <div class="form-group"><label class="form-label" for="loc-addr">Address</label><input id="loc-addr" class="input"></div>
          <div class="modal-actions">
            <button type="button" class="btn btn-secondary" data-close-modal="add-location-modal">Cancel</button>
            <button type="submit" class="btn btn-primary">Create Location</button>
          </div>
        </form>
      </div>
    </div>
    <script>
      document.getElementById('add-location-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await window.QSROps.apiFetch('/api/locations', {
            method: 'POST',
            body: JSON.stringify({
              storeName: document.getElementById('loc-name').value,
              storeNumber: document.getElementById('loc-number').value,
              brandTag: document.getElementById('loc-brand').value,
              timezone: document.getElementById('loc-tz').value,
              address: document.getElementById('loc-addr').value,
            }),
          });
          window.location.reload();
        } catch (err) {
          window.QSROps.showToast(err.message, 'error');
        }
      });
    </script>
  `;
  res.send(
    renderAppShell({
      title: 'Locations — QSR Operations',
      csrfToken: res.locals.csrfToken,
      auth: req.auth,
      activeNav: 'locations',
      contentHtml,
    })
  );
});

router.get('/staff', requireAuth, requireRole(['owner', 'gm']), (req, res) => {
  const locOptions = req.auth.locations
    .map((l) => `<option value="${escapeHtml(l.id)}">${escapeHtml(l.store_name)}</option>`)
    .join('');

  const contentHtml = `
    <div class="page-header">
      <h1 class="page-title">Staff &amp; PINs</h1>
      <button type="button" id="open-add-staff-btn" class="btn btn-primary" data-open-modal="add-staff-modal">+ Add Staff</button>
    </div>
    <div id="staff-list" class="loading-state">Loading staff directory...</div>
    <div id="add-staff-modal" class="modal-backdrop" role="dialog" aria-modal="true">
      <div class="modal">
        <h2 class="card-title" style="margin-bottom:16px;">Add Staff Member</h2>
        <form id="add-staff-form">
          <div class="form-group"><label class="form-label" for="st-first">First Name</label><input id="st-first" class="input" required></div>
          <div class="form-group"><label class="form-label" for="st-last">Last Name</label><input id="st-last" class="input" required></div>
          <div class="form-group"><label class="form-label" for="st-init">Initials</label><input id="st-init" class="input mono" maxlength="6" required></div>
          <div class="form-group"><label class="form-label" for="st-pin">4-Digit Kitchen PIN</label><input id="st-pin" class="input mono" pattern="\\d{4}" maxlength="4" required></div>
          <div class="form-group"><label class="form-label" for="st-loc">Location</label><select id="st-loc" class="select">${locOptions}</select></div>
          <div class="form-group"><label class="form-label" for="st-role">Role</label>
            <select id="st-role" class="select">
              <option value="staff">Staff</option>
              <option value="lead">Shift Lead</option>
              <option value="gm">General Manager</option>
              <option value="viewer">Viewer</option>
            </select>
          </div>
          <div class="modal-actions">
            <button type="button" class="btn btn-secondary" data-close-modal="add-staff-modal">Cancel</button>
            <button type="submit" class="btn btn-primary">Save Staff</button>
          </div>
        </form>
      </div>
    </div>

    <div id="edit-staff-modal" class="modal-backdrop" role="dialog" aria-modal="true">
      <div class="modal">
        <h2 class="card-title" style="margin-bottom:16px;">Edit Staff Member</h2>
        <form id="edit-staff-form">
          <input type="hidden" id="edit-st-id">
          <div class="form-group"><label class="form-label" for="edit-st-first">First Name</label><input id="edit-st-first" class="input" required></div>
          <div class="form-group"><label class="form-label" for="edit-st-last">Last Name</label><input id="edit-st-last" class="input" required></div>
          <div class="form-group"><label class="form-label" for="edit-st-init">Initials</label><input id="edit-st-init" class="input mono" maxlength="6" required></div>
          <div class="modal-actions">
            <button type="button" class="btn btn-secondary" data-close-modal="edit-staff-modal">Cancel</button>
            <button type="submit" class="btn btn-primary">Save Changes</button>
          </div>
        </form>
      </div>
    </div>

    <div id="reset-pin-modal" class="modal-backdrop" role="dialog" aria-modal="true">
      <div class="modal">
        <h2 class="card-title" style="margin-bottom:12px;">Reset Staff PIN</h2>
        <p id="reset-pin-target" style="font-size:var(--text-sm);color:var(--text-secondary);margin-top:0;"></p>
        <form id="reset-pin-form">
          <input type="hidden" id="reset-pin-staff-id">
          <div class="form-group"><label class="form-label" for="reset-pin-input">New 4-Digit PIN</label><input id="reset-pin-input" type="password" inputmode="numeric" pattern="\\d{4}" maxlength="4" class="input mono" required autocomplete="off"></div>
          <div class="modal-actions">
            <button type="button" class="btn btn-secondary" data-close-modal="reset-pin-modal">Cancel</button>
            <button type="submit" class="btn btn-primary">Update PIN</button>
          </div>
        </form>
      </div>
    </div>

    <div id="assignments-modal" class="modal-backdrop" role="dialog" aria-modal="true">
      <div class="modal">
        <h2 class="card-title" style="margin-bottom:12px;">Manage Location Assignments</h2>
        <p id="assignments-target" style="font-size:var(--text-sm);color:var(--text-secondary);margin-top:0;"></p>
        <form id="assignments-form">
          <input type="hidden" id="assign-staff-id">
          <div id="assignments-locations-box" style="margin-bottom:16px;"></div>
          <div class="modal-actions">
            <button type="button" class="btn btn-secondary" data-close-modal="assignments-modal">Cancel</button>
            <button type="submit" class="btn btn-primary">Save Assignments</button>
          </div>
        </form>
      </div>
    </div>
    <script type="application/json" id="org-locations-data">${JSON.stringify(req.auth.locations || []).replace(/</g, '\\u003c')}</script>
    <script src="/js/staff.js"></script>
  `;
  res.send(
    renderAppShell({
      title: 'Staff & PINs — QSR Operations',
      csrfToken: res.locals.csrfToken,
      auth: req.auth,
      activeNav: 'staff',
      contentHtml,
    })
  );
});

router.get('/roles', requireAuth, requireRole(['owner', 'gm']), async (req, res, next) => {
  try {
    const pool = getPool();
    const { rows } = await pool.query(
      `SELECT r.key, r.display_name, r.description,
              COALESCE(array_agg(rp.permission_key ORDER BY rp.permission_key) FILTER (WHERE rp.permission_key IS NOT NULL), '{}') AS permissions
       FROM roles r
       LEFT JOIN role_permissions rp ON rp.role_key = r.key
       GROUP BY r.key
       ORDER BY r.hierarchy_level DESC`
    );

    const cards = rows
      .map(
        (r) => `<div class="card" style="margin-bottom:16px;">
          <div class="card-header">
            <h2 class="card-title">${escapeHtml(r.display_name)} <span class="badge badge-neutral mono">${escapeHtml(r.key)}</span></h2>
          </div>
          <p style="color:var(--text-secondary);margin-top:0;">${escapeHtml(r.description)}</p>
          <div style="display:flex;flex-wrap:wrap;gap:6px;">
            ${r.permissions.map((p) => `<span class="badge badge-info mono">${escapeHtml(p)}</span>`).join('')}
          </div>
        </div>`
      )
      .join('');

    res.send(
      renderAppShell({
        title: 'Roles & Permissions — QSR Operations',
        csrfToken: res.locals.csrfToken,
        auth: req.auth,
        activeNav: 'roles',
        contentHtml: `<div class="page-header"><h1 class="page-title">Roles &amp; Permissions</h1></div>${cards}`,
      })
    );
  } catch (err) {
    next(err);
  }
});

router.get('/content-groups', requireAuth, requireRole(['owner', 'gm']), (req, res) => {
  const contentHtml = `
    <div class="page-header">
      <h1 class="page-title">Content Groups &amp; Templates</h1>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button type="button" class="btn btn-secondary" data-open-modal="add-group-modal">+ New Content Group</button>
        <button type="button" class="btn btn-primary" data-open-modal="add-template-modal">+ New Template</button>
      </div>
    </div>
    <h2 class="card-title" style="margin-bottom:12px;">Content Groups</h2>
    <div id="content-groups-list" class="loading-state" style="margin-bottom:24px;">Loading content groups...</div>

    <h2 class="card-title" style="margin-bottom:12px;">Operational Templates</h2>
    <div id="templates-list" class="loading-state">Loading templates...</div>

    <div id="add-group-modal" class="modal-backdrop" role="dialog" aria-modal="true">
      <div class="modal">
        <h2 class="card-title" style="margin-bottom:16px;">Create Content Group</h2>
        <form id="add-group-form">
          <div class="form-group"><label class="form-label" for="cg-name">Group Name</label><input id="cg-name" class="input" required placeholder="e.g. Food Safety"></div>
          <div class="form-group"><label class="form-label" for="cg-desc">Description</label><textarea id="cg-desc" class="textarea"></textarea></div>
          <div class="modal-actions">
            <button type="button" class="btn btn-secondary" data-close-modal="add-group-modal">Cancel</button>
            <button type="submit" class="btn btn-primary">Create Group</button>
          </div>
        </form>
      </div>
    </div>

    <div id="add-template-modal" class="modal-backdrop" role="dialog" aria-modal="true">
      <div class="modal">
        <h2 class="card-title" style="margin-bottom:16px;">Create Temperature Template</h2>
        <form id="add-template-form">
          <div class="form-group"><label class="form-label" for="tpl-group">Content Group</label><select id="tpl-group" class="select"></select></div>
          <div class="form-group"><label class="form-label" for="tpl-name">Template Name</label><input id="tpl-name" class="input" required placeholder="e.g. Cooking Temperature Log"></div>
          <div class="form-group"><label class="form-label" for="tpl-type">Measurement Type</label>
            <select id="tpl-type" class="select">
              <option value="COOKING">Cooking</option>
              <option value="HOT_HOLDING">Hot Holding</option>
              <option value="COLD_HOLDING">Cold Holding</option>
              <option value="REFRIGERATION">Refrigeration</option>
              <option value="FREEZER">Freezer</option>
              <option value="SANITIZER">Sanitizer</option>
              <option value="EQUIPMENT">Equipment</option>
            </select>
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
            <div class="form-group"><label class="form-label" for="tpl-unit">Unit</label><select id="tpl-unit" class="select"><option value="F">Fahrenheit (&deg;F)</option><option value="C">Celsius (&deg;C)</option></select></div>
            <div class="form-group"><label class="form-label" for="tpl-mode">Threshold Mode</label><select id="tpl-mode" class="select"><option value="MINIMUM">MINIMUM</option><option value="MAXIMUM">MAXIMUM</option><option value="RANGE">RANGE</option><option value="TARGET">TARGET</option></select></div>
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr 1fr 1fr;gap:8px;">
            <div class="form-group"><label class="form-label" for="tpl-min">Min</label><input id="tpl-min" type="number" step="0.1" class="input mono"></div>
            <div class="form-group"><label class="form-label" for="tpl-max">Max</label><input id="tpl-max" type="number" step="0.1" class="input mono"></div>
            <div class="form-group"><label class="form-label" for="tpl-target">Target</label><input id="tpl-target" type="number" step="0.1" class="input mono"></div>
            <div class="form-group"><label class="form-label" for="tpl-tol">Tol (&plusmn;)</label><input id="tpl-tol" type="number" step="0.1" class="input mono" value="0"></div>
          </div>
          <div class="form-group"><label class="form-label" for="tpl-desc">Instructions (Optional)</label><input id="tpl-desc" class="input"></div>
          <div class="modal-actions">
            <button type="button" class="btn btn-secondary" data-close-modal="add-template-modal">Cancel</button>
            <button type="submit" class="btn btn-primary">Save Draft</button>
          </div>
        </form>
      </div>
    </div>

    <div id="assign-template-modal" class="modal-backdrop" role="dialog" aria-modal="true">
      <div class="modal">
        <h2 class="card-title" style="margin-bottom:16px;">Assign Template to Locations</h2>
        <form id="assign-template-form">
          <input type="hidden" id="assign-tpl-id">
          <div id="assign-locations-list" style="margin-bottom:16px;"></div>
          <div class="modal-actions">
            <button type="button" class="btn btn-secondary" data-close-modal="assign-template-modal">Cancel</button>
            <button type="submit" class="btn btn-primary">Save Assignments</button>
          </div>
        </form>
      </div>
    </div>
    <script src="/js/content-groups.js"></script>
  `;
  res.send(
    renderAppShell({
      title: 'Content Groups — QSR Operations',
      csrfToken: res.locals.csrfToken,
      auth: req.auth,
      activeNav: 'content-groups',
      contentHtml,
    })
  );
});

router.get('/haccp', requireAuth, (req, res) => {
  const locOptions = req.auth.locations
    .map(
      (l) =>
        `<option value="${escapeHtml(l.id)}" ${req.auth.activeLocation?.id === l.id ? 'selected' : ''}>${escapeHtml(
          l.store_name
        )} (#${escapeHtml(l.store_number)})</option>`
    )
    .join('');

  const contentHtml = `
    <div class="page-header">
      <h1 class="page-title">HACCP Temperature Logs</h1>
      <a href="/kitchen/temperatures" class="btn btn-secondary">Kitchen Touch Mode</a>
    </div>
    <div class="card" style="margin-bottom:24px;">
      <div class="card-header"><h2 class="card-title">Submit Temperature Reading</h2></div>
      <form id="haccp-submit-form">
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;">
          <div class="form-group"><label class="form-label" for="haccp-location">Location</label><select id="haccp-location" class="select">${locOptions}</select></div>
          <div class="form-group"><label class="form-label" for="haccp-template">Assigned Template</label><select id="haccp-template" class="select"></select></div>
        </div>
        <p id="haccp-threshold-hint" class="form-hint" style="margin-top:0;margin-bottom:16px;"></p>
        <div style="display:grid;grid-template-columns:1fr 160px;gap:12px;">
          <div class="form-group"><label class="form-label" for="haccp-reading">Temperature Reading</label><input id="haccp-reading" type="number" step="0.1" class="input temp-input" required></div>
          <div class="form-group"><label class="form-label" for="haccp-unit">Unit</label><select id="haccp-unit" class="select" style="min-height:var(--touch-kitchen);"><option value="F">&deg;F</option><option value="C">&deg;C</option></select></div>
        </div>
        <div id="haccp-ca-section" class="card" style="display:none;background:var(--error-bg);border-color:var(--error-text);margin-bottom:16px;">
          <strong style="color:var(--error-text);">OUT OF RANGE — Corrective Action Required</strong>
          <div class="form-group" style="margin-top:12px;"><label class="form-label" for="ca-type">Action Type</label>
            <select id="ca-type" class="select">
              <option value="Recheck Temperature">Recheck Temperature</option>
              <option value="Adjust Equipment">Adjust Equipment</option>
              <option value="Move Product">Move Product</option>
              <option value="Discard Product">Discard Product</option>
              <option value="Notify Manager">Notify Manager</option>
              <option value="Request Maintenance">Request Maintenance</option>
            </select>
          </div>
          <div class="form-group"><label class="form-label" for="ca-desc">Corrective Action Description</label><textarea id="ca-desc" class="textarea" placeholder="Describe immediate action taken..."></textarea></div>
          <label style="display:flex;align-items:center;gap:8px;"><input type="checkbox" id="ca-followup"> Follow-up check required</label>
        </div>
        <div class="form-group"><label class="form-label" for="haccp-notes">Notes (Optional)</label><input id="haccp-notes" class="input"></div>
        <button type="submit" class="btn btn-primary btn-kitchen">Submit Temperature Log</button>
      </form>
    </div>

    <h2 class="card-title" style="margin-bottom:12px;">Submitted Temperature Logs</h2>
    <div id="haccp-logs-list" class="loading-state">Loading temperature logs...</div>

    <div id="amend-log-modal" class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="amend-modal-title">
      <div class="modal">
        <h2 id="amend-modal-title" class="card-title" style="margin-bottom:12px;">Owner Amendment (Audited)</h2>
        <div id="amend-record-meta" style="font-size:var(--text-sm);color:var(--text-secondary);margin-bottom:12px;"></div>
        <div id="amend-original-summary" class="card" style="background:var(--bg-subtle);margin-bottom:16px;padding:12px 16px;">
          <div style="font-size:var(--text-xs);font-weight:600;color:var(--text-secondary);text-transform:uppercase;letter-spacing:0.04em;">Original Reading</div>
          <div id="amend-original-reading" class="mono" style="font-size:var(--text-2xl);font-weight:700;color:var(--text-primary);margin-top:4px;">—</div>
        </div>
        <form id="amend-log-form">
          <input type="hidden" id="amend-log-id">
          <div style="display:grid;grid-template-columns:1fr 120px;gap:12px;">
            <div class="form-group"><label class="form-label" for="amend-reading">Corrected Reading</label><input id="amend-reading" type="number" step="0.1" class="input mono" required></div>
            <div class="form-group"><label class="form-label" for="amend-unit">Unit</label><select id="amend-unit" class="select"><option value="F">&deg;F</option><option value="C">&deg;C</option></select></div>
          </div>
          <div class="form-group"><label class="form-label" for="amend-reason">Mandatory Amendment Reason</label><textarea id="amend-reason" class="textarea" required minlength="3" placeholder="Explain why this finalized record is being amended..."></textarea></div>
          <div class="modal-actions">
            <button type="button" class="btn btn-secondary" data-close-modal="amend-log-modal">Cancel</button>
            <button type="submit" class="btn btn-primary">Record Amendment</button>
          </div>
        </form>
      </div>
    </div>

    <div id="log-detail-modal" class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="detail-modal-title">
      <div class="modal" style="max-width:640px;">
        <h2 id="detail-modal-title" class="card-title" style="margin-bottom:12px;">Record &amp; Audit History</h2>
        <div id="log-detail-body" class="loading-state">Loading audit history...</div>
        <div class="modal-actions">
          <button type="button" class="btn btn-secondary" data-close-modal="log-detail-modal">Close</button>
        </div>
      </div>
    </div>

    <div id="void-log-modal" class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="void-modal-title">
      <div class="modal">
        <h2 id="void-modal-title" class="card-title" style="margin-bottom:12px;">Owner Void Record (Audited)</h2>
        <div id="void-record-meta" style="font-size:var(--text-sm);color:var(--text-secondary);margin-bottom:12px;"></div>
        <div id="void-readings-summary" class="card" style="background:var(--bg-subtle);margin-bottom:12px;padding:12px 16px;display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px;">
          <div>
            <div style="font-size:var(--text-xs);font-weight:600;color:var(--text-secondary);text-transform:uppercase;">Original Reading</div>
            <div id="void-original-reading" class="mono" style="font-size:var(--text-lg);font-weight:700;margin-top:4px;">—</div>
          </div>
          <div>
            <div style="font-size:var(--text-xs);font-weight:600;color:var(--text-secondary);text-transform:uppercase;">Current Reading</div>
            <div id="void-current-reading" class="mono" style="font-size:var(--text-lg);font-weight:700;margin-top:4px;">—</div>
          </div>
          <div>
            <div style="font-size:var(--text-xs);font-weight:600;color:var(--text-secondary);text-transform:uppercase;">Current Status</div>
            <div id="void-current-status" style="margin-top:4px;"><span class="badge badge-neutral">—</span></div>
          </div>
        </div>
        <div id="void-warning-box" class="card" style="background:var(--warning-bg);border-color:var(--warning-text);color:var(--warning-text);font-size:var(--text-sm);margin-bottom:16px;padding:12px 16px;">
          Voiding this record marks it VOIDED. The original submission, amendments, and audit history remain permanently retained. This action does not delete the record.
        </div>
        <form id="void-log-form">
          <input type="hidden" id="void-log-id">
          <div class="form-group"><label class="form-label" for="void-reason">Mandatory Void Reason</label><textarea id="void-reason" class="textarea" required minlength="3" placeholder="Explain why this finalized record is being voided..."></textarea></div>
          <div class="modal-actions">
            <button type="button" class="btn btn-secondary" data-close-modal="void-log-modal">Cancel</button>
            <button type="submit" class="btn btn-primary">Confirm Void</button>
          </div>
        </form>
      </div>
    </div>
    <script>document.body.dataset.userRole = ${JSON.stringify(req.auth.activeOrg?.role_key || 'staff')};</script>
    <script src="/js/haccp.js"></script>
  `;
  res.send(
    renderAppShell({
      title: 'Temperature Logs — QSR Operations',
      csrfToken: res.locals.csrfToken,
      auth: req.auth,
      activeNav: 'haccp',
      contentHtml,
    })
  );
});

router.get('/kitchen/temperatures', requireAuth, (req, res) => {
  const loc = req.auth.activeLocation;
  const locLabel = loc ? `${loc.store_name} (#${loc.store_number})` : 'No Location Assigned';
  const locOptions = req.auth.locations
    .map(
      (l) =>
        `<option value="${escapeHtml(l.id)}" ${loc?.id === l.id ? 'selected' : ''}>${escapeHtml(l.store_name)}</option>`
    )
    .join('');

  const bodyHtml = `
    <div class="kitchen-shell">
      <header class="kitchen-topbar">
        <div><strong>Temperature Logs</strong> <span class="badge badge-neutral">${escapeHtml(locLabel)}</span></div>
        <div style="display:flex;gap:8px;"><a href="/kitchen" class="btn btn-secondary btn-sm">Kitchen Home</a></div>
      </header>
      <main class="content" style="max-width:720px;">
        <div class="card">
          <form id="haccp-submit-form" data-submission-context="kitchen">
            <div class="form-group"><label class="form-label" for="haccp-location">Location</label><select id="haccp-location" class="select">${locOptions}</select></div>
            <div class="form-group"><label class="form-label" for="haccp-template">Temperature Check</label><select id="haccp-template" class="select"></select></div>
            <p id="haccp-threshold-hint" class="form-hint"></p>
            <div style="display:grid;grid-template-columns:1fr 140px;gap:12px;">
              <div class="form-group"><label class="form-label" for="haccp-reading">Reading</label><input id="haccp-reading" type="number" step="0.1" class="input temp-input" required></div>
              <div class="form-group"><label class="form-label" for="haccp-unit">Unit</label><select id="haccp-unit" class="select" style="min-height:var(--touch-kitchen);"><option value="F">&deg;F</option><option value="C">&deg;C</option></select></div>
            </div>
            <div id="haccp-ca-section" class="card" style="display:none;background:var(--error-bg);border-color:var(--error-text);margin-bottom:16px;">
              <strong style="color:var(--error-text);">OUT OF RANGE — Corrective Action Required</strong>
              <div class="form-group" style="margin-top:12px;"><label class="form-label" for="ca-type">Action Type</label>
                <select id="ca-type" class="select">
                  <option value="Recheck Temperature">Recheck Temperature</option>
                  <option value="Adjust Equipment">Adjust Equipment</option>
                  <option value="Move Product">Move Product</option>
                  <option value="Discard Product">Discard Product</option>
                  <option value="Notify Manager">Notify Manager</option>
                </select>
              </div>
              <div class="form-group"><label class="form-label" for="ca-desc">Description</label><textarea id="ca-desc" class="textarea"></textarea></div>
            </div>
            <button type="submit" class="btn btn-primary btn-kitchen" style="width:100%;">Submit Temperature</button>
          </form>
        </div>
      </main>
    </div>
    <script src="/js/haccp.js"></script>
  `;
  res.send(renderBaseLayout({ title: 'Kitchen Temperature Logs — QSR Operations', csrfToken: res.locals.csrfToken, bodyHtml }));
});

router.get('/corrective-actions', requireAuth, requireRole(['owner', 'gm', 'lead', 'viewer']), (req, res) => {
  const contentHtml = `
    <div class="page-header">
      <h1 class="page-title">Corrective Actions</h1>
      <select id="ca-status-filter" class="select" style="width:auto;min-width:180px;">
        <option value="">All Statuses</option>
        <option value="OPEN">OPEN</option>
        <option value="IN_PROGRESS">IN_PROGRESS</option>
        <option value="RESOLVED">RESOLVED</option>
        <option value="CLOSED">CLOSED</option>
      </select>
    </div>
    <div id="ca-list" class="loading-state">Loading corrective actions...</div>

    <div id="update-ca-modal" class="modal-backdrop" role="dialog" aria-modal="true">
      <div class="modal">
        <h2 class="card-title" style="margin-bottom:16px;">Update Corrective Action</h2>
        <form id="update-ca-form">
          <input type="hidden" id="ca-update-id">
          <div class="form-group"><label class="form-label" for="ca-new-status">Status</label>
            <select id="ca-new-status" class="select">
              <option value="OPEN">OPEN</option>
              <option value="IN_PROGRESS">IN_PROGRESS</option>
              <option value="RESOLVED">RESOLVED</option>
              <option value="CLOSED">CLOSED</option>
            </select>
          </div>
          <div style="display:grid;grid-template-columns:1fr 120px;gap:12px;">
            <div class="form-group"><label class="form-label" for="ca-corrected-reading">Corrected Reading (Optional)</label><input id="ca-corrected-reading" type="number" step="0.1" class="input mono"></div>
            <div class="form-group"><label class="form-label" for="ca-corrected-unit">Unit</label><select id="ca-corrected-unit" class="select"><option value="F">&deg;F</option><option value="C">&deg;C</option></select></div>
          </div>
          <div class="form-group"><label class="form-label" for="ca-resolution-notes">Resolution Notes</label><textarea id="ca-resolution-notes" class="textarea"></textarea></div>
          <div class="modal-actions">
            <button type="button" class="btn btn-secondary" data-close-modal="update-ca-modal">Cancel</button>
            <button type="submit" class="btn btn-primary">Save Update</button>
          </div>
        </form>
      </div>
    </div>
    <script src="/js/corrective-actions.js"></script>
  `;
  res.send(
    renderAppShell({
      title: 'Corrective Actions — QSR Operations',
      csrfToken: res.locals.csrfToken,
      auth: req.auth,
      activeNav: 'corrective-actions',
      contentHtml,
    })
  );
});

router.get('/settings/modules', requireAuth, requireRole(['owner']), (req, res) => {
  const locOptions = req.auth.locations
    .map(
      (l) =>
        `<option value="${escapeHtml(l.id)}" ${req.auth.activeLocation?.id === l.id ? 'selected' : ''}>${escapeHtml(
          l.store_name
        )} (#${escapeHtml(l.store_number)})</option>`
    )
    .join('');

  const contentHtml = `
    <div class="page-header">
      <h1 class="page-title">Settings &gt; Modules</h1>
      <select id="modules-location-select" class="select" style="width:auto;min-width:220px;">${locOptions}</select>
    </div>
    <div id="modules-list" class="loading-state">Loading location modules...</div>
    <script src="/js/modules.js"></script>
  `;
  res.send(
    renderAppShell({
      title: 'Module Settings — QSR Operations',
      csrfToken: res.locals.csrfToken,
      auth: req.auth,
      activeNav: 'modules',
      contentHtml,
    })
  );
});

router.get('/settings/devices', requireAuth, requireRole(['owner', 'gm']), (req, res) => {
  const locOptions = req.auth.locations
    .map(
      (l) =>
        `<option value="${escapeHtml(l.id)}" ${req.auth.activeLocation?.id === l.id ? 'selected' : ''}>${escapeHtml(
          l.store_name
        )} (#${escapeHtml(l.store_number)})</option>`
    )
    .join('');

  const contentHtml = `
    <div class="page-header">
      <h1 class="page-title">Settings &gt; Devices</h1>
      <button type="button" class="btn btn-primary" data-open-modal="register-device-modal">+ Register Device</button>
    </div>

    <div id="device-invite-box" class="card" style="display:none;margin-bottom:20px;border-color:var(--accent);">
      <div class="card-header"><h2 class="card-title">Single-Use Pairing Invitation</h2></div>
      <div style="display:grid;grid-template-columns:240px 1fr;gap:20px;align-items:start;">
        <div style="text-align:center;background:#FFFFFF;padding:12px;border:1px solid var(--border-color);border-radius:var(--radius-control);">
          <img id="invite-qr-img" src="" alt="Single-use QR code for Android tablet pairing" width="216" height="216" style="display:block;margin:0 auto;">
        </div>
        <div>
          <p style="margin:0 0 12px;color:var(--text-secondary);">
            <strong>Pairing Instructions:</strong> Open the camera or QR scanner on your Android tablet to scan this single-use QR code, or open the pairing URL in Android Chrome and enter the manual code as a fallback.
          </p>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
            <div><div class="form-label">Manual Pairing Code (Fallback)</div><div id="invite-manual-code" class="mono" style="font-size:var(--text-2xl);font-weight:700;">—</div></div>
            <div><div class="form-label">Expires At</div><div id="invite-expires" class="mono" style="font-size:var(--text-sm);">—</div></div>
          </div>
          <div style="margin-top:12px;"><div class="form-label">Pairing URL</div><code id="invite-pairing-url" class="mono" style="word-break:break-all;font-size:var(--text-xs);"></code></div>
        </div>
      </div>
    </div>

    <div id="devices-list" class="loading-state">Loading registered devices...</div>

    <div id="register-device-modal" class="modal-backdrop" role="dialog" aria-modal="true">
      <div class="modal">
        <h2 class="card-title" style="margin-bottom:16px;">Register Android / Kitchen Device</h2>
        <form id="register-device-form">
          <div class="form-group"><label class="form-label" for="dev-location">Location</label><select id="dev-location" class="select">${locOptions}</select></div>
          <div class="form-group"><label class="form-label" for="dev-name">Device Name</label><input id="dev-name" class="input" required placeholder="e.g. Line 1 Kitchen Tablet"></div>
          <div class="form-group"><label class="form-label" for="dev-mode">Device Mode</label>
            <select id="dev-mode" class="select">
              <option value="shared">Shared Device Mode (Multiple Staff via PIN)</option>
              <option value="personal">Personal Device Mode</option>
            </select>
          </div>
          <div class="form-group"><label class="form-label" for="dev-expiry">Invitation Expiry (Minutes)</label><input id="dev-expiry" type="number" min="1" max="120" value="15" class="input mono"></div>
          <div class="modal-actions">
            <button type="button" class="btn btn-secondary" data-close-modal="register-device-modal">Cancel</button>
            <button type="submit" class="btn btn-primary">Generate Pairing Invitation</button>
          </div>
        </form>
      </div>
    </div>

    <div id="revoke-device-modal" class="modal-backdrop" role="dialog" aria-modal="true">
      <div class="modal">
        <h2 class="card-title" style="margin-bottom:16px;">Revoke Device</h2>
        <form id="revoke-device-form">
          <input type="hidden" id="revoke-device-id">
          <div class="form-group"><label class="form-label" for="revoke-reason">Revocation Reason</label><input id="revoke-reason" class="input" required placeholder="e.g. Tablet lost or decommissioned"></div>
          <div class="modal-actions">
            <button type="button" class="btn btn-secondary" data-close-modal="revoke-device-modal">Cancel</button>
            <button type="submit" class="btn btn-primary">Revoke Device</button>
          </div>
        </form>
      </div>
    </div>

    <div id="device-activity-modal" class="modal-backdrop" role="dialog" aria-modal="true">
      <div class="modal">
        <h2 class="card-title" style="margin-bottom:16px;">Device Activity History</h2>
        <div id="device-activity-body" class="loading-state">Loading...</div>
        <div class="modal-actions"><button type="button" class="btn btn-secondary" data-close-modal="device-activity-modal">Close</button></div>
      </div>
    </div>
    <script src="/js/devices.js"></script>
  `;
  res.send(
    renderAppShell({
      title: 'Devices — QSR Operations',
      csrfToken: res.locals.csrfToken,
      auth: req.auth,
      activeNav: 'devices',
      contentHtml,
    })
  );
});

router.get('/pair', (req, res) => {
  const bodyHtml = `
    <div class="auth-shell">
      <main class="auth-card">
        <span class="badge badge-info">Device Pairing</span>
        <h1 style="margin:8px 0 4px;font-size:var(--text-2xl);">Pair Kitchen Tablet</h1>
        <p id="pair-status" style="margin:0 0 20px;color:var(--text-secondary);font-size:var(--text-sm);">
          Confirm pairing using your single-use QR invitation or manual pairing code.
        </p>
        <div id="pair-error" class="error-state" style="display:none;margin-bottom:16px;padding:12px;text-align:left;"></div>
        <form id="pair-form">
          <div class="form-group">
            <label class="form-label" for="pair-token">Pairing Token (from QR)</label>
            <input id="pair-token" class="input mono" autocomplete="off" placeholder="Auto-filled from QR URL">
          </div>
          <div class="form-group">
            <label class="form-label" for="pair-code">Or Manual Pairing Code</label>
            <input id="pair-code" class="input mono" autocomplete="off" placeholder="XXXX-XXXX">
          </div>
          <button type="submit" class="btn btn-primary btn-kitchen" style="width:100%;">Confirm Device Pairing</button>
        </form>
      </main>
    </div>
    <script src="/js/pair.js"></script>
  `;
  res.send(renderBaseLayout({ title: 'Pair Device — QSR Operations', csrfToken: res.locals.csrfToken, bodyHtml }));
});

router.get('/kitchen/queue', (req, res) => {
  const bodyHtml = `
    <div class="kitchen-shell">
      <header class="kitchen-topbar">
        <div><strong>Offline Queue &amp; Sync Status</strong></div>
        <div style="display:flex;align-items:center;gap:8px;">
          <span id="kitchen-net-badge" class="badge badge-success">ONLINE</span>
          <span id="kitchen-queue-badge" class="badge badge-neutral">Offline Queue: 0 Pending</span>
          <a href="/kitchen" class="btn btn-secondary btn-sm">Kitchen Home</a>
        </div>
      </header>
      <main class="content">
        <div class="page-header">
          <h1 class="page-title">Synchronization Queue</h1>
          <button type="button" id="retry-sync-btn" class="btn btn-primary btn-kitchen">Retry Sync Now</button>
        </div>
        <div id="device-revoked-banner" class="error-state" style="display:none;margin-bottom:16px;">
          <strong>Device Revoked</strong> — This tablet's credentials have been revoked by an Owner. Pending offline records are preserved for administrative review.
        </div>
        <div id="offline-queue-list" class="loading-state">Loading offline queue...</div>
        <div id="recover-op-modal" class="modal-backdrop" role="dialog" aria-modal="true">
          <div class="modal">
            <h2 class="card-title" style="margin-bottom:12px;">Recover Unattributed Record (Audited)</h2>
            <p style="font-size:var(--text-sm);color:var(--text-secondary);margin-top:0;">
              Assign the responsible employee and provide an audit reason. The original capture timestamp and operation ID are preserved.
            </p>
            <form id="recover-op-form">
              <input type="hidden" id="recover-op-id">
              <div class="form-group"><label class="form-label" for="recover-staff-id">Responsible Employee</label><select id="recover-staff-id" class="select" required></select></div>
              <div class="form-group"><label class="form-label" for="recover-reason">Mandatory Recovery Reason</label><textarea id="recover-reason" class="textarea" required minlength="3" placeholder="Explain why this offline record is being attributed..."></textarea></div>
              <div class="modal-actions">
                <button type="button" class="btn btn-secondary" data-close-modal="recover-op-modal">Cancel</button>
                <button type="submit" class="btn btn-primary">Recover &amp; Sync</button>
              </div>
            </form>
          </div>
        </div>
      </main>
    </div>
    <script src="/js/kitchen-offline.js"></script>
  `;
  res.send(renderBaseLayout({ title: 'Sync Status — QSR Operations', csrfToken: res.locals.csrfToken, bodyHtml }));
});

router.get('/inspector', requireAuth, requirePermission('reports.view'), async (req, res, next) => {
  try {
    const roleKey = req.auth.activeOrg?.role_key || 'viewer';
    const pool = getPool();
    const [{ rows: auditPermRows }, { rows: exportPermRows }] = await Promise.all([
      pool.query('SELECT 1 FROM role_permissions WHERE role_key = $1 AND permission_key = $2', [
        roleKey,
        'audit.view',
      ]),
      pool.query('SELECT 1 FROM role_permissions WHERE role_key = $1 AND permission_key = $2', [
        roleKey,
        'reports.export',
      ]),
    ]);
    const canViewAudit = auditPermRows.length > 0;
    const canExport = exportPermRows.length > 0;
    const canListStaff = roleKey === 'owner' || roleKey === 'gm';

    const locOptions = (req.auth.locations || [])
      .map(
        (l) =>
          `<option value="${escapeHtml(l.id)}">${escapeHtml(l.store_name)} (#${escapeHtml(l.store_number)})</option>`
      )
      .join('');

    const exportControlsHtml = canExport
      ? `<div id="insp-export-controls" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
           <button type="button" id="insp-export-pdf-btn" class="btn btn-primary btn-sm" data-export-kind="pdf">Download PDF</button>
           <button type="button" id="insp-export-temp-csv-btn" class="btn btn-secondary btn-sm" data-export-kind="csv" data-csv-type="temperatures">Export Temperature CSV</button>
           <button type="button" id="insp-export-ca-csv-btn" class="btn btn-secondary btn-sm" data-export-kind="csv" data-csv-type="corrective-actions">Export Corrective Actions CSV</button>
           ${
             canViewAudit
               ? '<button type="button" id="insp-export-audit-csv-btn" class="btn btn-secondary btn-sm" data-export-kind="csv" data-csv-type="audit">Export Audit CSV</button>'
               : ''
           }
         </div>`
      : '';

    const contentHtml = `
      <div id="inspector-root" data-can-view-audit="${canViewAudit ? 'true' : 'false'}" data-can-export="${canExport ? 'true' : 'false'}" data-can-list-staff="${canListStaff ? 'true' : 'false'}">
        <div class="page-header">
          <div>
            <h1 class="page-title">Inspector Compliance Dashboard</h1>
            <p style="margin:4px 0 0;color:var(--text-secondary);font-size:var(--text-sm);">
              Read-only compliance overview. Voided records are excluded from active compliance calculations.
            </p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
            <span id="insp-tz-badge" class="badge badge-neutral mono">TZ: ${escapeHtml(req.auth.activeOrg?.timezone || 'UTC')}</span>
            ${exportControlsHtml}
          </div>
        </div>

        <div class="card" style="margin-bottom:20px;">
          <form id="insp-filters-form" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;align-items:end;">
            <div class="form-group" style="margin:0;">
              <label class="form-label" for="insp-location">Location</label>
              <select id="insp-location" class="select">
                <option value="">All Authorized Locations</option>
                ${locOptions}
              </select>
            </div>
            <div class="form-group" style="margin:0;">
              <label class="form-label" for="insp-preset">Date Range</label>
              <select id="insp-preset" class="select">
                <option value="7">Last 7 days</option>
                <option value="30" selected>Last 30 days</option>
                <option value="60">Last 60 days</option>
                <option value="90">Last 90 days</option>
                <option value="custom">Custom (Max 90d)</option>
              </select>
            </div>
            <div class="form-group" style="margin:0;">
              <label class="form-label" for="insp-start">Start Date</label>
              <input id="insp-start" type="date" class="input mono">
            </div>
            <div class="form-group" style="margin:0;">
              <label class="form-label" for="insp-end">End Date</label>
              <input id="insp-end" type="date" class="input mono">
            </div>
            <div class="form-group" style="margin:0;">
              <label class="form-label" for="insp-staff">Employee</label>
              <select id="insp-staff" class="select"><option value="">All Employees</option></select>
            </div>
            <div class="form-group" style="margin:0;">
              <label class="form-label" for="insp-result">Result Status</label>
              <select id="insp-result" class="select">
                <option value="">All Results</option>
                <option value="PASS">PASS</option>
                <option value="OUT_OF_RANGE">OUT_OF_RANGE</option>
              </select>
            </div>
            <div class="form-group" style="margin:0;">
              <label class="form-label" for="insp-record-status">Record Status</label>
              <select id="insp-record-status" class="select">
                <option value="">All Record Statuses</option>
                <option value="finalized">FINALIZED</option>
                <option value="amended">AMENDED</option>
                <option value="voided">VOIDED</option>
              </select>
            </div>
            <div class="form-group" style="margin:0;">
              <label class="form-label" for="insp-limit">Page Size</label>
              <select id="insp-limit" class="select mono">
                <option value="25">25</option>
                <option value="50" selected>50</option>
                <option value="100">100</option>
                <option value="200">200</option>
              </select>
            </div>
            <div>
              <button type="submit" class="btn btn-primary" style="width:100%;">Apply Filters</button>
            </div>
          </form>
        </div>

        <div id="insp-summary-cards" class="grid-cards">
          <div class="card"><div class="metric-label">Total Readings</div><div id="kpi-total" class="metric-value">—</div></div>
          <div class="card"><div class="metric-label">Active Readings</div><div id="kpi-active" class="metric-value">—</div></div>
          <div class="card"><div class="metric-label">PASS Count</div><div id="kpi-pass" class="metric-value">—</div></div>
          <div class="card"><div class="metric-label">OUT_OF_RANGE</div><div id="kpi-oor" class="metric-value">—</div></div>
          <div class="card"><div class="metric-label">Voided Count</div><div id="kpi-voided" class="metric-value">—</div></div>
          <div class="card"><div class="metric-label">Amended Count</div><div id="kpi-amended" class="metric-value">—</div></div>
          <div class="card"><div class="metric-label">Records With Amendment History</div><div id="kpi-amend-history" class="metric-value">—</div></div>
          <div class="card"><div class="metric-label">Active Compliance %</div><div id="kpi-pct" class="metric-value">—</div></div>
          <div class="card"><div class="metric-label">Open Corrective Actions</div><div id="kpi-ca-open" class="metric-value">—</div></div>
          <div class="card"><div class="metric-label">Resolved Corrective Actions</div><div id="kpi-ca-resolved" class="metric-value">—</div></div>
        </div>

        <div style="display:flex;gap:8px;margin-bottom:16px;flex-wrap:wrap;" role="tablist" aria-label="Inspector Report Sections">
          <button type="button" class="btn btn-primary" data-insp-tab="temperatures">Temperature History</button>
          <button type="button" class="btn btn-secondary" data-insp-tab="corrective">Corrective Actions</button>
          ${canViewAudit ? '<button type="button" class="btn btn-secondary" data-insp-tab="audit">Audit Trail</button>' : ''}
        </div>

        <section id="insp-section-temperatures">
          <div id="insp-temp-list" class="loading-state">Loading temperature history...</div>
        </section>

        <section id="insp-section-corrective" style="display:none;">
          <div id="insp-ca-list" class="loading-state">Loading corrective actions...</div>
        </section>

        ${
          canViewAudit
            ? `<section id="insp-section-audit" style="display:none;">
                <div id="insp-audit-list" class="loading-state">Loading audit trail...</div>
              </section>`
            : ''
        }

        <div style="display:flex;align-items:center;justify-content:space-between;margin-top:16px;gap:12px;flex-wrap:wrap;">
          <div id="insp-page-info" class="mono" style="font-size:var(--text-sm);color:var(--text-secondary);">Page 1</div>
          <div style="display:flex;gap:8px;">
            <button type="button" id="insp-prev-btn" class="btn btn-secondary btn-sm" disabled>Previous</button>
            <button type="button" id="insp-next-btn" class="btn btn-secondary btn-sm" disabled>Next</button>
          </div>
        </div>
      </div>
      <script src="/js/inspector.js"></script>
    `;

    return res.send(
      renderAppShell({
        title: 'Inspector Dashboard — QSR Operations',
        csrfToken: res.locals.csrfToken,
        auth: req.auth,
        activeNav: 'inspector',
        contentHtml,
      })
    );
  } catch (err) {
    return next(err);
  }
});

router.get('/kitchen', requireAuth, (req, res) => {
  const loc = req.auth.activeLocation;
  const locLabel = loc ? `${loc.store_name} (#${loc.store_number})` : 'No Location Assigned';
  const bodyHtml = `
    <div class="kitchen-shell">
      <header class="kitchen-topbar">
        <div>
          <strong>QSR Operations</strong>
          <span class="badge badge-neutral" style="margin-left:8px;">${escapeHtml(locLabel)}</span>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <span id="kitchen-net-badge" class="badge badge-success">ONLINE</span>
          <span id="kitchen-queue-badge" class="badge badge-neutral">Offline Queue: 0 Pending</span>
          <a href="/dashboard" class="btn btn-secondary btn-sm">Exit Kitchen</a>
        </div>
      </header>
      <nav class="kitchen-nav" aria-label="Kitchen Tablet Navigation">
        <a href="/kitchen/temperatures" class="kitchen-nav-btn active">Temperature Logs</a>
        <a href="#checklists" class="kitchen-nav-btn">Daily Checklists</a>
        <a href="#labels" class="kitchen-nav-btn">Date Labels</a>
        <a href="/corrective-actions" class="kitchen-nav-btn">Corrective Actions</a>
        <a href="#tasks" class="kitchen-nav-btn">Tasks Due</a>
        <a href="/kitchen/queue" class="kitchen-nav-btn">Sync Status</a>
      </nav>
      <main class="content">
        <div id="device-revoked-banner" class="error-state" style="display:none;margin-bottom:16px;">
          <strong>Device Revoked</strong> — Contact your Owner or Manager.
        </div>
        <div class="card" style="margin-bottom:16px;">
          <div class="card-header">
            <h2 class="card-title">Shared Device Staff Identification</h2>
            <span id="kitchen-staff-banner" class="badge badge-neutral">No Staff Identified (PIN Required)</span>
          </div>
          <form id="shared-pin-form" style="display:grid;grid-template-columns:220px auto auto;gap:12px;align-items:end;">
            <div class="form-group" style="margin:0;"><label class="form-label" for="pin-code-input">4-Digit Employee PIN</label><input id="pin-code-input" type="password" inputmode="numeric" pattern="\\d{4}" maxlength="4" class="input mono pin-display" placeholder="••••" required autocomplete="off"></div>
            <button type="submit" class="btn btn-primary btn-kitchen">Identify</button>
            <button type="button" id="switch-staff-btn" class="btn btn-secondary btn-kitchen">Switch Staff</button>
          </form>
        </div>
        <div class="card">
          <div class="card-header"><h2 class="card-title">Kitchen Operations</h2></div>
          <p style="color:var(--text-secondary);margin:0;">Tap <strong>Temperature Logs</strong> above to submit HACCP readings for ${escapeHtml(locLabel)}, or <strong>Sync Status</strong> to inspect the offline queue.</p>
        </div>
      </main>
    </div>
    <script src="/js/kitchen-offline.js"></script>
  `;
  res.send(renderBaseLayout({ title: 'Kitchen Tablet — QSR Operations', csrfToken: res.locals.csrfToken, bodyHtml }));
});

module.exports = router;
