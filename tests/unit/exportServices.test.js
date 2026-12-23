'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Writable } = require('node:stream');

const {
  escapeCsvCell,
  formatCsvRow,
  streamCsvReport,
} = require('../../src/services/csvReportService');
const {
  MAX_PDF_ROWS,
  buildCompliancePdfData,
  renderCompliancePdfDocument,
} = require('../../src/services/pdfReportService');

function makeMemoryWritable() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
      callback();
    },
  });
  return {
    stream,
    toString: () => Buffer.concat(chunks).toString('utf8'),
  };
}

test('csvReportService: formula injection neutralization and RFC 4180 escaping', () => {
  assert.equal(escapeCsvCell('=1+1'), "'=1+1");
  assert.equal(escapeCsvCell('+SUM(A1:A2)'), "'+SUM(A1:A2)");
  assert.equal(escapeCsvCell('-cmd|calc'), "'-cmd|calc");
  assert.equal(escapeCsvCell('@SUM(1,2)'), `"'@SUM(1,2)"`);
  assert.equal(escapeCsvCell('\t=1+1'), "'\t=1+1");
  assert.equal(escapeCsvCell('\r=1+1'), `"\'\r=1+1"`);
  assert.equal(escapeCsvCell('Hello, "World"\nLine2'), '"Hello, ""World""\nLine2"');
  assert.equal(escapeCsvCell('Café Montréal — 3.5°C'), 'Café Montréal — 3.5°C');
  // Numeric negative temperatures remain numeric when isText: false
  assert.equal(escapeCsvCell(-18.5, { isText: false }), '-18.5');
  assert.equal(formatCsvRow(['=bad', { value: -4.2, isText: false }, 'ok']), "'=bad,-4.2,ok\r\n");
});

test('csvReportService: streams multi-batch CSV and enforces maxRows without partial output', async () => {
  const allRows = Array.from({ length: 5 }, (_, i) => ({
    log_entry_id: `id-${i + 1}`,
    location_name: '=Store',
    store_number: 'S-1',
    template_name: 'Walk-in Cooler',
    template_version: 1,
    staff_name: 'Alice',
    staff_initials: 'AL',
    device_id: null,
    original_reading: 3.5,
    original_unit: 'C',
    current_reading: 3.5,
    current_unit: 'C',
    canonical_celsius: 3.5,
    result_status: 'PASS',
    record_status: 'FINALIZED',
    is_amended: false,
    amendment_count: 0,
    is_voided: false,
    device_captured_at: '2026-12-20T10:00:00.000Z',
    server_received_at: '2026-12-20T10:00:05.000Z',
    is_offline_sync: false,
    sync_operation_id: null,
    location_timezone: 'America/New_York',
  }));

  const fakeReportService = {
    async getTemperatureReport({ filters }) {
      const slice = allRows.slice(filters.offset, filters.offset + filters.limit);
      return {
        rows: slice,
        pagination: {
          total: allRows.length,
          limit: filters.limit,
          offset: filters.offset,
          hasMore: filters.offset + slice.length < allRows.length,
        },
        reportingTimezone: 'America/New_York',
      };
    },
  };

  const mem = makeMemoryWritable();
  let headerCallbackCount = 0;
  const { totalExported } = await streamCsvReport({
    type: 'temperatures',
    organizationId: 'org-1',
    authorizedLocationIds: ['loc-1'],
    reportingTimezone: 'America/New_York',
    filters: {},
    writable: mem.stream,
    onHeadersReady: () => {
      headerCallbackCount += 1;
    },
    batchSize: 2,
    maxRows: 10,
    reportServiceOverride: fakeReportService,
  });

  assert.equal(totalExported, 5);
  assert.equal(headerCallbackCount, 1);
  const text = mem.toString();
  assert.ok(text.startsWith('\uFEFFLog Entry ID,Location,'));
  assert.ok(text.includes("'=Store"));

  // Exceeding maxRows rejects BEFORE headers are written
  const memFail = makeMemoryWritable();
  let failHeadersCalled = false;
  await assert.rejects(
    () =>
      streamCsvReport({
        type: 'temperatures',
        organizationId: 'org-1',
        authorizedLocationIds: ['loc-1'],
        reportingTimezone: 'America/New_York',
        filters: {},
        writable: memFail.stream,
        onHeadersReady: () => {
          failHeadersCalled = true;
        },
        batchSize: 2,
        maxRows: 3,
        reportServiceOverride: fakeReportService,
      }),
    (err) => err.status === 413 && /limit exceeded/i.test(err.message)
  );
  assert.equal(failHeadersCalled, false);
  assert.equal(memFail.toString(), '');
});

test('pdfReportService: generates valid PDF with empty datasets, multi-page rows, and enforces MAX_PDF_ROWS', async () => {
  const emptySvc = {
    async getComplianceSummary() {
      return {
        totalReadings: 0,
        activeReadings: 0,
        passCount: 0,
        outOfRangeCount: 0,
        voidedCount: 0,
        amendedCount: 0,
        activeCompliancePassPercentage: null,
        openCorrectiveActions: 0,
        resolvedCorrectiveActions: 0,
        startDate: '2026-12-01T00:00:00.000Z',
        endDate: '2026-12-23T23:59:59.999Z',
        reportingTimezone: 'UTC',
      };
    },
    async getTemperatureReport() {
      return { rows: [], pagination: { total: 0, hasMore: false } };
    },
    async getCorrectiveActionReport() {
      return { rows: [], pagination: { total: 0, hasMore: false } };
    },
    async getAuditReport() {
      return { rows: [], pagination: { total: 0, hasMore: false } };
    },
  };

  const emptyData = await buildCompliancePdfData({
    organizationId: 'org-1',
    organizationName: 'Test Org',
    locationMeta: { name: 'Store 1', storeNumber: 'S-1' },
    authorizedLocationIds: ['loc-1'],
    reportingTimezone: 'UTC',
    filters: {},
    includeAudit: false,
    reportServiceOverride: emptySvc,
  });
  const emptyBuf = await renderCompliancePdfDocument(emptyData);
  assert.ok(Buffer.isBuffer(emptyBuf));
  assert.ok(emptyBuf.subarray(0, 7).toString('ascii').startsWith('%PDF-1.'));
  assert.ok(emptyBuf.toString('ascii').includes('%%EOF'));

  // Large dataset limit rejection
  const overLimitSvc = {
    ...emptySvc,
    async getTemperatureReport() {
      return { rows: [], pagination: { total: MAX_PDF_ROWS + 1, hasMore: false } };
    },
  };
  await assert.rejects(
    () =>
      buildCompliancePdfData({
        organizationId: 'org-1',
        organizationName: 'Test Org',
        locationMeta: { name: 'Store 1', storeNumber: 'S-1' },
        authorizedLocationIds: ['loc-1'],
        reportingTimezone: 'UTC',
        filters: {},
        includeAudit: true,
        reportServiceOverride: overLimitSvc,
      }),
    (err) => err.status === 413 && /PDF export limit exceeded/i.test(err.message)
  );
});

test('csvReportService: audit actor attribution, store_number, org-level events, and amended+voided retention', async () => {
  const fakeSvc = {
    async getTemperatureReport() {
      return {
        rows: [
          {
            log_entry_id: 'log-1',
            location_name: 'Main Store',
            store_number: 'S-101',
            template_name: 'Walk-in Cooler',
            template_version: 2,
            staff_name: 'Jane Doe',
            staff_initials: 'JD',
            device_id: null,
            original_reading: 8.0,
            original_unit: 'C',
            current_reading: 7.0,
            current_unit: 'C',
            canonical_celsius: 7.0,
            result_status: 'OUT_OF_RANGE',
            record_status: 'voided',
            is_amended: false, // simulate stale flag while amendment_count = 1
            amendment_count: 1,
            is_voided: true,
            device_captured_at: '2026-12-20T10:00:00.000Z',
            server_received_at: '2026-12-20T10:00:05.000Z',
            is_offline_sync: false,
            sync_operation_id: null,
            location_timezone: 'America/New_York',
          },
        ],
        pagination: { total: 1, hasMore: false },
        reportingTimezone: 'America/New_York',
      };
    },
    async getAuditReport() {
      return {
        rows: [
          {
            audit_event_id: 'aud-owner',
            organization_id: 'org-1',
            location_id: 'loc-1',
            location_name: 'Main Store',
            store_number: 'S-101',
            action_type: 'AMEND',
            target_table: 'log_entries',
            target_record_id: 'log-1',
            actor_user_id: 'u-1',
            actor_staff_id: null,
            actor_user_name: 'Owner User',
            actor_user_initials: 'OU',
            actor_staff_name: null,
            actor_staff_initials: null,
            reason: 'Owner fix',
            original_values: { reading_value: 8 },
            new_values: { reading_value: 7 },
            server_timestamp: '2026-12-20T10:05:00.000Z',
            location_timezone: 'America/New_York',
          },
          {
            audit_event_id: 'aud-staff',
            organization_id: 'org-1',
            location_id: 'loc-1',
            location_name: 'Main Store',
            store_number: 'S-101',
            action_type: 'CREATE',
            target_table: 'log_entries',
            target_record_id: 'log-2',
            actor_user_id: null,
            actor_staff_id: 's-1',
            actor_user_name: null,
            actor_user_initials: null,
            actor_staff_name: 'Kitchen Staff',
            actor_staff_initials: 'KS',
            reason: null,
            original_values: null,
            new_values: { reading_value: 2.5 },
            server_timestamp: '2026-12-20T10:01:00.000Z',
            location_timezone: 'America/New_York',
          },
          {
            audit_event_id: 'aud-system',
            organization_id: 'org-1',
            location_id: null,
            location_name: null,
            store_number: null,
            action_type: 'ORG_POLICY',
            target_table: 'organizations',
            target_record_id: 'org-1',
            actor_user_id: null,
            actor_staff_id: null,
            actor_user_name: null,
            actor_user_initials: null,
            actor_staff_name: null,
            actor_staff_initials: null,
            reason: 'Automated retention check',
            original_values: null,
            new_values: null,
            server_timestamp: '2026-12-20T00:00:00.000Z',
            location_timezone: 'UTC',
          },
        ],
        pagination: { total: 3, hasMore: false },
        reportingTimezone: 'America/New_York',
      };
    },
  };

  const tempMem = makeMemoryWritable();
  await streamCsvReport({
    type: 'temperatures',
    organizationId: 'org-1',
    authorizedLocationIds: ['loc-1'],
    reportingTimezone: 'America/New_York',
    filters: {},
    writable: tempMem.stream,
    reportServiceOverride: fakeSvc,
  });
  const tempCsv = tempMem.toString();
  // Amended=YES and Voided=YES both preserved
  assert.ok(tempCsv.includes(',voided,YES,1,YES,'));

  const auditMem = makeMemoryWritable();
  await streamCsvReport({
    type: 'audit',
    organizationId: 'org-1',
    authorizedLocationIds: ['loc-1'],
    reportingTimezone: 'America/New_York',
    filters: {},
    writable: auditMem.stream,
    reportServiceOverride: fakeSvc,
  });
  const auditCsv = auditMem.toString();
  assert.ok(auditCsv.includes(',Main Store,S-101,AMEND,log_entries,log-1,Owner User,OU,'));
  assert.ok(auditCsv.includes(',Main Store,S-101,CREATE,log_entries,log-2,Kitchen Staff,KS,'));
  assert.ok(auditCsv.includes(',Organization-level,Organization-level,ORG_POLICY,organizations,org-1,System,,'));
});

test('pdfReportService: multi-page pagination has zero blank/footer-only pages, accurate page counts, and readable amendment/audit history', async () => {
  const manyTemps = Array.from({ length: 38 }, (_, idx) => ({
    log_entry_id: `log-${idx + 1}`,
    location_name: 'Main Store',
    store_number: 'S-101',
    template_name: idx === 0 ? 'Walk-in Cooler Amended & Voided' : 'Prep Line Cooler',
    template_version: 1,
    staff_name: 'Kitchen Staff',
    staff_initials: 'KS',
    original_reading: idx === 0 ? 8.0 : 3.2,
    original_unit: 'C',
    current_reading: idx === 0 ? 7.0 : 3.2,
    current_unit: 'C',
    result_status: idx === 0 ? 'OUT_OF_RANGE' : 'PASS',
    record_status: idx === 0 ? 'voided' : 'finalized',
    is_amended: idx === 0,
    amendment_count: idx === 0 ? 1 : 0,
    latest_amendment_reason: idx === 0 ? 'Owner amendment verification' : null,
    is_voided: idx === 0,
    device_captured_at: '2026-12-20T10:00:00.000Z',
    server_received_at: '2026-12-20T10:00:05.000Z',
    is_offline_sync: idx % 2 === 0,
  }));

  const auditRows = [
    {
      audit_event_id: 'aud-1',
      organization_id: 'org-1',
      location_id: 'loc-1',
      location_name: 'Main Store',
      store_number: 'S-101',
      action_type: 'AMEND',
      target_table: 'log_entries',
      target_record_id: 'log-1',
      actor_user_id: 'u-1',
      actor_user_name: 'Owner User',
      actor_user_initials: 'OU',
      reason: 'Owner amendment verification with a long descriptive explanation that wraps cleanly across lines',
      original_values: { reading_value: 8.0, measurement_unit: 'C' },
      new_values: { reading_value: 7.0, measurement_unit: 'C' },
      server_timestamp: '2026-12-20T10:05:00.000Z',
    },
    {
      audit_event_id: 'aud-2',
      organization_id: 'org-1',
      location_id: null,
      location_name: null,
      store_number: null,
      action_type: 'STAFF_DEACTIVATE',
      target_table: 'staff',
      target_record_id: 'staff-9',
      actor_user_id: null,
      actor_staff_id: null,
      reason: 'Automated compliance check',
      original_values: { is_active: true },
      new_values: { is_active: false },
      server_timestamp: '2026-12-20T11:00:00.000Z',
    },
  ];

  const multiSvc = {
    async getComplianceSummary() {
      return {
        totalReadings: 38,
        activeReadings: 37,
        passCount: 37,
        outOfRangeCount: 0,
        voidedCount: 1,
        amendedCount: 0,
        recordsWithAmendmentHistory: 1,
        activeCompliancePassPercentage: 100,
        openCorrectiveActions: 0,
        resolvedCorrectiveActions: 0,
        startDate: '2026-12-01T00:00:00.000Z',
        endDate: '2026-12-23T23:59:59.999Z',
        reportingTimezone: 'America/New_York',
      };
    },
    async getTemperatureReport() {
      return { rows: manyTemps, pagination: { total: manyTemps.length, hasMore: false } };
    },
    async getCorrectiveActionReport() {
      return { rows: [], pagination: { total: 0, hasMore: false } };
    },
    async getAuditReport() {
      return { rows: auditRows, pagination: { total: auditRows.length, hasMore: false } };
    },
  };

  const data = await buildCompliancePdfData({
    organizationId: 'org-1',
    organizationName: 'Test Org',
    locationMeta: { name: 'Main Store', storeNumber: 'S-101' },
    authorizedLocationIds: ['loc-1'],
    reportingTimezone: 'America/New_York',
    filters: {},
    includeAudit: true,
    reportServiceOverride: multiSvc,
  });

  const pdfBuf = await renderCompliancePdfDocument(data, null, { compress: false });
  const raw = pdfBuf.toString('latin1');

  // Count actual /Type /Page objects (excluding /Type /Pages)
  const pageMatches = raw.match(/\/Type\s*\/Page\b(?!s)/g) || [];
  const pageCount = pageMatches.length;
  assert.ok(pageCount >= 2, `Expected multi-page PDF, got ${pageCount}`);

  // Decode PDFKit hex-encoded TJ text per content stream to inspect every page
  const decodeStreamText = (streamBody) => {
    const hexTokens = streamBody.match(/<([0-9A-Fa-f]+)>/g) || [];
    return hexTokens.map((h) => Buffer.from(h.slice(1, -1), 'hex').toString('latin1')).join('');
  };
  const streams = [...raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)].map((m) => decodeStreamText(m[1]));
  assert.equal(streams.length, pageCount, 'Each page should have exactly one content stream');

  for (let p = 1; p <= pageCount; p += 1) {
    const pageText = streams[p - 1];
    assert.ok(pageText.includes(`Page ${p} of ${pageCount}`), `Missing footer for Page ${p} of ${pageCount}`);
    // Ensure no footer-only or blank pages: every page must contain operational content beyond the footer
    const withoutFooter = pageText.replace(/Generated:.*Page \d+ of \d+/, '').trim();
    assert.ok(withoutFooter.length > 40, `Page ${p} appears blank or footer-only`);
  }
  assert.ok(!streams.join('\n').includes(`Page ${pageCount + 1} of`), 'Unexpected extra footer page detected');

  const fullText = streams.join('\n');
  assert.ok(fullText.includes('Records With Amendment History'));
  assert.ok(fullText.includes('Original: 8 C'));
  assert.ok(fullText.includes('Amended: 7 C'));
  assert.ok(fullText.includes('Current status: VOIDED'));
  assert.ok(fullText.includes('Owner User (OU)'));
  assert.ok(fullText.includes('Organization-level'));
  assert.ok(fullText.includes('Temperature amended:'));
  assert.ok(fullText.includes('Staff status changed:'));
});
