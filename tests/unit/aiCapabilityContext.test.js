const { capabilityContext, validateCapabilityOutput } = require('../../src/modules/ai/service/orchestration/capabilityContext');
const { classifyCurrentTurn } = require('../../src/modules/ai/service/conversation/currentTurnIntent');
const { resolveSemanticInterpretation } = require('../../src/modules/ai/service/business/semanticTaskPolicy');
const { randomUUID } = require('crypto');

test('capability contracts distinguish native detail forms from unopened AI saved-record edits', () => {
  const context = capabilityContext({ enabled: true, actions: ['budget.create', 'todo.create'] });
  expect(context.actions.filter(action => action.enabled).map(action => action.kind)).toEqual(['budget.create', 'todo.create']);
  expect(context.actions.find(action => action.kind === 'budget.update')).toBeUndefined();
  expect(context.actions.find(action => action.kind === 'budget.create').fields).not.toContain('budget_details');
  expect(context.boundaries.join('\n')).toContain('原生预算有餐饮、购物、出行明细表单');
  expect(context.boundaries.join('\n')).toContain('尚不支持预算明细结构或更新已保存预算');
});

test.each(['proposal', 'proposals', 'clarification', 'interpretation', 'chart'])('capability answers cannot include %s as an operation', key => {
  const input = { answer: '这是能力说明。', [key]: key === 'chart'
    ? { datasetId: 'budget-plans', type: 'bar', xKey: 'title', yKeys: ['planned'], title: '预算' }
    : key === 'interpretation' ? { version: 1, tasks: [{ kind: 'budget.create', action: 'prepare', fields: {}, fieldEvidence: {},
      requestEvidence: { sourceTurn: 0, quote: '能不能再创建预算？' } }] }
      : key === 'proposals' ? [{ kind: 'budget.create', fields: {} }, { kind: 'budget.create', fields: {} }]
        : key === 'clarification' ? { items: [{ kind: 'transaction.create', fields: {} }] } : { kind: 'budget.create', fields: {} } };
  expect(() => validateCapabilityOutput(input)).toThrow();
});

test.each(['能不能再创建预算？', '20 号的测试出游餐饮预算可以深入登记吗？'])('a capability source cannot grant a semantic mutation: %s', message => {
  const requestId = randomUUID(), context = { userId: 'capability-source-owner', conversationId: randomUUID(), requestId,
    userTurns: [message], userTurnIds: [requestId], userTurnDates: ['2026-11-15'], currentTurn: 0,
    sentAt: Date.parse('2026-11-15T04:00:00Z'), businessPolicy: { actions: ['budget.create'] } };
  expect(classifyCurrentTurn(message).businessSuppressed).toBe(true);
  for (const action of ['prepare', 'update_draft', 'cancel']) {
    const input = { version: 1, tasks: [{ kind: 'budget.create', action, fields: {}, fieldEvidence: {},
      requestEvidence: { sourceTurn: 0, quote: message } }] };
    let error;
    try { resolveSemanticInterpretation(input, context); } catch (caught) { error = caught; }
    expect(error.validationDiagnostic.issues[0].rule).toBe('semantic.sourceRole');
  }
});
