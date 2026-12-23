'use strict';

const express = require('express');
const { requireAuth, requireRole, requireLocationAccess } = require('../middleware/auth');
const {
  listContentGroups,
  createContentGroup,
  updateContentGroup,
  listTemplatesForOrg,
  listAssignedTemplatesForLocation,
  createTemplate,
  editDraftTemplate,
  publishTemplate,
  createNewTemplateVersion,
  archiveTemplate,
  assignTemplateToLocations,
} = require('../services/templateService');

const router = express.Router();

// --- Content Groups ---
router.get('/api/content-groups', requireAuth, async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg?.organization_id;
    if (!orgId) return res.json({ contentGroups: [] });
    const contentGroups = await listContentGroups(orgId);
    return res.json({ contentGroups });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/content-groups', requireAuth, requireRole(['owner', 'gm']), async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg.organization_id;
    const { name, description } = req.body || {};
    const group = await createContentGroup({
      organizationId: orgId,
      name,
      description,
      actorUserId: req.auth.user.id,
    });
    return res.status(201).json({ contentGroup: group });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    return next(err);
  }
});

router.patch('/api/content-groups/:groupId', requireAuth, requireRole(['owner', 'gm']), async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg.organization_id;
    const { name, description, status } = req.body || {};
    const group = await updateContentGroup({
      organizationId: orgId,
      groupId: req.params.groupId,
      name,
      description,
      status,
      actorUserId: req.auth.user.id,
    });
    return res.json({ contentGroup: group });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    return next(err);
  }
});

// --- Templates ---
router.get('/api/templates', requireAuth, async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg?.organization_id;
    if (!orgId) return res.json({ templates: [] });
    const templates = await listTemplatesForOrg(orgId, req.query.contentGroupId || null);
    return res.json({ templates });
  } catch (err) {
    return next(err);
  }
});

router.get(
  '/api/locations/:locationId/templates',
  requireAuth,
  requireLocationAccess('locationId'),
  async (req, res, next) => {
    try {
      const orgId = req.auth.activeOrg.organization_id;
      const templates = await listAssignedTemplatesForLocation(orgId, req.params.locationId);
      return res.json({ templates });
    } catch (err) {
      return next(err);
    }
  }
);

router.post('/api/templates', requireAuth, requireRole(['owner', 'gm']), async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg.organization_id;
    const { contentGroupId, moduleKey, name, category, description, schemaDefinition } = req.body || {};
    const template = await createTemplate({
      organizationId: orgId,
      contentGroupId: contentGroupId || null,
      moduleKey: moduleKey || 'haccp_logs',
      name,
      category,
      description,
      schemaDefinition,
      actorUserId: req.auth.user.id,
    });
    return res.status(201).json({ template });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    return next(err);
  }
});

router.patch('/api/templates/:templateId', requireAuth, requireRole(['owner', 'gm']), async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg.organization_id;
    const { name, description, schemaDefinition } = req.body || {};
    const template = await editDraftTemplate({
      organizationId: orgId,
      templateId: req.params.templateId,
      name,
      description,
      schemaDefinition,
      actorUserId: req.auth.user.id,
    });
    return res.json({ template });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    return next(err);
  }
});

router.post('/api/templates/:templateId/publish', requireAuth, requireRole(['owner', 'gm']), async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg.organization_id;
    const template = await publishTemplate({
      organizationId: orgId,
      templateId: req.params.templateId,
      actorUserId: req.auth.user.id,
    });
    return res.json({ template });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    return next(err);
  }
});

router.post('/api/templates/:templateId/versions', requireAuth, requireRole(['owner', 'gm']), async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg.organization_id;
    const { schemaDefinition } = req.body || {};
    const version = await createNewTemplateVersion({
      organizationId: orgId,
      templateId: req.params.templateId,
      schemaDefinition,
      actorUserId: req.auth.user.id,
    });
    return res.status(201).json({ version });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    return next(err);
  }
});

router.post('/api/templates/:templateId/archive', requireAuth, requireRole(['owner', 'gm']), async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg.organization_id;
    const template = await archiveTemplate({
      organizationId: orgId,
      templateId: req.params.templateId,
      actorUserId: req.auth.user.id,
    });
    return res.json({ template });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    return next(err);
  }
});

router.put('/api/templates/:templateId/assign', requireAuth, requireRole(['owner', 'gm']), async (req, res, next) => {
  try {
    const orgId = req.auth.activeOrg.organization_id;
    const { locationIds } = req.body || {};
    const result = await assignTemplateToLocations({
      organizationId: orgId,
      templateId: req.params.templateId,
      locationIds,
      actorUserId: req.auth.user.id,
    });
    return res.json(result);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    return next(err);
  }
});

module.exports = router;
