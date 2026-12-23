'use strict';

const express = require('express');
const { getPool } = require('../db/pool');
const { requireAuth, requirePermission } = require('../middleware/auth');
const {
  parseReportFilters,
  getComplianceSummary,
  getTemperatureReport,
  getCorrectiveActionReport,
  getAuditReport,
} = require('../services/reportService');
const { VALID_CSV_TYPES, streamCsvReport } = require('../services/csvReportService');
const { buildCompliancePdfData, renderCompliancePdfDocument } = require('../services/pdfReportService');

const router = express.Router();

function resolveReportingTimezone(req, filters) {
  if (filters.locationId) {
    const loc = (req.auth.locations || []).find((l) => l.id === filters.locationId);
    if (loc && loc.timezone) return loc.timezone;
  }
  return req.auth.activeOrg?.timezone || 'UTC';
}

router.get(
  '/api/reports/summary',
  requireAuth,
  requirePermission('reports.view'),
  async (req, res, next) => {
    try {
      const filters = parseReportFilters(req.query);
      const summary = await getComplianceSummary({
        organizationId: req.auth.activeOrg.organization_id,
        authorizedLocationIds: req.authorizedLocationIds,
        reportingTimezone: resolveReportingTimezone(req, filters),
        filters,
      });
      return res.json(summary);
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      return next(err);
    }
  }
);

router.get(
  '/api/reports/temperatures',
  requireAuth,
  requirePermission('reports.view'),
  async (req, res, next) => {
    try {
      const filters = parseReportFilters(req.query);
      const report = await getTemperatureReport({
        organizationId: req.auth.activeOrg.organization_id,
        authorizedLocationIds: req.authorizedLocationIds,
        reportingTimezone: resolveReportingTimezone(req, filters),
        filters,
      });
      return res.json(report);
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      return next(err);
    }
  }
);

router.get(
  '/api/reports/corrective-actions',
  requireAuth,
  requirePermission('reports.view'),
  async (req, res, next) => {
    try {
      const filters = parseReportFilters(req.query);
      const report = await getCorrectiveActionReport({
        organizationId: req.auth.activeOrg.organization_id,
        authorizedLocationIds: req.authorizedLocationIds,
        reportingTimezone: resolveReportingTimezone(req, filters),
        filters,
      });
      return res.json(report);
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      return next(err);
    }
  }
);

router.get(
  '/api/reports/audit',
  requireAuth,
  requirePermission('audit.view'),
  async (req, res, next) => {
    try {
      const filters = parseReportFilters(req.query);
      const report = await getAuditReport({
        organizationId: req.auth.activeOrg.organization_id,
        authorizedLocationIds: req.authorizedLocationIds,
        reportingTimezone: resolveReportingTimezone(req, filters),
        filters,
      });
      return res.json(report);
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      return next(err);
    }
  }
);

async function hasAuditViewPermission(roleKey) {
  if (!roleKey) return false;
  const pool = getPool();
  const { rows } = await pool.query(
    'SELECT 1 FROM role_permissions WHERE role_key = $1 AND permission_key = $2',
    [roleKey, 'audit.view']
  );
  return rows.length > 0;
}

router.get(
  '/api/reports/export/pdf',
  requireAuth,
  requirePermission('reports.export'),
  async (req, res, next) => {
    try {
      const filters = parseReportFilters(req.query);
      const roleKey = req.auth.activeOrg?.role_key || 'viewer';
      const includeAudit = await hasAuditViewPermission(roleKey);
      const reportingTimezone = resolveReportingTimezone(req, filters);

      const selectedLoc = filters.locationId
        ? (req.auth.locations || []).find((l) => l.id === filters.locationId)
        : null;
      const locationMeta = selectedLoc
        ? { name: selectedLoc.store_name, storeNumber: selectedLoc.store_number }
        : {
            name: 'All Authorized Locations',
            storeNumber: `${(req.authorizedLocationIds || []).length} location(s)`,
          };

      const pdfData = await buildCompliancePdfData({
        organizationId: req.auth.activeOrg.organization_id,
        organizationName: req.auth.activeOrg.organization_name || 'Organization',
        locationMeta,
        authorizedLocationIds: req.authorizedLocationIds,
        reportingTimezone,
        filters,
        includeAudit,
      });

      const dateSlug = new Date().toISOString().slice(0, 10);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="qsr-compliance-report-${dateSlug}.pdf"`);
      res.setHeader('Cache-Control', 'no-store');

      await renderCompliancePdfDocument(pdfData, res);
      return undefined;
    } catch (err) {
      if (err.status && !res.headersSent) {
        return res.status(err.status).json({ error: err.message });
      }
      return next(err);
    }
  }
);

router.get(
  '/api/reports/export/csv',
  requireAuth,
  requirePermission('reports.export'),
  async (req, res, next) => {
    try {
      const type = String(req.query.type || '').trim();
      if (!VALID_CSV_TYPES.has(type)) {
        return res.status(400).json({
          error: 'Invalid CSV report type. Expected temperatures, corrective-actions, or audit.',
        });
      }

      if (type === 'audit') {
        const roleKey = req.auth.activeOrg?.role_key || 'viewer';
        const allowed = await hasAuditViewPermission(roleKey);
        if (!allowed) {
          return res.status(403).json({
            error: 'Forbidden: audit.view permission is required to export audit CSV.',
          });
        }
      }

      const filters = parseReportFilters(req.query);
      const reportingTimezone = resolveReportingTimezone(req, filters);
      const dateSlug = new Date().toISOString().slice(0, 10);

      await streamCsvReport({
        type,
        organizationId: req.auth.activeOrg.organization_id,
        authorizedLocationIds: req.authorizedLocationIds,
        reportingTimezone,
        filters,
        writable: res,
        onHeadersReady: () => {
          res.setHeader('Content-Type', 'text/csv; charset=utf-8');
          res.setHeader('Content-Disposition', `attachment; filename="qsr-${type}-${dateSlug}.csv"`);
          res.setHeader('Cache-Control', 'no-store');
        },
      });

      return res.end();
    } catch (err) {
      if (err.status && !res.headersSent) {
        return res.status(err.status).json({ error: err.message });
      }
      return next(err);
    }
  }
);

module.exports = router;
