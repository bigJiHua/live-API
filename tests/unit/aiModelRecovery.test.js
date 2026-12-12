const { AiError } = require('../../src/modules/ai/service/core/errors');
const { checkModelOutput, modelValidationFeedback, modelValidationExhaustedReason } = require('../../src/modules/ai/service/orchestration/modelRecovery');
const { validateOutput, parseSingleJsonObject } = require('../../src/modules/ai/service/orchestration/v3Schema');
const { markInterception } = require('../../src/modules/ai/service/core/interception');
const capture = check => { try { check(); } catch (error) { return error; } throw new Error('Expected failure'); };

test('only a known read-only validation boundary can grant model correction', () => {
  const external = new AiError('database secret', 400, 'AI_INVALID_INPUT');
  expect(modelValidationFeedback(external, 4)).toBeNull();
  const captured = new AiError('raw value secret', 400, 'AI_AMOUNT_NOT_EXPLICIT');
  expect(() => checkModelOutput('amount-evidence', () => { throw captured; }, 'proposals[1].evidence')).toThrow(captured);
  const feedback = modelValidationFeedback(captured, 2);
  expect(feedback).toMatchObject({ code: 'AI_AMOUNT_NOT_EXPLICIT', remainingCalls: 2, retryAllowed: true,
    issues: [{ path: 'proposals[1].evidence', rule: 'AI_AMOUNT_NOT_EXPLICIT' }] });
  expect(JSON.stringify(feedback)).not.toContain('raw value secret');
  expect(modelValidationFeedback(captured, 0).retryAllowed).toBe(false);
});

test.each(['AI_GRANT_REQUIRED', 'AI_CONNECTION_EXPIRED', 'AI_ACTION_NOT_ALLOWED', 'AI_SCOPE_DENIED', 'AI_REQUEST_TIMEOUT'])
  ('%s remains terminal even if thrown in a validation wrapper', code => {
    const error = new AiError('stop', 403, code);
    expect(() => checkModelOutput('output-schema', () => { throw error; })).toThrow(error);
    expect(modelValidationFeedback(error, 4)).toBeNull();
  });

test('internal validator failures stay terminal', () => {
  const error = new AiError('claims registry failed', 500, 'AI_INVALID_RESULT');
  expect(() => checkModelOutput('result-claims', () => { throw error; })).toThrow(error);
  expect(modelValidationFeedback(error, 4)).toBeNull();
});

test('output schema feedback names every invalid field without exposing raw values', () => {
  let error;
  try { checkModelOutput('output-schema', () => validateOutput({ clarification: { items: [], question: 'private raw text' } })); }
  catch (value) { error = value; }
  const feedback = modelValidationFeedback(error, 3);
  expect(feedback.issues).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: 'answer', rule: 'any.required', message: '缺少必填字段', actualType: 'undefined' }),
    expect.objectContaining({ path: 'clarification.question', rule: 'object.unknown', message: '字段未开放', actualType: 'string' }),
  ]));
  expect(JSON.stringify(feedback)).not.toContain('private raw text');
});

test.each(['userId', 'sql', 'password'])('reserved output field %s does not acquire a correction marker', field => {
  let error;
  try { checkModelOutput('output-schema', () => validateOutput({ answer: 'x', proposal: { kind: 'todo.create', fields: { [field]: 'private' } } })); }
  catch (value) { error = value; }
  expect(error.code).toBe('AI_REF_INVALID');
  expect(modelValidationFeedback(error, 4)).toBeNull();
});

test('feedback selects only registered messages, restricted types and static approved values', () => {
  const error = new AiError('untrusted-error-message', 502, 'AI_INVALID_RESULT');
  error.validationDiagnostic = { issues: [
    { path: 'proposal.kind', rule: 'any.only', actualType: 'string', message: 'untrusted-issue-message', allowedValues: ['secret-candidate'] },
    { path: 'answer', rule: 'unknownRuleSecret', actualType: 'secret-type', message: 'untrusted-issue-message' },
    { path: 'chart.type', rule: 'any.only', approvedValues: ['secret-candidate'] },
    { path: 'answer', rule: 'string.base', actualType: 'array', context: { value: 'secret-candidate' } },
  ] };
  capture(() => checkModelOutput('output-schema', () => { throw error; }));
  const feedback = modelValidationFeedback(error, 2);
  expect(feedback.issues[0]).toMatchObject({ path: 'proposal.kind', rule: 'any.only', actualType: 'string', message: '值不在允许范围',
    approvedValues: expect.arrayContaining(['transaction.create', 'fixedAsset.create']) });
  expect(feedback.issues[1]).toEqual({ path: 'answer', rule: 'output.invalid', message: '字段不符合允许格式' });
  expect(feedback.issues[2].approvedValues).toEqual(['bar', 'line', 'pie']);
  expect(feedback.issues[3]).toEqual({ path: 'answer', rule: 'string.base', message: '应为字符串', actualType: 'array' });
  for (const secret of ['untrusted-error-message', 'untrusted-issue-message', 'unknownRuleSecret', 'secret-type', 'secret-candidate']) expect(JSON.stringify(feedback)).not.toContain(secret);
  error.code = 'arbitrary-code'; error.validationDiagnostic.issues[0].message = 'later-secret';
  feedback.issues[0].approvedValues.push('later-secret');
  expect(modelValidationFeedback(error, 1).code).toBe('AI_INVALID_RESULT');
  expect(JSON.stringify(modelValidationFeedback(error, 1))).not.toContain('later-secret');
});

test.each(['draft', 'complete-draft', 'ledger', 'delete', 'update', 'payment'])('claim type %s receives a static rule', claimType => {
  const error = new AiError('dynamic-claim-secret', 502, 'AI_RESULT_CLAIM_MISMATCH'); error.claimType = claimType;
  capture(() => checkModelOutput('result-claims', () => { throw error; }, 'answer'));
  expect(modelValidationFeedback(error, 2).issues[0]).toMatchObject({ path: 'answer', rule: expect.stringMatching(/^claim\./), message: expect.any(String) });
  expect(JSON.stringify(modelValidationFeedback(error, 2))).not.toContain('dynamic-claim-secret');
});

test('unsupported query claims retain all categories with unsupported-or-semantic-mismatch guidance', () => {
  const rules = ['query.rank', 'query.number', 'query.count', 'query.window', 'query.amount', 'query.installmentState', 'query.remainingPeriods', 'query.pagination'];
  const error = new AiError('raw-query-secret', 502, 'AI_QUERY_CLAIM_MISMATCH');
  error.validationDiagnostic = { issues: rules.map(rule => ({ path: 'answer', rule, message: 'raw-query-secret' })) };
  capture(() => checkModelOutput('query-prose', () => { throw error; }));
  const feedback = modelValidationFeedback(error, 2);
  expect(feedback.message).toContain('未获本轮查询证据支持或与查询语义不符');
  expect(feedback.issues.map(issue => issue.rule)).toEqual(rules);
  expect(JSON.stringify(feedback)).not.toContain('raw-query-secret');
});

test.each(['fund.sourcePair', 'fund.sourceScope', 'fund.batchCoverage'])('production fund rule %s has static feedback', rule => {
  const error = new AiError('fund-secret', 400, 'AI_AMOUNT_NOT_EXPLICIT');
  error.validationDiagnostic = { issues: [{ path: 'proposal.fields.entries', rule, message: 'fund-secret' }] };
  capture(() => checkModelOutput('fund-evidence', () => { throw error; }));
  expect(modelValidationFeedback(error, 2).issues[0]).toMatchObject({ rule, message: expect.any(String) });
  expect(JSON.stringify(modelValidationFeedback(error, 2))).not.toContain('fund-secret');
});

test.each([['[]', 'json.type'], ['{"answer":', 'json.incomplete'], ['{} {}', 'json.multiple'], ['{"answer":bad}', 'json.syntax']])
  ('parse failure %s produces private-category feedback and safe exhaustion', (text, rule) => {
    const error = capture(() => checkModelOutput('output-parse', () => parseSingleJsonObject(text)));
    expect(modelValidationFeedback(error, 0)).toMatchObject({ retryAllowed: false, remainingCalls: 0, issues: [expect.objectContaining({ rule })] });
    expect(modelValidationExhaustedReason(error)).toEqual(expect.any(String));
    expect(modelValidationExhaustedReason(error)).not.toContain(text);
  });

test('safe exhaustion requires the private marker and never trusts messages or error properties', () => {
  const error = new AiError('exhausted-secret', 502, 'AI_ACTION_NOT_REQUESTED');
  error.validationReason = 'exhausted-secret';
  expect(modelValidationExhaustedReason(error)).toBeNull();
  capture(() => checkModelOutput('business-intent', () => { throw error; }));
  expect(modelValidationExhaustedReason(error)).toBe('仍缺少当前用户的具体业务要求');
});

test('feedback remains bounded and rejects unsafe paths and unregistered rules', () => {
  const error = new AiError('raw-bound-secret', 502, 'AI_INVALID_RESULT');
  error.validationDiagnostic = { issues: Array.from({ length: 30 }, (_, index) => ({
    path: index === 0 ? 'answer; untrusted-path-secret' : `extra${index}`, rule: 'unregistered.secret', message: 'raw-bound-secret',
  })) };
  capture(() => checkModelOutput('output-schema', () => { throw error; }));
  const feedback = modelValidationFeedback(error, 1);
  expect(feedback.issues).toHaveLength(20);
  expect(feedback.issues[0]).toEqual({ path: '$', rule: 'output.invalid', message: '字段不符合允许格式' });
  for (const secret of ['raw-bound-secret', 'untrusted-path-secret', 'unregistered.secret']) expect(JSON.stringify(feedback)).not.toContain(secret);
});

test.each(['BLOCKED', 'READ_RECEIPT'])('pre-existing %s disposition cannot become model correction', recovery => {
  const error = new AiError('secret', 502, 'AI_INVALID_RESULT');
  markInterception(error, { ruleId: 'test.terminal', origin: 'model', stage: 'final-validation', recovery, effects: 'none' });
  capture(() => checkModelOutput('output-schema', () => { throw error; }));
  expect(modelValidationFeedback(error, 4)).toBeNull();
  expect(modelValidationExhaustedReason(error)).toBeNull();
});

// ---- 追加178：refFeedbackHints（失败反馈注入已验证候选柄，Plan_AI_EVIDENCE_TRANSCRIPTION_INVERSION C1）----
const { refFeedbackHints, MAX_HINT_REFS } = require('../../src/modules/ai/service/orchestration/modelRecovery');
const refMap = refs => ({ refMap: refs });

test('ref hints dedupe across snapshots and keep the first kind per handle', () => {
  const hints = refFeedbackHints([refMap({ r_a1: { id: 'x1', kind: 'category' }, r_b2: { id: 'y2', kind: 'account' } }),
    refMap({ r_a1: { id: 'x9', kind: 'account' }, r_c3: { id: 'z3', kind: 'card' } })]);
  expect(hints).toEqual({ availableRefs: [{ ref: 'r_a1', kind: 'category' }, { ref: 'r_b2', kind: 'account' },
    { ref: 'r_c3', kind: 'card' }], truncated: false });
  expect(JSON.stringify(hints)).not.toContain('x1');
});
test('ref hints skip malformed entries and never report internal ids', () => {
  const hints = refFeedbackHints([refMap({ r_ok: { id: 'internal-id', kind: 'category' },
    r_nokind: { id: 'x' }, r_null: null, '': { kind: 'account' }, bad: { kind: 7 } }), { snapshot: 'bare' }, null, 'junk']);
  expect(hints.availableRefs).toEqual([{ ref: 'r_ok', kind: 'category' }]);
  expect(JSON.stringify(hints)).not.toContain('internal-id');
});
test('ref hints cap at fifty entries and flag truncation instead of failing the turn', () => {
  const snapshots = [refMap(Object.fromEntries([...Array(80)].map((_, i) => [`r_${i}`, { id: `id${i}`, kind: 'card' }])))];
  const hints = refFeedbackHints(snapshots);
  expect(hints.availableRefs).toHaveLength(50);
  expect(hints.truncated).toBe(true);
  expect(refFeedbackHints(snapshots, 60).availableRefs).toHaveLength(60);
  expect(MAX_HINT_REFS).toBe(50);
});
test('ref hints without usable snapshots stay null instead of emitting an empty block', () => {
  expect(refFeedbackHints([])).toBeNull();
  expect(refFeedbackHints([{}])).toBeNull();
  expect(refFeedbackHints('not-an-array')).toBeNull();
  expect(refFeedbackHints(undefined)).toBeNull();
});

// ---- 追加179（S3）：amountTurnHints（金额证据失败反馈注入用户轮提示）----
const { amountTurnHints } = require('../../src/modules/ai/service/orchestration/modelRecovery');
const proposalOf = (amount, sourceTurn) => ({ kind: 'transaction.create',
  fields: { amount, currency: 'CNY' }, ...(Number.isInteger(sourceTurn) ? { evidence: { sourceTurn } } : {}) });

test('amount hints list the user turns carrying each literal and keep the pointed turn', () => {
  const output = { proposals: [proposalOf('36.80', 4), proposalOf('2.00', 9)] };
  const hints = amountTurnHints(output, ['你好', '天气不错', '买了烧鸭36.8元', '买水2块', '转述没有数字', '预算2500'], []);
  expect(hints.amountSources).toEqual([
    { amount: '36.8', evidenceTurn: 4, turns: [2] },
    { amount: '2', evidenceTurn: 9, turns: [3] }]);
});
test('amount hints cap at four turns per item and skip non-transaction or unformatted candidates', () => {
  const output = { proposals: [...Array(7)].map((_, index) => proposalOf(String(index + 1))) };
  const hints = amountTurnHints(output, [...Array(16)].map((_, index) => `第${index}笔1元`), []);
  expect(hints.amountSources).toHaveLength(6);
  expect(hints.amountSources[0].turns.length).toBeLessThanOrEqual(4);
});
test('amount hints stay null without usable candidates or oversized context', () => {
  expect(amountTurnHints(null, ['1元'], [])).toBeNull();
  expect(amountTurnHints({ proposals: [proposalOf('5')] }, ['1元'], [])).toEqual({ amountSources: [{ amount: '5', evidenceTurn: null, turns: [] }] });
  expect(amountTurnHints({ proposals: [proposalOf('5')] }, [...Array(17)].map(() => '1元'), [])).toBeNull();
});
