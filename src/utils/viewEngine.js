'use strict';

function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderBaseLayout({ title, csrfToken = '', bodyHtml, bodyClass = '' }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="csrf-token" content="${escapeHtml(csrfToken)}">
  <meta name="theme-color" content="#DC2626">
  <title>${escapeHtml(title)}</title>
  <link rel="manifest" href="/manifest.json">
  <link rel="icon" href="/icons/icon.svg" type="image/svg+xml">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@500;600;700&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="/css/tokens.css">
  <link rel="stylesheet" href="/css/components.css">
  <link rel="stylesheet" href="/css/layout.css">
</head>
<body class="${escapeHtml(bodyClass)}">
  ${bodyHtml}
  <div id="toast-container" class="toast-container" aria-live="polite"></div>
  <script src="/js/app.js"></script>
  <script src="/offline-sync.js"></script>
</body>
</html>`;
}

function renderAppShell({ title, csrfToken, auth, activeNav, contentHtml }) {
  const orgName = auth?.activeOrg?.organization_name || 'No Organization';
  const roleKey = auth?.activeOrg?.role_key || 'staff';
  const userName = auth?.user ? `${auth.user.first_name} ${auth.user.last_name}` : '';
  const initials = auth?.user?.initials || '';

  const locationOptions = (auth?.locations || [])
    .map(
      (loc) =>
        `<option value="${escapeHtml(loc.id)}" ${
          auth.activeLocation && auth.activeLocation.id === loc.id ? 'selected' : ''
        }>${escapeHtml(loc.store_name)} (#${escapeHtml(loc.store_number)})</option>`
    )
    .join('');

  const navItems = [
    { key: 'dashboard', href: '/dashboard', label: 'Dashboard', roles: ['owner', 'gm', 'lead', 'staff', 'viewer'] },
    { key: 'manager', href: '/manager', label: 'Manager View', roles: ['owner', 'gm', 'lead'] },
    { key: 'inspector', href: '/inspector', label: 'Inspector View', roles: ['owner', 'gm', 'inspector', 'viewer'] },
    { key: 'haccp', href: '/haccp', label: 'Temperature Logs', roles: ['owner', 'gm', 'lead', 'staff', 'viewer'] },
    { key: 'corrective-actions', href: '/corrective-actions', label: 'Corrective Actions', roles: ['owner', 'gm', 'lead', 'viewer'] },
    { key: 'content-groups', href: '/content-groups', label: 'Content Groups', roles: ['owner', 'gm'] },
    { key: 'locations', href: '/locations', label: 'Locations', roles: ['owner'] },
    { key: 'staff', href: '/staff', label: 'Staff & PINs', roles: ['owner', 'gm'] },
    { key: 'devices', href: '/settings/devices', label: 'Settings > Devices', roles: ['owner', 'gm'] },
    { key: 'modules', href: '/settings/modules', label: 'Settings > Modules', roles: ['owner'] },
    { key: 'roles', href: '/roles', label: 'Roles & Permissions', roles: ['owner', 'gm'] },
    { key: 'kitchen', href: '/kitchen', label: 'Kitchen Tablet', roles: ['owner', 'gm', 'lead', 'staff'] },
  ];

  const navHtml = navItems
    .filter((item) => item.roles.includes(roleKey))
    .map(
      (item) =>
        `<a href="${item.href}" class="nav-link ${activeNav === item.key ? 'active' : ''}">${escapeHtml(item.label)}</a>`
    )
    .join('');

  const bodyHtml = `
    <div class="app-shell">
      <aside class="sidebar" aria-label="Primary Navigation">
        <div class="brand-header">
          <span class="brand-title">QSR Operations</span>
          <span class="brand-subtitle">${escapeHtml(orgName)}</span>
        </div>
        <nav style="display:flex;flex-direction:column;gap:4px;">
          ${navHtml}
        </nav>
        <div style="margin-top:auto;padding-top:16px;border-top:1px solid var(--border-color);">
          <div style="font-size:var(--text-sm);font-weight:600;">${escapeHtml(userName)} <span class="badge badge-neutral mono">${escapeHtml(initials)}</span></div>
          <div style="font-size:var(--text-xs);color:var(--text-muted);margin-bottom:12px;">Role: ${escapeHtml(roleKey.toUpperCase())}</div>
          <button type="button" id="logout-btn" class="btn btn-secondary btn-sm" style="width:100%;">Sign Out</button>
        </div>
      </aside>
      <div class="main-area">
        <header class="topbar">
          <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;">
            <label for="location-switcher" class="form-label" style="margin:0;">Active Location:</label>
            <select id="location-switcher" class="select" style="width:auto;min-width:220px;" ${
              (auth?.locations || []).length === 0 ? 'disabled' : ''
            }>
              ${locationOptions || '<option value="">No locations created yet</option>'}
            </select>
          </div>
          <div class="offline-banner badge-success">
            <span>ONLINE</span>
          </div>
        </header>
        <main class="content">
          ${contentHtml}
        </main>
      </div>
    </div>
    <script>
      document.addEventListener('DOMContentLoaded', () => {
        const logoutBtn = document.getElementById('logout-btn');
        if (logoutBtn) {
          logoutBtn.addEventListener('click', async () => {
            await window.QSROps.apiFetch('/api/auth/logout', { method: 'POST' });
            window.location.href = '/login';
          });
        }
        const locSwitcher = document.getElementById('location-switcher');
        if (locSwitcher) {
          locSwitcher.addEventListener('change', async (e) => {
            if (!e.target.value) return;
            await window.QSROps.apiFetch('/api/auth/switch-location', {
              method: 'POST',
              body: JSON.stringify({ locationId: e.target.value }),
            });
            window.location.reload();
          });
        }
      });
    </script>
  `;

  return renderBaseLayout({ title, csrfToken, bodyHtml });
}

module.exports = {
  escapeHtml,
  renderBaseLayout,
  renderAppShell,
};
