const { assertV3ProposalIntent } = require('../business/businessIntent');
const { classifyCurrentTurn } = require('./currentTurnIntent');
const { KIND_FIELDS } = require('../orchestration/v3Schema');

const LIMIT = 16;
const MEMORY = { write: 'memory_write', delete: 'memory_delete', read: 'memory_read', search: 'memory_search', list: 'memory_list' };
const READS = ['memory_read', 'memory_search', 'memory_list'];
const OUTCOMES = ['blocked', 'needs_input'];
const token = value => typeof value === 'string' && value.length > 0 && value.length <= 128;
const subject = kind => ({ transaction: 'finance', card: 'cards' })[kind.split('.')[0]] || kind.split('.')[0];

// Server-only inputs and marks, never provider-selected goals or authorization.
// actions are enabled kind strings; taskContext.prepareTargets optionally binds
// explicit {kind, ref} targets (also disambiguating overlapping intent gates).
function createTurnGoals({ queryGoals = [], memoryOperation = null, actions = [], message, taskContext } = {}) {
  const intent = classifyCurrentTurn(message), goals = [], queries = new Map();
  const enabled = new Set(Array.isArray(actions) ? actions.filter(kind => Object.hasOwn(KIND_FIELDS, kind)) : []);
  const add = goal => {
    if (goals.length >= LIMIT) throw new RangeError('Turn goal limit exceeded');
    goals.push({ id: `tg_${goals.length + 1}`, status: 'pending', ...goal });
  };
  if (!Array.isArray(queryGoals)) throw new TypeError('queryGoals must be server bindings');
  for (const unused of queryGoals) add({ family: 'query' });
  if (!queryGoals.length && taskContext?.mode === 'query') add({ family: 'query' });
  if (Object.hasOwn(MEMORY, memoryOperation)) add({ family: 'memory', kind: memoryOperation });
  const explicit = taskContext?.prepareTargets;
  if (explicit !== undefined && !Array.isArray(explicit)) throw new TypeError('prepareTargets must be server bindings');
  const targets = explicit || [...enabled].map(kind => ({ kind }));
  const seen = new Set();
  for (const target of targets) {
    const kind = target?.kind;
    if (!enabled.has(kind) || target.ref !== undefined && !token(target.ref)) continue;
    // targetRef actions have incomplete domain checks in the existing gate.
    // Require a known server subject or explicit binding, not another parser.
    if (!explicit && KIND_FIELDS[kind].includes('targetRef') && taskContext?.subject !== subject(kind)) continue;
    try { assertV3ProposalIntent(kind, intent.businessMessage); } catch { continue; }
    const key = JSON.stringify([kind, target.ref || null]);
    if (seen.has(key)) continue;
    seen.add(key);
    add({ family: 'prepare', kind, ...(target.ref ? { targetRef: target.ref } : {}) });
  }
  const pending = family => goals.filter(goal => goal.family === family && goal.status === 'pending');
  function setQueriesComplete(value, outcome = 'pending') {
    // Call only with the caller's queryEvidenceGate verdict; queryId is not proof.
    if (typeof value !== 'boolean' || !['pending', ...OUTCOMES].includes(outcome)) return false;
    for (const goal of goals.filter(item => item.family === 'query')) goal.status = value ? 'fulfilled' : outcome;
    return true;
  }
  function markQuery(queryId, coverage) {
    if (!token(queryId) || !goals.some(goal => goal.family === 'query')) return false;
    if (!queries.has(queryId) && queries.size >= LIMIT) return false;
    const actual = {};
    for (const key of ['rowsComplete', 'summaryComplete', 'rankingComplete', 'matchedRowCount', 'returnedRowCount']) {
      const value = coverage?.[key];
      if (typeof value === 'boolean' || Number.isSafeInteger(value) && value >= 0) actual[key] = value;
    }
    queries.set(queryId, { queryId, coverage: actual });
    return true;
  }
  function markPrepare(kind, { status, ref } = {}) {
    if (!['prepared', ...OUTCOMES].includes(status) || ref !== undefined && !token(ref)) return false;
    const matching = pending('prepare').filter(goal => goal.kind === kind && (!goal.targetRef || goal.targetRef === ref));
    if (matching.length !== 1) return false;
    const goal = matching[0];
    goal.status = status;
    if (ref) goal.ref = ref;
    return true;
  }
  function memoryToolAllowed(kind, tool) {
    return tool === MEMORY[kind] || READS.includes(tool) || kind === 'delete' && tool === 'memory_write';
  }
  function markMemory(tool, result, status) {
    const goal = pending('memory')[0];
    if (!goal || !memoryToolAllowed(goal.kind, tool)) return false;
    const outcome = status || result?.status;
    if (['error', 'failed', 'blocked'].includes(outcome) || ['error', 'failed', 'blocked'].includes(result?.status) || result?.error) {
      goal.status = 'blocked';
      return true;
    }
    if (outcome === 'needs_input') { goal.status = 'needs_input'; return true; }
    if (!result || typeof result !== 'object' || outcome === 'attempted') return false;
    const saved = result.saved === true || result.status === 'saved';
    const deleted = result.deleted === true || result.status === 'deleted';
    const success = goal.kind === 'write' ? tool === 'memory_write' && saved && result.partialDeleted !== true
      : goal.kind === 'delete' ? tool === 'memory_delete' && deleted
        || tool === 'memory_write' && saved && result.partialDeleted === true && result.changed !== false
        : tool === MEMORY[goal.kind] && ['succeeded', 'success', 'fulfilled'].includes(outcome);
    if (!success) return false;
    goal.status = 'fulfilled';
    return true;
  }
  function snapshot() {
    const unresolved = goals.filter(goal => !['prepared', 'fulfilled'].includes(goal.status)).map(goal => ({ ...goal }));
    const settled = goals.length > 0 && !goals.some(goal => goal.status === 'pending');
    return { goals: goals.map(goal => ({ ...goal })), queries: [...queries.values()].map(query => ({ ...query, coverage: { ...query.coverage } })),
      queriesComplete: goals.some(goal => goal.family === 'query') && goals.filter(goal => goal.family === 'query').every(goal => goal.status === 'fulfilled'),
      settled, complete: settled && unresolved.length === 0, unresolved };
  }
  function canFinalizePrepared() {
    return goals.some(goal => goal.family === 'prepare' && goal.status === 'prepared') && snapshot().settled;
  }
  // FP-5（PLAN_AI_V3_FASTPATH_EXTENSION_20261125 §5）：本轮只有记忆写/删目标且全部完成。
  // 不覆盖读类（记忆内容需要模型组织），也不与查询/提案混轮（混轮仍要模型收尾）。
  function canFinalizeMemory() {
    const memory = goals.filter(goal => goal.family === 'memory');
    if (memory.length !== 1 || memory[0].status !== 'fulfilled') return false;
    if (goals.some(goal => goal.family !== 'memory')) return false;
    const operation = memory[0].kind;
    return operation === 'write' || operation === 'delete';
  }
  function allowedAfterPrepare(tool) {
    if (['query_data', 'list_choices', 'calculate'].includes(tool)) return pending('query').length > 0;
    if (tool === 'prepare_budget') return pending('prepare').some(goal => goal.kind === 'budget.create');
    if (enabled.has(tool)) return pending('prepare').some(goal => goal.kind === tool);
    return pending('memory').some(goal => memoryToolAllowed(goal.kind, tool));
  }
  return Object.freeze({ markQuery, setQueriesComplete, markPrepare, markMemory, snapshot,
    canFinalizePrepared, canFinalizeMemory, allowedAfterPrepare });
}

module.exports = { createTurnGoals };
