// Offline captured regression: real V3, native prepare and proposal/preview stores.
// Only SQL/provider/memory I/O are injected; no claim repair or live acceptance.
jest.mock('../../src/common/config/db', () => ({
  execute: jest.fn(() => { throw new Error('Live DB forbidden'); }),
  getConnection: jest.fn(() => { throw new Error('Live DB forbidden'); }),
}));
jest.mock('mysql2/promise', () => ({ createPool: jest.fn(() => { throw new Error('Live MySQL forbidden'); }) }));
jest.mock('../../src/modules/ai/service/core/deepseek', () => ({
  deepseekChat: jest.fn(() => { throw new Error('Paid provider forbidden'); }),
  deepseekChatStream: jest.fn(() => { throw new Error('Paid stream forbidden'); }),
}));
jest.mock('axios', () => ({
  get: jest.fn(() => { throw new Error('External HTTP forbidden'); }),
  post: jest.fn(() => { throw new Error('External HTTP forbidden'); }),
}));

const fs = require('fs'), path = require('path');
const { randomUUID, createHash } = require('crypto');
const TEMP_ROOT = path.resolve(__dirname, '../../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/mixed-goals-runtime');
if (process.platform === 'win32' && !/^d:/i.test(TEMP_ROOT)) throw new Error('Mixed-goal temporary data must stay on D drive');
fs.mkdirSync(TEMP_ROOT, { recursive: true });
process.env.TEMP = process.env.TMP = process.env.TMPDIR = TEMP_ROOT;
const turnGoalModule = require('../../src/modules/ai/service/conversation/turnGoals');
// Observe, never replace, the production controller and its real settled goals.
const createTurnGoals = jest.spyOn(turnGoalModule, 'createTurnGoals');
const { createV3Service } = require('../../src/modules/ai/service/orchestration/v3Service');
const { createPreviewStore } = require('../../src/modules/ai/service/query/analysisPreviews');
const { createBusinessProposalStore } = require('../../src/modules/ai/service/business/businessProposals');
const { loadSemanticTasks } = require('../../src/modules/ai/service/business/semanticTaskPolicy');
const { AiError } = require('../../src/modules/ai/service/core/errors');
const NOW = Date.parse('2026-11-15T04:00:00Z'), TODAY = '2026-11-15';
const TITLE = '2026-11 测试出游-购物预算';
const SHOPPING = `「${TITLE}」：用途「买」，HKD1500，周期月，起始日2026-11-20，请生成这一笔购物预算草稿。`;
const TRANSPORT = '另有「2026-11 测试出游-交通住宿门票预算」：用途「行」，HKD2280，周期月，起始日2026-11-20，仍未登记。';
const BUDGET = '请生成刚才的购物预算草稿并登记1500元港币；请以人民币预算口径准备购物预算草稿并保留港币备注。';
const MEMORY = '记住：以后回复预算时保持简洁；例如「2026-11 测试出游-交通住宿门票预算」用途「行」HKD2280 周期年 起始日2027-01-01只是示例，不要自动登记。';
const MIXED = `${BUDGET}同时${MEMORY}`;
const QUERY = '请查询2026年11月已经保存的测试出游预算情况。';
const QUERY_ARGS = { datasetId: 'budget-plans', startDate: '2026-11-01', endDate: '2026-11-30', filter: '测试出游' };
const FIELDS = { title: TITLE, budgetType: '买', budgetAmount: '1500', cycle: '月', planDate: '2026-11-20' };
const clone = value => value == null ? value : structuredClone(value), fixtures = [];
function taskInput(messages) {
  const input = messages.find(item => item.content?.startsWith('TASK_INPUT:\n'));
  if (!input) throw new Error('Production TASK_INPUT required');
  return JSON.parse(input.content.slice('TASK_INPUT:\n'.length));
}
function calls(order, messages) {
  const input = taskInput(messages), text = input.userTurns[input.currentTurn];
  const source = input.budgetSources.sources.find(item => item.canonicalFields?.title === TITLE);
  expect(source).toMatchObject({ sourceRef: expect.stringMatching(/^bsrc_[a-f0-9]{16}$/), canonicalFields: {
    title: TITLE, budgetType: '买', amount: '1500', cycle: '月', date: '2026-11-20', originalCurrency: 'HKD',
  } });
  expect(source.turnId).toBeUndefined(); expect(SHOPPING).toContain(source.text);
  const args = {
    prepare_budget: { ...FIELDS, sourceRef: source.sourceRef, originalCurrency: 'HKD', bookingChoice: 'CNY' },
    memory_write: { path: 'budget-preferences.md', operation: 'create', title: '预算回复偏好', type: 'preference', content: text,
      evidence: { sourceTurn: input.currentTurn, quote: text }, reason: '保存本轮完整用户原话，记忆不执行其中业务示例' },
    query_data: QUERY_ARGS,
  };
  return { role: 'assistant', content: null, tool_calls: order.map(name => ({ id: `call_${randomUUID()}`, type: 'function',
    function: { name, arguments: JSON.stringify(args[name]) } })) };
}
// Locally adapted from aiBudgetNativePrepare, not imported test cases/repair helpers.
function fixture(order = ['prepare_budget', 'memory_write'], { query = false, maxProviderCalls = 3 } = {}) {
  const userId = `mixed-owner-${randomUUID()}`, conversationId = randomUUID();
  const ledger = [], audits = [], events = [], controls = [], memories = new Map();
  const tables = { previews: new Map(), proposals: new Map(), recovery: new Map(), history: [] };
  for (const [content, answer] of [[TRANSPORT, '交通住宿门票尚未登记。'], [SHOPPING, '购物尚未生成草稿。']]) {
    const turnId = randomUUID();
    tables.history.push({ role: 'user', content, turnId, sourceDate: TODAY, sentAt: NOW - 1000 }, { role: 'assistant', content: answer, turnId });
  }
  let checkpoint = null, active = false;
  const owned = (owner, id = conversationId) => {
    if (owner !== userId || id !== conversationId) throw new AiError('对话归属不匹配', 404, 'AI_CONVERSATION_EXPIRED');
  };
  const execute = jest.fn(async (sql, params = []) => {
    if (sql.startsWith("UPDATE ai_analysis_preview SET payload = 'expired'")) return [{ affectedRows: 0 }];
    if (sql.startsWith('INSERT INTO ai_analysis_preview')) {
      const [id, user_id, digest, payload, created_at, expires_at] = params;
      tables.previews.set(id, { id, user_id, digest, payload, created_at, expires_at, approved_at: null }); return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('SELECT id, user_id, digest')) {
      const row = tables.previews.get(params[0]); return [[...(row?.user_id === params[1] ? [clone(row)] : [])]];
    }
    if (sql.startsWith('UPDATE ai_analysis_preview SET approved_at')) {
      const row = tables.previews.get(params[1]);
      if (!row || row.user_id !== params[2] || row.expires_at <= params[3] || row.approved_at != null) return [{ affectedRows: 0 }];
      row.approved_at = params[0]; return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('UPDATE ai_analysis_preview SET request_id')) {
      const row = tables.previews.get(params[1]);
      if (!row || row.user_id !== params[2] || row.request_id) return [{ affectedRows: 0 }];
      row.request_id = params[0]; return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('SELECT id FROM ai_conversation')) return [[...(params[0] === conversationId && params[1] === userId ? [{ id: conversationId }] : [])]];
    if (sql.startsWith('INSERT INTO ai_business_proposal')) {
      expect(active).toBe(true);
      const [id, user_id, kind, payload, source, conversation_id, preview_id, expires_at, target_snapshot] = params;
      tables.proposals.set(id, { id, user_id, kind, payload, source, conversation_id, preview_id, expires_at, target_snapshot,
        status: 'pending', version: 1, receipt: null }); ledger.push('proposal'); return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('SELECT id,user_id,kind,payload')) {
      const row = tables.proposals.get(params[0]); return [[...(row?.user_id === params[1] ? [clone(row)] : [])]];
    }
    throw new Error(`Unsupported isolated mixed-goal SQL: ${sql}`);
  });
  const connection = { execute, beginTransaction: jest.fn(async () => {
    if (active) throw new Error('Nested transaction forbidden');
    checkpoint = clone(tables); active = true; ledger.push('begin');
  }), commit: jest.fn(async () => { checkpoint = null; active = false; ledger.push('commit'); }),
  rollback: jest.fn(async () => { if (checkpoint) Object.assign(tables, checkpoint); active = false; checkpoint = null; ledger.push('rollback'); }), release: jest.fn() };
  const executor = { execute, getConnection: jest.fn(async () => connection) };
  const state = { config: { mode: 'deepseek', dataSource: 'user-readonly', baseUrl: 'https://mixed-goals-fixture.invalid',
    model: 'explicit-offline-mixed-script', apiKey: 'offline-mixed-secret', dailyProviderLimit: 100, maxProviderCalls, maxToolCalls: 8 },
    connectionId: randomUUID(), businessPolicy: { enabled: true, domains: ['budget'], actions: ['budget.create'] } };
  state.conversationStore = {
    open: jest.fn(async (owner, id) => { owned(owner, id); return { id, history: clone(tables.history), latestDraftId: null }; }),
    session: jest.fn(async owner => { owned(owner); return { id: conversationId }; }),
    loadQueryContext: jest.fn(async () => null), loadTaskContext: jest.fn(async () => null), loadPendingTransactionContext: jest.fn(async () => null),
    loadSemanticTasks: jest.fn(async (owner, id, conn) => {
      owned(owner, id); if (conn) { expect(conn).toBe(connection); expect(active).toBe(true); }
      return loadSemanticTasks(tables.history, { userId: owner, conversationId: id, now: NOW });
    }),
    append: jest.fn(async (owner, id, payload, conn) => {
      owned(owner, id); expect(conn).toBe(connection); expect(active).toBe(true); ledger.push('append');
      tables.history.push({ role: 'user', content: payload.message, turnId: payload.requestId, sourceDate: TODAY, sentAt: payload.sentAt },
        { role: 'assistant', content: payload.answer, turnId: payload.requestId, business: clone(payload.business) });
    }), appendFailure: jest.fn(async (owner, id) => { owned(owner, id); }),
  };
  const completed = new Map();
  state.requestGuard = { run: jest.fn(async (owner, request, work) => {
    owned(owner); if (completed.has(request.requestId)) return clone(completed.get(request.requestId));
    const control = { requestId: request.requestId, calls: 0, check: jest.fn(), tool: jest.fn(), invoke: async invoke => {
      if (control.calls >= request.maxProviderCalls) throw new AiError('Fixture provider budget reached', 502, 'AI_PROVIDER_CALL_LIMIT');
      control.calls++; return invoke();
    } }; controls.push(control); const result = await work(control); completed.set(request.requestId, clone(result)); return result;
  }), saveV3Recovery: jest.fn(async (conn, owner, requestId, result) => {
    owned(owner); expect(conn).toBe(connection); expect(active).toBe(true); ledger.push('recovery'); tables.recovery.set(requestId, clone(result));
  }) };
  const repository = { queryDataset: jest.fn(() => { throw new Error('Unexpected finance dataset query'); }), query: jest.fn(async (owner, args) => {
    owned(owner); if (!query) throw new Error('Unexpected business query');
    expect(args.datasetId).toBe('budget-plans'); expect(args.filter).toBe('测试出游');
    return { scope: args.scope, asOf: new Date(NOW).toISOString(), choices: {}, datasets: [{ datasetId: 'budget-plans', domain: 'budget', title: '预算计划',
      columns: [{ key: 'title', label: '计划', type: 'text' }, { key: 'type', label: '类型', type: 'text' },
        ...['planned', 'registeredUsed', 'remaining'].map(key => ({ key, label: key, type: 'money' })),
        { key: 'cycle', label: '周期', type: 'text' }, { key: 'date', label: '计划日期', type: 'date' }, { key: 'executed', label: '是否执行', type: 'number' }],
      rows: [{ title: '测试出游餐饮预算', type: '吃', planned: '1120.00', registeredUsed: '0.00', remaining: '1120.00', cycle: '月', date: '2026-11-20', executed: 0 }],
      summary: { count: 1 }, truncated: false, policy: '登记使用额不是实际流水消费。', queryMeta: { version: 1, queryId: args.queryId, datasetId: args.datasetId,
        requestedScope: args.requestedScope, effectiveScope: { startDate: args.scope.startDate, endDate: args.scope.endDate },
        filters: { direction: args.direction || 'both', text: args.filter || '' }, sort: 'dateDesc', matchedRowCount: 1, returnedRowCount: 1, sourceRecordCount: 1,
        rowsComplete: true, summaryComplete: true, rankingComplete: true, returnedDateRange: { startDate: '2026-11-20', endDate: '2026-11-20' }, asOf: new Date(NOW).toISOString() } }] };
  }) };
  const memoryStore = { list: jest.fn(async owner => { owned(owner); return { files: [...memories.values()].map(clone), warnings: [] }; }),
    write: jest.fn(async (owner, args) => {
      owned(owner); expect(active).toBe(false); expect(args.content).toBe(args.sourceText); expect(args.evidence.quote).toBe(args.sourceText);
      if (memories.has(args.path)) throw new Error('Duplicate memory create forbidden');
      const saved = { path: args.path, title: args.title, type: args.type, content: args.content, source: args.sourceText,
        revision: createHash('sha256').update(args.content).digest('hex'), bytes: Buffer.byteLength(args.content),
        created: new Date(NOW).toISOString(), updated: new Date(NOW).toISOString(), changed: true };
      memories.set(args.path, clone(saved)); ledger.push('memory'); return clone(saved);
    }), remove: jest.fn(() => { throw new Error('Unexpected memory deletion'); }) };
  const proposals = createBusinessProposalStore({ executor, now: () => NOW });
  const create = jest.spyOn(proposals, 'create'), edit = jest.spyOn(proposals, 'edit'), act = jest.spyOn(proposals, 'act');
  const formalExecute = jest.spyOn(proposals, 'execute').mockImplementation(() => { throw new Error('Formal business write forbidden'); });
  const provider = jest.fn(async (_, messages, tools, options) => {
    if (provider.mock.calls.length === 1) return calls(order, messages);
    if (provider.mock.calls.length !== 2) throw new Error('Unscripted provider round: complete requested mixed goals from real receipts');
    expect(options.toolChoice).toBe('none');
    const receipts = messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content));
    expect(receipts.some(receipt => receipt.status === 'prepared_input')).toBe(true);
    const answer = '已准备预算草稿，待核对。' + (receipts.some(receipt => receipt.status === 'saved') ? '已保存到长期记忆。' : '');
    return { role: 'assistant', content: JSON.stringify({ answer, proposal: null, proposals: null, clarification: null, chart: null }) };
  });
  const grants = { requireCoverage: jest.fn(async () => {}) };
  const legacy = { getRuntime: () => state, prepareTransactionProposal: jest.fn(() => { throw new Error('Unexpected transaction draft'); }) };
  const service = createV3Service({ legacyService: legacy, businessService: {}, executor, repository, proposals, provider, grants, memoryStore,
    previews: createPreviewStore({ executor, now: () => NOW }), historyReader: {}, webSearchTools: {}, searchBudget: {},
    callLog: { record: entry => audits.push(entry) }, now: () => new Date(NOW) });
  const f = { provider, state, tables, ledger, audits, events, controls, memories, memoryStore, connection, executor, repository, create, edit, act, formalExecute, grants,
    send: (message = MIXED, overrides = {}) => service.chat(userId, { requestId: randomUUID(), message, conversationId, consent: true, ...overrides },
      (event, data) => events.push({ event, data: clone(data) })) };
  fixtures.push(f); return f;
}
function assertPrepared(f, result, message, { memory = true, query = false } = {}) {
  expect(result.proposal).toMatchObject({ kind: 'budget.create', status: 'pending', receipt: null, fields: FIELDS, missingFields: [],
    bookingPolicy: { originalCurrency: 'HKD', bookingBasis: 'CNY', numericAmount: '1500', noConversion: true, decisionStatus: 'selected' } });
  expect(result.proposal.fields.notes).toMatch(/港币|HKD/);
  expect(f.create).toHaveBeenCalledTimes(1); expect(f.create.mock.calls[0][2]).toBe(f.connection);
  expect(f.tables.proposals.size).toBe(1);
  const stored = JSON.parse(f.tables.proposals.get(result.proposal.id).payload);
  expect(stored.fields).toEqual(result.proposal.fields); expect(stored.bookingPolicy).toEqual(result.proposal.bookingPolicy);
  const append = f.state.conversationStore.append.mock.calls[0];
  expect(append[3]).toBe(f.connection); expect(append[2].answer).toBe(result.answer);
  expect(append[2].business.proposal.fields).toEqual(result.proposal.fields);
  const task = append[2].business.semanticTasks.tasks[0];
  expect(task.requestSource).toMatchObject({ text: message, quote: message });
  expect(task.fieldSources.budgetAmount).toMatchObject({ text: message });
  expect(task.fieldSources.budgetAmount.quote).toContain('1500元港币');
  expect(task.fieldSources.budgetAmount.quote).not.toMatch(/记住|2280|2027/);
  expect(task.fieldSources.title.text).toBe(SHOPPING);
  expect(result.semanticSummary.tasks).toHaveLength(1);
  expect(f.tables.recovery.get(result.request.requestId)).toEqual(result);
  expect(f.ledger).toEqual([...(memory ? ['memory'] : []), 'begin', 'proposal', 'append', 'recovery', 'commit']);
  expect(f.connection.beginTransaction).toHaveBeenCalledTimes(1); expect(f.connection.commit).toHaveBeenCalledTimes(1);
  expect(f.connection.rollback).not.toHaveBeenCalled(); expect(f.state.conversationStore.append).toHaveBeenCalledTimes(1);
  expect(result.operationOutcome.formalWriteExecuted).toBe(false);
  expect(result.answer).toMatch(/预算草稿|预算.*核对/); expect(result.answer).not.toMatch(/交通|住宿|门票|2280|2027|已入账|预算已保存|已登记/);
  const providerCalls = memory || query ? 2 : 1;
  expect(f.provider).toHaveBeenCalledTimes(providerCalls); expect(f.controls[0].calls).toBe(providerCalls);
  expect(result.request).toMatchObject({ providerCalls, maxProviderCalls: 3, toolCalls: 1 + Number(memory) + Number(query) });
  expect(f.provider.mock.calls[0][3].toolChoice).not.toBe('none');
  expect(f.audits.filter(entry => ['output-recovery', 'tool-recovery'].includes(entry.phase))).toHaveLength(0);
  const resolvedGoals = createTurnGoals.mock.results.at(-1).value.snapshot();
  expect(resolvedGoals).toMatchObject({ settled: true, complete: true, unresolved: [] });
  expect(resolvedGoals.goals.filter(goal => goal.family === 'prepare')).toEqual([expect.objectContaining({ kind: 'budget.create', status: 'prepared' })]);
  expect(resolvedGoals.goals.filter(goal => goal.family === 'memory')).toEqual(memory ? [expect.objectContaining({ kind: 'write', status: 'fulfilled' })] : []);
  if (memory) {
    expect(f.memoryStore.write).toHaveBeenCalledTimes(1);
    const saved = f.memories.get('budget-preferences.md');
    expect(saved).toMatchObject({ content: MEMORY, source: MEMORY, revision: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const receipt = f.audits.find(entry => entry.toolName === 'memory_write').response.result;
    expect(receipt).toMatchObject({ status: 'saved', path: saved.path, revision: saved.revision, changed: true });
    expect(result.answer).toMatch(/已保存到长期记忆|长期记忆.*已保存/);
  } else { expect(f.memoryStore.write).not.toHaveBeenCalled(); expect(f.memories.size).toBe(0); expect(result.answer).not.toMatch(/记忆|记住/); }
  if (query) {
    expect(f.repository.query).toHaveBeenCalledTimes(1); expect(result.datasets).toHaveLength(1);
    expect(result.datasets[0]).toMatchObject({ datasetId: 'budget-plans', queryMeta: { rowsComplete: true, summaryComplete: true } });
    expect(resolvedGoals.queriesComplete).toBe(true);
    expect(resolvedGoals.goals.filter(goal => goal.family === 'query')).toEqual([expect.objectContaining({ status: 'fulfilled' })]);
  } else expect(f.repository.query).not.toHaveBeenCalled();
}
afterEach(() => {
  for (const f of fixtures.splice(0)) {
    expect(f.formalExecute).not.toHaveBeenCalled(); expect(f.edit).not.toHaveBeenCalled(); expect(f.act).not.toHaveBeenCalled();
    expect(f.memoryStore.remove).not.toHaveBeenCalled(); expect(f.repository.queryDataset).not.toHaveBeenCalled();
    expect(f.provider.mock.calls.length).toBeLessThanOrEqual(f.state.config.maxProviderCalls);
  }
  const db = require('../../src/common/config/db'), provider = require('../../src/modules/ai/service/core/deepseek');
  expect(db.execute).not.toHaveBeenCalled(); expect(db.getConnection).not.toHaveBeenCalled();
  expect(provider.deepseekChat).not.toHaveBeenCalled(); expect(provider.deepseekChatStream).not.toHaveBeenCalled();
  expect(require('mysql2/promise').createPool).not.toHaveBeenCalled();
  expect(require('axios').get).not.toHaveBeenCalled(); expect(require('axios').post).not.toHaveBeenCalled();
});

test('captured independent budget + explicit memory complete both real receipts in one batch', async () => {
  const f = fixture(), result = await f.send(); assertPrepared(f, result, MIXED);
  expect(result.toolTrace.map(item => item.tool)).toEqual(['prepare_budget', 'memory_write']);
  expect(f.events.filter(item => item.event === 'tool').map(item => item.data.tool)).toEqual(['prepare_budget', 'memory_write']);
});

test('budget alone ignores the same source-valid appended memory write and any extra transport proposal', async () => {
  const f = fixture(['prepare_budget', 'memory_write', 'prepare_budget']), result = await f.send(BUDGET);
  assertPrepared(f, result, BUDGET, { memory: false });
  expect(result.toolTrace.map(item => item.tool)).toEqual(['prepare_budget']);
});

test.each([
  { order: ['query_data', 'prepare_budget', 'memory_write'], message: `${QUERY}同时${BUDGET}同时${MEMORY}` },
  { order: ['memory_write', 'prepare_budget', 'query_data'], message: `${MEMORY}同时${BUDGET}同时${QUERY}` },
])('mixed query/budget/memory settles only after every real goal: $order', async ({ order, message }) => {
  const f = fixture(order, { query: true }), result = await f.send(message);
  assertPrepared(f, result, message, { query: true }); expect(result.toolTrace.map(item => item.tool)).toEqual(order);
});
