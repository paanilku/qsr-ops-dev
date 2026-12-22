'use strict';

const express = require('express');
const { isInitialized } = require('../services/setupService');
const { requireAuth, requireRole } = require('../middleware/auth');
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
            (SELECT COUNT(*)::int FROM corrective_actions WHERE organization_id = $1 AND status IN ('open', 'escalated')) AS open_corrective_actions`,
          [orgId]
        )
      : { rows: [{ active_locations: 0, active_staff: 0, active_devices: 0, open_corrective_actions: 0 }] };

    const m = rows[0];
    const contentHtml = `
      <div class="page-header">
        <h1 class="page-title">Organization Dashboard</h1>
        <a href="/locations" class="btn btn-primary">Manage Locations</a>
      </div>
      <div class="grid-cards">
        <div class="card"><div class="metric-label">Active Locations</div><div class="metric-value">${m.active_locations}</div></div>
        <div class="card"><div class="metric-label">Active Staff</div><div class="metric-value">${m.active_staff}</div></div>
        <div class="card"><div class="metric-label">Active Devices</div><div class="metric-value">${m.active_devices}</div></div>
        <div class="card"><div class="metric-label">Open Corrective Actions</div><div class="metric-value">${m.open_corrective_actions}</div></div>
      </div>
      <div class="card">
        <div class="card-header"><h2 class="card-title">Getting Started</h2></div>
        <p style="color:var(--text-secondary);margin:0;">
          Create your first restaurant location under <a href="/locations">Locations</a>, add staff and 4-digit PINs under <a href="/staff">Staff &amp; PINs</a>, and review role permissions under <a href="/roles">Roles &amp; Permissions</a>.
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

router.get('/manager', requireAuth, requireRole(['owner', 'gm', 'lead']), (req, res) => {
  const loc = req.auth.activeLocation;
  const locLabel = loc ? `${loc.store_name} (#${loc.store_number})` : 'No Location Selected';
  const contentHtml = `
    <div class="page-header">
      <h1 class="page-title">Manager Dashboard — ${escapeHtml(locLabel)}</h1>
    </div>
    <div class="grid-cards">
      <div class="card"><div class="metric-label">Tasks Due Today</div><div class="metric-value">0</div></div>
      <div class="card"><div class="metric-label">Overdue Tasks</div><div class="metric-value">0</div></div>
      <div class="card"><div class="metric-label">Missed Temp Checks</div><div class="metric-value">0</div></div>
      <div class="card"><div class="metric-label">Unresolved Exceptions</div><div class="metric-value">0</div></div>
    </div>
    <div class="empty-state">
      Operational logs and corrective actions will appear here once Milestone 2 (HACCP &amp; Checklists) is active and records are submitted.
    </div>
  `;
  res.send(
    renderAppShell({
      title: 'Manager Dashboard — QSR Operations',
      csrfToken: res.locals.csrfToken,
      auth: req.auth,
      activeNav: 'manager',
      contentHtml,
    })
  );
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
    <script>
      async function loadStaff() {
        const container = document.getElementById('staff-list');
        try {
          const data = await window.QSROps.apiFetch('/api/staff');
          if (!data.staff.length) {
            container.className = 'empty-state';
            container.textContent = 'No staff members found.';
            return;
          }
          container.className = 'table-wrap';
          const rows = data.staff.map(s => {
            const locs = (s.assignments || []).map(a => a.store_name + ' (' + a.role_key + ')').join(', ') || 'Org-level';
            return '<tr><td><strong>' + s.first_name + ' ' + s.last_name + '</strong></td><td class="mono">' + s.initials + '</td><td>' + locs + '</td><td><span class="badge ' + (s.is_active ? 'badge-success' : 'badge-neutral') + '">' + (s.is_active ? 'Active' : 'Inactive') + '</span></td></tr>';
          }).join('');
          container.innerHTML = '<table class="table"><thead><tr><th>Name</th><th>Initials</th><th>Assignments</th><th>Status</th></tr></thead><tbody>' + rows + '</tbody></table>';
        } catch (err) {
          container.className = 'error-state';
          container.textContent = err.message;
        }
      }
      document.getElementById('add-staff-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const locId = document.getElementById('st-loc').value;
        const roleKey = document.getElementById('st-role').value;
        const assignments = locId ? [{ locationId: locId, roleKey }] : [];
        try {
          await window.QSROps.apiFetch('/api/staff', {
            method: 'POST',
            body: JSON.stringify({
              firstName: document.getElementById('st-first').value,
              lastName: document.getElementById('st-last').value,
              initials: document.getElementById('st-init').value,
              pin: document.getElementById('st-pin').value,
              assignments,
            }),
          });
          window.QSROps.closeModal('add-staff-modal');
          loadStaff();
          window.QSROps.showToast('Staff member added.', 'success');
        } catch (err) {
          window.QSROps.showToast(err.message, 'error');
        }
      });
      loadStaff();
    </script>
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
        <div style="display:flex;align-items:center;gap:8px;">
          <span class="badge badge-success">ONLINE</span>
          <a href="/dashboard" class="btn btn-secondary btn-sm">Exit Kitchen</a>
        </div>
      </header>
      <nav class="kitchen-nav" aria-label="Kitchen Tablet Navigation">
        <a href="#temps" class="kitchen-nav-btn active">Temperature Logs</a>
        <a href="#checklists" class="kitchen-nav-btn">Daily Checklists</a>
        <a href="#labels" class="kitchen-nav-btn">Date Labels</a>
        <a href="#corrective" class="kitchen-nav-btn">Corrective Actions</a>
        <a href="#tasks" class="kitchen-nav-btn">Tasks Due</a>
        <a href="#sync" class="kitchen-nav-btn">Sync Status</a>
      </nav>
      <main class="content">
        <div class="empty-state">
          Kitchen Tablet touch shell is ready. Operational HACCP Temperature Logs and Offline Sync will be activated in Milestones 2 and 3.
        </div>
      </main>
    </div>
  `;
  res.send(renderBaseLayout({ title: 'Kitchen Tablet — QSR Operations', csrfToken: res.locals.csrfToken, bodyHtml }));
});

module.exports = router;
