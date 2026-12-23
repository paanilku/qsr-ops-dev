'use strict';

document.addEventListener('DOMContentLoaded', async () => {
  const netBadge = document.getElementById('kitchen-net-badge');
  const queueBadge = document.getElementById('kitchen-queue-badge');
  const staffBanner = document.getElementById('kitchen-staff-banner');
  const pinInput = document.getElementById('pin-code-input');
  const pinForm = document.getElementById('shared-pin-form');
  const switchStaffBtn = document.getElementById('switch-staff-btn');
  const queueTable = document.getElementById('offline-queue-list');
  const retryBtn = document.getElementById('retry-sync-btn');
  const revokedBanner = document.getElementById('device-revoked-banner');

  const deviceId = localStorage.getItem('qsr_device_id');
  const deviceCred = localStorage.getItem('qsr_device_cred');

  function escapeText(str) {
    const d = document.createElement('div');
    d.textContent = str == null ? '' : String(str);
    return d.innerHTML;
  }

  async function refreshStatusBar() {
    if (netBadge) {
      const online = navigator.onLine;
      netBadge.textContent = online ? 'ONLINE' : 'OFFLINE';
      netBadge.className = `badge ${online ? 'badge-success' : 'badge-warning'}`;
    }
    if (window.QSROffline && queueBadge) {
      try {
        const sum = await window.QSROffline.getQueueSummary();
        queueBadge.textContent = `Offline Queue: ${sum.pendingCount} Pending`;
        if (sum.actionRequiredCount > 0) {
          queueBadge.className = 'badge badge-error';
          queueBadge.textContent += ` (${sum.actionRequiredCount} Action Required)`;
        } else if (sum.pendingCount > 0) {
          queueBadge.className = 'badge badge-warning';
        } else {
          queueBadge.className = 'badge badge-neutral';
        }
      } catch (_) {}
    }
    renderQueueList();
  }

  async function renderQueueList() {
    if (!queueTable || !window.QSROffline) return;
    try {
      const sum = await window.QSROffline.getQueueSummary();
      if (!sum.operations.length) {
        queueTable.className = 'empty-state';
        queueTable.textContent = `Offline queue is empty for origin ${window.location.origin}${deviceId ? ` (Device ${deviceId.slice(0, 8)})` : ''}.`;
        return;
      }
      queueTable.className = 'table-wrap';
      queueTable.innerHTML = `<table class="table">
        <thead><tr><th>Captured</th><th>Op ID</th><th>Template</th><th>Reading</th><th>Staff</th><th>Sync Status</th><th>Details</th><th>Actions</th></tr></thead>
        <tbody>${sum.operations
          .map((o) => {
            const cls =
              o.syncStatus === 'SYNCED'
                ? 'badge-success'
                : o.syncStatus === 'ACTION REQUIRED' || o.syncStatus === 'SYNC FAILED'
                ? 'badge-error'
                : 'badge-warning';
            const recoverBtn =
              o.syncStatus === 'ACTION REQUIRED'
                ? `<button type="button" class="btn btn-secondary btn-sm" data-recover-op="${escapeText(o.operationId)}">Recover</button>`
                : '—';
            return `<tr>
              <td class="mono">${new Date(o.captureTimestamp).toLocaleString()}</td>
              <td class="mono">${escapeText(String(o.operationId || '').slice(0, 8))}</td>
              <td>${escapeText(o.templateName || o.templateId)}</td>
              <td class="mono">${escapeText(o.reading)} &deg;${escapeText(o.unit)}</td>
              <td class="mono">${escapeText(o.staffId ? o.staffId.slice(0, 8) : 'MISSING')}</td>
              <td><span class="badge ${cls}">${escapeText(o.syncStatus)}</span></td>
              <td style="font-size:var(--text-xs);color:var(--text-secondary);">${escapeText(o.lastError || '—')}</td>
              <td>${recoverBtn}</td>
            </tr>`;
          })
          .join('')}</tbody></table>`;
    } catch (err) {
      queueTable.className = 'error-state';
      queueTable.textContent = `Failed to read offline queue: ${err.message}`;
    }
  }

  async function bootstrapSharedDevice() {
    if (!deviceId || !deviceCred) return;
    try {
      const res = await fetch('/api/devices/shared/bootstrap', {
        headers: { 'X-Device-Id': deviceId, 'X-Device-Credential': deviceCred },
      });
      if (res.status === 403) {
        if (revokedBanner) revokedBanner.style.display = 'block';
        return;
      }
      if (!res.ok) return;
      const data = await res.json();
      if (window.QSROffline) {
        await window.QSROffline.cacheBootstrapData({
          templates: data.templates || [],
          staff: data.staff || [],
        });
      }
    } catch (_) {}
  }

  function updateActiveStaffBanner() {
    const staff = window.QSROffline ? window.QSROffline.getActiveStaffIdentity() : null;
    if (staffBanner) {
      staffBanner.textContent = staff ? `IDENTIFIED: ${staff.staffName.toUpperCase()}` : 'No Staff Identified (PIN Required)';
    }
  }

  pinForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const pin = pinInput?.value?.trim();
    if (!pin) return;
    try {
      const res = await fetch('/api/devices/shared/pin-auth', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': window.QSROps?.getCsrfToken() || '',
          'X-Device-Id': deviceId || '',
          'X-Device-Credential': deviceCred || '',
        },
        body: JSON.stringify({ pin }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'PIN verification failed.');
      sessionStorage.setItem('qsr_active_staff_id', data.staff.id);
      sessionStorage.setItem('qsr_active_staff_name', `${data.staff.firstName} ${data.staff.lastName} (${data.staff.initials})`);
      if (data.expiresAt) {
        sessionStorage.setItem('qsr_active_staff_expires_at', data.expiresAt);
      }
      pinInput.value = '';
      updateActiveStaffBanner();
      window.QSROps?.showToast(`Welcome, ${data.staff.firstName}`, 'success');
    } catch (err) {
      window.QSROps?.showToast(err.message, 'error');
    }
  });

  switchStaffBtn?.addEventListener('click', async () => {
    sessionStorage.removeItem('qsr_active_staff_id');
    sessionStorage.removeItem('qsr_active_staff_name');
    sessionStorage.removeItem('qsr_active_staff_expires_at');
    updateActiveStaffBanner();
    await window.QSROps?.apiFetch('/api/devices/shared/switch-staff', { method: 'POST' }).catch(() => {});
  });

  retryBtn?.addEventListener('click', async () => {
    if (window.QSROffline) {
      await window.QSROffline.syncNow();
      refreshStatusBar();
    }
  });

  document.addEventListener('click', async (e) => {
    const recBtn = e.target.closest('[data-recover-op]');
    if (recBtn && window.QSROffline) {
      const opId = recBtn.dataset.recoverOp;
      const sum = await window.QSROffline.getQueueSummary();
      const op = sum.operations.find((x) => x.operationId === opId);
      if (!op) return;
      document.getElementById('recover-op-id').value = opId;
      const staffSel = document.getElementById('recover-staff-id');
      if (staffSel) {
        const staffList = await window.QSROffline.getCachedStaff();
        staffSel.innerHTML =
          '<option value="">Select Responsible Staff...</option>' +
          staffList.map((s) => `<option value="${s.id}">${escapeText(s.first_name)} ${escapeText(s.last_name)} (${escapeText(s.initials)})</option>`).join('');
      }
      window.QSROps?.openModal('recover-op-modal');
    }
  });

  document.getElementById('recover-op-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!window.QSROffline) return;
    const opId = document.getElementById('recover-op-id').value;
    const staffId = document.getElementById('recover-staff-id').value;
    const reason = document.getElementById('recover-reason').value.trim();
    const sum = await window.QSROffline.getQueueSummary();
    const op = sum.operations.find((x) => x.operationId === opId);
    if (!op) return;
    try {
      const res = await window.QSROps.apiFetch(`/api/sync/operations/${opId}/recover`, {
        method: 'POST',
        body: JSON.stringify({
          staffId,
          reason,
          operation: op,
        }),
      });
      op.syncStatus = 'SYNCED';
      op.staffId = staffId;
      op.lastError = null;
      op.serverRecordId = res.logEntryId;
      await window.QSROffline.updateOperation(op);
      window.QSROps.closeModal('recover-op-modal');
      e.target.reset();
      window.QSROps.showToast('Operation recovered and synced.', 'success');
      refreshStatusBar();
    } catch (err) {
      window.QSROps.showToast(err.message, 'error');
    }
  });

  if (window.QSROffline) {
    window.QSROffline.onChange(refreshStatusBar);
  }
  updateActiveStaffBanner();
  await bootstrapSharedDevice();
  await refreshStatusBar();
});
