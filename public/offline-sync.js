'use strict';

window.QSROffline = (function () {
  const DB_NAME = 'qsr_ops_offline';
  const DB_VERSION = 1;
  const STORE_OPS = 'operations';
  const STORE_TEMPLATES = 'templates';
  const STORE_STAFF = 'staff';

  let retryTimer = null;
  let backoffMs = 2000;
  let isSyncing = false;
  const listeners = new Set();

  function openDb() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) {
        reject(new Error('IndexedDB is not supported in this browser.'));
        return;
      }
      const req = window.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_OPS)) {
          const ops = db.createObjectStore(STORE_OPS, { keyPath: 'operationId' });
          ops.createIndex('syncStatus', 'syncStatus', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_TEMPLATES)) {
          db.createObjectStore(STORE_TEMPLATES, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_STAFF)) {
          db.createObjectStore(STORE_STAFF, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('Failed to open offline storage.'));
    });
  }

  function notify() {
    listeners.forEach((fn) => {
      try { fn(); } catch (_) {}
    });
  }

  function onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function generateOperationId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    const bytes = new Uint8Array(16);
    window.crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  async function cacheBootstrapData({ templates = [], staff = [] }) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_TEMPLATES, STORE_STAFF], 'readwrite');
      const tplStore = tx.objectStore(STORE_TEMPLATES);
      const staffStore = tx.objectStore(STORE_STAFF);
      tplStore.clear();
      staffStore.clear();
      templates.forEach((t) => tplStore.put(t));
      staff.forEach((s) => staffStore.put(s));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function getCachedTemplates() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_TEMPLATES, 'readonly');
      const req = tx.objectStore(STORE_TEMPLATES).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  async function getCachedStaff() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_STAFF, 'readonly');
      const req = tx.objectStore(STORE_STAFF).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  function toC(val, unit) {
    return unit === 'F' ? ((val - 32) * 5) / 9 : val;
  }

  function evaluateOfflineThreshold(reading, unit, schema) {
    const num = Number(reading);
    if (reading === '' || reading === null || reading === undefined || Number.isNaN(num)) {
      throw new Error('Temperature reading must be a valid number.');
    }
    const u = String(unit || '').toUpperCase();
    if (u !== 'C' && u !== 'F') throw new Error('Unit must be C or F.');
    const th = schema?.threshold;
    if (!th || !th.mode) throw new Error('Template threshold is not configured.');

    const enteredC = toC(num, u);
    const baseU = String(schema.unit || u).toUpperCase();
    let pass = false;
    if (th.mode === 'MINIMUM') pass = enteredC >= toC(Number(th.min), baseU);
    else if (th.mode === 'MAXIMUM') pass = enteredC <= toC(Number(th.max), baseU);
    else if (th.mode === 'RANGE') pass = enteredC >= toC(Number(th.min), baseU) && enteredC <= toC(Number(th.max), baseU);
    else if (th.mode === 'TARGET') {
      const tolC = baseU === 'F' ? (Number(th.tolerance || 0) * 5) / 9 : Number(th.tolerance || 0);
      pass = Math.abs(enteredC - toC(Number(th.target), baseU)) <= tolC;
    }
    return pass ? 'PASS' : 'OUT_OF_RANGE';
  }

  const DRAFT_KEY = 'qsr_unsubmitted_temp_draft';

  function getActiveStaffIdentity() {
    const staffId = sessionStorage.getItem('qsr_active_staff_id');
    const staffName = sessionStorage.getItem('qsr_active_staff_name');
    const expiresAt = sessionStorage.getItem('qsr_active_staff_expires_at');
    if (!staffId) return null;
    if (expiresAt && new Date(expiresAt) <= new Date()) {
      sessionStorage.removeItem('qsr_active_staff_id');
      sessionStorage.removeItem('qsr_active_staff_name');
      sessionStorage.removeItem('qsr_active_staff_expires_at');
      return null;
    }
    return { staffId, staffName: staffName || '', expiresAt: expiresAt || null };
  }

  function saveLocalDraft(draft) {
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify({ ...draft, savedAt: new Date().toISOString() }));
    } catch (_) {}
  }

  function getLocalDraft() {
    try {
      const raw = localStorage.getItem(DRAFT_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  function clearLocalDraft() {
    try {
      localStorage.removeItem(DRAFT_KEY);
    } catch (_) {}
  }

  async function queueOperation(op) {
    if (!op.staffId) {
      throw new Error('Identify Staff First: Valid staff identification is required before queuing.');
    }
    const record = {
      operationId: op.operationId || generateOperationId(),
      organizationId: op.organizationId,
      locationId: op.locationId,
      staffId: op.staffId,
      deviceId: op.deviceId,
      templateId: op.templateId,
      templateVersion: op.templateVersion,
      templateName: op.templateName || '',
      reading: Number(op.reading),
      unit: String(op.unit).toUpperCase(),
      notes: op.notes || '',
      correctiveAction: op.correctiveAction || null,
      captureTimestamp: op.captureTimestamp || new Date().toISOString(),
      syncStatus: 'PENDING SYNC',
      retryCount: 0,
      lastError: null,
    };

    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_OPS, 'readwrite');
      tx.objectStore(STORE_OPS).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Storage quota or write failure.'));
    });

    notify();
    return record;
  }

  async function getAllOperations() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_OPS, 'readonly');
      const req = tx.objectStore(STORE_OPS).getAll();
      req.onsuccess = () => resolve((req.result || []).sort((a, b) => b.captureTimestamp.localeCompare(a.captureTimestamp)));
      req.onerror = () => reject(req.error);
    });
  }

  async function updateOperation(record) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_OPS, 'readwrite');
      tx.objectStore(STORE_OPS).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function getQueueSummary() {
    const ops = await getAllOperations();
    const pending = ops.filter((o) => o.syncStatus === 'PENDING SYNC' || o.syncStatus === 'SYNC FAILED' || o.syncStatus === 'SYNCING');
    const actionRequired = ops.filter((o) => o.syncStatus === 'ACTION REQUIRED');
    const lastSync = localStorage.getItem('qsr_last_sync_at') || null;
    return { total: ops.length, pendingCount: pending.length, actionRequiredCount: actionRequired.length, lastSync, operations: ops };
  }

  async function syncNow() {
    if (isSyncing || !navigator.onLine) return { skipped: true };
    const deviceId = localStorage.getItem('qsr_device_id');
    const deviceCred = localStorage.getItem('qsr_device_cred');
    if (!deviceId || !deviceCred) return { skipped: true };

    const ops = await getAllOperations();
    const toSync = ops.filter(
      (o) =>
        o.syncStatus === 'PENDING SYNC' ||
        o.syncStatus === 'SYNC FAILED' ||
        o.syncStatus === 'SYNCING'
    );
    if (!toSync.length) return { synced: 0 };

    isSyncing = true;
    notify();

    try {
      const nowIso = new Date().toISOString();
      for (const o of toSync) {
        o.syncStatus = 'SYNCING';
        o.syncStartedAt = nowIso;
        await updateOperation(o);
      }
      notify();

      const res = await fetch('/api/sync/operations', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': window.QSROps?.getCsrfToken() || '',
          'X-Device-Id': deviceId,
          'X-Device-Credential': deviceCred,
        },
        body: JSON.stringify({ operations: toSync }),
      });

      const data = await res.json().catch(() => ({}));
      if (res.status === 401 || res.status === 403) {
        for (const o of toSync) {
          o.syncStatus = 'ACTION REQUIRED';
          o.lastError = data.error || `Authorization required (${res.status}).`;
          await updateOperation(o);
        }
        notify();
        return { actionRequired: true, code: data.code || null };
      }

      if (!res.ok) {
        throw new Error(data.error || `Sync failed (${res.status})`);
      }

      const byId = new Map((data.results || []).map((r) => [r.operationId, r]));
      for (const o of toSync) {
        const r = byId.get(o.operationId);
        if (!r) {
          o.syncStatus = 'SYNC FAILED';
          o.retryCount += 1;
          o.lastError = 'No server acknowledgement received.';
          delete o.syncStartedAt;
        } else if (r.status === 'SYNCED' || r.status === 'ALREADY_SYNCED') {
          o.syncStatus = 'SYNCED';
          o.lastError = null;
          o.serverRecordId = r.logEntryId;
          delete o.syncStartedAt;
        } else if (r.status === 'ACTION_REQUIRED') {
          o.syncStatus = 'ACTION REQUIRED';
          o.lastError = r.error || 'Authorization or validation action required.';
          delete o.syncStartedAt;
        } else {
          o.syncStatus = 'SYNC FAILED';
          o.retryCount += 1;
          o.lastError = r.error || 'Temporary sync failure.';
          delete o.syncStartedAt;
        }
        await updateOperation(o);
      }

      localStorage.setItem('qsr_last_sync_at', new Date().toISOString());
      backoffMs = 2000;
      notify();
      return data;
    } catch (err) {
      for (const o of toSync) {
        if (o.syncStatus === 'SYNCING') {
          o.syncStatus = 'SYNC FAILED';
          o.retryCount += 1;
          o.lastError = err.message;
          await updateOperation(o);
        }
      }
      scheduleRetry();
      notify();
      return { error: err.message };
    } finally {
      isSyncing = false;
    }
  }

  function scheduleRetry() {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      syncNow();
    }, backoffMs);
    backoffMs = Math.min(backoffMs * 2, 60000);
  }

  window.addEventListener('online', () => {
    notify();
    syncNow();
  });
  window.addEventListener('offline', () => notify());
  window.addEventListener('load', () => {
    if (navigator.onLine) {
      syncNow().catch(() => {});
    }
  });

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker
        .register('/service-worker.js')
        .then((reg) => {
          if (typeof reg.update === 'function') reg.update().catch(() => {});
        })
        .catch(() => {});
    });
  }

  return {
    generateOperationId,
    getActiveStaffIdentity,
    saveLocalDraft,
    getLocalDraft,
    clearLocalDraft,
    cacheBootstrapData,
    getCachedTemplates,
    getCachedStaff,
    evaluateOfflineThreshold,
    queueOperation,
    getAllOperations,
    updateOperation,
    getQueueSummary,
    syncNow,
    onChange,
    get isSyncing() {
      return isSyncing;
    },
  };
})();
