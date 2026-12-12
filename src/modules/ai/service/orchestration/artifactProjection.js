const crypto = require('node:crypto');
const { readSemanticTasks } = require('../business/semanticTaskPolicy');

const MAX_SEMANTIC_TASKS = 12;
const MAX_ARTIFACT_REFERENCES = 24;
const MAX_HISTORY_ROWS = 48;
const ownedHistoryReferences = new WeakMap();
const projectedSnapshots = new WeakMap();
const storedStatuses = new Set(['pending', 'reviewed', 'committed', 'discarded']);
const terminalTask = task => ['completed', 'cancelled'].includes(task.status);
const id = value => typeof value === 'string' && /^[a-z\d][a-z\d_-]{0,49}$/i.test(value)
  && !/^(?:r_|h_|ar_)/.test(value);
const owner = value => ['string', 'number'].includes(typeof value) && String(value).length > 0 && String(value).length <= 64;
const positiveInteger = value => (typeof value === 'number' || typeof value === 'string' && /^\d+$/.test(value))
  && Number.isSafeInteger(Number(value)) && Number(value) > 0;
const json = value => typeof value === 'string' ? JSON.parse(value) : value;
const key = (type, artifactId) => `${type}:${artifactId}`;
const semanticArtifactTaskKey = task => `${task.taskId}:${task.itemId}`;
const artifactReference = (userId, conversationId, type, artifactId) => 'ar_' + crypto.createHash('sha256')
  .update(JSON.stringify([String(userId), conversationId, type, artifactId])).digest('hex').slice(0, 32);
function freeze(value) {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}

// Server-only factory: call AFTER the owner/conversation-bound history loader.
// Never pass request/model JSON. The private brand does not survive serialization;
// projection will not resolve an unbranded array or public opaque artifact ref.
function bindConversationArtifactReferences({ history, userId, conversationId } = {}) {
  if (!owner(userId) || !id(conversationId) || !Array.isArray(history)) throw new TypeError('Invalid owned artifact history');
  const references = new Map();
  let truncated = history.length > MAX_HISTORY_ROWS;
  const add = (type, artifactId) => {
    if (!id(artifactId) || references.has(key(type, artifactId))) return;
    if (references.size >= MAX_ARTIFACT_REFERENCES) { truncated = true; return; }
    references.set(key(type, artifactId), { type, id: artifactId });
  };
  const addList = (type, values) => {
    if (!Array.isArray(values)) return;
    if (values.length > MAX_ARTIFACT_REFERENCES) truncated = true;
    for (const value of values.slice(0, MAX_ARTIFACT_REFERENCES)) add(type, value);
  };
  for (const row of history.slice(-MAX_HISTORY_ROWS).reverse()) {
    if (!row || row.role !== 'assistant'
      || row.user_id != null && String(row.user_id) !== String(userId)
      || row.userId != null && String(row.userId) !== String(userId)
      || row.conversation_id != null && row.conversation_id !== conversationId
      || row.conversationId != null && row.conversationId !== conversationId) continue;
    const business = row.meta?.business || row.business || row;
    add('draft', row.draft_id || row.draftId);
    addList('draft', row.draftIds);
    addList('draft', business.draftIds);
    add('proposal', business.proposal?.id || business.proposalId);
    addList('proposal', business.proposalIds);
  }
  const bound = Object.freeze({ version: 1, scope: 'current-conversation', referenceCount: references.size, truncated });
  ownedHistoryReferences.set(bound, { userId: String(userId), conversationId, references: [...references.values()] });
  return bound;
}

function unknownArtifact(reference, userId, conversationId, reason) {
  return { artifactRef: artifactReference(userId, conversationId, reference.type, reference.id), type: reference.type,
    availability: 'unavailable', available: false, status: 'unknown', observedStatus: null, observedVersion: null,
    expiresAt: null, readyForReview: null, reason, receipt: { available: false, status: 'unknown', completed: null } };
}
function receiptSnapshot(row, type, asOf) {
  if (row.status !== 'committed') return { available: true, status: 'not_applicable', completed: false };
  if (type === 'draft') {
    if (typeof row.committed_record_id !== 'string' || !row.committed_record_id) return { available: false, status: 'unknown', completed: null };
    return { available: true, kind: 'transaction.create', status: 'committed', completed: true,
      ...(positiveInteger(row.committed_at_ms) && Number(row.committed_at_ms) <= asOf ? { committedAt: Number(row.committed_at_ms) } : {}) };
  }
  let receipt;
  try { receipt = json(row.receipt); } catch { return { available: false, status: 'unknown', completed: null }; }
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) || receipt.kind !== row.kind)
    return { available: false, status: 'unknown', completed: null };
  // A committed backup proposal is only a submission receipt, not job success.
  // Its actual persisted job is read separately without calling getReceipt(),
  // which can update jobs and inspect workers as a side effect.
  if (row.kind === 'system.backup') return { available: false, kind: row.kind, status: 'unknown', completed: null };
  if (typeof receipt.recordId !== 'string' || !receipt.recordId) return { available: false, status: 'unknown', completed: null };
  return { available: true, kind: row.kind, status: 'committed', completed: true,
    ...(positiveInteger(receipt.committedAt) && Number(receipt.committedAt) <= asOf ? { committedAt: Number(receipt.committedAt) } : {}),
    ...(Number.isSafeInteger(receipt.count) && receipt.count >= 0 && Array.isArray(receipt.recordIds)
      && receipt.recordIds.length === receipt.count ? { recordCount: receipt.count } : {}) };
}
function currentArtifact(row, reference, userId, conversationId, asOf) {
  if (!row || row.id !== reference.id || String(row.user_id) !== String(userId) || row.conversation_id !== conversationId
    || !storedStatuses.has(row.status) || !positiveInteger(row.version) || !positiveInteger(row.expires_at)
    || reference.type === 'proposal' && (typeof row.kind !== 'string' || !/^[a-z][a-z\d]*\.[a-z][a-z\d]*$/i.test(row.kind)))
    return unknownArtifact(reference, userId, conversationId, 'invalid_row');
  let missingFields = [], actionUnavailable = false;
  try {
    if (['pending', 'reviewed'].includes(row.status)) {
      missingFields = json(row.missing_fields) ?? [];
      actionUnavailable = json(row.action_unavailable) ?? false;
      if (!Array.isArray(missingFields) || missingFields.some(field => typeof field !== 'string')
        || typeof actionUnavailable !== 'boolean') throw new TypeError('Invalid readiness');
    }
  } catch { return unknownArtifact(reference, userId, conversationId, 'invalid_row'); }
  const status = ['pending', 'reviewed'].includes(row.status) && Number(row.expires_at) <= asOf ? 'expired' : row.status;
  return { artifactRef: artifactReference(userId, conversationId, reference.type, reference.id), type: reference.type,
    kind: reference.type === 'draft' ? 'transaction.create' : row.kind, availability: 'available', available: true,
    status, observedStatus: row.status, observedVersion: Number(row.version), expiresAt: Number(row.expires_at),
    readyForReview: ['pending', 'reviewed'].includes(status) && missingFields.length === 0 && !actionUnavailable,
    receipt: receiptSnapshot(row, reference.type, asOf) };
}

// Read-only projection, NOT authorization or rebinding. state must come from
// loadSemanticTasks after persisted user-source verification. Preserve the raw
// initial state for user CAS; never persist this snapshot as the source history.
// Integration MUST gate existing task mutations using snapshot.tasks.blocked,
// available and versionMismatch: readSemanticTasks does not enforce those flags.
async function projectSemanticArtifacts({ state, executor, userId, conversationId, now = Date.now, historyReferences } = {}) {
  let asOf;
  try { const value = typeof now === 'function' ? now() : now; asOf = value instanceof Date ? value.getTime() : Number(value); }
  catch { asOf = NaN; }
  const validScope = owner(userId) && id(conversationId);
  const validTime = Number.isSafeInteger(asOf) && asOf > 0;
  const safeState = validScope && validTime ? readSemanticTasks(state, { userId, conversationId, now: asOf }) : null;
  const trustedHistory = historyReferences && ownedHistoryReferences.get(historyReferences);
  const validHistory = !historyReferences || trustedHistory?.userId === String(userId) && trustedHistory.conversationId === conversationId;
  const validInput = validScope && validTime && validHistory && (state == null || safeState != null);
  const references = new Map();
  const add = reference => {
    if (references.has(key(reference.type, reference.id))) return;
    if (references.size < MAX_ARTIFACT_REFERENCES) references.set(key(reference.type, reference.id), reference);
  };
  if (validInput) {
    for (const task of safeState?.tasks || []) if (task.proposalId) add({ type: 'proposal', id: task.proposalId });
    for (const reference of trustedHistory?.references || []) add(reference);
  }
  const snapshots = new Map();
  const rowsByReference = new Map();
  const queryBatch = async type => {
    const selected = [...references.values()].filter(reference => reference.type === type);
    if (!selected.length) return;
    const placeholders = selected.map(() => '?').join(',');
    const fields = type === 'draft'
      ? 'id,user_id,conversation_id,status,version,expires_at,missing_fields,committed_record_id,UNIX_TIMESTAMP(committed_at)*1000 AS committed_at_ms'
      : "id,user_id,conversation_id,kind,status,version,expires_at,JSON_EXTRACT(payload,'$.missingFields') AS missing_fields,JSON_EXTRACT(payload,'$.actionUnavailable') AS action_unavailable,receipt";
    try {
      const [rows] = await executor.execute(`SELECT ${fields} FROM ${type === 'draft' ? 'bus_ai_draft' : 'ai_business_proposal'}
        WHERE user_id = ? AND conversation_id = ? AND id IN (${placeholders}) LIMIT ${MAX_ARTIFACT_REFERENCES}`,
      [userId, conversationId, ...selected.map(reference => reference.id)]);
      if (!Array.isArray(rows) || rows.length > selected.length) throw new TypeError('Invalid artifact rows');
      for (const reference of selected) {
        const matches = rows.filter(row => row?.id === reference.id);
        const artifact = matches.length === 1 ? currentArtifact(matches[0], reference, userId, conversationId, asOf)
          : unknownArtifact(reference, userId, conversationId, matches.length ? 'invalid_row' : 'not_found');
        snapshots.set(key(type, reference.id), artifact);
        if (artifact.available) rowsByReference.set(key(type, reference.id), matches[0]);
      }
    } catch {
      for (const reference of selected) snapshots.set(key(type, reference.id), unknownArtifact(reference, userId, conversationId, 'read_failed'));
    }
  };
  // At most two artifact batches plus one bounded backup receipt batch. Never
  // read aggregate counts here: an empty reference window is not a zero count.
  if (validInput) { await queryBatch('draft'); await queryBatch('proposal'); }
  const backups = [...rowsByReference.values()].filter(row => row.kind === 'system.backup' && row.status === 'committed');
  const jobs = [];
  for (const row of backups) {
    try { const receipt = json(row.receipt); if (receipt?.kind === row.kind && id(receipt.jobRef)) jobs.push({ proposalId: row.id, jobId: receipt.jobRef }); }
    catch { /* Committed status is still authoritative; the receipt is unknown. */ }
  }
  if (jobs.length) {
    try {
      const placeholders = jobs.map(() => '?').join(',');
      const [rows] = await executor.execute(`SELECT j.id,j.user_id,j.proposal_id,j.status,p.conversation_id
        FROM ai_background_job j JOIN ai_business_proposal p ON p.id = j.proposal_id
        WHERE j.user_id = ? AND p.user_id = ? AND p.conversation_id = ?
          AND p.id IN (${placeholders}) AND j.id IN (${placeholders}) LIMIT ${MAX_ARTIFACT_REFERENCES}`,
      [userId, userId, conversationId, ...jobs.map(job => job.proposalId), ...jobs.map(job => job.jobId)]);
      if (!Array.isArray(rows) || rows.length > jobs.length) throw new TypeError('Invalid receipt rows');
      for (const job of jobs) {
        const matches = rows.filter(row => row?.id === job.jobId && row.proposal_id === job.proposalId);
        const row = matches[0];
        if (matches.length === 1 && String(row.user_id) === String(userId) && row.conversation_id === conversationId
          && ['queued', 'running', 'succeeded', 'failed'].includes(row.status))
          snapshots.get(key('proposal', job.proposalId)).receipt = { available: true, kind: 'system.backup', status: row.status, completed: row.status === 'succeeded' };
      }
    } catch { /* Leave receipts unknown. No worker recovery or optimistic success. */ }
  }
  const taskSnapshots = (safeState?.tasks || []).map(task => {
    const artifact = task.proposalId ? snapshots.get(key('proposal', task.proposalId)) : null;
    const available = task.proposalId ? artifact?.available === true && validInput : validInput;
    const boundVersion = positiveInteger(task.proposalVersion) ? Number(task.proposalVersion) : null;
    const versionMismatch = !!artifact?.available && boundVersion != null && boundVersion !== artifact.observedVersion;
    let blockReason = !validInput || task.proposalId && !available ? 'projection_unavailable'
      : artifact && artifact.kind !== task.kind ? 'kind_mismatch'
        : artifact && boundVersion == null ? 'binding_version_unavailable' : null;
    if (artifact?.available && artifact.kind === task.kind) {
      if (artifact.status === 'committed') { task.status = 'completed'; blockReason = null; }
      else if (artifact.status === 'discarded') { task.status = 'cancelled'; blockReason = null; }
      else if (terminalTask(task)) blockReason ||= 'terminal_state_conflict';
      else if (artifact.status === 'expired') task.expired = true;
      else if (versionMismatch) blockReason ||= 'version_mismatch';
    }
    if (!terminalTask(task) && task.expired) blockReason ||= 'expired';
    const blocked = !!blockReason;
    // Keep historical terminal decisions and raw TTL/binding/digests intact.
    // Clear stale projection metadata by overwriting it, not by changing fields.
    Object.assign(task, { blocked, blockReason, observedVersion: artifact?.observedVersion ?? null,
      observedStatus: artifact?.status ?? null, projectionAvailable: available });
    return { taskKey: semanticArtifactTaskKey(task), taskRef: { taskId: task.taskId, itemId: task.itemId, revision: task.revision },
      kind: task.kind, status: terminalTask(task) ? task.status : task.expired ? 'expired' : blocked ? 'blocked' : task.status,
      available, blocked, blockReason, versionMismatch, boundVersion,
      observedVersion: artifact?.observedVersion ?? null, observedStatus: artifact?.status ?? null,
      ...(artifact ? { artifactRef: artifact.artifactRef } : {}) };
  });
  const artifacts = [...snapshots.values()];
  const anyUnavailable = artifacts.some(artifact => !artifact.available || !artifact.receipt.available);
  const anyAvailable = artifacts.some(artifact => artifact.available);
  const availability = !validInput ? 'unavailable' : !artifacts.length ? 'not_needed'
    : anyUnavailable ? anyAvailable ? 'partial' : 'unavailable' : 'available';
  const snapshot = freeze({ version: 1, scope: 'current-conversation', asOf: validTime ? asOf : null,
    status: availability === 'available' ? 'current' : availability, availability,
    truncated: !!historyReferences?.truncated || !!trustedHistory && trustedHistory.references.some(reference => !references.has(key(reference.type, reference.id))),
    tasks: taskSnapshots, artifacts });
  projectedSnapshots.set(snapshot, safeState);
  return { state: safeState, snapshot };
}

// No fields, original user sources, business IDs, receipt IDs or policy IDs.
// Existing taskRef identities stay intact for the task revision/source contract.
function summarizeProjectedSemanticTasks({ state, snapshot } = {}) {
  if (!state || projectedSnapshots.get(snapshot) !== state) return null;
  return { version: 1, scope: snapshot.scope, asOf: snapshot.asOf, availability: snapshot.availability,
    tasks: snapshot.tasks.map(entry => {
      const task = state.tasks.find(task => semanticArtifactTaskKey(task) === entry.taskKey);
      const policy = task?.bookingPolicy;
      return { ...entry, ...(policy ? { bookingPolicy: { ruleId: policy.ruleId, version: policy.version,
        originalCurrency: policy.originalCurrency, bookingBasis: policy.bookingBasis, numericAmount: policy.numericAmount,
        noConversion: policy.noConversion, decisionStatus: policy.decisionStatus, expiresAt: policy.expiresAt } } : {}) };
    }) };
}

module.exports = { MAX_SEMANTIC_TASKS, MAX_ARTIFACT_REFERENCES, bindConversationArtifactReferences,
  projectSemanticArtifacts, summarizeProjectedSemanticTasks, semanticArtifactTaskKey };
