'use strict';

document.addEventListener('DOMContentLoaded', () => {
  const listEl = document.getElementById('devices-list');
  const inviteBox = document.getElementById('device-invite-box');

  function escapeText(str) {
    const d = document.createElement('div');
    d.textContent = str == null ? '' : String(str);
    return d.innerHTML;
  }

  async function loadDevices() {
    if (!listEl) return;
    try {
      const data = await window.QSROps.apiFetch('/api/devices');
      const devices = data.devices || [];
      if (!devices.length) {
        listEl.className = 'empty-state';
        listEl.textContent = 'No devices registered yet. Click "+ Register Device" to pair an Android tablet.';
        return;
      }
      listEl.className = 'table-wrap';
      listEl.innerHTML = `<table class="table">
        <thead><tr><th>Device Name</th><th>Location</th><th>Mode</th><th>Status</th><th>Last Sync</th><th>Actions</th></tr></thead>
        <tbody>${devices
          .map((d) => {
            const stBadge =
              d.status === 'active' ? 'badge-success' : d.status === 'revoked' ? 'badge-error' : 'badge-warning';
            return `<tr>
              <td><strong>${escapeText(d.device_name)}</strong><div class="mono" style="font-size:var(--text-xs);color:var(--text-muted);">${escapeText(d.id.slice(0, 8))}</div></td>
              <td>${escapeText(d.store_name)} (#${escapeText(d.store_number)})</td>
              <td><span class="badge badge-neutral">${escapeText(d.device_mode.toUpperCase())}</span></td>
              <td><span class="badge ${stBadge}">${escapeText(d.status.toUpperCase())}</span></td>
              <td class="mono">${d.last_sync_at ? new Date(d.last_sync_at).toLocaleString() : 'Never'}</td>
              <td style="display:flex;gap:6px;">
                <button type="button" class="btn btn-ghost btn-sm" data-device-activity="${d.id}">Activity</button>
                ${
                  d.status !== 'revoked'
                    ? `<button type="button" class="btn btn-secondary btn-sm" data-revoke-device="${d.id}">Revoke</button>`
                    : ''
                }
              </td>
            </tr>`;
          })
          .join('')}</tbody></table>`;
    } catch (err) {
      listEl.className = 'error-state';
      listEl.textContent = err.message;
    }
  }

  document.getElementById('register-device-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await window.QSROps.apiFetch('/api/devices', {
        method: 'POST',
        body: JSON.stringify({
          locationId: document.getElementById('dev-location').value,
          deviceName: document.getElementById('dev-name').value,
          deviceMode: document.getElementById('dev-mode').value,
          expiresMinutes: Number(document.getElementById('dev-expiry').value || 15),
        }),
      });
      window.QSROps.closeModal('register-device-modal');
      e.target.reset();

      if (inviteBox && res.invitation) {
        const fullUrl = res.invitation.pairingUrl || `${window.location.origin}${res.invitation.pairingPath}`;
        const qrImg = document.getElementById('invite-qr-img');
        if (qrImg && res.invitation.qrDataUrl) {
          qrImg.src = res.invitation.qrDataUrl;
        }
        document.getElementById('invite-manual-code').textContent = res.invitation.manualCode;
        document.getElementById('invite-pairing-url').textContent = fullUrl;
        document.getElementById('invite-expires').textContent = new Date(res.invitation.expiresAt).toLocaleString();
        inviteBox.style.display = 'block';
      }
      window.QSROps.showToast('Device registered and pairing invitation generated.', 'success');
      loadDevices();
    } catch (err) {
      window.QSROps.showToast(err.message, 'error');
    }
  });

  document.addEventListener('click', async (e) => {
    const revBtn = e.target.closest('[data-revoke-device]');
    if (revBtn) {
      document.getElementById('revoke-device-id').value = revBtn.dataset.revokeDevice;
      window.QSROps.openModal('revoke-device-modal');
      return;
    }
    const actBtn = e.target.closest('[data-device-activity]');
    if (actBtn) {
      const bodyEl = document.getElementById('device-activity-body');
      bodyEl.className = 'loading-state';
      bodyEl.textContent = 'Loading activity...';
      window.QSROps.openModal('device-activity-modal');
      try {
        const data = await window.QSROps.apiFetch(`/api/devices/${actBtn.dataset.deviceActivity}/activity`);
        const items = data.activity || [];
        bodyEl.className = '';
        bodyEl.innerHTML = items.length
          ? items
              .map(
                (a) =>
                  `<div style="padding:6px 0;border-bottom:1px solid var(--border-color);font-size:var(--text-sm);">
                    <span class="badge badge-neutral mono">${escapeText(a.activity_type)}</span>
                    <span class="mono">${new Date(a.created_at).toLocaleString()}</span>
                  </div>`
              )
              .join('')
          : '<div class="empty-state">No activity recorded yet.</div>';
      } catch (err) {
        bodyEl.className = 'error-state';
        bodyEl.textContent = err.message;
      }
    }
  });

  document.getElementById('revoke-device-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('revoke-device-id').value;
    try {
      await window.QSROps.apiFetch(`/api/devices/${id}/revoke`, {
        method: 'POST',
        body: JSON.stringify({ reason: document.getElementById('revoke-reason').value }),
      });
      window.QSROps.closeModal('revoke-device-modal');
      e.target.reset();
      window.QSROps.showToast('Device revoked.', 'warning');
      loadDevices();
    } catch (err) {
      window.QSROps.showToast(err.message, 'error');
    }
  });

  loadDevices();
});
