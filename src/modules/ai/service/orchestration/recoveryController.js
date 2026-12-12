const { createHash } = require('crypto');
const { modelValidationFeedback } = require('./modelRecovery');

const count = value => Number.isSafeInteger(value) && value >= 0;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const internalId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
const versionKey = value => count(value) ? `revision:${value}`
  : typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value) ? `digest:${value.toLowerCase()}` : null;
function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}
function failureSummary(feedback) {
  const pairs = [...new Set(feedback.issues.map(issue => JSON.stringify([issue.path, issue.rule])))].sort();
  return { code: feedback.code, stage: feedback.stage, validationStage: feedback.validationStage,
    issues: pairs.map(pair => { const [path, rule] = JSON.parse(pair); return { path, rule }; }) };
}

// One controller per authoritative request. Versions/IDs/counts are server data,
// never candidate prose. New evidence changes issue identity, not correction totals.
function createRecoveryController({ maxCorrections = 2, maxSameIssueCorrections = 1 } = {}) {
  if (!count(maxCorrections) || !count(maxSameIssueCorrections)) throw new TypeError('Invalid recovery limits');
  const goals = new Map();
  const retained = { completed: 0, uncertain: 0 };
  function evaluate(error, context = {}) {
    const input = context && typeof context === 'object' && !Array.isArray(context) ? context : {};
    const { remainingCalls, evidenceVersion, subgoal = 'result', effects } = input;
    const calls = count(remainingCalls) ? remainingCalls : 0;
    // Do not reconstruct eligibility from codes, HTTP status or public properties.
    const feedback = modelValidationFeedback(error, calls);
    if (!feedback || feedback.origin !== 'model' || feedback.recovery !== 'AI_REVISE' || feedback.effects !== 'none') return null;
    const primary = failureSummary(feedback);
    const version = versionKey(evidenceVersion);
    const validGoal = internalId(subgoal);
    const validEffects = effects === undefined || (effects && typeof effects === 'object' && !Array.isArray(effects)
      && Object.keys(effects).every(key => ['completed', 'uncertain'].includes(key))
      && count(effects.completed ?? 0) && count(effects.uncertain ?? 0));
    if (validEffects && effects) {
      retained.completed = Math.max(retained.completed, effects.completed ?? 0);
      retained.uncertain = Math.max(retained.uncertain, effects.uncertain ?? 0);
    }
    let state = validGoal ? goals.get(subgoal) : null;
    const validContext = count(remainingCalls) && version !== null && validGoal && validEffects;
    if (!state && validContext) {
      state = { corrections: 0, issues: new Map(), primary: freeze(primary) };
      goals.set(subgoal, state);
    }
    const issueSignature = validContext ? digest([primary.validationStage, primary.code,
      primary.issues.map(issue => [issue.path, issue.rule]), digest(version), digest(subgoal)]) : null;
    const sameIssueCorrections = state?.issues.get(issueSignature) || 0;
    // Effects are sticky request-wide facts. Unknown effects require external
    // receipt reconciliation; this policy performs no calls and never reexecutes.
    const reason = !validContext ? 'invalid-context' : retained.uncertain ? 'read-receipt'
      : !calls ? 'call-limit' : sameIssueCorrections >= maxSameIssueCorrections ? 'same-issue'
        : state.corrections >= maxCorrections ? 'correction-limit' : 'correction';
    const retryAllowed = reason === 'correction';
    if (retryAllowed) {
      state.corrections++;
      state.issues.set(issueSignature, sameIssueCorrections + 1);
    }
    return freeze({ retryAllowed, reason, feedback: { ...feedback, retryAllowed },
      corrections: state?.corrections || 0, issueSignature, primaryFailure: state?.primary || primary,
      effects: { ...retained, action: retained.uncertain || !validEffects ? 'read-receipt'
        : retained.completed ? 'reuse' : 'none', reexecute: false } });
  }
  return Object.freeze({ evaluate });
}
module.exports = { createRecoveryController };
