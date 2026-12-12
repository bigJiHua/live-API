// Real V3 with existing SQL/provider DI; no claim correction or live I/O.
jest.mock('../../src/common/config/db', () => ({ execute: jest.fn(() => { throw new Error('Live DB forbidden'); }), getConnection: jest.fn(() => { throw new Error('Live DB forbidden'); }) }));
jest.mock('mysql2/promise', () => ({ createPool: jest.fn(() => { throw new Error('Live MySQL forbidden'); }) }));
jest.mock('../../src/modules/ai/service/core/deepseek', () => ({ deepseekChat: jest.fn(() => { throw new Error('Paid provider forbidden'); }), deepseekChatStream: jest.fn(() => { throw new Error('Paid stream forbidden'); }) }));
jest.mock('axios', () => ({ get: jest.fn(() => { throw new Error('External HTTP forbidden'); }), post: jest.fn(() => { throw new Error('External HTTP forbidden'); }) }));
const fs = require('fs'), path = require('path');
const TEMP_ROOT = path.resolve(__dirname, '../../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/capability-runtime');
if (process.platform === 'win32' && !/^d:/i.test(TEMP_ROOT)) throw new Error('Capability temporary data must stay on D drive');
fs.mkdirSync(TEMP_ROOT, { recursive: true }); process.env.TEMP = process.env.TMP = process.env.TMPDIR = TEMP_ROOT;
const { fixture, final, calls, id, now } = require('../fixtures/aiV3MemoryFixture');
const { buildQueryContext, finalizeQueryContext } = require('../../src/modules/ai/service/query/queryContext');
const { buildTaskContext, finalizeTaskContext } = require('../../src/modules/ai/service/conversation/taskContext');
const { buildBusinessContinuation, loadBusinessContinuation } = require('../../src/modules/ai/service/business/businessContinuation');
const { resolveSemanticInterpretation, loadSemanticTasks } = require('../../src/modules/ai/service/business/semanticTaskPolicy');
const inputOf = messages => JSON.parse(messages.find(item => item.content?.startsWith('TASK_INPUT:\n')).content.slice('TASK_INPUT:\n'.length));
const nodes = value => value && typeof value === 'object' ? [value, ...Object.values(value).flatMap(nodes)] : [];
const io = methods => Object.fromEntries(methods.map(method => [method, jest.fn(async () => method === 'list' ? { files: [], warnings: [] } : [])]));
const fixtures = [];
function replay(responder) {
  const memoryStore = io(['list', 'read', 'search', 'write', 'remove']), historyReader = io(['loadSummary', 'search', 'read']);
  const f = fixture(Array(8).fill(responder), { memoryStore, historyReader });
  Object.assign(f, { memoryStore, historyReader }); f.state.config.maxProviderCalls = 3;
  f.state.businessPolicy = { enabled: true, domains: ['finance', 'budget', 'card', 'todo', 'fixedAsset', 'fund'],
    actions: ['transaction.create', 'budget.create', 'card.metadata', 'todo.create', 'todo.update', 'fund.returnBatch', 'fixedAsset.update'] };
  fixtures.push(f); return f;
}
function capabilityProvider(kind, answer) {
  return (_, messages, tools, options) => {
    const input = inputOf(messages); expect(input.capabilities).toBeDefined();
    const catalog = nodes(input.capabilities);
    const action = catalog.find(entry => entry.kind === kind || entry.action === kind);
    expect(action).toBeDefined(); expect(action.enabled).toBe(true);
    expect(catalog.some(entry => ['budget.update', 'budget.details'].includes(entry.kind || entry.action) && entry.enabled === true)).toBe(false);
    expect(JSON.stringify(action)).toMatch(kind === 'card.metadata' ? /alias.*status|status.*alias/ : kind === 'fund.returnBatch' ? /entries/ : /fields|Fields/);
    expect(input.capabilities.readDatasets).toContain('budget-plans'); expect(input.capabilities.boundaries.join(' ')).toMatch(/原生预算.*明细.*尚不支持.*更新已保存预算/);
    expect(input.currentTurnIntent).toMatchObject({ capabilityQuestion: true, businessSuppressed: true, businessMessage: '' });
    expect(input.userTurns).toHaveLength(1); expect(input.semanticTasks).toBeNull(); expect(input.pendingTransactions).toBeNull();
    expect(input.activeQuery).toBeNull(); expect(input.previousQueryCoverage).toEqual([]); expect(input.actualDrafts).toEqual([]);
    expect(input.responseStage).toBe('capability'); expect(tools).toEqual([]); expect(options).toMatchObject({ toolChoice: 'none', json: true });
    return { role: 'assistant', content: JSON.stringify({ answer, chart: null }) };
  };
}
function noPrivateIO(f) {
  expect(f.repository.query).not.toHaveBeenCalled(); expect(f.legacy.getDraft).not.toHaveBeenCalled();
  expect(f.legacy.prepareTransactionProposal).not.toHaveBeenCalled(); expect(f.legacy.persistTransactionBatch).not.toHaveBeenCalled();
  for (const store of [f.memoryStore, f.historyReader]) for (const method of Object.values(store)) expect(method).not.toHaveBeenCalled();
  for (const name of ['loadQueryContext', 'loadTaskContext', 'loadPendingTransactionContext', 'loadBusinessContinuation', 'loadSemanticTasks'])
    if (f.state.conversationStore[name]) expect(f.state.conversationStore[name]).not.toHaveBeenCalled();
}
function smallAnswer(f, result, answer) {
  expect(result.answer).toBe(answer); expect(result.answer.length).toBeLessThan(240);
  expect(result.datasets).toEqual([]); expect(result.chart).toBeNull(); expect(result.proposal ?? null).toBeNull();
  expect(result.proposals ?? null).toBeNull(); expect(result.clarification ?? null).toBeNull();
  expect(result.businessContinuation ?? null).toBeNull(); expect(result.semanticSummary?.tasks || []).toEqual([]);
  expect(result.toolTrace).toEqual([]); expect(result.request).toMatchObject({ providerCalls: 1, toolCalls: 0 });
  expect(f.provider).toHaveBeenCalledTimes(1); noPrivateIO(f);
  const rounds = f.audits.filter(entry => entry.phase === 'provider'); expect(rounds).toHaveLength(1);
  expect(rounds[0].request).toMatchObject({ finalRound: true, json: true, tools: [] });
}
function seedOldState(f) {
  const message = '请创建20号的测试出游餐饮预算1120元，周期月，日期2026-11-20', turnId = id(), date = '2026-11-08';
  const fields = { title: '测试出游餐饮预算', budgetType: '吃', budgetAmount: '1120', cycle: '月', planDate: '2026-11-20' };
  const evidence = { sourceTurn: 0, quote: message };
  const resolved = resolveSemanticInterpretation({ version: 1, tasks: [{ kind: 'budget.create', action: 'prepare', fields,
    requestEvidence: evidence, fieldEvidence: Object.fromEntries(Object.keys(fields).map(key => [key, evidence])) }] }, {
    userId: 'offline-memory-owner', conversationId: f.conversationId, requestId: turnId, sentAt: now().getTime(), currentTurn: 0,
    userTurns: [message], userTurnIds: [turnId], userTurnDates: [date], businessPolicy: f.state.businessPolicy,
  });
  const semanticTasks = resolved.state; semanticTasks.tasks[0].proposalId = id();
  const continuation = buildBusinessContinuation({ userId: 'offline-memory-owner', conversationId: f.conversationId,
    originTurnId: id(), message: '请登记下月预算，周期：月\n餐饮：1120元\n购物：1500元', sourceDate: date, now: now().getTime() });
  const queryMessage = '查询本月收入', queryId = id();
  f.state.queryContext = finalizeQueryContext(buildQueryContext({ message: queryMessage, today: date }), { status: 'succeeded', turnId: queryId });
  f.state.taskContext = finalizeTaskContext(buildTaskContext({ message: queryMessage, today: date, queryContext: f.state.queryContext }), { status: 'succeeded', turnId: queryId });
  f.history.push({ role: 'user', content: message, turnId, sourceDate: date }, { role: 'assistant', content: '预算草稿待核对。', turnId, business: { semanticTasks } },
    { role: 'user', content: continuation.items[0].sourceText, turnId: continuation.originTurnId, sourceDate: date },
    { role: 'assistant', content: '还有餐饮与购物预算未处理。', business: { businessContinuation: continuation } },
    { role: 'user', content: queryMessage, turnId: queryId, sourceDate: date }, { role: 'assistant', content: '本月收入查询完成。', queryContext: f.state.queryContext, taskContext: f.state.taskContext });
  const context = { userId: 'offline-memory-owner', conversationId: f.conversationId, now: now().getTime() };
  f.state.conversationStore.loadSemanticTasks = jest.fn(async () => loadSemanticTasks(f.history, context));
  f.state.conversationStore.loadBusinessContinuation = jest.fn(async () => loadBusinessContinuation(f.history, context));
  expect(loadSemanticTasks(f.history, context).tasks).toHaveLength(1);
  expect(loadBusinessContinuation(f.history, context).items).toHaveLength(2);
}
afterEach(() => {
  for (const f of fixtures.splice(0)) expect(f.provider.mock.calls.length).toBeLessThanOrEqual(3);
  for (const [module, methods] of [['../../src/common/config/db', ['execute', 'getConnection']], ['mysql2/promise', ['createPool']],
    ['../../src/modules/ai/service/core/deepseek', ['deepseekChat', 'deepseekChatStream']], ['axios', ['get', 'post']]])
    for (const name of methods) expect(require(module)[name]).not.toHaveBeenCalled();
});
test.each([
  ['能不能再创建预算？', 'budget.create', undefined],
  ['20 号的测试出游餐饮预算可以深入登记吗？', 'budget.create', 'operate'],
  ['你能创建预算吗？', 'budget.create', 'operate'],
  ['你能修改卡片的哪些信息？', 'card.metadata', 'operate'],
  ['你能登记基金收益吗？', 'fund.returnBatch', undefined],
  ['待办可以更新哪些信息？', 'todo.update', 'operate'],
  ['你能创建待办吗？', 'todo.create', 'chat'],
  ['你能修改固定资产的什么数据？', 'fixedAsset.update', 'operate'],
  ['你能查询收支吗？', 'transaction.create', undefined],
])('catalog-only capability, no private reads or old task: %s', async (message, kind, mode) => {
  const answer = kind === 'budget.create' ? '可以准备预算草稿，核对确认后保存；不支持修改已保存预算的明细或已用金额。'
    : kind === 'card.metadata' ? '可以修改卡片别名和状态，不修改余额或额度。'
      : kind === 'fund.returnBatch' ? '可以准备逐日基金收益登记，核对确认后保存；不修改本金。' : '可以按开放字段准备待核对草稿，正式保存需要确认。';
  const f = replay(capabilityProvider(kind, answer));
  if (/测试出游|再创建/.test(message)) seedOldState(f);
  smallAnswer(f, await f.send(message, mode ? { mode } : {}), answer);
});
test('saved budget update support is not advertised as actual saved-budget editing', async () => {
  const answer = '只能准备新的预算草稿，不支持修改已保存预算的明细或已用金额。';
  const f = replay(capabilityProvider('budget.create', answer));
  smallAnswer(f, await f.send('能修改已保存预算的明细和已用金额吗？', { mode: 'operate' }), answer);
});
function queryReplay(answer) {
  const f = replay((_, messages, __, options) => !options.json && !messages.some(item => item.role === 'tool')
    ? calls('query_data', { datasetId: 'finance-monthly' }) : final({ answer }));
  f.repository.query.mockImplementation(async (_, args) => ({ scope: args.scope, asOf: now().toISOString(), choices: {}, datasets: [{
    datasetId: 'finance-monthly', domain: 'finance', title: '收支月度汇总', columns: ['month', 'income', 'expense'].map(key => ({ key, label: key, type: key === 'month' ? 'date' : 'money' })),
    rows: [], summary: { income: '0.00', expense: '0.00', count: 0, incomeCount: 0, expenseCount: 0, unpricedCount: 0, currency: 'CNY' },
    truncated: false, asOf: now().toISOString(), queryMeta: { version: 1, queryId: args.queryId, datasetId: args.datasetId,
      requestedScope: args.requestedScope, effectiveScope: { startDate: args.scope.startDate, endDate: args.scope.endDate }, filters: { direction: args.direction || 'both', text: '' }, sort: 'dateDesc',
      matchedRowCount: 0, returnedRowCount: 0, sourceRecordCount: 0, returnedDateRange: null, rowsComplete: true, summaryComplete: true, rankingComplete: true, asOf: now().toISOString() },
  }] })); return f;
}
test('concrete polite query remains a real business read', async () => {
  const f = queryReplay('本月未查到已登记的支出记录。'), result = await f.send('你可以帮我查询本月支出吗？');
  expect(f.repository.query).toHaveBeenCalledTimes(1); expect(result.datasets[0].datasetId).toBe('finance-monthly');
  expect(inputOf(f.provider.mock.calls[0][1]).currentTurnIntent.businessSuppressed).toBe(false);
});
test('mixed capability and query keeps actual business read plus capability explanation', async () => {
  const answer = '可以准备预算草稿，核对后保存。本月未查到已登记的收入记录。';
  const f = queryReplay(answer), result = await f.send('你能创建预算吗？另外查询本月收入');
  expect(f.repository.query).toHaveBeenCalledTimes(1); expect(result.answer.startsWith(answer)).toBe(true);
  expect(result.datasets[0]).toMatchObject({ datasetId: 'finance-monthly', queryMeta: { filters: { direction: 'income' } } });
  expect(inputOf(f.provider.mock.calls[0][1]).currentTurnIntent).toMatchObject({ capabilityQuestion: true, businessSuppressed: false });
  expect(result.proposal ?? null).toBeNull();
});
test.each(['能不能帮我登记购物预算1500元，周期月，日期2026-11-20？', '你可以帮我创建购物预算1500元，周期月，日期2026-11-20吗？'])
  ('concrete polite budget request is not capability-only: %s', async message => {
    const boundary = new Error('Offline boundary observed; no preparation result claimed');
    const f = replay((_, messages, tools) => {
      const input = inputOf(messages); expect(input.currentTurnIntent.businessSuppressed).toBe(false); expect(input.responseStage).not.toBe('capability');
      expect(tools.some(tool => tool.function.name === 'prepare_budget')).toBe(true); throw boundary;
    });
    await expect(f.send(message, { mode: 'operate' })).rejects.toBe(boundary); expect(f.provider).toHaveBeenCalledTimes(1);
  });
test('hallucinated query in capability phase is controlled rejection, never executed', async () => {
  const f = replay(() => calls('query_data', { datasetId: 'budget-plans' }));
  await expect(f.send('能不能再创建预算？', { mode: 'operate' })).rejects.toMatchObject({ code: 'AI_VALIDATION_EXHAUSTED' });
  noPrivateIO(f); expect(f.audits.some(entry => entry.phase === 'output-recovery' && entry.errorCode === 'AI_INVALID_RESULT')).toBe(true);
});
