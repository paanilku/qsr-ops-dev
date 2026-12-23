'use strict';

window.QSROps = (function () {
  function getCsrfToken() {
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute('content') : '';
  }

  function showToast(message, type = 'neutral') {
    let container = document.getElementById('toast-container');
    if (!container) {
      container = document.createElement('div');
      container.id = 'toast-container';
      container.className = 'toast-container';
      document.body.appendChild(container);
    }
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.setAttribute('role', 'status');
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => {
      toast.remove();
    }, 4000);
  }

  async function apiFetch(url, options = {}) {
    const headers = Object.assign(
      {
        'Content-Type': 'application/json',
        'X-CSRF-Token': getCsrfToken(),
      },
      options.headers || {}
    );
    const res = await fetch(url, Object.assign({ credentials: 'same-origin' }, options, { headers }));
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function openModal(id) {
    const el = document.getElementById(id);
    if (el) el.classList.add('open');
  }

  function closeModal(id) {
    const el = document.getElementById(id);
    if (el) el.classList.remove('open');
  }

  document.addEventListener('click', (e) => {
    const openTrigger = e.target.closest('[data-open-modal]');
    if (openTrigger) {
      openModal(openTrigger.getAttribute('data-open-modal'));
      return;
    }
    const closeTrigger = e.target.closest('[data-close-modal]');
    if (closeTrigger) {
      closeModal(closeTrigger.getAttribute('data-close-modal'));
      return;
    }
    if (e.target.classList && e.target.classList.contains('modal-backdrop') && e.target.id) {
      closeModal(e.target.id);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      document.querySelectorAll('.modal-backdrop.open').forEach((m) => m.classList.remove('open'));
    }
  });

  return {
    getCsrfToken,
    showToast,
    apiFetch,
    openModal,
    closeModal,
  };
})();
