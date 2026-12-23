'use strict';

document.addEventListener('DOMContentLoaded', () => {
  const listEl = document.getElementById('modules-list');
  const locSelect = document.getElementById('modules-location-select');

  function escapeText(str) {
    const d = document.createElement('div');
    d.textContent = str == null ? '' : String(str);
    return d.innerHTML;
  }

  async function loadModules() {
    if (!listEl || !locSelect?.value) return;
    try {
      const data = await window.QSROps.apiFetch(`/api/modules?locationId=${locSelect.value}`);
      const modules = data.modules || [];
      if (!modules.length) {
        listEl.className = 'empty-state';
        listEl.textContent = 'No modules registered.';
        return;
      }
      listEl.className = 'table-wrap';
      listEl.innerHTML = `<table class="table">
        <thead><tr><th>Module</th><th>Description</th><th>Status</th><th>Action</th></tr></thead>
        <tbody>${modules
          .map((m) => {
            const enabled = m.is_enabled === true;
            return `<tr>
              <td><strong>${escapeText(m.display_name)}</strong><div class="mono" style="font-size:var(--text-xs);color:var(--text-muted);">${escapeText(m.module_key)}</div></td>
              <td>${escapeText(m.description)}</td>
              <td><span class="badge ${enabled ? 'badge-success' : 'badge-neutral'}">${enabled ? 'ENABLED' : 'DISABLED'}</span></td>
              <td>
                <button type="button" class="btn ${enabled ? 'btn-secondary' : 'btn-primary'} btn-sm"
                  data-toggle-module="${escapeText(m.module_key)}" data-next-state="${!enabled}">
                  ${enabled ? 'Disable' : 'Enable'}
                </button>
              </td>
            </tr>`;
          })
          .join('')}</tbody></table>`;
    } catch (err) {
      listEl.className = 'error-state';
      listEl.textContent = err.message;
    }
  }

  locSelect?.addEventListener('change', loadModules);

  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-toggle-module]');
    if (!btn || !locSelect?.value) return;
    const moduleKey = btn.dataset.toggleModule;
    const isEnabled = btn.dataset.nextState === 'true';
    try {
      await window.QSROps.apiFetch(`/api/locations/${locSelect.value}/modules/${moduleKey}`, {
        method: 'PUT',
        body: JSON.stringify({ isEnabled }),
      });
      window.QSROps.showToast(`Module ${moduleKey} ${isEnabled ? 'enabled' : 'disabled'}.`, 'success');
      loadModules();
    } catch (err) {
      window.QSROps.showToast(err.message, 'error');
    }
  });

  loadModules();
});
