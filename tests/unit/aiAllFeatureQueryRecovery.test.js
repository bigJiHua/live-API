jest.mock('../../src/common/config/db', () => ({
  execute: jest.fn(() => { throw new Error('Live DB forbidden'); }),
  getConnection: jest.fn(() => { throw new Error('Live DB forbidden'); }),
}));
const { randomUUID } = require('crypto');
const { createV3Service } = require('../../src/modules/ai/service/orchestration/v3Service');
const { createPreviewStore } = require('../../src/modules/ai/service/query/analysisPreviews');
const { createBusinessProposalStore } = require('../../src/modules/ai/service/business/businessProposals');
const { KIND_FIELDS } = require('../../src/modules/ai/service/orchestration/v3Schema');
const { AiError } = require('../../src/modules/ai/service/core/errors');

const now = () => new Date('2026-11-15T04:00:00Z');
const message = '找一下关于测试出游的预算情况。';
const queryArgs = { datasetId: 'budget-plans', startDate: '2026-11-01', endDate: '2026-11-30', filter: '测试出游' };
const expression = '1500+1120';
const correct = '本轮已保存的测试出游预算有2条。根据本轮预算记录计算，计划金额合计2620.00元。登记使用额不是实际流水消费。';
const wrong = correct + '当前已保存的测试出游预算合计2280元。如果把历史购物计划算上，当前有1条待登记预算。';
const answer = text => ({ role: 'assistant', content: JSON.stringify({ answer: text, chart: null }) });
const toolCall = (name, args) => ({ id: 'call_' + randomUUID(), type: 'function',
  function: { name, arguments: JSON.stringify(args) } });
const readAndCalculate = () => ({ role: 'assistant', content: null, tool_calls: [
  toolCall('query_data', queryArgs), toolCall('calculate', { expression, mode: 'money' }),
] });
const history = [
  { role: 'user', content: '测试出游交通住宿门票预算原计划2280元。如果新增购物预算，还有1条待登记。',
    turnId: 'old-hong-kong-plan', sourceDate: '2026-11-14' },
  { role: 'assistant', content: '这是历史计划，不是当前已保存预算查询结果。', turnId: 'old-hong-kong-plan' },
];

// Reuses the isolated executor/real preview/proposal-store pattern from
// aiV3ScopedAmountsIntegration and aiV3Service. Only transport and repository
// reads are injected: V3, preview validation, calculator, claims and persistence
// run unchanged. No quality fixture, candidate repair or live DB/provider.
function fixture(finalResponse) {
  const userId = 'query-recovery-owner', conversationId = randomUUID(), audits = [], controls = [];
  const tables = { previews: new Map(), recovery: new Map(), history: structuredClone(history) };
  const ledger = [];
  const execute = jest.fn(async (sql, params = []) => {
    if (sql.startsWith("UPDATE ai_analysis_preview SET payload = 'expired'")) return [{ affectedRows: 0 }];
    if (sql.startsWith('INSERT INTO ai_analysis_preview')) {
      const [id, user_id, digest, payload, created_at, expires_at] = params;
      tables.previews.set(id, { id, user_id, digest, payload, created_at, expires_at, approved_at: null });
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('SELECT id, user_id, digest')) {
      const row = tables.previews.get(params[0]);
      return [[...(row?.user_id === params[1] ? [structuredClone(row)] : [])]];
    }
    if (sql.startsWith('UPDATE ai_analysis_preview SET approved_at')) {
      tables.previews.get(params[1]).approved_at = params[0]; return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('UPDATE ai_analysis_preview SET request_id')) {
      const row = tables.previews.get(params[1]);
      if (row.request_id) return [{ affectedRows: 0 }];
      row.request_id = params[0]; return [{ affectedRows: 1 }];
    }
    throw new Error('Unsupported isolated query SQL: ' + sql);
  });
  let checkpoint;
  const connection = { execute,
    beginTransaction: jest.fn(async () => { checkpoint = structuredClone(tables); ledger.push('begin'); }),
    commit: jest.fn(async () => { checkpoint = null; ledger.push('commit'); }),
    rollback: jest.fn(async () => { if (checkpoint) Object.assign(tables, checkpoint); ledger.push('rollback'); }),
    release: jest.fn() };
  const executor = { execute, getConnection: jest.fn(async () => connection) };
  const state = { config: { mode: 'deepseek', dataSource: 'user-readonly', baseUrl: 'https://query-recovery.invalid',
    model: 'explicit-query-recovery-script', apiKey: 'offline-only-secret', dailyProviderLimit: 100,
    maxProviderCalls: 20, maxToolCalls: 8, structuredOutput: 'json_schema' }, connectionId: randomUUID(),
    businessPolicy: { enabled: true,
      domains: ['finance', 'account', 'todo', 'budget', 'card', 'fund', 'asset', 'fixedAsset', 'work', 'installment'],
      actions: Object.keys(KIND_FIELDS) } };
  state.conversationStore = {
    open: jest.fn(async () => ({ id: conversationId, history: tables.history, latestDraftId: null })),
    session: jest.fn(async () => ({ id: conversationId })), loadQueryContext: jest.fn(async () => null),
    loadTaskContext: jest.fn(async () => null), loadPendingTransactionContext: jest.fn(async () => null),
    append: jest.fn(async (_, __, payload, conn) => {
      expect(conn).toBe(connection); ledger.push('append');
      tables.history.push({ role: 'user', content: payload.message, turnId: payload.requestId },
        { role: 'assistant', content: payload.answer, turnId: payload.requestId, business: structuredClone(payload.business) });
    }), appendFailure: jest.fn(),
  };
  state.requestGuard = { run: jest.fn(async (_, request, work) => {
    const control = { requestId: request.requestId, calls: 0, check: jest.fn(), tool: jest.fn(),
      invoke: async invoke => {
        if (control.calls >= request.maxProviderCalls) throw new AiError('Fixture call budget reached', 502, 'AI_PROVIDER_CALL_LIMIT');
        control.calls++; return invoke();
      } };
    controls.push(control); return work(control);
  }), saveV3Recovery: jest.fn(async (conn, owner, requestId, result) => {
    expect(conn).toBe(connection); expect(owner).toBe(userId);
    ledger.push('recovery'); tables.recovery.set(requestId, structuredClone(result));
  }) };
  const rows = [
    { title: '测试出游购物预算', type: '买', planned: '1500.00', registeredUsed: '0.00', remaining: '1500.00',
      cycle: '月', date: '2026-11-20', executed: 0 },
    { title: '测试出游餐饮预算', type: '吃', planned: '1120.00', registeredUsed: '0.00', remaining: '1120.00',
      cycle: '月', date: '2026-11-20', executed: 0 },
  ];
  const repository = { query: jest.fn(async (_, args) => ({ scope: args.scope,
    asOf: now().toISOString(), choices: {}, datasets: [{ datasetId: 'budget-plans', domain: 'budget', title: '预算计划',
      columns: [{ key: 'title', label: '计划', type: 'text' }, { key: 'type', label: '类型', type: 'text' },
        ...['planned', 'registeredUsed', 'remaining'].map(key => ({ key, label: key, type: 'money' })),
        { key: 'cycle', label: '周期', type: 'text' }, { key: 'date', label: '计划日期', type: 'date' },
        { key: 'executed', label: '是否执行', type: 'number' }], rows: structuredClone(rows),
      summary: { count: 2 }, truncated: false,
      policy: '预算 used_amount 是手动登记使用额，不是实际流水消费。按获准日期读取，不改计划/执行状态。',
      queryMeta: { version: 1, queryId: args.queryId, datasetId: args.datasetId, requestedScope: args.requestedScope,
        effectiveScope: { startDate: args.scope.startDate, endDate: args.scope.endDate },
        filters: { direction: args.direction || 'both', text: args.filter || '' }, sort: 'dateDesc',
        matchedRowCount: 2, returnedRowCount: 2, sourceRecordCount: 2, rowsComplete: true,
        summaryComplete: true, rankingComplete: true, returnedDateRange: { startDate: '2026-11-20', endDate: '2026-11-20' },
        asOf: now().toISOString() } }] })),
    queryDataset: jest.fn(() => { throw new Error('Unexpected finance dataset query'); }) };
  const proposals = createBusinessProposalStore({ executor, now: () => now().getTime() });
  const create = jest.spyOn(proposals, 'create');
  const provider = jest.fn(async (...args) => provider.mock.calls.length === 1 ? readAndCalculate() : finalResponse(...args));
  const legacy = { getRuntime: () => state,
    prepareTransactionProposal: jest.fn(() => { throw new Error('Unexpected draft preparation'); }) };
  const memoryStore = { list: jest.fn(async () => ({ files: [], warnings: [] })),
    write: jest.fn(() => { throw new Error('Unexpected memory write'); }),
    remove: jest.fn(() => { throw new Error('Unexpected memory delete'); }) };
  const service = createV3Service({ legacyService: legacy, businessService: {}, executor, repository, proposals, provider,
    previews: createPreviewStore({ executor, now: () => now().getTime() }),
    grants: { requireCoverage: jest.fn(async () => {}) }, memoryStore,
    callLog: { record: entry => audits.push(entry) }, now });
  return { send: () => service.chat(userId, { requestId: randomUUID(), message, conversationId, consent: true }),
    provider, repository, state, tables, ledger, connection, controls, audits, create, legacy, memoryStore };
}

function assertOfferedQueryFinal(messages, tools, options) {
  expect(tools).toEqual([]);
  expect(options).toMatchObject({ json: true, toolChoice: 'none', schemaName: 'life_assistant_query_v1' });
  expect(Object.keys(options.responseSchema.properties).sort()).toEqual(['answer', 'chart']);
  expect(options.responseSchema.required).toEqual(['answer', 'chart']);
  expect(options.responseSchema.additionalProperties).toBe(false);
  expect(messages.some(item => item.role === 'user' && item.content.includes('QUERY_FINALIZE'))).toBe(true);
  const receipts = messages.filter(item => item.role === 'tool').map(item => JSON.parse(item.content));
  expect(receipts.find(item => item.expression === expression)).toMatchObject({ mode: 'money', value: '2620.00' });
  expect(receipts.find(item => item.datasets?.length)?.datasets[0]).toMatchObject({ datasetId: 'budget-plans',
    queryMeta: { matchedRowCount: 2, returnedRowCount: 2, sourceRecordCount: 2, rowsComplete: true } });
}

function assertSavedQuery(f, result) {
  expect(result.answer).toMatch(/2620(?:\.00)?/);
  expect(result.answer).toMatch(/(?:2\s*条|数量\s*2|记录(?:数)?[^\n。]*2)/);
  expect(result.answer).not.toContain('2280');
  expect(result.answer).not.toMatch(/1\s*条待登记|新增购物预算|已准备/);
  expect(result.datasets).toHaveLength(1);
  expect(result.datasets[0]).toMatchObject({ datasetId: 'budget-plans', rows: [
    { planned: '1500.00' }, { planned: '1120.00' } ], summary: { count: 2 } });
  expect(result.proposal).toBeUndefined(); expect(result.proposals).toBeUndefined();
  expect(result.draft).toBeUndefined(); expect(result.operationOutcome.formalWriteExecuted).toBe(false);
  expect(f.create).not.toHaveBeenCalled(); expect(f.legacy.prepareTransactionProposal).not.toHaveBeenCalled();
  expect(f.memoryStore.write).not.toHaveBeenCalled(); expect(f.memoryStore.remove).not.toHaveBeenCalled();
  expect(f.repository.query).toHaveBeenCalledTimes(1); expect(f.repository.queryDataset).not.toHaveBeenCalled();
  expect(result.toolTrace.filter(item => item.tool === 'query_data')).toHaveLength(1);
  expect(result.toolTrace.filter(item => item.tool === 'calculate')).toHaveLength(1);
  expect(f.controls[0].tool.mock.calls.filter(([name]) => name === 'calculate')).toHaveLength(1);
  expect(f.state.requestGuard.run).toHaveBeenCalledTimes(1);
  expect(f.state.conversationStore.append).toHaveBeenCalledTimes(1);
  expect(f.state.conversationStore.append.mock.calls[0][2].answer).toBe(result.answer);
  expect(f.tables.history.at(-1).content).toBe(result.answer);
  expect(f.state.conversationStore.appendFailure).not.toHaveBeenCalled();
  expect(f.state.requestGuard.saveV3Recovery).toHaveBeenCalledTimes(1);
  expect(f.tables.recovery.get(result.request.requestId).answer).toBe(result.answer);
  expect(f.ledger.slice(-3)).toEqual(['append', 'recovery', 'commit']);
}

test('the first successful small query output returns current records with no proposal despite all business actions enabled', async () => {
  const f = fixture((_, messages, tools, options) => {
    if (options.json) assertOfferedQueryFinal(messages, tools, options);
    return answer(correct);
  });
  const result = await f.send();
  assertSavedQuery(f, result);
  for (const [, messages, tools, options] of f.provider.mock.calls.filter(call => call[3].json))
    assertOfferedQueryFinal(messages, tools, options);
  expect(f.provider.mock.calls.some(call => call[3].json)).toBe(true);
  expect(f.provider).toHaveBeenCalledTimes(3);
  expect(f.audits.filter(entry => entry.phase === 'output-recovery')).toHaveLength(0);
});

test('repeated stale history amount and conditional pending count stop within five calls and retain verified query/calculation', async () => {
  const original = answer(wrong), before = structuredClone(original);
  const f = fixture((_, messages, tools, options) => {
    if (options.json) assertOfferedQueryFinal(messages, tools, options);
    return structuredClone(original);
  });
  const result = await f.send();
  assertSavedQuery(f, result);
  expect(f.provider.mock.calls.some(call => call[3].json)).toBe(true);
  for (const [, messages, tools, options] of f.provider.mock.calls.filter(call => call[3].json))
    assertOfferedQueryFinal(messages, tools, options);
  expect(original).toEqual(before);
  expect(f.provider.mock.calls.length).toBeGreaterThanOrEqual(3);
  expect(f.provider.mock.calls.length).toBeLessThanOrEqual(5);
  expect(result.request).toMatchObject({ providerCalls: f.provider.mock.calls.length, maxProviderCalls: 20, toolCalls: 2 });
  const candidates = f.audits.filter(entry => entry.phase === 'provider' && entry.response?.content);
  expect(candidates.length).toBeGreaterThanOrEqual(2);
  expect(candidates.every(entry => entry.response.content === original.content)).toBe(true);
  expect(f.audits.some(entry => entry.phase === 'output-recovery' && entry.response?.retryAllowed === false)).toBe(true);
  expect(f.audits.some(entry => entry.phase === 'output-recovery' && entry.response?.verifiedQueryResult === true
    && entry.response?.toolsReplayed === false)).toBe(true);
});
