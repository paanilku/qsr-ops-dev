'use strict';

document.addEventListener('DOMContentLoaded', () => {
  const listEl = document.getElementById('ca-list');
  const statusFilter = document.getElementById('ca-status-filter');

  function escapeText(str) {
    const d = document.createElement('div');
    d.textContent = str == null ? '' : String(str);
    return d.innerHTML;
  }

  async function loadCorrectiveActions() {
    if (!listEl) return;
    const status = statusFilter?.value || '';
    try {
      const data = await window.QSROps.apiFetch(`/api/corrective-actions${status ? `?status=${status}` : ''}`);
      const items = data.correctiveActions || [];
      if (!items.length) {
        listEl.className = 'empty-state';
        listEl.textContent = 'No corrective actions match the selected filter.';
        return;
      }
      listEl.className = 'table-wrap';
      listEl.innerHTML = `<table class="table">
        <thead><tr><th>Location</th><th>Template</th><th>Original Reading</th><th>Action Type</th><th>Description</th><th>Status</th><th>Actions</th></tr></thead>
        <tbody>${items
          .map((ca) => {
            const st = String(ca.status || 'OPEN').toUpperCase();
            const badge =
              st === 'CLOSED' || st === 'RESOLVED'
                ? 'badge-success'
                : st === 'IN_PROGRESS'
                ? 'badge-warning'
                : 'badge-error';
            return `<tr>
              <td>${escapeText(ca.store_name)}</td>
              <td>${escapeText(ca.template_name)}</td>
              <td class="mono">${escapeText(ca.original_reading ?? ca.reading_value)} &deg;${escapeText(ca.original_unit || ca.measurement_unit)}</td>
              <td>${escapeText(ca.action_type || '—')}</td>
              <td>${escapeText(ca.action_taken)}</td>
              <td><span class="badge ${badge}">${escapeText(st)}</span></td>
              <td><button type="button" class="btn btn-secondary btn-sm" data-update-ca="${ca.id}">Update</button></td>
            </tr>`;
          })
          .join('')}</tbody></table>`;
    } catch (err) {
      listEl.className = 'error-state';
      listEl.textContent = err.message;
    }
  }

  statusFilter?.addEventListener('change', loadCorrectiveActions);

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-update-ca]');
    if (btn) {
      document.getElementById('ca-update-id').value = btn.dataset.updateCa;
      window.QSROps.openModal('update-ca-modal');
    }
  });

  document.getElementById('update-ca-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('ca-update-id').value;
    try {
      await window.QSROps.apiFetch(`/api/corrective-actions/${id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: document.getElementById('ca-new-status').value,
          correctedReading: document.getElementById('ca-corrected-reading').value,
          correctedUnit: document.getElementById('ca-corrected-unit').value,
          resolutionNotes: document.getElementById('ca-resolution-notes').value,
        }),
      });
      window.QSROps.closeModal('update-ca-modal');
      e.target.reset();
      window.QSROps.showToast('Corrective action updated.', 'success');
      loadCorrectiveActions();
    } catch (err) {
      window.QSROps.showToast(err.message, 'error');
    }
  });

  loadCorrectiveActions();
});
