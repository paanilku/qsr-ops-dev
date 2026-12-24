'use strict';

const { getPool, withTransaction } = require('../db/pool');
const { recordAuditEvent } = require('./auditService');
const { validateTemplateSchemaV2 } = require('../validators/templateSchemaV2');

const VALID_MEASUREMENT_TYPES = new Set([
  'COOKING',
  'HOT_HOLDING',
  'COLD_HOLDING',
  'REFRIGERATION',
  'FREEZER',
  'SANITIZER',
  'EQUIPMENT',
]);

const VALID_THRESHOLD_MODES = new Set(['MINIMUM', 'MAXIMUM', 'RANGE', 'TARGET']);
const VALID_UNITS = new Set(['C', 'F']);

function validateTemplateSchema(schema) {
  if (!schema || typeof schema !== 'object') {
    throw Object.assign(new Error('Template schema definition is required.'), { status: 400 });
  }
  if (schema.schemaVersion === 2) {
    return validateTemplateSchemaV2(schema);
  }

  const measurementType = String(schema.measurementType || '').toUpperCase();
  if (!VALID_MEASUREMENT_TYPES.has(measurementType)) {
    throw Object.assign(new Error('Invalid measurementType.'), { status: 400 });
  }

  const unit = String(schema.unit || '').toUpperCase();
  if (!VALID_UNITS.has(unit)) {
    throw Object.assign(new Error('Measurement unit must be C or F.'), { status: 400 });
  }

  const threshold = schema.threshold || {};
  const mode = String(threshold.mode || '').toUpperCase();
  if (!VALID_THRESHOLD_MODES.has(mode)) {
    throw Object.assign(new Error('Threshold mode must be MINIMUM, MAXIMUM, RANGE, or TARGET.'), { status: 400 });
  }

  const min = threshold.min !== undefined && threshold.min !== null && threshold.min !== '' ? Number(threshold.min) : null;
  const max = threshold.max !== undefined && threshold.max !== null && threshold.max !== '' ? Number(threshold.max) : null;
  const target = threshold.target !== undefined && threshold.target !== null && threshold.target !== '' ? Number(threshold.target) : null;
  const tolerance = threshold.tolerance !== undefined && threshold.tolerance !== null && threshold.tolerance !== '' ? Number(threshold.tolerance) : 0;

  if (mode === 'MINIMUM' && !Number.isFinite(min)) {
    throw Object.assign(new Error('MINIMUM threshold requires a numeric min value.'), { status: 400 });
  }
  if (mode === 'MAXIMUM' && !Number.isFinite(max)) {
    throw Object.assign(new Error('MAXIMUM threshold requires a numeric max value.'), { status: 400 });
  }
  if (mode === 'RANGE' && (!Number.isFinite(min) || !Number.isFinite(max) || min > max)) {
    throw Object.assign(new Error('RANGE threshold requires numeric min <= max.'), { status: 400 });
  }
  if (mode === 'TARGET' && (!Number.isFinite(target) || !Number.isFinite(tolerance) || tolerance < 0)) {
    throw Object.assign(new Error('TARGET threshold requires a numeric target and non-negative tolerance.'), { status: 400 });
  }

  return {
    measurementType,
    unit,
    threshold: { mode, min, max, target, tolerance },
    requireCorrectiveAction: schema.requireCorrectiveAction !== false,
    instructions: schema.instructions ? String(schema.instructions).trim() : '',
  };
}

// --- Content Groups ---
async function listContentGroups(organizationId) {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT cg.*,
            (SELECT COUNT(*)::int FROM content_templates ct WHERE ct.content_group_id = cg.id AND ct.status != 'archived') AS template_count
     FROM content_groups cg
     WHERE cg.organization_id = $1
     ORDER BY cg.status ASC, cg.name ASC`,
    [organizationId]
  );
  return rows;
}

async function createContentGroup({ organizationId, name, description = '', actorUserId }) {
  if (!name || String(name).trim().length < 2) {
    throw Object.assign(new Error('Content group name is required.'), { status: 400 });
  }
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO content_groups (organization_id, name, description, created_by_user_id)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [organizationId, String(name).trim(), String(description || '').trim(), actorUserId]
    );
    await recordAuditEvent(client, {
      organizationId,
      targetTable: 'content_groups',
      targetRecordId: rows[0].id,
      actionType: 'CONTENT_GROUP_CREATED',
      newValues: rows[0],
      actorUserId,
    });
    return rows[0];
  });
}

async function updateContentGroup({ organizationId, groupId, name, description, status, actorUserId }) {
  return withTransaction(async (client) => {
    const { rows: prevRows } = await client.query(
      'SELECT * FROM content_groups WHERE id = $1 AND organization_id = $2',
      [groupId, organizationId]
    );
    if (prevRows.length === 0) {
      throw Object.assign(new Error('Content group not found.'), { status: 404 });
    }
    const prev = prevRows[0];
    const { rows } = await client.query(
      `UPDATE content_groups
       SET name = COALESCE($1, name),
           description = COALESCE($2, description),
           status = COALESCE($3, status),
           updated_at = NOW()
       WHERE id = $4 AND organization_id = $5
       RETURNING *`,
      [
        name !== undefined ? String(name).trim() : null,
        description !== undefined ? String(description).trim() : null,
        status !== undefined ? status : null,
        groupId,
        organizationId,
      ]
    );
    await recordAuditEvent(client, {
      organizationId,
      targetTable: 'content_groups',
      targetRecordId: groupId,
      actionType: status === 'archived' ? 'CONTENT_GROUP_ARCHIVED' : 'CONTENT_GROUP_UPDATED',
      originalValues: prev,
      newValues: rows[0],
      actorUserId,
    });
    return rows[0];
  });
}

// --- Versioned Templates ---
async function listTemplatesForOrg(organizationId, contentGroupId = null) {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT ct.*,
            cg.name AS content_group_name,
            tv.id AS latest_version_id,
            tv.version_number,
            tv.schema_definition,
            tv.published_at,
            COALESCE(
              (SELECT json_agg(json_build_object('location_id', l.id, 'store_name', l.store_name, 'store_number', l.store_number))
               FROM template_assignments ta
               JOIN locations l ON l.id = ta.location_id
               WHERE ta.template_id = ct.id AND ta.is_active = TRUE),
              '[]'::json
            ) AS assigned_locations
     FROM content_templates ct
     LEFT JOIN content_groups cg ON cg.id = ct.content_group_id
     LEFT JOIN LATERAL (
       SELECT id, version_number, schema_definition, published_at
       FROM template_versions
       WHERE template_id = ct.id
       ORDER BY version_number DESC
       LIMIT 1
     ) tv ON TRUE
     WHERE ct.organization_id = $1
       AND ($2::uuid IS NULL OR ct.content_group_id = $2)
     ORDER BY ct.updated_at DESC`,
    [organizationId, contentGroupId]
  );
  return rows;
}

async function listAssignedTemplatesForLocation(organizationId, locationId) {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT ct.id, ct.name, ct.category, ct.description, ct.module_key, ct.content_group_id,
            tv.id AS version_id, tv.version_number, tv.schema_definition, tv.published_at
     FROM template_assignments ta
     JOIN content_templates ct ON ct.id = ta.template_id
     JOIN template_versions tv ON tv.id = ct.current_version_id
     WHERE ta.organization_id = $1
       AND ta.location_id = $2
       AND ta.is_active = TRUE
       AND ct.status = 'published'
     ORDER BY ct.name ASC`,
    [organizationId, locationId]
  );
  return rows;
}

async function createTemplate({
  organizationId,
  contentGroupId = null,
  moduleKey = 'haccp_logs',
  name,
  category,
  description = '',
  schemaDefinition,
  actorUserId,
}) {
  if (!name || !category) {
    throw Object.assign(new Error('Template name and category are required.'), { status: 400 });
  }
  const cleanSchema = validateTemplateSchema(schemaDefinition);

  return withTransaction(async (client) => {
    if (contentGroupId) {
      const { rows: cgRows } = await client.query(
        'SELECT id FROM content_groups WHERE id = $1 AND organization_id = $2',
        [contentGroupId, organizationId]
      );
      if (cgRows.length === 0) {
        throw Object.assign(new Error('Content group not found in active organization.'), { status: 403 });
      }
    }

    const { rows: tRows } = await client.query(
      `INSERT INTO content_templates (
         organization_id, content_group_id, module_key, name, category, description, status, created_by_user_id
       ) VALUES ($1, $2, $3, $4, $5, $6, 'draft', $7)
       RETURNING *`,
      [
        organizationId,
        contentGroupId,
        moduleKey,
        String(name).trim(),
        String(category).trim(),
        String(description || '').trim(),
        actorUserId,
      ]
    );
    const template = tRows[0];

    const { rows: vRows } = await client.query(
      `INSERT INTO template_versions (organization_id, template_id, version_number, schema_definition, created_by_user_id)
       VALUES ($1, $2, 1, $3, $4)
       RETURNING *`,
      [organizationId, template.id, JSON.stringify(cleanSchema), actorUserId]
    );

    await recordAuditEvent(client, {
      organizationId,
      moduleKey,
      targetTable: 'content_templates',
      targetRecordId: template.id,
      actionType: 'TEMPLATE_CREATED',
      newValues: { template, version: vRows[0] },
      actorUserId,
    });

    return { ...template, version: vRows[0] };
  });
}

async function editDraftTemplate({ organizationId, templateId, name, description, schemaDefinition, actorUserId }) {
  const cleanSchema = schemaDefinition ? validateTemplateSchema(schemaDefinition) : null;

  return withTransaction(async (client) => {
    const { rows: tRows } = await client.query(
      'SELECT * FROM content_templates WHERE id = $1 AND organization_id = $2',
      [templateId, organizationId]
    );
    if (tRows.length === 0) {
      throw Object.assign(new Error('Template not found.'), { status: 404 });
    }
    const template = tRows[0];
    if (template.status !== 'draft') {
      throw Object.assign(
        new Error('Published or archived templates are immutable. Create a new version instead.'),
        { status: 409 }
      );
    }

    const { rows: updatedRows } = await client.query(
      `UPDATE content_templates
       SET name = COALESCE($1, name),
           description = COALESCE($2, description),
           updated_at = NOW()
       WHERE id = $3 AND organization_id = $4
       RETURNING *`,
      [
        name !== undefined ? String(name).trim() : null,
        description !== undefined ? String(description).trim() : null,
        templateId,
        organizationId,
      ]
    );

    if (cleanSchema) {
      await client.query(
        `UPDATE template_versions
         SET schema_definition = $1
         WHERE id = (
           SELECT id FROM template_versions WHERE template_id = $2 ORDER BY version_number DESC LIMIT 1
         ) AND published_at IS NULL`,
        [JSON.stringify(cleanSchema), templateId]
      );
    }

    await recordAuditEvent(client, {
      organizationId,
      moduleKey: template.module_key,
      targetTable: 'content_templates',
      targetRecordId: templateId,
      actionType: 'TEMPLATE_DRAFT_UPDATED',
      newValues: updatedRows[0],
      actorUserId,
    });

    return updatedRows[0];
  });
}

async function publishTemplate({ organizationId, templateId, actorUserId }) {
  return withTransaction(async (client) => {
    const { rows: tRows } = await client.query(
      'SELECT * FROM content_templates WHERE id = $1 AND organization_id = $2',
      [templateId, organizationId]
    );
    if (tRows.length === 0) {
      throw Object.assign(new Error('Template not found.'), { status: 404 });
    }
    const template = tRows[0];
    if (template.status === 'archived') {
      throw Object.assign(new Error('Cannot publish an archived template.'), { status: 409 });
    }

    const { rows: vRows } = await client.query(
      `SELECT * FROM template_versions
       WHERE template_id = $1
       ORDER BY version_number DESC
       LIMIT 1`,
      [templateId]
    );
    if (vRows.length === 0) {
      throw Object.assign(new Error('No template version found to publish.'), { status: 400 });
    }
    const latestVersion = vRows[0];

    if (!latestVersion.published_at) {
      await client.query(
        'UPDATE template_versions SET published_at = NOW() WHERE id = $1',
        [latestVersion.id]
      );
    }

    const { rows: updated } = await client.query(
      `UPDATE content_templates
       SET status = 'published', current_version_id = $1, updated_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [latestVersion.id, templateId]
    );

    await recordAuditEvent(client, {
      organizationId,
      moduleKey: template.module_key,
      targetTable: 'template_versions',
      targetRecordId: latestVersion.id,
      actionType: 'TEMPLATE_PUBLISHED',
      newValues: { templateId, versionId: latestVersion.id, versionNumber: latestVersion.version_number },
      actorUserId,
    });

    return updated[0];
  });
}

async function createNewTemplateVersion({ organizationId, templateId, schemaDefinition, actorUserId }) {
  const cleanSchema = validateTemplateSchema(schemaDefinition);

  return withTransaction(async (client) => {
    const { rows: tRows } = await client.query(
      'SELECT * FROM content_templates WHERE id = $1 AND organization_id = $2',
      [templateId, organizationId]
    );
    if (tRows.length === 0) {
      throw Object.assign(new Error('Template not found.'), { status: 404 });
    }
    const template = tRows[0];

    const { rows: maxRows } = await client.query(
      'SELECT COALESCE(MAX(version_number), 0)::int AS max_ver FROM template_versions WHERE template_id = $1',
      [templateId]
    );
    const nextVersion = maxRows[0].max_ver + 1;

    const { rows: vRows } = await client.query(
      `INSERT INTO template_versions (organization_id, template_id, version_number, schema_definition, created_by_user_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [organizationId, templateId, nextVersion, JSON.stringify(cleanSchema), actorUserId]
    );

    await client.query(
      `UPDATE content_templates SET status = 'draft', updated_at = NOW() WHERE id = $1`,
      [templateId]
    );

    await recordAuditEvent(client, {
      organizationId,
      moduleKey: template.module_key,
      targetTable: 'template_versions',
      targetRecordId: vRows[0].id,
      actionType: 'TEMPLATE_VERSION_CREATED',
      newValues: { templateId, versionNumber: nextVersion },
      actorUserId,
    });

    return vRows[0];
  });
}

async function archiveTemplate({ organizationId, templateId, actorUserId }) {
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      `UPDATE content_templates
       SET status = 'archived', updated_at = NOW()
       WHERE id = $1 AND organization_id = $2
       RETURNING *`,
      [templateId, organizationId]
    );
    if (rows.length === 0) {
      throw Object.assign(new Error('Template not found.'), { status: 404 });
    }
    await recordAuditEvent(client, {
      organizationId,
      moduleKey: rows[0].module_key,
      targetTable: 'content_templates',
      targetRecordId: templateId,
      actionType: 'TEMPLATE_ARCHIVED',
      actorUserId,
    });
    return rows[0];
  });
}

async function assignTemplateToLocations({ organizationId, templateId, locationIds, actorUserId }) {
  if (!Array.isArray(locationIds)) {
    throw Object.assign(new Error('locationIds must be an array.'), { status: 400 });
  }

  return withTransaction(async (client) => {
    const { rows: tRows } = await client.query(
      'SELECT * FROM content_templates WHERE id = $1 AND organization_id = $2',
      [templateId, organizationId]
    );
    if (tRows.length === 0) {
      throw Object.assign(new Error('Template not found in active organization.'), { status: 404 });
    }

    for (const locId of locationIds) {
      const { rows: locRows } = await client.query(
        'SELECT id FROM locations WHERE id = $1 AND organization_id = $2 AND is_active = TRUE',
        [locId, organizationId]
      );
      if (locRows.length === 0) {
        throw Object.assign(new Error('Unauthorized or inactive location in assignment list.'), { status: 403 });
      }
    }

    await client.query(
      'UPDATE template_assignments SET is_active = FALSE WHERE template_id = $1 AND organization_id = $2',
      [templateId, organizationId]
    );

    for (const locId of locationIds) {
      await client.query(
        `INSERT INTO template_assignments (organization_id, template_id, location_id, is_active)
         VALUES ($1, $2, $3, TRUE)
         ON CONFLICT (template_id, location_id)
         DO UPDATE SET is_active = TRUE`,
        [organizationId, templateId, locId]
      );
    }

    await recordAuditEvent(client, {
      organizationId,
      moduleKey: tRows[0].module_key,
      targetTable: 'template_assignments',
      targetRecordId: templateId,
      actionType: 'TEMPLATE_ASSIGNED',
      newValues: { templateId, locationIds },
      actorUserId,
    });

    return { templateId, locationIds };
  });
}

module.exports = {
  VALID_MEASUREMENT_TYPES,
  VALID_THRESHOLD_MODES,
  validateTemplateSchema,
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
};
