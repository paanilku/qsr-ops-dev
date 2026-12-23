'use strict';

document.addEventListener('DOMContentLoaded', () => {
  const cgList = document.getElementById('content-groups-list');
  const tplList = document.getElementById('templates-list');
  const cgSelect = document.getElementById('tpl-group');
  const assignLocsBox = document.getElementById('assign-locations-list');
  let cachedLocations = [];

  async function loadAll() {
    try {
      const [cgData, tplData, locData] = await Promise.all([
        window.QSROps.apiFetch('/api/content-groups'),
        window.QSROps.apiFetch('/api/templates'),
        window.QSROps.apiFetch('/api/locations'),
      ]);
      cachedLocations = locData.locations || [];
      renderContentGroups(cgData.contentGroups || []);
      renderTemplates(tplData.templates || []);
      if (cgSelect) {
        cgSelect.innerHTML =
          '<option value="">None</option>' +
          (cgData.contentGroups || [])
            .filter((g) => g.status === 'active')
            .map((g) => `<option value="${g.id}">${escapeText(g.name)}</option>`)
            .join('');
      }
    } catch (err) {
      window.QSROps.showToast(err.message, 'error');
    }
  }

  function escapeText(str) {
    const d = document.createElement('div');
    d.textContent = str == null ? '' : String(str);
    return d.innerHTML;
  }

  function renderContentGroups(groups) {
    if (!cgList) return;
    if (!groups.length) {
      cgList.className = 'empty-state';
      cgList.textContent = 'No content groups yet. Create one to organize reusable templates.';
      return;
    }
    cgList.className = 'table-wrap';
    cgList.innerHTML = `<table class="table">
      <thead><tr><th>Group Name</th><th>Description</th><th>Templates</th><th>Status</th><th>Actions</th></tr></thead>
      <tbody>${groups
        .map(
          (g) => `<tr>
            <td><strong>${escapeText(g.name)}</strong></td>
            <td>${escapeText(g.description || '—')}</td>
            <td class="mono">${g.template_count || 0}</td>
            <td><span class="badge ${g.status === 'active' ? 'badge-success' : 'badge-neutral'}">${escapeText(g.status)}</span></td>
            <td>${
              g.status === 'active'
                ? `<button type="button" class="btn btn-secondary btn-sm" data-archive-group="${g.id}">Archive</button>`
                : '—'
            }</td>
          </tr>`
        )
        .join('')}</tbody></table>`;
  }

  function renderTemplates(templates) {
    if (!tplList) return;
    if (!templates.length) {
      tplList.className = 'empty-state';
      tplList.textContent = 'No templates created yet. Create a temperature template and publish it.';
      return;
    }
    tplList.className = 'table-wrap';
    tplList.innerHTML = `<table class="table">
      <thead><tr><th>Template</th><th>Group</th><th>Version</th><th>Threshold</th><th>Assigned Stores</th><th>Status</th><th>Actions</th></tr></thead>
      <tbody>${templates
        .map((t) => {
          const schema = t.schema_definition || {};
          const th = schema.threshold || {};
          const thText = `${th.mode || ''} (${th.min ?? ''}${th.min != null && th.max != null ? '–' : ''}${th.max ?? ''}${th.target ?? ''} ${schema.unit || ''})`;
          const locs = (t.assigned_locations || []).map((l) => l.store_name).join(', ') || 'Unassigned';
          const badge =
            t.status === 'published'
              ? 'badge-success'
              : t.status === 'draft'
              ? 'badge-warning'
              : 'badge-neutral';
          return `<tr>
            <td><strong>${escapeText(t.name)}</strong><div style="font-size:var(--text-xs);color:var(--text-muted);">${escapeText(schema.measurementType || t.category)}</div></td>
            <td>${escapeText(t.content_group_name || '—')}</td>
            <td class="mono">v${t.version_number || 1}</td>
            <td class="mono">${escapeText(thText)}</td>
            <td>${escapeText(locs)}</td>
            <td><span class="badge ${badge}">${escapeText(t.status)}</span></td>
            <td style="display:flex;gap:6px;flex-wrap:wrap;">
              ${t.status === 'draft' ? `<button type="button" class="btn btn-primary btn-sm" data-publish-tpl="${t.id}">Publish</button>` : ''}
              ${t.status === 'published' ? `<button type="button" class="btn btn-secondary btn-sm" data-assign-tpl="${t.id}">Assign</button>` : ''}
              ${t.status !== 'archived' ? `<button type="button" class="btn btn-ghost btn-sm" data-archive-tpl="${t.id}">Archive</button>` : ''}
            </td>
          </tr>`;
        })
        .join('')}</tbody></table>`;
  }

  document.getElementById('add-group-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await window.QSROps.apiFetch('/api/content-groups', {
        method: 'POST',
        body: JSON.stringify({
          name: document.getElementById('cg-name').value,
          description: document.getElementById('cg-desc').value,
        }),
      });
      window.QSROps.closeModal('add-group-modal');
      e.target.reset();
      window.QSROps.showToast('Content group created.', 'success');
      loadAll();
    } catch (err) {
      window.QSROps.showToast(err.message, 'error');
    }
  });

  document.getElementById('add-template-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await window.QSROps.apiFetch('/api/templates', {
        method: 'POST',
        body: JSON.stringify({
          contentGroupId: document.getElementById('tpl-group').value || null,
          name: document.getElementById('tpl-name').value,
          category: document.getElementById('tpl-type').value,
          description: document.getElementById('tpl-desc').value,
          schemaDefinition: {
            measurementType: document.getElementById('tpl-type').value,
            unit: document.getElementById('tpl-unit').value,
            threshold: {
              mode: document.getElementById('tpl-mode').value,
              min: document.getElementById('tpl-min').value,
              max: document.getElementById('tpl-max').value,
              target: document.getElementById('tpl-target').value,
              tolerance: document.getElementById('tpl-tol').value || 0,
            },
          },
        }),
      });
      window.QSROps.closeModal('add-template-modal');
      e.target.reset();
      window.QSROps.showToast('Draft template created.', 'success');
      loadAll();
    } catch (err) {
      window.QSROps.showToast(err.message, 'error');
    }
  });

  document.addEventListener('click', async (e) => {
    const pubBtn = e.target.closest('[data-publish-tpl]');
    if (pubBtn) {
      try {
        await window.QSROps.apiFetch(`/api/templates/${pubBtn.dataset.publishTpl}/publish`, { method: 'POST' });
        window.QSROps.showToast('Template published.', 'success');
        loadAll();
      } catch (err) {
        window.QSROps.showToast(err.message, 'error');
      }
      return;
    }

    const archTplBtn = e.target.closest('[data-archive-tpl]');
    if (archTplBtn) {
      try {
        await window.QSROps.apiFetch(`/api/templates/${archTplBtn.dataset.archiveTpl}/archive`, { method: 'POST' });
        window.QSROps.showToast('Template archived.', 'success');
        loadAll();
      } catch (err) {
        window.QSROps.showToast(err.message, 'error');
      }
      return;
    }

    const archGrpBtn = e.target.closest('[data-archive-group]');
    if (archGrpBtn) {
      try {
        await window.QSROps.apiFetch(`/api/content-groups/${archGrpBtn.dataset.archiveGroup}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: 'archived' }),
        });
        window.QSROps.showToast('Content group archived.', 'success');
        loadAll();
      } catch (err) {
        window.QSROps.showToast(err.message, 'error');
      }
      return;
    }

    const assignBtn = e.target.closest('[data-assign-tpl]');
    if (assignBtn && assignLocsBox) {
      document.getElementById('assign-tpl-id').value = assignBtn.dataset.assignTpl;
      assignLocsBox.innerHTML = cachedLocations.length
        ? cachedLocations
            .map(
              (l) =>
                `<label style="display:flex;align-items:center;gap:8px;padding:6px 0;"><input type="checkbox" name="assign-loc" value="${l.id}"> ${escapeText(l.store_name)} (#${escapeText(l.store_number)})</label>`
            )
            .join('')
        : '<div class="empty-state">No active locations available.</div>';
      window.QSROps.openModal('assign-template-modal');
    }
  });

  document.getElementById('assign-template-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const tplId = document.getElementById('assign-tpl-id').value;
    const locationIds = Array.from(document.querySelectorAll('input[name="assign-loc"]:checked')).map((el) => el.value);
    try {
      await window.QSROps.apiFetch(`/api/templates/${tplId}/assign`, {
        method: 'PUT',
        body: JSON.stringify({ locationIds }),
      });
      window.QSROps.closeModal('assign-template-modal');
      window.QSROps.showToast('Locations assigned.', 'success');
      loadAll();
    } catch (err) {
      window.QSROps.showToast(err.message, 'error');
    }
  });

  loadAll();
});
