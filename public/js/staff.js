'use strict';

document.addEventListener('DOMContentLoaded', () => {
  let loadedStaff = [];
  let orgLocations = [];
  try {
    const rawLocs = document.getElementById('org-locations-data')?.textContent;
    if (rawLocs) orgLocations = JSON.parse(rawLocs);
  } catch (_) {}

  function escapeText(str) {
    const d = document.createElement('div');
    d.textContent = str == null ? '' : String(str);
    return d.innerHTML;
  }

  async function loadStaff() {
    const container = document.getElementById('staff-list');
    if (!container) return;
    try {
      const data = await window.QSROps.apiFetch('/api/staff');
      loadedStaff = data.staff || [];
      if (!loadedStaff.length) {
        container.className = 'empty-state';
        container.textContent = 'No staff members found.';
        return;
      }
      container.className = 'table-wrap';
      const rows = loadedStaff
        .map((s) => {
          const locs =
            (s.assignments || []).map((a) => `${a.store_name} (${a.role_key})`).join(', ') || 'Unassigned';
          const statusBtn = s.is_active
            ? `<button type="button" class="btn btn-ghost btn-sm" data-toggle-staff-status="${s.id}" data-next-active="false">Deactivate</button>`
            : `<button type="button" class="btn btn-secondary btn-sm" data-toggle-staff-status="${s.id}" data-next-active="true">Activate</button>`;
          return `<tr>
            <td><strong>${escapeText(s.first_name)} ${escapeText(s.last_name)}</strong></td>
            <td class="mono">${escapeText(s.initials)}</td>
            <td>${escapeText(locs)}</td>
            <td><span class="badge ${s.is_active ? 'badge-success' : 'badge-neutral'}">${
            s.is_active ? 'Active' : 'Inactive'
          }</span></td>
            <td style="display:flex;gap:6px;flex-wrap:wrap;">
              <button type="button" class="btn btn-secondary btn-sm" data-edit-staff="${s.id}">Edit</button>
              <button type="button" class="btn btn-secondary btn-sm" data-reset-pin="${s.id}">Reset PIN</button>
              <button type="button" class="btn btn-secondary btn-sm" data-manage-assignments="${s.id}">Assignments</button>
              ${statusBtn}
            </td>
          </tr>`;
        })
        .join('');
      container.innerHTML = `<table class="table"><thead><tr><th>Name</th><th>Initials</th><th>Assignments</th><th>Status</th><th>Actions</th></tr></thead><tbody>${rows}</tbody></table>`;
    } catch (err) {
      container.className = 'error-state';
      container.textContent = err.message;
    }
  }

  document.getElementById('add-staff-form')?.addEventListener('submit', async (e) => {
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
      e.target.reset();
      loadStaff();
      window.QSROps.showToast('Staff member added.', 'success');
    } catch (err) {
      window.QSROps.showToast(err.message, 'error');
    }
  });

  document.addEventListener('click', async (e) => {
    const editBtn = e.target.closest('[data-edit-staff]');
    if (editBtn) {
      const s = loadedStaff.find((x) => x.id === editBtn.dataset.editStaff);
      if (!s) return;
      document.getElementById('edit-st-id').value = s.id;
      document.getElementById('edit-st-first').value = s.first_name;
      document.getElementById('edit-st-last').value = s.last_name;
      document.getElementById('edit-st-init').value = s.initials;
      window.QSROps.openModal('edit-staff-modal');
      return;
    }

    const pinBtn = e.target.closest('[data-reset-pin]');
    if (pinBtn) {
      const s = loadedStaff.find((x) => x.id === pinBtn.dataset.resetPin);
      if (!s) return;
      document.getElementById('reset-pin-staff-id').value = s.id;
      document.getElementById('reset-pin-target').textContent = `Employee: ${s.first_name} ${s.last_name} (${s.initials})`;
      document.getElementById('reset-pin-input').value = '';
      window.QSROps.openModal('reset-pin-modal');
      return;
    }

    const assignBtn = e.target.closest('[data-manage-assignments]');
    if (assignBtn) {
      const s = loadedStaff.find((x) => x.id === assignBtn.dataset.manageAssignments);
      if (!s) return;
      document.getElementById('assign-staff-id').value = s.id;
      document.getElementById('assignments-target').textContent = `Employee: ${s.first_name} ${s.last_name} (${s.initials})`;
      const box = document.getElementById('assignments-locations-box');
      const currentMap = new Map((s.assignments || []).map((a) => [a.location_id, a.role_key]));
      box.innerHTML = orgLocations.length
        ? orgLocations
            .map((l) => {
              const assignedRole = currentMap.get(l.id);
              const checked = assignedRole ? 'checked' : '';
              return `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 0;border-bottom:1px solid var(--border-color);">
                <label style="display:flex;align-items:center;gap:8px;">
                  <input type="checkbox" class="assign-loc-check" value="${escapeText(l.id)}" ${checked}>
                  <span>${escapeText(l.store_name)} (#${escapeText(l.store_number)})</span>
                </label>
                <select class="select assign-loc-role" data-loc-id="${escapeText(l.id)}" style="width:auto;min-width:140px;">
                  <option value="staff" ${assignedRole === 'staff' ? 'selected' : ''}>Staff</option>
                  <option value="lead" ${assignedRole === 'lead' ? 'selected' : ''}>Shift Lead</option>
                  <option value="gm" ${assignedRole === 'gm' ? 'selected' : ''}>General Manager</option>
                  <option value="viewer" ${assignedRole === 'viewer' ? 'selected' : ''}>Viewer</option>
                  <option value="owner" ${assignedRole === 'owner' ? 'selected' : ''}>Owner</option>
                </select>
              </div>`;
            })
            .join('')
        : '<div class="empty-state">No active locations found.</div>';
      window.QSROps.openModal('assignments-modal');
      return;
    }

    const statusBtn = e.target.closest('[data-toggle-staff-status]');
    if (statusBtn) {
      const staffId = statusBtn.dataset.toggleStaffStatus;
      const isActive = statusBtn.dataset.nextActive === 'true';
      try {
        await window.QSROps.apiFetch(`/api/staff/${staffId}/status`, {
          method: 'PATCH',
          body: JSON.stringify({ isActive }),
        });
        window.QSROps.showToast(`Employee ${isActive ? 'activated' : 'deactivated'}.`, 'success');
        loadStaff();
      } catch (err) {
        window.QSROps.showToast(err.message, 'error');
      }
    }
  });

  document.getElementById('edit-staff-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const staffId = document.getElementById('edit-st-id').value;
    try {
      await window.QSROps.apiFetch(`/api/staff/${staffId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          firstName: document.getElementById('edit-st-first').value,
          lastName: document.getElementById('edit-st-last').value,
          initials: document.getElementById('edit-st-init').value,
        }),
      });
      window.QSROps.closeModal('edit-staff-modal');
      window.QSROps.showToast('Staff member updated.', 'success');
      loadStaff();
    } catch (err) {
      window.QSROps.showToast(err.message, 'error');
    }
  });

  document.getElementById('reset-pin-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const staffId = document.getElementById('reset-pin-staff-id').value;
    try {
      await window.QSROps.apiFetch(`/api/staff/${staffId}/reset-pin`, {
        method: 'POST',
        body: JSON.stringify({ pin: document.getElementById('reset-pin-input').value }),
      });
      window.QSROps.closeModal('reset-pin-modal');
      e.target.reset();
      window.QSROps.showToast('Staff PIN updated.', 'success');
      loadStaff();
    } catch (err) {
      window.QSROps.showToast(err.message, 'error');
    }
  });

  document.getElementById('assignments-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const staffId = document.getElementById('assign-staff-id').value;
    const checks = Array.from(document.querySelectorAll('.assign-loc-check:checked'));
    const assignments = checks.map((chk) => {
      const roleSel = document.querySelector(`.assign-loc-role[data-loc-id="${chk.value}"]`);
      return { locationId: chk.value, roleKey: roleSel ? roleSel.value : 'staff' };
    });
    try {
      await window.QSROps.apiFetch(`/api/staff/${staffId}/assignments`, {
        method: 'PUT',
        body: JSON.stringify({ assignments }),
      });
      window.QSROps.closeModal('assignments-modal');
      window.QSROps.showToast('Location assignments updated.', 'success');
      loadStaff();
    } catch (err) {
      window.QSROps.showToast(err.message, 'error');
    }
  });

  loadStaff();
});
