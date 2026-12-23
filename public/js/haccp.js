'use strict';

document.addEventListener('DOMContentLoaded', () => {
  const tplSelect = document.getElementById('haccp-template');
  const locSelect = document.getElementById('haccp-location');
  const thresholdHint = document.getElementById('haccp-threshold-hint');
  const unitSelect = document.getElementById('haccp-unit');
  const readingInput = document.getElementById('haccp-reading');
  const caSection = document.getElementById('haccp-ca-section');
  const logsContainer = document.getElementById('haccp-logs-list');
  let assignedTemplates = [];
  let loadedLogs = [];

  function escapeText(str) {
    const d = document.createElement('div');
    d.textContent = str == null ? '' : String(str);
    return d.innerHTML;
  }

  async function loadAssignedTemplates() {
    const locId = locSelect?.value;
    if (!locId || !tplSelect) return;
    try {
      const data = await window.QSROps.apiFetch(`/api/locations/${locId}/templates`);
      assignedTemplates = data.templates || [];
      if (!assignedTemplates.length) {
        tplSelect.innerHTML = '<option value="">No published templates assigned to this location</option>';
        if (thresholdHint) thresholdHint.textContent = 'Assign a published template under Content Groups first.';
        return;
      }
      tplSelect.innerHTML = assignedTemplates
        .map((t) => `<option value="${t.id}">${escapeText(t.name)} (v${t.version_number})</option>`)
        .join('');
      updateThresholdHint();
    } catch (err) {
      window.QSROps.showToast(err.message, 'error');
    }
  }

  function getSelectedTemplate() {
    return assignedTemplates.find((t) => t.id === tplSelect?.value) || null;
  }

  function updateThresholdHint() {
    const tpl = getSelectedTemplate();
    if (!tpl || !thresholdHint) return;
    const s = tpl.schema_definition || {};
    const th = s.threshold || {};
    if (unitSelect && s.unit) unitSelect.value = s.unit;
    thresholdHint.textContent = `Configured: ${th.mode} | Unit: ${s.unit} | Min: ${th.min ?? '—'} | Max: ${th.max ?? '—'} | Target: ${th.target ?? '—'}`;
    checkOutOfRangePreview();
  }

  function toC(val, unit) {
    return unit === 'F' ? ((val - 32) * 5) / 9 : val;
  }

  function checkOutOfRangePreview() {
    const tpl = getSelectedTemplate();
    if (!tpl || !readingInput || !caSection) return;
    const raw = readingInput.value;
    if (raw === '' || Number.isNaN(Number(raw))) {
      caSection.style.display = 'none';
      return;
    }
    const s = tpl.schema_definition || {};
    const th = s.threshold || {};
    const enteredC = toC(Number(raw), unitSelect?.value || s.unit);
    let pass = true;
    if (th.mode === 'MINIMUM') pass = enteredC >= toC(Number(th.min), s.unit);
    else if (th.mode === 'MAXIMUM') pass = enteredC <= toC(Number(th.max), s.unit);
    else if (th.mode === 'RANGE') pass = enteredC >= toC(Number(th.min), s.unit) && enteredC <= toC(Number(th.max), s.unit);
    else if (th.mode === 'TARGET') {
      const tolC = s.unit === 'F' ? (Number(th.tolerance || 0) * 5) / 9 : Number(th.tolerance || 0);
      pass = Math.abs(enteredC - toC(Number(th.target), s.unit)) <= tolC;
    }
    caSection.style.display = pass ? 'none' : 'block';
  }

  async function loadLogs() {
    if (!logsContainer) return;
    const locId = locSelect?.value || '';
    try {
      const data = await window.QSROps.apiFetch(`/api/haccp/logs${locId ? `?locationId=${locId}` : ''}`);
      const logs = data.logs || [];
      loadedLogs = logs;
      if (!logs.length) {
        logsContainer.className = 'empty-state';
        logsContainer.textContent = 'No temperature logs submitted yet for this location.';
        return;
      }
      const isOwner = document.body.dataset.userRole === 'owner';
      logsContainer.className = 'table-wrap';
      logsContainer.innerHTML = `<table class="table">
        <thead><tr><th>Template</th><th>Reading</th><th>Result</th><th>Status</th><th>Staff</th><th>Received</th><th>Actions</th></tr></thead>
        <tbody>${logs
          .map((l) => {
            const resBadge = l.result_status === 'PASS' ? 'badge-success' : 'badge-error';
            const stBadge =
              l.status === 'voided'
                ? 'badge-error'
                : l.status === 'amended'
                ? 'badge-warning'
                : 'badge-neutral';
            const stLabel = l.status === 'voided' ? 'VOIDED' : l.status === 'amended' ? 'AMENDED' : 'FINALIZED';
            const ownerBtns =
              isOwner && l.status !== 'voided'
                ? `<button type="button" class="btn btn-secondary btn-sm" data-amend-log="${l.id}">Amend</button>
                   <button type="button" class="btn btn-ghost btn-sm" data-void-log="${l.id}">Void</button>`
                : '';
            const historyBtn = `<button type="button" class="btn btn-ghost btn-sm" data-view-log="${l.id}">History</button>`;
            return `<tr>
              <td><strong>${escapeText(l.template_name || l.task_type)}</strong> <span class="mono">v${l.template_version_number || 1}</span></td>
              <td class="mono">${escapeText(l.reading_value)} &deg;${escapeText(l.measurement_unit)}</td>
              <td><span class="badge ${resBadge}">${escapeText(l.result_status || 'PASS')}</span></td>
              <td><span class="badge ${stBadge}">${stLabel}</span></td>
              <td class="mono">${escapeText(l.staff_initials || '—')}</td>
              <td class="mono">${new Date(l.server_received_at).toLocaleString()}</td>
              <td style="display:flex;gap:6px;">${historyBtn}${ownerBtns}</td>
            </tr>`;
          })
          .join('')}</tbody></table>`;
    } catch (err) {
      logsContainer.className = 'error-state';
      logsContainer.textContent = err.message;
    }
  }

  tplSelect?.addEventListener('change', updateThresholdHint);
  unitSelect?.addEventListener('change', checkOutOfRangePreview);
  readingInput?.addEventListener('input', checkOutOfRangePreview);
  locSelect?.addEventListener('change', () => {
    loadAssignedTemplates();
    loadLogs();
  });

  document.getElementById('haccp-submit-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const outOfRange = caSection && caSection.style.display === 'block';
    const body = {
      locationId: locSelect.value,
      templateId: tplSelect.value,
      reading: readingInput.value,
      unit: unitSelect.value,
      notes: document.getElementById('haccp-notes')?.value || '',
      clientCapturedAt: new Date().toISOString(),
    };
    if (outOfRange) {
      body.correctiveAction = {
        actionType: document.getElementById('ca-type').value,
        description: document.getElementById('ca-desc').value,
        followUpRequired: document.getElementById('ca-followup')?.checked || false,
      };
    }
    const submitForm = document.getElementById('haccp-submit-form');
    const isKitchenMode = submitForm?.dataset.submissionContext === 'kitchen';
    const extraHeaders = {};

    if (isKitchenMode) {
      const staff = window.QSROffline ? window.QSROffline.getActiveStaffIdentity() : null;
      if (!staff) {
        if (window.QSROffline) window.QSROffline.saveLocalDraft(body);
        window.QSROps.showToast(
          'Identify Staff First: Valid staff PIN identification is required. Your reading has been saved as a local draft.',
          'error'
        );
        return;
      }
      body.submissionContext = 'kitchen';
      extraHeaders['X-Device-Id'] = localStorage.getItem('qsr_device_id') || '';
      extraHeaders['X-Device-Credential'] = localStorage.getItem('qsr_device_cred') || '';
    }

    try {
      if (!navigator.onLine && window.QSROffline) {
        const staff = window.QSROffline.getActiveStaffIdentity();
        if (!staff) {
          window.QSROffline.saveLocalDraft(body);
          throw new Error('Identify Staff First: Valid staff PIN identification is required. Your reading has been saved as a local draft.');
        }
        const tpl = getSelectedTemplate();
        if (!tpl) throw new Error('Select a valid cached template before submitting offline.');
        const status = window.QSROffline.evaluateOfflineThreshold(body.reading, body.unit, tpl.schema_definition);
        if (status === 'OUT_OF_RANGE' && (!body.correctiveAction || !body.correctiveAction.description)) {
          throw new Error('Out-of-range temperature requires a corrective action description.');
        }
        await window.QSROffline.queueOperation({
          organizationId: localStorage.getItem('qsr_org_id'),
          locationId: body.locationId,
          staffId: staff.staffId,
          deviceId: localStorage.getItem('qsr_device_id'),
          templateId: tpl.id,
          templateVersion: tpl.version_number,
          templateName: tpl.name,
          reading: body.reading,
          unit: body.unit,
          notes: body.notes,
          correctiveAction: body.correctiveAction || null,
          captureTimestamp: body.clientCapturedAt,
        });
        window.QSROffline.clearLocalDraft();
        window.QSROps.showToast(`SAVED ON DEVICE (${status}) — PENDING SYNC`, 'warning');
        e.target.reset();
        if (caSection) caSection.style.display = 'none';
        return;
      }

      const res = await window.QSROps.apiFetch('/api/haccp/logs', {
        method: 'POST',
        headers: extraHeaders,
        body: JSON.stringify(body),
      });
      if (window.QSROffline) window.QSROffline.clearLocalDraft();
      window.QSROps.showToast(`Temperature logged: ${res.logEntry.result_status}`, 'success');
      e.target.reset();
      if (caSection) caSection.style.display = 'none';
      loadLogs();
    } catch (err) {
      window.QSROps.showToast(err.message, 'error');
    }
  });

  document.addEventListener('click', async (e) => {
    const amendBtn = e.target.closest('[data-amend-log]');
    if (amendBtn) {
      const logId = amendBtn.dataset.amendLog;
      const log = loadedLogs.find((x) => x.id === logId);
      document.getElementById('amend-log-id').value = logId;

      const metaEl = document.getElementById('amend-record-meta');
      const origEl = document.getElementById('amend-original-reading');
      const unitEl = document.getElementById('amend-unit');
      const readEl = document.getElementById('amend-reading');

      if (log) {
        const origUnit = String(log.measurement_unit || 'F').toUpperCase();
        if (metaEl) {
          metaEl.textContent = `${log.template_name || log.task_type} | ID: ${log.id.slice(0, 8)} | Staff: ${log.staff_initials || '—'} | ${new Date(log.server_received_at).toLocaleString()}`;
        }
        if (origEl) {
          origEl.textContent = `${log.reading_value} °${origUnit}`;
        }
        if (unitEl && (origUnit === 'C' || origUnit === 'F')) {
          unitEl.value = origUnit;
        }
        if (readEl) {
          readEl.value = '';
        }
      }
      window.QSROps.openModal('amend-log-modal');
      return;
    }

    const viewBtn = e.target.closest('[data-view-log]');
    if (viewBtn) {
      const logId = viewBtn.dataset.viewLog;
      const bodyEl = document.getElementById('log-detail-body');
      if (bodyEl) {
        bodyEl.className = 'loading-state';
        bodyEl.textContent = 'Loading audit history...';
      }
      window.QSROps.openModal('log-detail-modal');
      try {
        const detail = await window.QSROps.apiFetch(`/api/haccp/logs/${logId}`);
        const le = detail.logEntry;
        const revs = detail.revisions || [];
        const events = detail.auditEvents || [];
        const revHtml = revs.length
          ? revs
              .map(
                (r) =>
                  `<div style="padding:8px 0;border-bottom:1px solid var(--border-color);">
                    <div><strong>Revision #${r.revision_number}</strong> <span class="mono">${new Date(r.created_at).toLocaleString()}</span></div>
                    <div class="mono" style="font-size:var(--text-sm);">Original: ${escapeText(r.previous_values?.reading_value)} &deg;${escapeText(r.previous_values?.measurement_unit)} &rarr; Corrected: ${escapeText(r.new_values?.reading_value)} &deg;${escapeText(r.new_values?.measurement_unit)}</div>
                    <div style="font-size:var(--text-sm);color:var(--text-secondary);">Reason: ${escapeText(r.reason)}</div>
                  </div>`
              )
              .join('')
          : '<div style="color:var(--text-muted);font-size:var(--text-sm);">No amendments recorded.</div>';

        const evtHtml = events
          .map(
            (ev) =>
              `<div style="font-size:var(--text-xs);padding:4px 0;">
                <span class="badge badge-neutral mono">${escapeText(ev.action_type)}</span>
                <span class="mono">${new Date(ev.server_timestamp).toLocaleString()}</span>
                ${ev.reason ? `— ${escapeText(ev.reason)}` : ''}
              </div>`
          )
          .join('');

        if (bodyEl) {
          bodyEl.className = '';
          bodyEl.innerHTML = `
            <div style="margin-bottom:12px;">
              <strong>${escapeText(le.template_name || le.task_type)}</strong>
              <span class="badge badge-neutral mono" style="margin-left:6px;">${escapeText(String(le.status || 'finalized').toUpperCase())}</span>
              <div class="mono" style="margin-top:6px;">Current Reading: ${escapeText(le.reading_value)} &deg;${escapeText(le.measurement_unit)} (${escapeText(le.result_status)})</div>
            </div>
            <h3 style="font-size:var(--text-sm);margin:12px 0 6px;">Amendment Revisions</h3>
            ${revHtml}
            <h3 style="font-size:var(--text-sm);margin:12px 0 6px;">Append-Only Audit Trail</h3>
            ${evtHtml}
          `;
        }
      } catch (err) {
        if (bodyEl) {
          bodyEl.className = 'error-state';
          bodyEl.textContent = err.message;
        }
      }
      return;
    }

    const voidBtn = e.target.closest('[data-void-log]');
    if (voidBtn) {
      const logId = voidBtn.dataset.voidLog;
      const log = loadedLogs.find((x) => x.id === logId);
      document.getElementById('void-log-id').value = logId;

      const metaEl = document.getElementById('void-record-meta');
      const origEl = document.getElementById('void-original-reading');
      const currEl = document.getElementById('void-current-reading');
      const statEl = document.getElementById('void-current-status');

      if (log) {
        const locLabel = log.store_name ? `${log.store_name} (#${log.store_number || ''})` : 'Location';
        if (metaEl) {
          metaEl.textContent = `${log.template_name || log.task_type} | ${locLabel} | ID: ${log.id.slice(0, 8)}`;
        }
        const origVal = log.original_reading_value ?? log.reading_value;
        const origUnit = String(log.original_measurement_unit || log.measurement_unit || 'F').toUpperCase();
        const currUnit = String(log.measurement_unit || 'F').toUpperCase();
        if (origEl) origEl.textContent = `${origVal} °${origUnit}`;
        if (currEl) currEl.textContent = `${log.reading_value} °${currUnit}`;
        if (statEl) {
          const st = String(log.status || 'finalized').toUpperCase();
          const cls = st === 'AMENDED' ? 'badge-warning' : 'badge-neutral';
          statEl.innerHTML = `<span class="badge ${cls}">${escapeText(st)}</span>`;
        }
      }
      window.QSROps.openModal('void-log-modal');
    }
  });

  document.getElementById('amend-log-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const logId = document.getElementById('amend-log-id').value;
    const rawReading = document.getElementById('amend-reading').value;
    const unit = document.getElementById('amend-unit').value;
    const reason = document.getElementById('amend-reason').value.trim();
    if (rawReading === '' || Number.isNaN(Number(rawReading))) {
      window.QSROps.showToast('Please enter a valid numeric reading.', 'error');
      return;
    }
    if (reason.length < 3) {
      window.QSROps.showToast('Please provide an amendment reason (at least 3 characters).', 'error');
      return;
    }
    try {
      await window.QSROps.apiFetch(`/api/haccp/logs/${logId}/amend`, {
        method: 'POST',
        body: JSON.stringify({
          newReading: Number(rawReading),
          newUnit: unit,
          reason,
        }),
      });
      window.QSROps.closeModal('amend-log-modal');
      e.target.reset();
      window.QSROps.showToast('Record amended and logged.', 'success');
      loadLogs();
    } catch (err) {
      window.QSROps.showToast(err.message, 'error');
    }
  });

  document.getElementById('void-log-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const logId = document.getElementById('void-log-id').value;
    const reason = document.getElementById('void-reason').value.trim();
    if (reason.length < 3) {
      window.QSROps.showToast('Please provide a void reason (at least 3 characters).', 'error');
      return;
    }
    try {
      await window.QSROps.apiFetch(`/api/haccp/logs/${logId}/void`, {
        method: 'POST',
        body: JSON.stringify({
          reason,
        }),
      });
      window.QSROps.closeModal('void-log-modal');
      e.target.reset();
      window.QSROps.showToast('Record voided.', 'warning');
      loadLogs();
    } catch (err) {
      window.QSROps.showToast(err.message, 'error');
    }
  });

  loadAssignedTemplates();
  loadLogs();
});
