'use strict';

document.addEventListener('DOMContentLoaded', () => {
  const root = document.getElementById('inspector-root');
  if (!root) return;

  const canViewAudit = root.dataset.canViewAudit === 'true';
  const canListStaff = root.dataset.canListStaff === 'true';

  const locEl = document.getElementById('insp-location');
  const presetEl = document.getElementById('insp-preset');
  const startEl = document.getElementById('insp-start');
  const endEl = document.getElementById('insp-end');
  const staffEl = document.getElementById('insp-staff');
  const resultEl = document.getElementById('insp-result');
  const recStatusEl = document.getElementById('insp-record-status');
  const limitEl = document.getElementById('insp-limit');
  const tzBadge = document.getElementById('insp-tz-badge');

  const tempListEl = document.getElementById('insp-temp-list');
  const caListEl = document.getElementById('insp-ca-list');
  const auditListEl = document.getElementById('insp-audit-list');
  const pageInfoEl = document.getElementById('insp-page-info');
  const prevBtn = document.getElementById('insp-prev-btn');
  const nextBtn = document.getElementById('insp-next-btn');

  let activeTab = 'temperatures';
  let currentOffset = 0;
  let exportInFlight = false;

  function escapeText(str) {
    const d = document.createElement('div');
    d.textContent = str == null ? '' : String(str);
    return d.innerHTML;
  }

  function applyPresetDates(days) {
    const end = new Date();
    const start = new Date(end.getTime() - Number(days) * 24 * 60 * 60 * 1000);
    endEl.value = end.toISOString().slice(0, 10);
    startEl.value = start.toISOString().slice(0, 10);
  }

  function buildQueryParams(includePagination = true) {
    const params = new URLSearchParams();
    if (locEl?.value) params.set('locationId', locEl.value);
    if (staffEl?.value) params.set('staffId', staffEl.value);
    if (resultEl?.value) params.set('resultStatus', resultEl.value);
    if (recStatusEl?.value) params.set('recordStatus', recStatusEl.value);

    if (startEl?.value) params.set('startDate', `${startEl.value}T00:00:00.000Z`);
    if (endEl?.value) params.set('endDate', `${endEl.value}T23:59:59.999Z`);

    if (includePagination) {
      params.set('limit', limitEl?.value || '50');
      params.set('offset', String(currentOffset));
    }
    return params.toString();
  }

  function validateDateInputs() {
    if (!startEl?.value || !endEl?.value) return true;
    const s = new Date(`${startEl.value}T00:00:00.000Z`);
    const e = new Date(`${endEl.value}T23:59:59.999Z`);
    if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime())) {
      window.QSROps.showToast('Please enter valid start and end dates.', 'error');
      return false;
    }
    if (s > e) {
      window.QSROps.showToast('Start date must be before end date.', 'error');
      return false;
    }
    const diffDays = (e.getTime() - s.getTime()) / (24 * 60 * 60 * 1000);
    if (diffDays > 90.001) {
      window.QSROps.showToast('Date range cannot exceed 90 days.', 'error');
      return false;
    }
    return true;
  }

  async function loadStaffOptions() {
    if (!canListStaff || !staffEl) return;
    try {
      const data = await window.QSROps.apiFetch('/api/staff');
      const items = data.staff || [];
      staffEl.innerHTML =
        '<option value="">All Employees</option>' +
        items
          .map((s) => `<option value="${escapeText(s.id)}">${escapeText(s.first_name)} ${escapeText(s.last_name)} (${escapeText(s.initials)})</option>`)
          .join('');
    } catch (_) {}
  }

  async function loadSummary() {
    try {
      const qs = buildQueryParams(false);
      const data = await window.QSROps.apiFetch(`/api/reports/summary?${qs}`);
      document.getElementById('kpi-total').textContent = data.totalReadings ?? 0;
      document.getElementById('kpi-active').textContent = data.activeReadings ?? 0;
      document.getElementById('kpi-pass').textContent = data.passCount ?? 0;
      document.getElementById('kpi-oor').textContent = data.outOfRangeCount ?? 0;
      document.getElementById('kpi-voided').textContent = data.voidedCount ?? 0;
      document.getElementById('kpi-amended').textContent = data.amendedCount ?? 0;
      const amendHistoryEl = document.getElementById('kpi-amend-history');
      if (amendHistoryEl) amendHistoryEl.textContent = data.recordsWithAmendmentHistory ?? 0;
      document.getElementById('kpi-pct').textContent =
        data.activeCompliancePassPercentage !== null && data.activeCompliancePassPercentage !== undefined
          ? `${data.activeCompliancePassPercentage}%`
          : '—';
      document.getElementById('kpi-ca-open').textContent = data.openCorrectiveActions ?? 0;
      document.getElementById('kpi-ca-resolved').textContent = data.resolvedCorrectiveActions ?? 0;
      if (tzBadge && data.reportingTimezone) {
        tzBadge.textContent = `TZ: ${data.reportingTimezone}`;
      }
    } catch (err) {
      window.QSROps.showToast(err.message, 'error');
    }
  }

  function updatePagination(count) {
    const limit = Number(limitEl?.value || 50);
    const pageNum = Math.floor(currentOffset / limit) + 1;
    if (pageInfoEl) {
      pageInfoEl.textContent = `Page ${pageNum} (Showing ${count} records)`;
    }
    if (prevBtn) prevBtn.disabled = currentOffset <= 0;
    if (nextBtn) nextBtn.disabled = count < limit;
  }

  async function loadActiveSection() {
    if (!validateDateInputs()) return;
    const qs = buildQueryParams(true);

    if (activeTab === 'temperatures' && tempListEl) {
      tempListEl.className = 'loading-state';
      tempListEl.textContent = 'Loading temperature history...';
      try {
        const data = await window.QSROps.apiFetch(`/api/reports/temperatures?${qs}`);
        const rows = data.rows || [];
        updatePagination(rows.length);
        if (!rows.length) {
          tempListEl.className = 'empty-state';
          tempListEl.textContent = 'No temperature readings match the selected filters.';
          return;
        }
        tempListEl.className = 'table-wrap';
        tempListEl.innerHTML = `<table class="table">
          <thead>
            <tr>
              <th>Received</th>
              <th>Location</th>
              <th>Template</th>
              <th>Employee</th>
              <th>Original</th>
              <th>Current</th>
              <th>Result</th>
              <th>Status</th>
              <th>Captured / Sync</th>
            </tr>
          </thead>
          <tbody>${rows
            .map((r) => {
              const resBadge = r.result_status === 'PASS' ? 'badge-success' : 'badge-error';
              const stUpper = String(r.record_status || 'finalized').toUpperCase();
              const stBadge =
                stUpper === 'VOIDED' ? 'badge-error' : stUpper === 'AMENDED' ? 'badge-warning' : 'badge-neutral';
              const origText = `${r.original_reading} °${r.original_unit}`;
              const currText = `${r.current_reading} °${r.current_unit}`;
              const syncTag = r.is_offline_sync
                ? '<span class="badge badge-info">OFFLINE SYNC</span>'
                : '<span class="badge badge-neutral">ONLINE</span>';
              return `<tr>
                <td class="mono">${new Date(r.server_received_at).toLocaleString()}</td>
                <td>${escapeText(r.location_name)}<div class="mono" style="font-size:var(--text-xs);color:var(--text-muted);">${escapeText(r.location_timezone)}</div></td>
                <td><strong>${escapeText(r.template_name)}</strong> <span class="mono">v${escapeText(r.template_version || 1)}</span></td>
                <td>${escapeText(r.staff_name)} <span class="mono">(${escapeText(r.staff_initials || '—')})</span></td>
                <td class="mono">${escapeText(origText)}</td>
                <td class="mono">${r.is_amended ? `<strong>${escapeText(currText)}</strong>` : escapeText(currText)}</td>
                <td><span class="badge ${resBadge}">${escapeText(r.result_status)}</span></td>
                <td><span class="badge ${stBadge}">${escapeText(stUpper)}</span></td>
                <td class="mono">${new Date(r.device_captured_at).toLocaleString()}<div>${syncTag}</div></td>
              </tr>`;
            })
            .join('')}</tbody>
        </table>`;
      } catch (err) {
        tempListEl.className = 'error-state';
        tempListEl.textContent = err.message;
      }
      return;
    }

    if (activeTab === 'corrective' && caListEl) {
      caListEl.className = 'loading-state';
      caListEl.textContent = 'Loading corrective actions...';
      try {
        const data = await window.QSROps.apiFetch(`/api/reports/corrective-actions?${qs}`);
        const rows = data.rows || [];
        updatePagination(rows.length);
        if (!rows.length) {
          caListEl.className = 'empty-state';
          caListEl.textContent = 'No corrective actions match the selected filters.';
          return;
        }
        caListEl.className = 'table-wrap';
        caListEl.innerHTML = `<table class="table">
          <thead>
            <tr>
              <th>Created</th>
              <th>Location</th>
              <th>Employee</th>
              <th>Action Type</th>
              <th>Description</th>
              <th>Status</th>
              <th>Follow-Up Due</th>
              <th>Resolution</th>
              <th>History</th>
            </tr>
          </thead>
          <tbody>${rows
            .map((r) => {
              const st = String(r.current_status || 'OPEN').toUpperCase();
              const badge =
                st === 'CLOSED' || st === 'RESOLVED'
                  ? 'badge-success'
                  : st === 'IN_PROGRESS'
                  ? 'badge-warning'
                  : 'badge-error';
              return `<tr>
                <td class="mono">${new Date(r.created_at).toLocaleString()}</td>
                <td>${escapeText(r.location_name)}</td>
                <td>${escapeText(r.employee_name)} <span class="mono">(${escapeText(r.employee_initials || '—')})</span></td>
                <td>${escapeText(r.action_type || '—')}</td>
                <td>${escapeText(r.action_taken)}</td>
                <td><span class="badge ${badge}">${escapeText(st)}</span></td>
                <td class="mono">${r.follow_up_due_at ? new Date(r.follow_up_due_at).toLocaleDateString() : (r.follow_up_required ? 'Required' : '—')}</td>
                <td>${escapeText(r.resolution_notes || '—')}</td>
                <td class="mono">${r.history_count || 0}</td>
              </tr>`;
            })
            .join('')}</tbody>
        </table>`;
      } catch (err) {
        caListEl.className = 'error-state';
        caListEl.textContent = err.message;
      }
      return;
    }

    if (activeTab === 'audit' && canViewAudit && auditListEl) {
      auditListEl.className = 'loading-state';
      auditListEl.textContent = 'Loading audit trail...';
      try {
        const data = await window.QSROps.apiFetch(`/api/reports/audit?${qs}`);
        const rows = data.rows || [];
        updatePagination(rows.length);
        if (!rows.length) {
          auditListEl.className = 'empty-state';
          auditListEl.textContent = 'No audit events match the selected filters.';
          return;
        }
        auditListEl.className = 'table-wrap';
        auditListEl.innerHTML = `<table class="table">
          <thead>
            <tr>
              <th>Timestamp</th>
              <th>Actor</th>
              <th>Action Type</th>
              <th>Target</th>
              <th>Location</th>
              <th>Reason</th>
            </tr>
          </thead>
          <tbody>${rows
            .map((r) => {
              const actor = r.actor_user_name || r.actor_staff_name || 'System';
              const target = r.target_record_id
                ? `${r.target_table} (${String(r.target_record_id).slice(0, 8)})`
                : r.target_table;
              return `<tr>
                <td class="mono">${new Date(r.server_timestamp).toLocaleString()}</td>
                <td>${escapeText(actor)}</td>
                <td><span class="badge badge-neutral mono">${escapeText(r.action_type)}</span></td>
                <td class="mono">${escapeText(target)}</td>
                <td>${escapeText(r.location_name || 'Org-level')}</td>
                <td>${escapeText(r.reason || '—')}</td>
              </tr>`;
            })
            .join('')}</tbody>
        </table>`;
      } catch (err) {
        auditListEl.className = 'error-state';
        auditListEl.textContent = err.message;
      }
    }
  }

  function switchTab(tabName) {
    if (tabName === 'audit' && !canViewAudit) return;
    activeTab = tabName;
    currentOffset = 0;

    document.querySelectorAll('[data-insp-tab]').forEach((btn) => {
      const isAct = btn.dataset.inspTab === tabName;
      btn.className = `btn ${isAct ? 'btn-primary' : 'btn-secondary'}`;
    });

    const secTemps = document.getElementById('insp-section-temperatures');
    const secCa = document.getElementById('insp-section-corrective');
    const secAudit = document.getElementById('insp-section-audit');
    if (secTemps) secTemps.style.display = tabName === 'temperatures' ? 'block' : 'none';
    if (secCa) secCa.style.display = tabName === 'corrective' ? 'block' : 'none';
    if (secAudit) secAudit.style.display = tabName === 'audit' ? 'block' : 'none';

    loadActiveSection();
  }

  presetEl?.addEventListener('change', () => {
    if (presetEl.value !== 'custom') {
      applyPresetDates(presetEl.value);
    }
  });

  startEl?.addEventListener('change', () => {
    if (presetEl) presetEl.value = 'custom';
  });
  endEl?.addEventListener('change', () => {
    if (presetEl) presetEl.value = 'custom';
  });

  document.getElementById('insp-filters-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    currentOffset = 0;
    loadSummary();
    loadActiveSection();
  });

  async function handleExport(btn) {
    if (exportInFlight) return;
    if (!validateDateInputs()) return;

    const kind = btn.dataset.exportKind;
    const csvType = btn.dataset.csvType;
    const qs = buildQueryParams(false);
    let url = '';
    if (kind === 'pdf') {
      url = `/api/reports/export/pdf?${qs}`;
    } else if (kind === 'csv' && csvType) {
      url = `/api/reports/export/csv?type=${encodeURIComponent(csvType)}&${qs}`;
    } else {
      return;
    }

    const originalText = btn.textContent;
    exportInFlight = true;
    btn.disabled = true;
    btn.textContent = 'Exporting...';

    try {
      const res = await fetch(url, { credentials: 'same-origin' });
      if (!res.ok) {
        let errMsg = `Export failed (HTTP ${res.status})`;
        try {
          const payload = await res.json();
          if (payload && payload.error) errMsg = payload.error;
        } catch (_parseErr) {
          // ignore non-JSON error body
        }
        window.QSROps.showToast(errMsg, 'error');
        return;
      }

      const blob = await res.blob();
      const cd = res.headers.get('Content-Disposition') || '';
      const match = cd.match(/filename="([^"]+)"/);
      const fallbackName = kind === 'pdf' ? 'qsr-compliance-report.pdf' : `qsr-${csvType}.csv`;
      const filename = match ? match[1] : fallbackName;

      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
      window.QSROps.showToast(`Downloaded ${filename}`, 'success');
    } catch (err) {
      window.QSROps.showToast(err.message || 'Export failed', 'error');
    } finally {
      exportInFlight = false;
      btn.disabled = false;
      btn.textContent = originalText;
    }
  }

  document.addEventListener('click', (e) => {
    const tabBtn = e.target.closest('[data-insp-tab]');
    if (tabBtn) {
      switchTab(tabBtn.dataset.inspTab);
      return;
    }
    const exportBtn = e.target.closest('[data-export-kind]');
    if (exportBtn) {
      handleExport(exportBtn);
    }
  });

  prevBtn?.addEventListener('click', () => {
    const limit = Number(limitEl?.value || 50);
    currentOffset = Math.max(0, currentOffset - limit);
    loadActiveSection();
  });

  nextBtn?.addEventListener('click', () => {
    const limit = Number(limitEl?.value || 50);
    currentOffset += limit;
    loadActiveSection();
  });

  applyPresetDates(30);
  loadStaffOptions();
  loadSummary();
  loadActiveSection();
});
