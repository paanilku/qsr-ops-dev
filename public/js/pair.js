'use strict';

document.addEventListener('DOMContentLoaded', () => {
  const params = new URLSearchParams(window.location.search);
  const urlToken = params.get('token');
  const tokenInput = document.getElementById('pair-token');
  const codeInput = document.getElementById('pair-code');
  const statusEl = document.getElementById('pair-status');

  if (urlToken && tokenInput) {
    tokenInput.value = urlToken;
  }

  document.getElementById('pair-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = document.getElementById('pair-error');
    errBox.style.display = 'none';

    try {
      const res = await window.QSROps.apiFetch('/api/devices/pair', {
        method: 'POST',
        body: JSON.stringify({
          token: tokenInput?.value.trim() || null,
          manualCode: codeInput?.value.trim() || null,
          deviceIdentifier: navigator.userAgent.slice(0, 100),
        }),
      });

      localStorage.setItem('qsr_device_id', res.device.id);
      localStorage.setItem('qsr_device_cred', res.deviceCredential);
      localStorage.setItem('qsr_device_name', res.device.device_name);
      localStorage.setItem('qsr_device_mode', res.device.device_mode);
      localStorage.setItem('qsr_org_id', res.organization.id);
      localStorage.setItem('qsr_loc_id', res.location.id);
      localStorage.setItem('qsr_loc_label', `${res.location.store_name} (#${res.location.store_number})`);

      if (statusEl) {
        statusEl.textContent = `Paired to ${res.location.store_name}. Redirecting to Kitchen Tablet...`;
      }
      window.location.href = '/kitchen';
    } catch (err) {
      errBox.textContent = err.message;
      errBox.style.display = 'block';
    }
  });
});
