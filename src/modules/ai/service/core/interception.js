// Server-owned disposition. Never infer model retry permission from a code,
// HTTP status, message, or a property supplied by a model/client.
const decisions = new WeakMap();
const RECOVERIES = Object.freeze(['AI_REVISE', 'USER_INPUT', 'USER_AUTHORIZATION', 'USER_REVIEW',
  'REFRESH_STATE', 'READ_RECEIPT', 'BLOCKED', 'SYSTEM_RECOVERY', 'LIMIT_STOP', 'OMIT_OPTIONAL']);
const ORIGINS = ['model', 'user', 'server-data', 'infrastructure'];
const STAGES = ['input', 'tools', 'final-validation', 'persist', 'review', 'execute'];
const EFFECTS = ['none', 'prepared', 'committed', 'uncertain'];
function markInterception(error, decision) {
  if (!error || typeof error !== 'object') return error;
  if (!decision || !/^[a-zA-Z][a-zA-Z0-9_.-]{0,159}$/.test(decision.ruleId)
    || !ORIGINS.includes(decision.origin) || !STAGES.includes(decision.stage)
    || !RECOVERIES.includes(decision.recovery) || !EFFECTS.includes(decision.effects || 'none'))
    throw new TypeError('Invalid server interception decision');
  if (decision.recovery === 'AI_REVISE' && (decision.origin !== 'model'
    || !['tools', 'final-validation'].includes(decision.stage) || (decision.effects || 'none') !== 'none'))
    throw new TypeError('Model revision must precede the affected operation');
  decisions.set(error, Object.freeze({ ruleId: decision.ruleId, origin: decision.origin, stage: decision.stage,
    recovery: decision.recovery, effects: decision.effects || 'none' }));
  return error;
}
function getInterception(error) { return decisions.get(error) || null; }
function publicInterception(error) {
  const decision = getInterception(error);
  return decision ? { ...decision } : null;
}
function validPublicInterception(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !['ruleId', 'origin', 'stage', 'recovery', 'effects'].includes(key))) return false;
  try { markInterception({}, value); return true; } catch { return false; }
}
function stopAtBoundary(error, { ruleId, stage = 'input', origin = 'infrastructure', effects = 'none',
  recovery = 'SYSTEM_RECOVERY' }) {
  if (!getInterception(error)) markInterception(error, { ruleId, origin, stage, effects, recovery });
  return error;
}
module.exports = { RECOVERIES, markInterception, getInterception, publicInterception, validPublicInterception, stopAtBoundary };
