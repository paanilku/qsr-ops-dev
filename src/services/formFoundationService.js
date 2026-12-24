'use strict';

const crypto = require('node:crypto');

/**
 * Compute a deterministic, canonical SHA-256 document hash for a scoped form approval
 * (e.g., AM period, PM period, or WEEKLY form).
 * Note: This is an integrity fingerprint for auditability, not a legal/cryptographic PKI certificate.
 */
function computeFormDocumentHash({
  formInstanceId,
  templateVersionId,
  periodKey,
  entries = [],
  revisions = [],
  correctiveActions = [],
}) {
  const sortedEntries = [...entries]
    .map((e) => ({
      id: String(e.id),
      formFieldKey: e.form_field_key || null,
      periodKey: e.period_key || periodKey,
      readingValue: e.reading_value !== undefined && e.reading_value !== null ? String(e.reading_value) : null,
      measurementUnit: e.measurement_unit || null,
      resultStatus: e.result_status || null,
      status: e.status || null,
      staffId: e.staff_id || null,
      deviceCapturedAt: e.device_captured_at ? new Date(e.device_captured_at).toISOString() : null,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  const sortedRevisions = [...revisions]
    .map((r) => ({
      id: String(r.id),
      logEntryId: String(r.log_entry_id),
      revisionNumber: Number(r.revision_number),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  const sortedCAs = [...correctiveActions]
    .map((ca) => ({
      id: String(ca.id),
      logEntryId: String(ca.log_entry_id),
      status: String(ca.status || '').toUpperCase(),
      followUpLogEntryId: ca.follow_up_log_entry_id || null,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  const canonicalPayload = JSON.stringify({
    formInstanceId: String(formInstanceId),
    templateVersionId: String(templateVersionId),
    periodKey: String(periodKey),
    entries: sortedEntries,
    revisions: sortedRevisions,
    correctiveActions: sortedCAs,
  });

  return crypto.createHash('sha256').update(canonicalPayload, 'utf8').digest('hex');
}

/**
 * Evaluate independent period approvals and overall form completion status.
 * An AM signature remains valid when PM entries are added, and an amendment to an AM entry
 * invalidates only the AM approval (marking it stale) while preserving original signature evidence.
 */
function evaluateFormApprovalState({
  requiredPeriods = [],
  signatures = [],
  currentHashesByPeriod = {},
}) {
  const periodStates = {};
  let allRequiredApproved = requiredPeriods.length > 0;

  for (const period of requiredPeriods) {
    const currentManagerSig = signatures
      .filter(
        (s) =>
          s.signature_role === 'MANAGER_APPROVAL' &&
          s.period_key === period &&
          s.is_current === true
      )
      .sort((a, b) => new Date(b.signed_at).getTime() - new Date(a.signed_at).getTime())[0];

    if (!currentManagerSig) {
      periodStates[period] = { status: 'PENDING', signatureId: null, stale: false };
      allRequiredApproved = false;
      continue;
    }

    const expectedHash = currentHashesByPeriod[period];
    const hashMatches = !expectedHash || currentManagerSig.document_hash === expectedHash;

    if (currentManagerSig.decision === 'REJECTED') {
      periodStates[period] = { status: 'REJECTED', signatureId: currentManagerSig.id, stale: false };
      allRequiredApproved = false;
    } else if (!hashMatches) {
      periodStates[period] = { status: 'STALE_AFTER_AMENDMENT', signatureId: currentManagerSig.id, stale: true };
      allRequiredApproved = false;
    } else {
      periodStates[period] = { status: 'APPROVED', signatureId: currentManagerSig.id, stale: false };
    }
  }

  return {
    overallApproved: allRequiredApproved,
    periodStates,
  };
}

/**
 * Build deterministic deduplication key for reminder_events.
 */
function buildReminderDedupKey({
  organizationId,
  locationId,
  formInstanceId = null,
  reminderRuleId,
  scheduledOccurrence,
  periodKey = 'ALL',
  reminderStage,
}) {
  return [
    organizationId,
    locationId,
    formInstanceId || '00000000-0000-0000-0000-000000000000',
    reminderRuleId,
    scheduledOccurrence,
    periodKey,
    reminderStage,
  ].join(':');
}

module.exports = {
  computeFormDocumentHash,
  evaluateFormApprovalState,
  buildReminderDedupKey,
};
