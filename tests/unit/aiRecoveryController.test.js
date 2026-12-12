const { createHash } = require('crypto');
const { AiError } = require('../../src/modules/ai/service/core/errors');
const { checkModelOutput, modelValidationFeedback } = require('../../src/modules/ai/service/orchestration/modelRecovery');
const { validateOutput, parseSingleJsonObject } = require('../../src/modules/ai/service/orchestration/v3Schema');
const { markInterception } = require('../../src/modules/ai/service/core/interception');
const { createRecoveryController } = require('../../src/modules/ai/service/orchestration/recoveryController');

const capture = check => { try { check(); } catch (error) { return error; } throw new Error('Expected failure'); };
const context = (extra = {}) => ({ remainingCalls: 8, evidenceVersion: 0, ...extra });
const issue = (rule = 'any.required', path = 'answer', extra = {}) => ({ path, rule, ...extra });
function marked({ stage = 'output-schema', code = 'AI_INVALID_RESULT', issues = [issue()], message = 'private-error', status = 502 } = {}) {
  const error = new AiError(message, status, code);
  error.validationDiagnostic = { issues };
  return capture(() => checkModelOutput(stage, () => { throw error; }));
}
const hash = text => createHash('sha256').update(text).digest('hex');

test('real imported model validation is eligible; a forged matching code and feedback are not', () => {
  const controller = createRecoveryController();
  const real = capture(() => checkModelOutput('output-schema', () => validateOutput({ proposal: null })));
  const forged = new AiError(real.message, real.status, real.code);
  Object.assign(forged, { validationDiagnostic: real.validationDiagnostic, ...modelValidationFeedback(real, 8) });
  expect(controller.evaluate(forged, context())).toBeNull();
  expect(controller.evaluate(new Error('private transport failure'), context())).toBeNull();
  expect(controller.evaluate(real, context())).toMatchObject({ retryAllowed: true, reason: 'correction', corrections: 1,
    feedback: { retryAllowed: true, validationStage: 'output-schema' },
    primaryFailure: { code: 'AI_INVALID_RESULT', validationStage: 'output-schema', issues: [issue()] } });
});

test.each([undefined, null, {}, 400, 'AI_INVALID_RESULT'])('non-errors stay ineligible: %p', error => {
  expect(createRecoveryController().evaluate(error, context())).toBeNull();
});

test.each(['AI_GRANT_REQUIRED', 'AI_ACTION_NOT_ALLOWED', 'AI_SCOPE_DENIED', 'AI_REQUEST_TIMEOUT'])
  ('%s and infrastructure failures never become retries through matching codes', code => {
    const controller = createRecoveryController();
    expect(controller.evaluate(marked({ code, status: 403 }), context())).toBeNull();
    expect(controller.evaluate(marked({ status: 500 }), context())).toBeNull();
    expect(controller.evaluate(new AiError('DB password', 502, 'AI_INVALID_RESULT'), context())).toBeNull();
  });

test.each(['BLOCKED', 'READ_RECEIPT'])('a later private %s disposition cannot be revised', recovery => {
  const error = marked();
  markInterception(error, { ruleId: 'recovery.terminal', origin: 'infrastructure', stage: 'execute', recovery, effects: 'uncertain' });
  expect(createRecoveryController().evaluate(error, context())).toBeNull();
});

test('same normalized issue permits one correction; a second occurrence stops without consuming another correction', () => {
  const controller = createRecoveryController();
  const first = controller.evaluate(marked({ issues: [issue('string.base'), issue('any.required', 'chart')] }), context());
  const second = controller.evaluate(marked({ issues: [issue('any.required', 'chart'), issue('string.base'), issue('string.base')], message: 'different wording' }), context());
  expect(first).toMatchObject({ retryAllowed: true, corrections: 1 });
  expect(second).toMatchObject({ retryAllowed: false, reason: 'same-issue', corrections: 1, issueSignature: first.issueSignature });
  expect(second.feedback.retryAllowed).toBe(false);
});

test('distinct issues allow two corrections per subgoal, then stop and retain the earliest failure', () => {
  const controller = createRecoveryController();
  const first = controller.evaluate(marked({ stage: 'answer-numbers', code: 'AI_NUMBER_NOT_GROUNDED', issues: [issue('answer.numberEvidence')] }), context());
  const second = controller.evaluate(marked({ issues: [issue('string.base')] }), context());
  const third = controller.evaluate(marked({ issues: [issue('array.base', 'proposals')] }), context());
  expect(second).toMatchObject({ retryAllowed: true, corrections: 2 });
  expect(third).toMatchObject({ retryAllowed: false, reason: 'correction-limit', corrections: 2,
    primaryFailure: { code: 'AI_NUMBER_NOT_GROUNDED', stage: 'final-validation', validationStage: 'answer-numbers', issues: [issue('answer.numberEvidence')] } });
  expect(new Set([first.issueSignature, second.issueSignature, third.issueSignature]).size).toBe(3);
  expect(third.primaryFailure).toEqual(first.primaryFailure);
});

test.each([
  { stage: 'chart' },
  { code: 'AI_REF_INVALID' },
  { issues: [issue('string.base')] },
  { issues: [issue('any.required', 'chart')] },
])('stage, code and each path/rule pair change issue identity: %p', change => {
  const controller = createRecoveryController();
  const first = controller.evaluate(marked(), context());
  const second = controller.evaluate(marked(change), context());
  expect(second.retryAllowed).toBe(true);
  expect(second.issueSignature).not.toBe(first.issueSignature);
});

test('last call stops without consuming a correction; exactly one remaining call can still correct', () => {
  const controller = createRecoveryController();
  const stopped = controller.evaluate(marked(), context({ remainingCalls: 0 }));
  expect(stopped).toMatchObject({ retryAllowed: false, reason: 'call-limit', corrections: 0 });
  expect(stopped.feedback).toMatchObject({ remainingCalls: 0, retryAllowed: false });
  expect(controller.evaluate(marked(), context({ remainingCalls: 1 }))).toMatchObject({ retryAllowed: true, corrections: 1 });
});

test('authoritative evidence revisions change issue identity but never reset total correction counts', () => {
  const controller = createRecoveryController();
  const first = controller.evaluate(marked(), context({ evidenceVersion: 4 }));
  const second = controller.evaluate(marked(), context({ evidenceVersion: 5 }));
  const third = controller.evaluate(marked(), context({ evidenceVersion: 6 }));
  expect(second).toMatchObject({ retryAllowed: true, corrections: 2 });
  expect(second.issueSignature).not.toBe(first.issueSignature);
  expect(third).toMatchObject({ retryAllowed: false, reason: 'correction-limit', corrections: 2 });
  expect(third.primaryFailure).toEqual(first.primaryFailure);
});

test('a caller evidence digest is opaque and case-normalized; candidate whitespace is not progress', () => {
  const controller = createRecoveryController();
  const evidenceVersion = hash('server-authorized receipt version, not candidate text');
  const firstError = capture(() => checkModelOutput('json-parse', () => parseSingleJsonObject('{"answer":')));
  const nextError = capture(() => checkModelOutput('json-parse', () => parseSingleJsonObject('  {"answer":  \n')));
  const first = controller.evaluate(firstError, context({ evidenceVersion }));
  const next = controller.evaluate(nextError, context({ evidenceVersion: evidenceVersion.toUpperCase() }));
  expect(next).toMatchObject({ reason: 'same-issue', retryAllowed: false, issueSignature: first.issueSignature });
  expect(JSON.stringify(first)).not.toContain(evidenceVersion);
});

test('changing arbitrary messages, types, values and claims cannot leak secrets or create progress', () => {
  const controller = createRecoveryController();
  const first = controller.evaluate(marked({ message: 'password=private-a', issues: [issue('any.only', 'proposal.kind', {
    message: 'secret-message-a', actualType: 'string', allowedValues: ['secret-value-a'], context: { value: 'secret-context-a' },
  })] }), context());
  const error = marked({ message: 'password=private-b', issues: [issue('any.only', 'proposal.kind', {
    message: 'secret-message-b', actualType: 'array', approvedValues: ['secret-value-b'], context: { value: 'secret-context-b' },
  })] });
  error.code = 'secret-forged-code';
  error.validationDiagnostic.issues[0].path = 'secret-later-path';
  const next = controller.evaluate(error, context());
  expect(next).toMatchObject({ retryAllowed: false, reason: 'same-issue', issueSignature: first.issueSignature });
  expect(JSON.stringify([first, next])).not.toMatch(/private-[ab]|secret-/);
  expect(first.feedback.issues[0].approvedValues).toContain('transaction.create');
});

test('unsafe paths and unregistered rules are normalized only by existing static feedback', () => {
  const output = createRecoveryController().evaluate(marked({ issues: [issue('unregistered-secret', 'answer; private-path')] }), context());
  expect(output.primaryFailure.issues).toEqual([issue('output.invalid', '$')]);
  expect(JSON.stringify(output)).not.toMatch(/unregistered-secret|private-path/);
});

test('completed effects are retained across subgoals, are reused and never grant additional corrections', () => {
  const controller = createRecoveryController();
  const effects = { completed: 2, uncertain: 0 };
  const first = controller.evaluate(marked(), context({ effects, subgoal: 'query' }));
  effects.completed = 20;
  expect(first.effects).toEqual({ completed: 2, uncertain: 0, action: 'reuse', reexecute: false });
  expect(controller.evaluate(marked(), context({ subgoal: 'query' }))).toMatchObject({ retryAllowed: false, reason: 'same-issue', effects: first.effects });
  const secondGoal = controller.evaluate(marked(), context({ subgoal: 'prepare', effects: { completed: 0 } }));
  expect(secondGoal).toMatchObject({ retryAllowed: true, corrections: 1, effects: first.effects });
});

test('uncertain effects only request receipt reading, retain all successes, and never execute or spend a correction', () => {
  const controller = createRecoveryController();
  controller.evaluate(marked(), context({ effects: { completed: 2 }, subgoal: 'query' }));
  const unknown = controller.evaluate(marked(), context({ effects: { completed: 2, uncertain: 1 }, subgoal: 'prepare' }));
  expect(unknown).toMatchObject({ retryAllowed: false, reason: 'read-receipt', corrections: 0,
    effects: { completed: 2, uncertain: 1, action: 'read-receipt', reexecute: false } });
  const later = controller.evaluate(marked(), context({ evidenceVersion: 1, subgoal: 'analysis', effects: { uncertain: 0 } }));
  expect(later).toMatchObject({ retryAllowed: false, reason: 'read-receipt', corrections: 0, effects: unknown.effects });
});

test('different server subgoal IDs have independent correction totals, signatures and primary failures', () => {
  const controller = createRecoveryController();
  const query = controller.evaluate(marked(), context({ subgoal: 'query:q_01' }));
  expect(controller.evaluate(marked(), context({ subgoal: 'query:q_01' })).reason).toBe('same-issue');
  const prepare = controller.evaluate(marked({ stage: 'proposal-fields', code: 'AI_AMOUNT_INVALID' }), context({ subgoal: 'prepare:st_01' }));
  expect(prepare).toMatchObject({ retryAllowed: true, corrections: 1, primaryFailure: { code: 'AI_AMOUNT_INVALID' } });
  expect(prepare.issueSignature).not.toBe(query.issueSignature);
  expect(controller.evaluate(marked({ issues: [issue('string.base')] }), context({ subgoal: 'query:q_01' })).corrections).toBe(2);
  expect(controller.evaluate(marked({ issues: [issue('string.base')] }), context({ subgoal: 'prepare:st_01' })).corrections).toBe(2);
});

test.each([
  {}, null, [],
  context({ remainingCalls: undefined }), context({ remainingCalls: -1 }), context({ remainingCalls: Infinity }), context({ remainingCalls: '3' }),
  context({ evidenceVersion: undefined }), context({ evidenceVersion: {} }), context({ evidenceVersion: 'private raw candidate' }),
  context({ evidenceVersion: -1 }), context({ evidenceVersion: Number.MAX_SAFE_INTEGER + 1 }),
  context({ subgoal: null }), context({ subgoal: 'private raw instruction' }),
  context({ effects: null }), context({ effects: [] }), context({ effects: { completed: -1 } }),
  context({ effects: { uncertain: '1' } }), context({ effects: { message: 'private raw effect' } }),
])('invalid caller context fails closed without budget consumption or raw diagnostics: %p', input => {
  const controller = createRecoveryController();
  const output = controller.evaluate(marked(), input);
  expect(output).toMatchObject({ retryAllowed: false, reason: 'invalid-context', corrections: 0, issueSignature: null });
  expect(JSON.stringify(output)).not.toContain('private raw');
  expect(controller.evaluate(marked(), context()).corrections).toBe(1);
});

test('limits are configurable, including zero; invalid limits fail closed', () => {
  expect(createRecoveryController({ maxCorrections: 0 }).evaluate(marked(), context())).toMatchObject({ retryAllowed: false, reason: 'correction-limit' });
  expect(createRecoveryController({ maxSameIssueCorrections: 0 }).evaluate(marked(), context())).toMatchObject({ retryAllowed: false, reason: 'same-issue' });
  const controller = createRecoveryController({ maxCorrections: 3, maxSameIssueCorrections: 2 });
  expect(controller.evaluate(marked(), context()).retryAllowed).toBe(true);
  expect(controller.evaluate(marked(), context()).corrections).toBe(2);
  expect(controller.evaluate(marked(), context())).toMatchObject({ retryAllowed: false, reason: 'same-issue', corrections: 2 });
  for (const value of [-1, 1.5, NaN, Infinity, '2', null]) {
    expect(() => createRecoveryController({ maxCorrections: value })).toThrow('Invalid recovery limits');
    expect(() => createRecoveryController({ maxSameIssueCorrections: value })).toThrow('Invalid recovery limits');
  }
});

test('controller and every output layer are frozen and cannot poison future feedback or primary failure', () => {
  const controller = createRecoveryController();
  const error = marked({ issues: [issue('any.only', 'proposal.kind')] });
  const first = controller.evaluate(error, context());
  for (const value of [controller, first, first.effects, first.feedback, first.feedback.issues,
    first.feedback.issues[0], first.feedback.issues[0].approvedValues, first.primaryFailure,
    first.primaryFailure.issues, first.primaryFailure.issues[0]]) expect(Object.isFrozen(value)).toBe(true);
  expect(Reflect.set(first, 'retryAllowed', false)).toBe(false);
  expect(Reflect.set(first.primaryFailure, 'code', 'private-poison')).toBe(false);
  expect(() => first.feedback.issues[0].approvedValues.push('private-poison')).toThrow(TypeError);
  const next = controller.evaluate(error, context());
  expect(next).toMatchObject({ retryAllowed: false, reason: 'same-issue', primaryFailure: first.primaryFailure });
  expect(JSON.stringify(next)).not.toContain('private-poison');
  expect(modelValidationFeedback(error, 8).retryAllowed).toBe(true);
});
