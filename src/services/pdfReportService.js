const PDFDocument = require('pdfkit');
const reportService = require('./reportService');

const MAX_PDF_ROWS = 500;
const PDF_BATCH_SIZE = 200;

const COLORS = {
  bg: '#F8FAFC',
  card: '#FFFFFF',
  border: '#E2E8F0',
  text: '#0F172A',
  muted: '#475569',
  accent: '#DC2626',
  successBg: '#DCFCE7',
  successText: '#166534',
  warningBg: '#FEF3C7',
  warningText: '#92400E',
  errorBg: '#FEE2E2',
  errorText: '#991B1B',
  neutralBg: '#F1F5F9',
  neutralText: '#334155',
};

function formatIso(ts) {
  if (!ts) return '—';
  const d = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  return d.toISOString().replace('T', ' ').slice(0, 19) + 'Z';
}

function resolveAuditActor(row) {
  const name = row.actor_staff_name || row.actor_user_name || row.actor_name || null;
  const initials = row.actor_staff_initials || row.actor_user_initials || row.actor_initials || null;
  if (name) {
    return initials ? `${name} (${initials})` : name;
  }
  if (!row.actor_user_id && !row.actor_staff_id) {
    return 'System';
  }
  return 'Unattributed';
}

function resolveAuditLocation(row) {
  if (!row.location_id) {
    return 'Organization-level';
  }
  if (row.location_name && row.store_number) {
    return `${row.location_name} (#${row.store_number})`;
  }
  return row.location_name || row.store_number || 'Location';
}

function formatReadableAuditKey(key) {
  return String(key || '')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (m) => m.toUpperCase());
}

function formatAuditScalar(val) {
  if (val === null || val === undefined) return '—';
  if (typeof val === 'boolean') return val ? 'Yes' : 'No';
  if (typeof val === 'object') {
    const entries = Object.entries(val).slice(0, 6);
    if (entries.length === 0) return '—';
    return entries.map(([k, v]) => `${formatReadableAuditKey(k)}: ${v}`).join(', ');
  }
  const str = String(val);
  return str.length > 180 ? `${str.slice(0, 177)}...` : str;
}

function formatAuditChanges(row) {
  const lines = [];
  const orig = row.original_values && typeof row.original_values === 'object' ? row.original_values : null;
  const next = row.new_values && typeof row.new_values === 'object' ? row.new_values : null;
  const action = String(row.action_type || '').toUpperCase();

  if (orig && next && (orig.reading_value !== undefined || next.reading_value !== undefined)) {
    lines.push('Temperature amended:');
    if (orig.reading_value !== undefined) {
      lines.push(`Original: ${orig.reading_value} ${orig.measurement_unit || ''}`.trim());
    }
    if (next.reading_value !== undefined) {
      lines.push(`Updated: ${next.reading_value} ${next.measurement_unit || ''}`.trim());
    }
  } else if (orig && next && (orig.is_active !== undefined || next.is_active !== undefined)) {
    lines.push('Staff status changed:');
    if (orig.is_active !== undefined) lines.push(`Previous: ${orig.is_active ? 'Active' : 'Inactive'}`);
    if (next.is_active !== undefined) lines.push(`Current: ${next.is_active ? 'Active' : 'Inactive'}`);
  } else if (action.includes('VOID')) {
    lines.push('Record voided (history retained)');
    if (orig && orig.reading_value !== undefined) {
      lines.push(`Reading: ${orig.reading_value} ${orig.measurement_unit || ''}`.trim());
    }
  } else {
    if (orig) {
      for (const [k, v] of Object.entries(orig).slice(0, 5)) {
        lines.push(`Previous ${formatReadableAuditKey(k)}: ${formatAuditScalar(v)}`);
      }
    }
    if (next) {
      for (const [k, v] of Object.entries(next).slice(0, 5)) {
        lines.push(`Updated ${formatReadableAuditKey(k)}: ${formatAuditScalar(v)}`);
      }
    }
  }

  if (row.reason) {
    lines.push(`Reason: ${row.reason}`);
  }

  return lines.length > 0 ? lines.join('\n') : '—';
}

function formatFiltersSummary(filters) {
  const parts = [];
  if (filters.locationId) parts.push(`Location: ${filters.locationId}`);
  if (filters.staffId) parts.push(`Staff: ${filters.staffId}`);
  if (filters.resultStatus) parts.push(`Result: ${filters.resultStatus}`);
  if (filters.recordStatus) parts.push(`Status: ${filters.recordStatus}`);
  if (filters.moduleKey) parts.push(`Module: ${filters.moduleKey}`);
  return parts.length > 0 ? parts.join(' | ') : 'None (all authorized locations & statuses)';
}

function createLimitError(section, total, maxRows) {
  const err = new Error(
    `PDF export limit exceeded in ${section}: ${total} matching rows found, maximum ${maxRows} rows per section allowed. Narrow your date range or filters, or use CSV export.`
  );
  err.status = 413;
  return err;
}

async function fetchAllBounded(fetchFn, params, sectionName, maxRows) {
  const rows = [];
  let offset = 0;

  while (true) {
    const result = await fetchFn({
      ...params,
      filters: {
        ...params.filters,
        limit: PDF_BATCH_SIZE,
        offset,
      },
    });

    const total = Number(result?.pagination?.total ?? result?.rows?.length ?? 0);
    if (total > maxRows) {
      throw createLimitError(sectionName, total, maxRows);
    }

    const batch = result.rows || [];
    rows.push(...batch);

    if (!result.pagination?.hasMore || batch.length === 0) {
      break;
    }
    offset += PDF_BATCH_SIZE;
    if (offset >= maxRows) {
      break;
    }
  }

  return rows;
}

function drawBadge(doc, text, x, y, bg, fg, width = 62) {
  doc.save();
  doc.roundedRect(x, y, width, 13, 3).fill(bg);
  doc.fillColor(fg).font('Helvetica-Bold').fontSize(6.5).text(text, x + 2, y + 3, {
    width: width - 4,
    align: 'center',
    lineBreak: false,
  });
  doc.restore();
}

function ensureSpace(doc, neededHeight) {
  const bottomLimit = doc.page.height - doc.page.margins.bottom;
  if (doc.y + neededHeight > bottomLimit) {
    doc.addPage();
    return true;
  }
  return false;
}

function drawSectionHeading(doc, title) {
  ensureSpace(doc, 44);
  doc.moveDown(0.5);
  const y = doc.y;
  doc.save();
  doc.rect(doc.page.margins.left, y, 4, 14).fill(COLORS.accent);
  doc.fillColor(COLORS.text).font('Helvetica-Bold').fontSize(11).text(title, doc.page.margins.left + 10, y + 1);
  doc.restore();
  doc.y = y + 20;
}

function drawTableHeader(doc, columns, startX) {
  const headerHeight = 20;
  const totalWidth = columns.reduce((sum, c) => sum + c.width, 0);
  const y = doc.y;

  doc.save();
  doc.rect(startX, y, totalWidth, headerHeight).fill(COLORS.bg);
  doc.rect(startX, y, totalWidth, headerHeight).strokeColor(COLORS.border).lineWidth(0.75).stroke();

  let x = startX;
  doc.fillColor(COLORS.muted).font('Helvetica-Bold').fontSize(7.5);
  for (const col of columns) {
    doc.text(col.label, x + 4, y + 6, {
      width: col.width - 8,
      lineBreak: false,
      ellipsis: true,
    });
    x += col.width;
  }
  doc.restore();
  doc.y = y + headerHeight;
}

function renderTable({ doc, columns, rows, emptyMessage, renderRowCells }) {
  const startX = doc.page.margins.left;
  const totalWidth = columns.reduce((sum, c) => sum + c.width, 0);
  const bottomLimit = doc.page.height - doc.page.margins.bottom;

  if (!rows || rows.length === 0) {
    ensureSpace(doc, 32);
    const y = doc.y;
    doc.save();
    doc.rect(startX, y, totalWidth, 26).fill(COLORS.bg).strokeColor(COLORS.border).stroke();
    doc.fillColor(COLORS.muted).font('Helvetica').fontSize(8.5).text(emptyMessage, startX + 10, y + 8, {
      width: totalWidth - 20,
    });
    doc.restore();
    doc.y = y + 32;
    return;
  }

  ensureSpace(doc, 52);
  drawTableHeader(doc, columns, startX);

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const cellPlans = renderRowCells(row);

    let maxCellHeight = 20;
    doc.font('Helvetica').fontSize(7.5);
    for (let c = 0; c < columns.length; c += 1) {
      const plan = cellPlans[c];
      if (plan && plan.measureText) {
        const h = doc.heightOfString(plan.measureText, { width: columns[c].width - 8 }) + 10;
        if (h > maxCellHeight) maxCellHeight = h;
      }
      if (plan && plan.minHeight && plan.minHeight > maxCellHeight) {
        maxCellHeight = plan.minHeight;
      }
    }

    if (doc.y + maxCellHeight > bottomLimit) {
      doc.addPage();
      drawTableHeader(doc, columns, startX);
    }

    const rowY = doc.y;
    doc.save();
    if (i % 2 === 1) {
      doc.rect(startX, rowY, totalWidth, maxCellHeight).fill('#FCFDFE');
    }
    doc.rect(startX, rowY, totalWidth, maxCellHeight).strokeColor(COLORS.border).lineWidth(0.5).stroke();

    let x = startX;
    for (let c = 0; c < columns.length; c += 1) {
      const col = columns[c];
      const plan = cellPlans[c];
      if (plan && typeof plan.draw === 'function') {
        plan.draw(x + 4, rowY + 5, col.width - 8);
      } else if (plan && plan.text !== undefined) {
        doc.fillColor(plan.color || COLORS.text).font(plan.font || 'Helvetica').fontSize(plan.fontSize || 7.5);
        doc.text(plan.text, x + 4, rowY + 5, { width: col.width - 8 });
      }
      x += col.width;
    }
    doc.restore();
    doc.y = rowY + maxCellHeight;
  }

  doc.moveDown(0.5);
}

/**
 * Generate a complete, inspection-ready PDF buffer (or stream to writable).
 * Fetches all required data first so limit errors return cleanly before any PDF bytes are sent.
 */
async function buildCompliancePdfData({
  organizationId,
  organizationName,
  locationMeta,
  authorizedLocationIds,
  reportingTimezone,
  filters,
  includeAudit,
  reportServiceOverride = null,
}) {
  const svc = reportServiceOverride || reportService;
  const baseParams = {
    organizationId,
    authorizedLocationIds,
    reportingTimezone,
    filters,
  };

  const [summary, temperatures, correctiveActions, auditRows] = await Promise.all([
    svc.getComplianceSummary(baseParams),
    fetchAllBounded((p) => svc.getTemperatureReport(p), baseParams, 'Temperature History', MAX_PDF_ROWS),
    fetchAllBounded((p) => svc.getCorrectiveActionReport(p), baseParams, 'Corrective Actions', MAX_PDF_ROWS),
    includeAudit
      ? fetchAllBounded((p) => svc.getAuditReport(p), baseParams, 'Audit History', MAX_PDF_ROWS)
      : Promise.resolve([]),
  ]);

  return {
    generatedAt: new Date(),
    organizationName: organizationName || 'Organization',
    locationMeta: locationMeta || { name: 'All Authorized Locations', storeNumber: 'MULTI' },
    reportingTimezone: summary.reportingTimezone || reportingTimezone || 'UTC',
    filters,
    includeAudit: Boolean(includeAudit),
    summary,
    temperatures,
    correctiveActions,
    auditRows,
  };
}

function renderCompliancePdfDocument(data, outputStream, { compress = true } = {}) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'LETTER',
      compress,
      margins: { top: 45, bottom: 58, left: 40, right: 40 },
      bufferPages: true,
      info: {
        Title: 'QSR Operations Compliance Report',
        Author: 'QSR Operations',
        Subject: 'Food Safety & HACCP Compliance Report',
      },
    });

    const chunks = [];
    if (outputStream) {
      doc.pipe(outputStream);
    } else {
      doc.on('data', (chunk) => chunks.push(chunk));
    }

    doc.on('error', reject);
    doc.on('end', () => {
      resolve(outputStream ? null : Buffer.concat(chunks));
    });

    const contentWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const startX = doc.page.margins.left;

    // A. Report Header
    doc.save();
    doc.rect(startX, doc.y, contentWidth, 4).fill(COLORS.accent);
    doc.restore();
    doc.y += 10;

    doc.fillColor(COLORS.text).font('Helvetica-Bold').fontSize(16).text('QSR Operations — Compliance Report', startX, doc.y);
    doc.fillColor(COLORS.muted).font('Helvetica').fontSize(8.5).text(
      'Read-Only Food Safety & HACCP Inspection Report',
      startX,
      doc.y + 2
    );
    doc.moveDown(0.5);

    const metaY = doc.y;
    const metaHeight = 76;
    doc.save();
    doc.rect(startX, metaY, contentWidth, metaHeight).fill(COLORS.bg);
    doc.rect(startX, metaY, contentWidth, metaHeight).strokeColor(COLORS.border).lineWidth(0.75).stroke();

    const col1X = startX + 10;
    const col2X = startX + contentWidth / 2 + 5;
    doc.fillColor(COLORS.text).font('Helvetica').fontSize(8);
    doc.text(`Organization: ${data.organizationName}`, col1X, metaY + 8, { width: contentWidth / 2 - 15 });
    doc.text(
      `Restaurant / Store: ${data.locationMeta.name} (${data.locationMeta.storeNumber || '—'})`,
      col1X,
      metaY + 21,
      { width: contentWidth / 2 - 15 }
    );
    doc.text(`Reporting Timezone: ${data.reportingTimezone}`, col1X, metaY + 34, { width: contentWidth / 2 - 15 });

    doc.text(
      `Period: ${formatIso(data.summary.startDate)} to ${formatIso(data.summary.endDate)}`,
      col2X,
      metaY + 8,
      { width: contentWidth / 2 - 15 }
    );
    doc.text(`Generated At: ${formatIso(data.generatedAt)}`, col2X, metaY + 21, { width: contentWidth / 2 - 15 });
    doc.text(`Applied Filters: ${formatFiltersSummary(data.filters)}`, col1X, metaY + 50, {
      width: contentWidth - 20,
    });
    doc.restore();
    doc.y = metaY + metaHeight + 8;

    // B. Compliance Summary
    drawSectionHeading(doc, 'Compliance Summary');
    const s = data.summary;
    const kpis = [
      { label: 'Total Readings', value: String(s.totalReadings) },
      { label: 'Active Readings', value: String(s.activeReadings) },
      { label: 'PASS Count', value: String(s.passCount) },
      { label: 'OUT_OF_RANGE', value: String(s.outOfRangeCount) },
      { label: 'Voided Count', value: String(s.voidedCount) },
      { label: 'Amended Count', value: String(s.amendedCount) },
      { label: 'Records With Amendment History', value: String(s.recordsWithAmendmentHistory ?? 0) },
      { label: 'Active Compliance', value: s.activeCompliancePassPercentage !== null ? `${s.activeCompliancePassPercentage}%` : 'N/A' },
      { label: 'Open Actions', value: String(s.openCorrectiveActions) },
      { label: 'Resolved Actions', value: String(s.resolvedCorrectiveActions) },
    ];

    const boxGap = 6;
    const colsPerRow = 3;
    const boxWidth = (contentWidth - boxGap * (colsPerRow - 1)) / colsPerRow;
    const boxHeight = 34;

    for (let i = 0; i < kpis.length; i += colsPerRow) {
      ensureSpace(doc, boxHeight + boxGap);
      const rowY = doc.y;
      for (let j = 0; j < colsPerRow && i + j < kpis.length; j += 1) {
        const kpi = kpis[i + j];
        const bx = startX + j * (boxWidth + boxGap);
        doc.save();
        doc.rect(bx, rowY, boxWidth, boxHeight).fill(COLORS.card).strokeColor(COLORS.border).lineWidth(0.75).stroke();
        doc.fillColor(COLORS.muted).font('Helvetica').fontSize(7.5).text(kpi.label, bx + 8, rowY + 6, { width: boxWidth - 16 });
        doc.fillColor(COLORS.text).font('Helvetica-Bold').fontSize(11).text(kpi.value, bx + 8, rowY + 17, { width: boxWidth - 16 });
        doc.restore();
      }
      doc.y = rowY + boxHeight + boxGap;
    }

    doc.fillColor(COLORS.muted).font('Helvetica-Oblique').fontSize(8).text(
      'Voided records are excluded from active compliance calculations.',
      startX,
      doc.y + 2
    );
    doc.moveDown(0.5);

    // C. Temperature History
    drawSectionHeading(doc, `Temperature History (${data.temperatures.length})`);
    const tempCols = [
      { label: 'Captured / Received (UTC)', width: 112 },
      { label: 'Location & Template', width: 128 },
      { label: 'Staff', width: 46 },
      { label: 'Orig / Curr Reading', width: 96 },
      { label: 'Result', width: 68 },
      { label: 'Status & Sync', width: 82 },
    ];

    renderTable({
      doc,
      columns: tempCols,
      rows: data.temperatures,
      emptyMessage: 'No temperature readings recorded for the selected filters.',
      renderRowCells: (r) => {
        const timeText = `Cap: ${formatIso(r.device_captured_at)}\nRec: ${formatIso(r.server_received_at)}`;
        const locTmpl = `${r.location_name || ''} (${r.store_number || ''})\n${r.template_name || ''} v${r.template_version ?? 1}`;
        const staffText = `${r.staff_name || '—'}\n(${r.staff_initials || '—'})`;
        const hasAmendmentHistory = Boolean(r.is_amended || Number(r.amendment_count || 0) > 0);
        const isVoided = Boolean(r.is_voided || String(r.record_status || '').toLowerCase() === 'voided');
        const origStr = `${r.original_reading} ${r.original_unit}`;
        const currStr = `${r.current_reading} ${r.current_unit}`;
        let readingText = currStr;
        if (hasAmendmentHistory) {
          const parts = [`Original: ${origStr}`, `Amended: ${currStr}`];
          if (r.amendment_count) parts.push(`Revisions: ${r.amendment_count}`);
          if (r.latest_amendment_reason) parts.push(`Reason: ${r.latest_amendment_reason}`);
          if (isVoided) parts.push('Current status: VOIDED');
          readingText = parts.join('\n');
        } else if (isVoided) {
          readingText = `${origStr}\nCurrent status: VOIDED`;
        }
        const syncLabel = r.is_offline_sync ? 'Offline Sync' : 'Online';

        return [
          { text: timeText, measureText: timeText, fontSize: 6.8 },
          { text: locTmpl, measureText: locTmpl, fontSize: 7 },
          { text: staffText, measureText: staffText, fontSize: 7 },
          { text: readingText, measureText: readingText, fontSize: 7.0 },
          {
            minHeight: 24,
            draw: (cx, cy) => {
              const isPass = r.result_status === 'PASS';
              drawBadge(
                doc,
                r.result_status || '—',
                cx,
                cy,
                isPass ? COLORS.successBg : COLORS.errorBg,
                isPass ? COLORS.successText : COLORS.errorText,
                60
              );
            },
          },
          {
            minHeight: 34,
            draw: (cx, cy, cw) => {
              const status = String(r.record_status || 'FINALIZED').toUpperCase();
              const bg = status === 'VOIDED' ? COLORS.errorBg : status === 'AMENDED' ? COLORS.warningBg : COLORS.neutralBg;
              const fg = status === 'VOIDED' ? COLORS.errorText : status === 'AMENDED' ? COLORS.warningText : COLORS.neutralText;
              drawBadge(doc, status, cx, cy, bg, fg, 64);
              const subLines = [syncLabel];
              if (hasAmendmentHistory && isVoided) subLines.push('Amended');
              doc.fillColor(COLORS.muted).font('Helvetica').fontSize(6.5).text(subLines.join(' | '), cx, cy + 16, { width: cw });
            },
          },
        ];
      },
    });

    // D. Corrective Actions
    drawSectionHeading(doc, `Corrective Actions (${data.correctiveActions.length})`);
    const caCols = [
      { label: 'Created / Due (UTC)', width: 100 },
      { label: 'Location & Staff', width: 98 },
      { label: 'Action & Resolution', width: 196 },
      { label: 'Status', width: 68 },
      { label: 'Follow-Up', width: 70 },
    ];

    renderTable({
      doc,
      columns: caCols,
      rows: data.correctiveActions,
      emptyMessage: 'No corrective actions recorded for the selected filters.',
      renderRowCells: (r) => {
        const datesText = `Cr: ${formatIso(r.created_at)}\nDue: ${formatIso(r.follow_up_due_at)}`;
        const locStaff = `${r.location_name || ''}\n${r.employee_name || '—'} (${r.employee_initials || '—'})`;
        const details = [
          `${r.action_type || ''}: ${r.action_taken || ''}`,
          r.original_reading !== null && r.original_reading !== undefined
            ? `Orig: ${r.original_reading} ${r.original_unit || ''}`
            : null,
          r.resolution_notes ? `Resolution: ${r.resolution_notes}` : null,
        ].filter(Boolean).join('\n');
        const followUp = r.follow_up_required ? `Yes (${r.history_count ?? 0} hist)` : `No (${r.history_count ?? 0} hist)`;

        return [
          { text: datesText, measureText: datesText, fontSize: 6.8 },
          { text: locStaff, measureText: locStaff, fontSize: 7 },
          { text: details, measureText: details, fontSize: 7 },
          {
            minHeight: 24,
            draw: (cx, cy) => {
              const st = r.current_status || 'OPEN';
              const isDone = st === 'RESOLVED' || st === 'CLOSED';
              const isProg = st === 'IN_PROGRESS';
              drawBadge(
                doc,
                st,
                cx,
                cy,
                isDone ? COLORS.successBg : isProg ? COLORS.warningBg : COLORS.errorBg,
                isDone ? COLORS.successText : isProg ? COLORS.warningText : COLORS.errorText,
                60
              );
            },
          },
          { text: followUp, measureText: followUp, fontSize: 7 },
        ];
      },
    });

    // E. Audit History (only when permitted)
    if (data.includeAudit) {
      drawSectionHeading(doc, `Audit History (${data.auditRows.length})`);
      const auditCols = [
        { label: 'Timestamp (UTC)', width: 96 },
        { label: 'Actor & Location', width: 96 },
        { label: 'Action & Target', width: 108 },
        { label: 'Reason & Sanitized Changes', width: 232 },
      ];

      renderTable({
        doc,
        columns: auditCols,
        rows: data.auditRows,
        emptyMessage: 'No audit events recorded for the selected filters.',
        renderRowCells: (r) => {
          const tsText = formatIso(r.server_timestamp);
          const actorLoc = `${resolveAuditActor(r)}\n${resolveAuditLocation(r)}`;
          const actionTarget = `${r.action_type || ''}\n${r.target_table || ''} (${String(r.target_record_id || '').slice(0, 8)})`;
          const changes = formatAuditChanges(r);

          return [
            { text: tsText, measureText: tsText, fontSize: 6.8 },
            { text: actorLoc, measureText: actorLoc, fontSize: 7 },
            { text: actionTarget, measureText: actionTarget, fontSize: 7 },
            { text: changes, measureText: changes, fontSize: 6.8 },
          ];
        },
      });
    }

    // F. Page Footer on every buffered page (temporarily zero bottom margin so footer never triggers addPage)
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i += 1) {
      doc.switchToPage(i);
      const savedBottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      const footerY = doc.page.height - 36;
      doc.save();
      doc.moveTo(startX, footerY - 5).lineTo(startX + contentWidth, footerY - 5).strokeColor(COLORS.border).lineWidth(0.5).stroke();
      doc.fillColor(COLORS.muted).font('Helvetica').fontSize(7.5).text(
        `Generated: ${formatIso(data.generatedAt)} | Timezone: ${data.reportingTimezone} | Read-Only Compliance Report`,
        startX,
        footerY,
        { width: contentWidth - 90, lineBreak: false }
      );
      doc.text(
        `Page ${i + 1} of ${range.count}`,
        startX + contentWidth - 85,
        footerY,
        { width: 85, align: 'right', lineBreak: false }
      );
      doc.restore();
      doc.page.margins.bottom = savedBottom;
    }

    doc.end();
  });
}

module.exports = {
  MAX_PDF_ROWS,
  PDF_BATCH_SIZE,
  buildCompliancePdfData,
  renderCompliancePdfDocument,
};
