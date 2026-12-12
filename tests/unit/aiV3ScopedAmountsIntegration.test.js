jest.mock('../../src/common/config/db', () => ({ execute: jest.fn(() => { throw new Error('Live DB forbidden'); }),
  getConnection: jest.fn(() => { throw new Error('Live DB forbidden'); }) }));
const crypto = require('crypto');
const { createV3Service } = require('../../src/modules/ai/service/orchestration/v3Service');
const { createPreviewStore } = require('../../src/modules/ai/service/query/analysisPreviews');
const { createBusinessProposalStore } = require('../../src/modules/ai/service/business/businessProposals');
const { AiError } = require('../../src/modules/ai/service/core/errors');

const id = () => crypto.randomUUID();
const now = () => new Date('2026-11-14T04:00:00Z');
const date = '2026-11-14';
const queryArgs = { datasetId: 'finance-monthly', startDate: '2026-11-01', endDate: date };
const source = '查询本月收支；然后请新增购物预算1500元，按月，计划日期2026-11-14。';
const proposalText = '你提出的购物预算草稿金额1500元，请核对后确认。';
const final = (answer, proposal = null) => ({ role: 'assistant', content: JSON.stringify({ answer, proposal }) });
const calls = (name, args) => ({ role: 'assistant', content: null, tool_calls: [{
  id: 'call_' + id(), type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const queryAndCalculate = expression => ({ role: 'assistant', content: null, tool_calls: [
  ...calls('query_data', queryArgs).tool_calls, ...calls('calculate', { expression, mode: 'money' }).tool_calls,
] });
const task = messages => JSON.parse(messages.find(message => message.content?.startsWith('TASK_INPUT:\n')).content.slice('TASK_INPUT:\n'.length));
const feedback = messages => messages.filter(message => message.role === 'system').map(message => {
  try { return JSON.parse(message.content); } catch { return null; }
}).findLast(value => value?.validationStage);
const budget = (messages, answer = proposalText, sourceTurn = task(messages).currentTurn, quote = '购物预算1500元') => final(answer, {
  kind: 'budget.create', fields: { title: '购物预算', budgetType: '买', budgetAmount: '1500', cycle: '月', planDate: date },
  evidence: { sourceTurn, quote },
});

// Independent memory DB, real preview/proposal stores, real V3 orchestration and
// calculate execution. No quality fixture, claims rewriting, live DB or provider.
function fixture(script, { history = [] } = {}) {
  const userId = 'scoped-amount-owner', conversationId = id(), audits = [], queries = [];
  const tables = { previews: new Map(), proposals: new Map(), recovery: new Map(), history: structuredClone(history) };
  const ledger = [];
  const execute = jest.fn(async (sql, params = []) => {
    if (sql.startsWith("UPDATE ai_analysis_preview SET payload = 'expired'")) return [{ affectedRows: 0 }];
    if (sql.startsWith('INSERT INTO ai_analysis_preview')) {
      const [previewId, user_id, digest, payload, created_at, expires_at] = params;
      tables.previews.set(previewId, { id: previewId, user_id, digest, payload, created_at, expires_at, approved_at: null });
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
    if (sql.startsWith('SELECT id FROM ai_conversation')) return [[...(params[0] === conversationId && params[1] === userId ? [{ id: conversationId }] : [])]];
    if (sql.startsWith('INSERT INTO ai_business_proposal')) {
      const [proposalId, user_id, kind, payload, sourceKind, conversation_id, preview_id, expires_at, target_snapshot] = params;
      tables.proposals.set(proposalId, { id: proposalId, user_id, kind, payload, source: sourceKind, conversation_id, preview_id,
        expires_at, target_snapshot, status: 'pending', version: 1, receipt: null });
      ledger.push('proposal'); return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('SELECT id,user_id,kind,payload')) {
      const row = tables.proposals.get(params[0]);
      return [[...(row?.user_id === params[1] ? [structuredClone(row)] : [])]];
    }
    throw new Error('Unsupported isolated SQL');
  });
  let checkpoint;
  const connection = { execute, beginTransaction: jest.fn(async () => { checkpoint = structuredClone(tables); ledger.push('begin'); }),
    commit: jest.fn(async () => { checkpoint = null; ledger.push('commit'); }),
    rollback: jest.fn(async () => { if (checkpoint) Object.assign(tables, checkpoint); checkpoint = null; ledger.push('rollback'); }), release: jest.fn() };
  const executor = { execute, getConnection: jest.fn(async () => connection) };
  const state = { config: { mode: 'deepseek', dataSource: 'user-readonly', baseUrl: 'https://scoped-fixture.invalid',
    model: 'explicit-scoped-script', apiKey: 'offline-only-secret', dailyProviderLimit: 100 }, connectionId: id(),
  businessPolicy: { enabled: true, domains: ['finance', 'budget'], actions: ['budget.create'] } };
  state.conversationStore = { open: jest.fn(async () => ({ id: conversationId, history: tables.history, latestDraftId: null })),
    session: jest.fn(async () => ({ id: conversationId })), loadQueryContext: jest.fn(async () => null),
    loadTaskContext: jest.fn(async () => null), loadPendingTransactionContext: jest.fn(async () => null),
    append: jest.fn(async (_, __, payload, conn) => {
      expect(conn).toBe(connection); ledger.push('append');
      if (payload.message) tables.history.push({ role: 'user', content: payload.message, turnId: payload.requestId, sourceDate: date });
      tables.history.push({ role: 'assistant', content: payload.answer, turnId: payload.requestId, business: structuredClone(payload.business) });
    }), appendFailure: jest.fn(async (_, __, payload) => {
      tables.history.push({ role: 'user', content: payload.message, turnId: payload.requestId, sourceDate: date },
        { role: 'assistant', content: payload.notice, turnId: payload.requestId, failure: { code: payload.errorCode } });
    }) };
  const completed = new Map();
  state.requestGuard = { run: jest.fn(async (_, request, work) => {
    if (completed.has(request.requestId)) return completed.get(request.requestId);
    const control = { requestId: request.requestId, calls: 0, check: jest.fn(), tool: jest.fn(), invoke: async invoke => {
      if (control.calls >= request.maxProviderCalls) throw new AiError('Fixture budget reached', 502, 'AI_PROVIDER_CALL_LIMIT');
      control.calls++; return invoke();
    } };
    const result = await work(control); completed.set(request.requestId, result); return result;
  }), saveV3Recovery: jest.fn(async (conn, owner, requestId, result) => {
    expect(conn).toBe(connection); expect(owner).toBe(userId);
    ledger.push('recovery'); tables.recovery.set(requestId, structuredClone(result));
  }) };
  const repository = { queryDataset: jest.fn(async (_, args) => {
    queries.push(structuredClone(args));
    const row = { month: '2026-11', income: '3911.24', expense: '125.46', count: 4, incomeCount: 1, expenseCount: 3, unpricedCount: 0 };
    return { scope: args.scope, asOf: now().toISOString(), choices: {}, datasets: [{ datasetId: 'finance-monthly', domain: 'finance',
      title: '收支月度', columns: [{ key: 'month', label: '月份', type: 'date' }, ...['income', 'expense'].map(key => ({ key, label: key, type: 'money' })),
        ...['count', 'incomeCount', 'expenseCount', 'unpricedCount'].map(key => ({ key, label: key, type: 'number' }))], rows: [row],
      summary: { ...row, currency: 'CNY', incomplete: false }, truncated: false, policy: '当前范围已保存收支',
      queryMeta: { version: 1, queryId: args.queryId, datasetId: args.datasetId, requestedScope: args.requestedScope,
        effectiveScope: { startDate: args.scope.startDate, endDate: args.scope.endDate }, filters: { direction: args.direction || 'both', text: '' },
        sort: 'monthAsc', matchedRowCount: 1, returnedRowCount: 1, sourceRecordCount: 4, rowsComplete: true, summaryComplete: true,
        rankingComplete: true, returnedDateRange: null, asOf: now().toISOString() } }] };
  }), query: jest.fn(() => { throw new Error('Unexpected legacy query'); }) };
  const proposals = createBusinessProposalStore({ executor, now: () => now().getTime() });
  const create = jest.spyOn(proposals, 'create');
  const provider = jest.fn(async (...args) => {
    const next = script[provider.mock.calls.length - 1];
    if (!next) throw new Error('Unscripted provider round');
    return typeof next === 'function' ? next(...args) : structuredClone(next);
  });
  const legacy = { getRuntime: () => state, prepareTransactionProposal: jest.fn(() => { throw new Error('Unexpected transaction draft'); }) };
  const service = createV3Service({ legacyService: legacy, businessService: {}, executor, repository, proposals, provider,
    previews: createPreviewStore({ executor, now: () => now().getTime() }), grants: { requireCoverage: jest.fn(async () => {}) },
    memoryStore: { list: jest.fn(async () => ({ files: [], warnings: [] })) }, callLog: { record: entry => audits.push(entry) }, now });
  const send = (message = source, overrides = {}) => service.chat(userId, { requestId: id(), message, conversationId, consent: true, ...overrides });
  return { send, provider, state, tables, ledger, connection, repository, proposals, create, audits, queries };
}
function assertSaved(f, result, text) {
  expect(result.answer).toContain(text);
  expect(f.state.conversationStore.append).toHaveBeenCalledTimes(1);
  expect(f.state.conversationStore.append.mock.calls[0][2].answer).toBe(result.answer);
  expect(f.tables.history.findLast(turn => turn.role === 'assistant').content).toBe(result.answer);
  expect(f.state.requestGuard.saveV3Recovery).toHaveBeenCalledTimes(1);
  expect(f.tables.recovery.get(result.request.requestId).answer).toBe(result.answer);
  expect(f.ledger.slice(-3)).toEqual(['append', 'recovery', 'commit']);
}
function correctedBudget(messages, code = 'AI_QUERY_CLAIM_MISMATCH', stage = 'answer-query-claims') {
  expect(feedback(messages)).toMatchObject({ code, validationStage: stage });
  return budget(messages);
}

test('query plus source-checked shopping budget retains the proposal number in answer, append and recovery', async () => {
  const f = fixture([calls('query_data', queryArgs), (_, messages) => {
    expect(task(messages).userTurns[task(messages).currentTurn]).toBe(source);
    return budget(messages);
  }]);
  const result = await f.send();
  assertSaved(f, result, '你提出的购物预算草稿金额1500');
  expect(result.proposal).toMatchObject({ kind: 'budget.create', fields: { budgetAmount: '1500' }, status: 'pending', receipt: null });
  expect(result.datasets[0].summary.expense).toBe('125.46');
  expect(JSON.stringify(result.datasets)).not.toContain('1500');
  expect(f.create).toHaveBeenCalledTimes(1); expect(f.tables.proposals.size).toBe(1);
  expect(result.operationOutcome.formalWriteExecuted).toBe(false);
});

test.each(['已保存购物预算金额1500元。', '你提出的购物预算草稿金额1500元，实际余额1500元。',
  '你提出的购物预算草稿金额1500元已保存余额1500元。', '你提出的购物预算草稿金额HKD1500。',
  '你提出的购物预算草稿金额HKD 1500。'])( 
  'the source-checked proposal cannot wash a saved/actual claim: %s', async wrong => {
    const f = fixture([calls('query_data', queryArgs), (_, messages) => budget(messages, wrong), (_, messages) => {
      expect(f.create).not.toHaveBeenCalled(); expect(f.state.conversationStore.append).not.toHaveBeenCalled();
      return correctedBudget(messages);
    }]);
    const result = await f.send();
    expect(f.provider).toHaveBeenCalledTimes(3);
    expect(f.audits.filter(entry => entry.phase === 'output-recovery')).toHaveLength(1);
    assertSaved(f, result, '购物预算草稿金额1500');
    expect(result.answer).not.toContain(wrong); expect(f.create).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(f.tables.recovery.get(result.request.requestId))).not.toContain(wrong);
  });

test('the current budget may not borrow an equal 1500 amount from unrelated historical source', async () => {
  const old = '昨天买菜1500元，现金付。';
  const f = fixture([calls('query_data', queryArgs), (_, messages) => budget(messages, proposalText,
    task(messages).userTurns.indexOf(old), old), (_, messages) => {
      expect(f.create).not.toHaveBeenCalled();
      return correctedBudget(messages, 'AI_AMOUNT_NOT_EXPLICIT', 'amount-evidence');
    }], { history: [{ role: 'user', content: old, sourceDate: '2026-11-13', turnId: 'unrelated-old-source' },
      { role: 'assistant', content: '已结束这个话题。', turnId: 'unrelated-old-source' }] });
  const result = await f.send();
  assertSaved(f, result, '购物预算草稿金额1500');
  expect(f.create).toHaveBeenCalledTimes(1);
  expect(f.audits.filter(entry => entry.phase === 'output-recovery').map(entry => entry.errorCode)).toEqual(['AI_AMOUNT_NOT_EXPLICIT']);
});

test('a real calculate receipt from approved monetary operands survives final output and persistence', async () => {
  const f = fixture([queryAndCalculate('3911.24-125.46-125.46'),
    (_, messages) => {
      const receipt = JSON.parse(messages.findLast(message => message.role === 'tool').content);
      expect(receipt).toMatchObject({ expression: '3911.24-125.46-125.46', mode: 'money', value: '3660.32' });
      return budget(messages, proposalText + '按本轮已保存收入和支出计算，差额3660.32元。');
    }]);
  const result = await f.send();
  assertSaved(f, result, '差额3660.32元');
  expect(result.answer).toContain('购物预算草稿金额1500');
  expect(result.toolTrace.map(item => item.tool)).toContain('calculate');
  expect(f.create).toHaveBeenCalledTimes(1);
});

test.each(['71370', '71370*1+0'])('a successful calculator receipt cannot launder unsourced %s', async expression => {
  const wrong = '计算差额71370元。';
  const f = fixture([queryAndCalculate(expression),
    (_, messages) => budget(messages, proposalText + wrong), (_, messages) => {
      expect(f.create).not.toHaveBeenCalled();
      return correctedBudget(messages);
    }]);
  const result = await f.send();
  assertSaved(f, result, '购物预算草稿金额1500');
  expect(result.answer).not.toContain('71370');
  expect(f.create).toHaveBeenCalledTimes(1);
  expect(f.audits.filter(entry => entry.phase === 'output-recovery').map(entry => entry.errorCode)).toEqual(['AI_QUERY_CLAIM_MISMATCH']);
});
