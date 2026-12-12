// V3 行为锁定（PLAN_AI_V4_CHAT_CAPTURE_20261122）：本套件锁定 semantic 多笔提单的 V3 老路径机制，
// 其带金额记账原话现由 V4 确定性管道接管（行为变化是改造目标）。套件级关闭短路锁定 V3 回归，
// V4 行为独立锁定在 aiV4ChatCapture；实机验收后按「旧断言迁移」计划逐步改写。
process.env.AI_V4_CAPTURE_IN_CHAT = '0';
// New acceptance coverage only. The provider returns explicit interpretation JSON;
// this fixture never corrects claims, calls a model, opens MySQL, or writes a business record.
jest.mock('../../src/common/config/db', () => ({
  execute: jest.fn(() => { throw new Error('Live DB forbidden in semantic acceptance'); }),
  getConnection: jest.fn(() => { throw new Error('Live DB forbidden in semantic acceptance'); }),
}));
jest.mock('mysql2/promise', () => ({ createPool: jest.fn(() => { throw new Error('MySQL forbidden in semantic acceptance'); }) }));
jest.mock('../../src/modules/ai/service/core/deepseek', () => ({
  deepseekChat: jest.fn(() => { throw new Error('Paid provider forbidden in semantic acceptance'); }),
  deepseekChatStream: jest.fn(() => { throw new Error('Paid stream provider forbidden in semantic acceptance'); }),
}));
jest.mock('axios', () => ({
  get: jest.fn(() => { throw new Error('External HTTP forbidden in semantic acceptance'); }),
  post: jest.fn(() => { throw new Error('External HTTP forbidden in semantic acceptance'); }),
}));

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const TEMP_ROOT = path.resolve(__dirname, '../../../temp/api-tools-oneoff/ai-semantic-task-policy-20261114/runtime');
if (process.platform === 'win32' && !/^d:/i.test(TEMP_ROOT)) throw new Error('Semantic test temporary data must stay on D drive');
fs.mkdirSync(TEMP_ROOT, { recursive: true });
process.env.TEMP = TEMP_ROOT;
process.env.TMP = TEMP_ROOT;
process.env.TMPDIR = TEMP_ROOT;

const { createV3Service } = require('../../src/modules/ai/service/orchestration/v3Service');
const { createPreviewStore } = require('../../src/modules/ai/service/query/analysisPreviews');
const { createBusinessProposalStore } = require('../../src/modules/ai/service/business/businessProposals');
const { AiError } = require('../../src/modules/ai/service/core/errors');
const { validateOutput } = require('../../src/modules/ai/service/orchestration/v3Schema');
const NOW = Date.parse('2026-11-14T04:00:00Z');
const TODAY = '2026-11-14';
const TITLE = '2026-11 测试出游-购物预算';
const SHOPPING = `「${TITLE}」：用途「买」，HKD1500，周期月，起始日2026-11-20，请生成这一笔购物预算草稿。`;
const TRANSPORT = '另有「2026-11 测试出游-交通住宿门票预算」：用途「行」，HKD2280，周期月，起始日2026-11-20，仍未登记。';
const MEAL = '「2026-11 测试出游-餐饮预算」：用途「吃」，1120元人民币，周期月，起始日2026-11-20，已正式登记。';
const FALLBACK = '现在重新来，把刚才那一笔购物预算算进去，登记1500元港币。如果没有港币选择，那就以人民币入账，备注显示港币即可。生成预算草稿给我。';
const DECISION = '我允许你按人民币口径纳入预算。备注里面备注是港币就可以了。';
const SOURCE_QUOTES = { title: TITLE, budgetType: '用途「买」', budgetAmount: 'HKD1500', cycle: '周期月', planDate: '起始日2026-11-20' };
const FIELDS = { title: TITLE, budgetType: '买', budgetAmount: '1500', cycle: '月', planDate: '2026-11-20' };
const clone = value => value == null ? value : JSON.parse(JSON.stringify(value));
const cloneTables = tables => Object.fromEntries(Object.entries(tables).map(([key, value]) => [key,
  value instanceof Map ? new Map([...value].map(([id, row]) => [id, clone(row)])) : clone(value)]));
const fixtures = [];

function taskInput(messages) {
  const input = messages.find(message => message.content?.startsWith('TASK_INPUT:\n'));
  if (!input) throw new Error('Explicit semantic script requires real TASK_INPUT');
  return JSON.parse(input.content.slice('TASK_INPUT:\n'.length));
}
function evidence(input, quote, source = null) {
  const sourceTurn = source == null ? input.currentTurn : input.userTurns.indexOf(source);
  if (sourceTurn < 0 || !input.userTurns[sourceTurn]?.includes(quote)) throw new Error(`Fixture source quote not found: ${quote}`);
  return { sourceTurn, quote };
}
function shoppingInterpretation(messages, { requestQuote, basis = 'native', decisionQuote, fallbackQuote, noteQuote,
  action = 'prepare', taskRef, fields = FIELDS, source = SHOPPING, mutate } = {}) {
  const input = taskInput(messages);
  if (requestQuote && !input.userTurns[input.currentTurn].includes(requestQuote)) throw new Error('Fixture request span is absent from current user turn');
  const task = { kind: 'budget.create', action, fields: clone(fields),
    requestEvidence: evidence(input, input.userTurns[input.currentTurn]),
    fieldEvidence: Object.fromEntries(Object.keys(fields).map(key => [key, evidence(input, SOURCE_QUOTES[key], source)])), alternatives: [] };
  if (Object.hasOwn(fields, 'budgetAmount') || decisionQuote || fallbackQuote) task.currency = { source: 'HKD', basis };
  if (taskRef) task.taskRef = clone(taskRef);
  if (decisionQuote) task.currency.decisionEvidence = evidence(input, decisionQuote);
  if (noteQuote) task.currency.noteEvidence = evidence(input, noteQuote);
  if (fallbackQuote) task.alternatives.push({ when: 'unsupported_currency', basis: 'CNY', evidence: evidence(input, fallbackQuote) });
  if (mutate) mutate(task, input);
  return { version: 1, tasks: [task] };
}
const final = (interpretation, answer = '请核对购物预算草稿；尚未正式提交。') => ({ role: 'assistant',
  content: JSON.stringify({ answer, interpretation }) });
const fallbackScript = (_, messages) => final(shoppingInterpretation(messages, {
  requestQuote: '把刚才那一笔购物预算算进去，登记1500元港币',
  fallbackQuote: '如果没有港币选择，那就以人民币入账，备注显示港币即可', noteQuote: '备注显示港币即可',
}));

// Opt-in read fixture for these two fresh-evidence regressions only. The native
// provider waits for production's query_data recovery request; it never injects
// evidence or changes final claims. All amounts are independent of the draft.
const FRESH_QUERY = '查询2026-11-01至2026-11-14的收入和支出汇总。';
const FRESH_QUERY_ARGS = { datasetId: 'finance-monthly', startDate: '2026-11-01', endDate: TODAY };
const freshQueryFinal = () => ({ role: 'assistant', content: JSON.stringify({ answer: '请查看本轮收支查询结果。', interpretation: null }) });
function freshReadOptions() {
  const readRepository = { queryDataset: jest.fn(async (_, args) => {
    expect(args.datasetId).toBe('finance-monthly');
    expect(args.scope).toMatchObject({ startDate: '2026-11-01', endDate: TODAY });
    const row = { month: '2026-11', income: '3911.24', expense: '125.46', count: 4, incomeCount: 1, expenseCount: 3, unpricedCount: 0 };
    return { scope: args.scope, asOf: new Date(NOW).toISOString(), choices: {}, datasets: [{ datasetId: args.datasetId, domain: 'finance',
      title: '收支月度', columns: [{ key: 'month', label: '月份', type: 'date' },
        ...['income', 'expense'].map(key => ({ key, label: key, type: 'money' })),
        ...['count', 'incomeCount', 'expenseCount', 'unpricedCount'].map(key => ({ key, label: key, type: 'number' }))],
      rows: [row], summary: { ...row, currency: 'CNY', incomplete: false }, truncated: false, policy: '当前范围已保存收支',
      queryMeta: { version: 1, queryId: args.queryId, datasetId: args.datasetId, requestedScope: args.requestedScope,
        effectiveScope: { startDate: args.scope.startDate, endDate: args.scope.endDate }, filters: { direction: args.direction || 'both', text: '' },
        sort: 'monthAsc', matchedRowCount: 1, returnedRowCount: 1, sourceRecordCount: 4, rowsComplete: true, summaryComplete: true,
        rankingComplete: true, returnedDateRange: null, asOf: new Date(NOW).toISOString() } }] };
  }), query: jest.fn(() => { throw new Error('Unexpected legacy read in fresh semantic regression'); }) };
  const nativeScript = (_, messages, __, options) => {
    if (options.toolChoice?.function?.name !== 'query_data') return null;
    expect(taskInput(messages).userTurns.at(-1)).toContain(FRESH_QUERY);
    return { role: 'assistant', content: null, tool_calls: [{ id: 'call_' + randomUUID(), type: 'function',
      function: { name: 'query_data', arguments: JSON.stringify(FRESH_QUERY_ARGS) } }] };
  };
  return { readRepository, nativeScript, domains: ['budget', 'finance'] };
}


function sourceBoundPolicyState() {
  const { resolveSemanticInterpretation } = require('../../src/modules/ai/service/business/semanticTaskPolicy');
  const userTurns = [SHOPPING, FALLBACK], userTurnIds = userTurns.map(() => randomUUID());
  const messages = [{ role: 'user', content: 'TASK_INPUT:\n' + JSON.stringify({ userTurns, currentTurn: 1 }) }];
  const context = { userId: 'pure-semantic-state-owner', conversationId: randomUUID(), requestId: userTurnIds[1],
    userTurns, userTurnIds, userTurnDates: userTurns.map(() => TODAY), currentTurn: 1, sentAt: NOW,
    previousState: null, businessPolicy: { enabled: true, domains: ['budget'], actions: ['budget.create'] } };
  const interpretation = JSON.parse(fallbackScript(null, messages).content).interpretation;
  const resolved = resolveSemanticInterpretation(interpretation, context);
  return { context, state: resolved.state, taskRef: resolved.summary.tasks[0].taskRef };
}
function prefillInterpretation(messages, kind, fields, fieldQuotes) {
  const input = taskInput(messages);
  return { version: 1, tasks: [{ kind, action: 'prepare', fields: clone(fields),
    requestEvidence: evidence(input, input.userTurns[input.currentTurn]),
    fieldEvidence: Object.fromEntries(Object.entries(fieldQuotes).map(([key, quote]) => [key, evidence(input, quote)])), alternatives: [] }] };
}

// Locally reused from aiV3ScopedAmountsIntegration: real V3 orchestration and real
// preview/proposal stores over a strict memory executor. Added owner-bound history,
// edit/discard CAS, transaction rollback and exact recovery assertions for multi-turn use.
function fixture(script, { shoppingSource = SHOPPING, shoppingReply = '当前预算不支持港币，尚未生成购物草稿。',
  actions = ['budget.create'], domains = ['budget'], nativeScript = null, readRepository = null } = {}) {
  const userId = `semantic-owner-${randomUUID()}`, conversationId = randomUUID(), audits = [], ledger = [], events = [];
  const mealId = randomUUID();
  const mealProposal = { id: mealId, kind: 'budget.create', status: 'committed', version: 3,
    fields: { title: '2026-11 测试出游-餐饮预算', budgetType: '吃', budgetAmount: '1120.00', cycle: '月', planDate: '2026-11-20' },
    conversationId, receipt: { kind: 'budget.create', recordId: randomUUID(), committedAt: NOW } };
  const historyTurn = (content, answer, business = null) => {
    const turnId = randomUUID();
    return [{ role: 'user', content, turnId, sourceDate: TODAY, sentAt: NOW - 1000 },
      { role: 'assistant', content: answer, turnId, ...(business ? { business: clone(business), meta: { business: clone(business) } } : {}) }];
  };
  const tables = { previews: new Map(), proposals: new Map(), recovery: new Map(), history: [
    ...historyTurn(MEAL, '餐饮预算已正式登记。', { proposal: mealProposal }),
    ...historyTurn(TRANSPORT, '交通住宿门票这一项尚未登记。'),
    ...historyTurn(shoppingSource, shoppingReply),
  ] };
  tables.proposals.set(mealId, { id: mealId, user_id: userId, kind: mealProposal.kind,
    payload: JSON.stringify({ fields: mealProposal.fields, missingFields: [], schemaVersion: 2, policyVersion: 1 }),
    status: 'committed', version: 3, source: 'user-readonly', conversation_id: conversationId, preview_id: null,
    expires_at: NOW + 900000, target_snapshot: null, receipt: JSON.stringify(mealProposal.receipt) });
  let checkpoint = null, active = false;
  const owned = (owner, conversation = conversationId) => {
    if (owner !== userId || conversation !== conversationId) throw new AiError('对话归属不匹配', 404, 'AI_CONVERSATION_EXPIRED');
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
      tables.previews.get(params[1]).approved_at = params[0]; return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('UPDATE ai_analysis_preview SET request_id')) {
      const row = tables.previews.get(params[1]); if (row.request_id) return [{ affectedRows: 0 }];
      row.request_id = params[0]; return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('SELECT id FROM ai_conversation')) return [[...(params[0] === conversationId && params[1] === userId ? [{ id: conversationId }] : [])]];
    if (sql.startsWith('INSERT INTO ai_business_proposal')) {
      expect(active).toBe(true);
      const [id, user_id, kind, payload, source, conversation_id, preview_id, expires_at, target_snapshot] = params;
      tables.proposals.set(id, { id, user_id, kind, payload, source, conversation_id, preview_id, expires_at, target_snapshot,
        status: 'pending', version: 1, receipt: null }); ledger.push('proposal'); return [{ affectedRows: 1 }];
    }
    const projectionIds = params.slice(2);
    const projectionSql = "SELECT id,user_id,conversation_id,kind,status,version,expires_at,JSON_EXTRACT(payload,'$.missingFields') AS missing_fields,JSON_EXTRACT(payload,'$.actionUnavailable') AS action_unavailable,receipt FROM ai_business_proposal WHERE user_id = ? AND conversation_id = ? AND id IN ("
      + projectionIds.map(() => '?').join(',') + ') LIMIT 24';
    if (projectionIds.length > 0 && projectionIds.length <= 24 && sql.replace(/\s+/g, ' ').trim() === projectionSql) {
      const rows = [...tables.proposals.values()].filter(row => row.user_id === params[0]
        && row.conversation_id === params[1] && projectionIds.includes(row.id));
      return [rows.map(row => {
        const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
        return { id: row.id, user_id: row.user_id, conversation_id: row.conversation_id, kind: row.kind,
          status: row.status, version: row.version, expires_at: row.expires_at,
          missing_fields: payload?.missingFields == null ? null : clone(payload.missingFields),
          action_unavailable: payload?.actionUnavailable == null ? null : clone(payload.actionUnavailable), receipt: row.receipt };
      })];
    }
    if (sql.startsWith('SELECT id,user_id,kind,payload')) {
      const row = tables.proposals.get(params[0]); return [[...(row?.user_id === params[1] ? [clone(row)] : [])]];
    }
    if (sql.startsWith('UPDATE ai_business_proposal SET payload=')) {
      expect(active).toBe(true);
      const [payload, target_snapshot, , id, owner, version, minimumExpiry] = params;
      const row = tables.proposals.get(id);
      if (!row || row.user_id !== owner || row.version !== version || !['pending', 'reviewed'].includes(row.status) || row.expires_at <= minimumExpiry)
        return [{ affectedRows: 0 }];
      Object.assign(row, { payload, target_snapshot, status: 'pending', version: version + 1 }); ledger.push('edit'); return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('UPDATE ai_business_proposal SET status=?')) {
      expect(active).toBe(true);
      const [status, , id, owner, version, minimumExpiry] = params;
      const row = tables.proposals.get(id);
      if (!row || row.user_id !== owner || row.version !== version || !['pending', 'reviewed'].includes(row.status) || row.expires_at <= minimumExpiry)
        return [{ affectedRows: 0 }];
      Object.assign(row, { status, version: version + 1 }); ledger.push(status); return [{ affectedRows: 1 }];
    }
    throw new Error(`Unsupported isolated semantic SQL: ${sql}`);
  });
  const connection = { execute, beginTransaction: jest.fn(async () => {
    if (active) throw new Error('Nested transaction forbidden in semantic fixture');
    checkpoint = cloneTables(tables); active = true; ledger.push('begin');
  }), commit: jest.fn(async () => { checkpoint = null; active = false; ledger.push('commit'); }),
  rollback: jest.fn(async () => { if (checkpoint) Object.assign(tables, checkpoint); checkpoint = null; active = false; ledger.push('rollback'); }),
  release: jest.fn() };
  const executor = { execute, getConnection: jest.fn(async () => connection) };
  const state = { config: { mode: 'deepseek', dataSource: 'user-readonly', baseUrl: 'https://semantic-fixture.invalid',
    model: 'explicit-semantic-script', apiKey: 'offline-only-semantic-secret', dailyProviderLimit: 100, maxProviderCalls: 5, maxToolCalls: 8 },
    connectionId: randomUUID(), businessPolicy: { enabled: true, domains: [...domains], actions: [...actions] } };
  state.conversationStore = { open: jest.fn(async (owner, id) => {
    owned(owner, id); return { id, history: clone(tables.history), latestDraftId: null };
  }), session: jest.fn(async owner => { owned(owner); return { id: conversationId }; }),
  loadQueryContext: jest.fn(async () => null), loadTaskContext: jest.fn(async () => null), loadPendingTransactionContext: jest.fn(async () => null),
  loadSemanticTasks: jest.fn(async (owner, id, conn) => {
    owned(owner, id); if (conn) { expect(conn).toBe(connection); expect(active).toBe(true); }
    const { loadSemanticTasks } = require('../../src/modules/ai/service/business/semanticTaskPolicy');
    return loadSemanticTasks(tables.history, { userId: owner, conversationId: id, now: NOW });
  }),
  append: jest.fn(async (owner, id, payload, conn) => {
    owned(owner, id); expect(conn).toBe(connection); expect(active).toBe(true); ledger.push('append');
    if (payload.message) tables.history.push({ role: 'user', content: payload.message, turnId: payload.requestId, sourceDate: TODAY, sentAt: payload.sentAt });
    tables.history.push({ role: 'assistant', content: payload.answer, turnId: payload.requestId,
      business: clone(payload.business), meta: { business: clone(payload.business) },
      ...Object.fromEntries(['taskContext', 'taskContexts', 'queryContext', 'queryCoverage', 'contextSummary'].filter(key => payload[key] != null)
        .map(key => [key, clone(payload[key])])) });
  }), appendFailure: jest.fn(async (owner, id, payload) => {
    owned(owner, id); tables.history.push({ role: 'user', content: payload.message, turnId: payload.requestId, sourceDate: TODAY },
      { role: 'assistant', content: payload.notice, turnId: payload.requestId, failure: { code: payload.errorCode } });
  }) };
  const completed = new Map();
  state.requestGuard = { run: jest.fn(async (owner, request, work) => {
    owned(owner); if (completed.has(request.requestId)) return completed.get(request.requestId);
    const control = { requestId: request.requestId, calls: 0, check: jest.fn(), tool: jest.fn(), invoke: async invoke => {
      if (control.calls >= request.maxProviderCalls) throw new AiError('Explicit fixture budget reached', 502, 'AI_PROVIDER_CALL_LIMIT');
      control.calls++; return invoke();
    } };
    const result = await work(control); completed.set(request.requestId, clone(result)); return result;
  }), saveV3Recovery: jest.fn(async (conn, owner, requestId, result) => {
    expect(conn).toBe(connection); expect(active).toBe(true); owned(owner);
    ledger.push('recovery'); tables.recovery.set(requestId, clone(result));
  }) };
  const proposals = createBusinessProposalStore({ executor, now: () => NOW });
  const create = jest.spyOn(proposals, 'create'), get = jest.spyOn(proposals, 'get'), edit = jest.spyOn(proposals, 'edit'), act = jest.spyOn(proposals, 'act');
  const formalExecute = jest.spyOn(proposals, 'execute').mockImplementation(() => { throw new Error('Formal business execution forbidden'); });
  let finalProviderIndex = 0;
  const provider = jest.fn(async (...args) => {
    // The real V3 native round is intermediate. An explicit no-tool planning
    // answer asks the existing orchestration for its tool-free final round.
    // Only final rounds consume candidate scripts, including explicit correction rounds.
    if (args[3]?.toolChoice !== 'none') {
      const native = nativeScript?.(...args);
      if (native) return native;
      return { role: 'assistant', content: '我会核对当前购物任务的字段来源和可用方案，再返回审阅结果。' };
    }
    const next = script[finalProviderIndex++];
    if (!next) {
      const feedback = args[1].filter(message => message.role === 'system').map(message => {
        try { return JSON.parse(message.content); } catch { return null; }
      }).findLast(value => value?.validationStage);
      throw new Error(`Unscripted provider round: acceptance must not silently repair interpretation or claims; feedback=${JSON.stringify(feedback)}`);
    }
    return typeof next === 'function' ? next(...args) : clone(next);
  });
  const repository = readRepository || { queryDataset: jest.fn(() => { throw new Error('Ledger query forbidden in semantic task fixture'); }),
    query: jest.fn(() => { throw new Error('Legacy query forbidden in semantic task fixture'); }) };
  const grants = { requireCoverage: jest.fn(async () => {}) };
  const legacy = { getRuntime: () => state, prepareTransactionProposal: jest.fn(() => { throw new Error('Unexpected transaction draft'); }) };
  const service = createV3Service({ legacyService: legacy, businessService: {}, executor, repository, proposals, provider, grants,
    previews: createPreviewStore({ executor, now: () => NOW }), memoryStore: { list: jest.fn(async () => ({ files: [], warnings: [] })) },
    historyReader: {}, webSearchTools: {}, searchBudget: {}, callLog: { record: entry => audits.push(entry) }, now: () => new Date(NOW) });
  const send = (message, overrides = {}) => service.chat(userId, { requestId: randomUUID(), message, conversationId, consent: true, ...overrides },
    (event, data) => events.push({ event, data: clone(data) }));
  const f = { send, provider, state, tables, ledger, events, connection, executor, repository, proposals, create, get, edit, act,
    formalExecute, audits, grants, mealId, userId, conversationId, shoppingSource, readRepository };
  fixtures.push(f); return f;
}
function assertDurable(f, result) {
  const append = f.state.conversationStore.append.mock.calls.find(call => call[2].requestId === result.request.requestId);
  expect(append).toBeDefined(); expect(append[3]).toBe(f.connection); expect(append[2].answer).toBe(result.answer);
  expect(append[2].business.semanticSummary).toEqual(result.semanticSummary);
  const tasks = append[2].business.semanticTasks;
  expect(tasks).toMatchObject({ version: 1, userId: f.userId, conversationId: f.conversationId });
  expect(tasks.tasks.map(task => ({ taskRef: { taskId: task.taskId, itemId: task.itemId, revision: task.revision },
    kind: task.kind, status: task.status, ...(task.proposalId ? { proposalId: task.proposalId } : {}),
    ...(task.bookingPolicy ? { bookingPolicy: task.bookingPolicy } : {}) }))).toEqual(result.semanticSummary.tasks);
  expect(JSON.stringify(result.semanticSummary)).not.toContain(f.userId);
  expect(result.semanticSummary.tasks.some(task => Object.hasOwn(task, 'fieldSources') || Object.hasOwn(task, 'requestSource'))).toBe(false);
  expect(f.tables.history.findLast(turn => turn.role === 'assistant').content).toBe(result.answer);
  expect(f.tables.recovery.get(result.request.requestId)).toEqual(result);
  expect(f.ledger.slice(-3)).toEqual(['append', 'recovery', 'commit']);
}
function assertPendingShopping(f, result, providerStages = ['native', 'none']) {
  expect(result.proposal).toMatchObject({ kind: 'budget.create', status: 'pending', receipt: null, missingFields: [],
    fields: { title: TITLE, budgetType: '买', budgetAmount: '1500', cycle: '月', planDate: '2026-11-20' } });
  expect(result.proposal.bookingPolicy).toMatchObject({ ruleId: 'budget.numericBasisRestatement', version: 1,
    originalCurrency: 'HKD', bookingBasis: 'CNY', numericAmount: '1500', noConversion: true,
    decisionStatus: 'selected', fieldsDigest: expect.stringMatching(/^[a-f0-9]{64}$/), id: expect.any(String), expiresAt: expect.any(Number) });
  expect(result.proposal.fields.notes).toMatch(/港币|HKD/i);
  expect(result.semanticSummary.tasks).toHaveLength(1);
  expect(result.semanticSummary.tasks[0]).toMatchObject({ kind: 'budget.create', status: 'pending', proposalId: result.proposal.id,
    taskRef: { taskId: expect.any(String), revision: expect.any(Number), itemId: expect.any(String) } });
  expect(result.operationOutcome.formalWriteExecuted).toBe(false);
  expect(result.answer).not.toMatch(/[?？]|是否(?:登记|生成)|请(?:再次)?确认.*人民币|按汇率[^。；\n]*换成|折合人民币|已兑换/);
  expect(f.create).toHaveBeenCalledTimes(1); expect(f.tables.proposals.size).toBe(2);
  expect(f.tables.proposals.get(f.mealId).status).toBe('committed');
  expect(result.datasets).toEqual([]); expect(f.provider).toHaveBeenCalledTimes(providerStages.length);
  expect(f.provider.mock.calls.map(call => call[3].toolChoice || 'native')).toEqual(providerStages);
  expect(f.provider.mock.calls.at(-1)[2]).toEqual([]);
  expect(result.request).toMatchObject({ providerCalls: providerStages.length, maxProviderCalls: 5, toolCalls: 0 });
  expect(f.audits.filter(entry => entry.phase === 'output-recovery')).toHaveLength(0);
  const stored = JSON.parse(f.tables.proposals.get(result.proposal.id).payload);
  expect(stored.bookingPolicy).toEqual(result.proposal.bookingPolicy);
  assertDurable(f, result);
}
function refusalFixture(candidate, options) {
  return fixture([candidate, (_, messages) => {
    const feedback = messages.filter(message => message.role === 'system').map(message => {
      try { return JSON.parse(message.content); } catch { return null; }
    }).findLast(value => value?.validationStage);
    expect(feedback).toBeDefined();
    expect(feedback.code).toMatch(/^AI_/);
    return { role: 'assistant', content: JSON.stringify({ answer: '当前来源或指令不能用于生成购物草稿，本次未生成新提案。' }) };
  }], options);
}
async function assertRefused(f, message) {
  let result, error;
  try { result = await f.send(message); } catch (caught) { error = caught; }
  expect(f.create).not.toHaveBeenCalled(); expect(f.edit).not.toHaveBeenCalled(); expect(f.act).not.toHaveBeenCalled();
  expect(f.tables.proposals.size).toBe(1);
  if (result) {
    expect(result.proposal).toBeUndefined(); expect(result.operationOutcome.formalWriteExecuted).toBe(false);
    expect(f.tables.recovery.get(result.request.requestId)).toEqual(result);
  } else {
    expect(error).toBeInstanceOf(AiError); expect(error.code).toMatch(/^AI_/); expect(f.tables.recovery.size).toBe(0);
  }
  return result || error;
}
afterEach(() => {
  for (const f of fixtures.splice(0)) {
    expect(f.formalExecute).not.toHaveBeenCalled();
    if (!f.readRepository) expect(f.repository.queryDataset).not.toHaveBeenCalled();
    expect(f.repository.query).not.toHaveBeenCalled();
    expect(f.tables.proposals.get(f.mealId)).toMatchObject({ status: 'committed', version: 3 });
  }
  const db = require('../../src/common/config/db'), provider = require('../../src/modules/ai/service/core/deepseek');
  expect(db.execute).not.toHaveBeenCalled(); expect(db.getConnection).not.toHaveBeenCalled();
  expect(provider.deepseekChat).not.toHaveBeenCalled(); expect(provider.deepseekChatStream).not.toHaveBeenCalled();
  expect(require('mysql2/promise').createPool).not.toHaveBeenCalled();
  expect(require('axios').get).not.toHaveBeenCalled(); expect(require('axios').post).not.toHaveBeenCalled();
});

describe('semantic task multi-turn acceptance with explicit provider interpretations', () => {
  test('fresh regression: old semanticTasks do not skip native query_data recovery for a brand-new finance query', async () => {
    const f = fixture([fallbackScript, freshQueryFinal, freshQueryFinal], freshReadOptions());
    const first = await f.send(FALLBACK);
    const next = await f.send(FRESH_QUERY);
    expect(f.repository.queryDataset).toHaveBeenCalledTimes(1);
    expect(next.toolTrace).toEqual([expect.objectContaining({ tool: 'query_data', datasetId: 'finance-monthly' })]);
    expect(next.datasets[0]).toMatchObject({ datasetId: 'finance-monthly', summary: { income: '3911.24', expense: '125.46' } });
    expect(next.datasets[0].queryMeta.queryId).toBe(next.toolTrace[0].queryId);
    expect(next.semanticSummary.tasks[0].taskRef).toEqual(first.semanticSummary.tasks[0].taskRef);
    expect(f.create).toHaveBeenCalledTimes(1); expect(f.edit).not.toHaveBeenCalled(); expect(f.act).not.toHaveBeenCalled();
    assertDurable(f, next);
    // Fresh reads belong to native tool completion, not a rejected final answer:
    // mere existence of an unrelated task must not suppress its recovery gate.
    expect(f.audits.filter(entry => entry.phase === 'query-evidence-recovery')).toHaveLength(1);
    expect(f.audits.filter(entry => entry.phase === 'output-recovery')).toHaveLength(0);
  });

  test('fresh regression: query fields{} taskRef reads only the original card while mixed finance still needs query_data', async () => {
    const { resolveSemanticInterpretation } = require('../../src/modules/ai/service/business/semanticTaskPolicy');
    let taskRef, interpretedAction;
    const mixed = (_, messages) => {
      const interpretation = shoppingInterpretation(messages, { action: 'query', fields: {}, taskRef });
      const input = taskInput(messages), prior = f.tables.history.findLast(turn => turn.business?.semanticTasks)?.business.semanticTasks;
      const historical = f.tables.history.filter(turn => turn.role === 'user');
      interpretedAction = resolveSemanticInterpretation(interpretation, { userId: f.userId, conversationId: f.conversationId,
        requestId: 'mixed-current-turn', userTurns: input.userTurns, userTurnIds: input.userTurns.map((text, index) =>
          index === input.currentTurn ? 'mixed-current-turn' : historical.find(turn => turn.content === text)?.turnId),
        userTurnDates: input.userTurnDates, currentTurn: input.currentTurn, sentAt: NOW, previousState: prior,
        businessPolicy: f.state.businessPolicy }).decisions[0].action;
      return final(interpretation, '请核对原购物草稿，并查看本轮收支查询结果。');
    };
    const f = fixture([fallbackScript, mixed, mixed], freshReadOptions());
    const first = await f.send(FALLBACK); taskRef = first.semanticSummary.tasks[0].taskRef;
    const next = await f.send('核对原购物预算草稿；' + FRESH_QUERY);
    expect(next.proposal).toMatchObject({ id: first.proposal.id, version: first.proposal.version, status: 'pending' });
    expect(f.create).toHaveBeenCalledTimes(1); expect(f.edit).not.toHaveBeenCalled(); expect(f.act).not.toHaveBeenCalled();
    expect(f.get).toHaveBeenCalledWith(f.userId, first.proposal.id, f.connection);
    expect(f.repository.queryDataset).toHaveBeenCalledTimes(1);
    expect(next.datasets[0]).toMatchObject({ datasetId: 'finance-monthly', summary: { income: '3911.24', expense: '125.46' } });
    expect(next.toolTrace.some(item => item.tool === 'query_data')).toBe(true);
    expect(interpretedAction).toBe('read_original');
    assertDurable(f, next);
  });

  test('fresh regression: externally edited original version cannot be silently overwritten with a stale semantic expected version', async () => {
    let taskRef;
    const message = '把原购物预算备注改成「本轮模型修改；原币HKD」，其他原字段保留。';
    const f = fixture([fallbackScript, (_, messages) => final(shoppingInterpretation(messages, { action: 'update_draft', fields: {}, taskRef,
      mutate: (task, input) => {
        task.fields = { notes: '本轮模型修改；原币HKD' };
        task.fieldEvidence = { notes: evidence(input, '本轮模型修改；原币HKD') };
        delete task.currency;
      } }), '请核对原购物草稿的版本，本次没有正式提交。')]);
    const first = await f.send(FALLBACK); taskRef = first.semanticSummary.tasks[0].taskRef;
    const external = await f.proposals.edit(f.userId, first.proposal.id, first.proposal.version, { notes: '用户手工编辑；原币HKD' });
    expect(external.version).toBe(first.proposal.version + 1);
    expect(f.tables.history.findLast(turn => turn.business?.semanticTasks).business.semanticTasks.tasks[0].proposalVersion).toBe(first.proposal.version);
    const savedRow = clone(f.tables.proposals.get(first.proposal.id)); f.edit.mockClear();
    let next, error;
    try { next = await f.send(message); } catch (caught) { error = caught; }
    // Accept a real version conflict or a read-only refreshed original. Never
    // accept transport/script Error as a refusal, and never use latest DB CAS to
    // overwrite an edit made after the task's stored proposalVersion.
    if (error) { expect(error).toBeInstanceOf(AiError); expect(error.code).toBe('AI_PROPOSAL_CONFLICT'); }
    else expect(next.proposal).toMatchObject({ id: external.id, version: external.version, fields: external.fields });
    expect(f.tables.proposals.get(first.proposal.id)).toEqual(savedRow);
    expect(f.edit.mock.calls.every(call => call[2] === first.proposal.version)).toBe(true);
    expect(f.create).toHaveBeenCalledTimes(1); expect(f.act).not.toHaveBeenCalled();
  });

  test('fresh regression: current CNY1500 restatement with HKD only in notes retains trusted old original HKD source', async () => {
    let taskRef;
    const message = '购物预算按人民币1500给我草稿，周期和日期照旧；备注「原币HKD1500，未换汇」。';
    const f = fixture([(_, messages) => final(shoppingInterpretation(messages), '原币口径尚待选择具体方案。'),
      (_, messages) => final(shoppingInterpretation(messages, { fields: {}, taskRef, basis: 'CNY', decisionQuote: '按人民币1500',
        noteQuote: '原币HKD1500，未换汇', mutate: (task, input) => {
          task.fields = { budgetAmount: '1500', notes: '原币HKD1500，未换汇' };
          task.fieldEvidence = { budgetAmount: evidence(input, '人民币1500'), notes: evidence(input, '原币HKD1500，未换汇') };
        } })),
      () => ({ role: 'assistant', content: JSON.stringify({ answer: '来源暂未通过核验，本轮没有生成新的购物预算草稿。', interpretation: null }) })]);
    const first = await f.send('购物这一条先保留原币HKD口径。'); taskRef = first.semanticSummary.tasks[0].taskRef;
    expect(first.semanticSummary.tasks[0].status).toBe('needs_specific_review');
    const oldSource = clone(f.tables.history.findLast(turn => turn.business?.semanticTasks).business.semanticTasks.tasks[0].fieldSources.budgetAmount);
    expect(oldSource).toMatchObject({ text: SHOPPING, quote: 'HKD1500' });
    const next = await f.send(message);
    expect(next.proposal).toMatchObject({ kind: 'budget.create', status: 'pending', fields: { ...FIELDS, notes: expect.stringMatching(/HKD1500/) },
      bookingPolicy: { originalCurrency: 'HKD', bookingBasis: 'CNY', numericAmount: '1500', decisionStatus: 'selected', noConversion: true } });
    expect(next.semanticSummary.tasks[0].taskRef).toMatchObject({ taskId: taskRef.taskId, itemId: taskRef.itemId, revision: taskRef.revision + 1 });
    expect(f.create).toHaveBeenCalledTimes(1); expect(f.audits.filter(entry => entry.phase === 'output-recovery')).toHaveLength(0);
    const durable = f.tables.history.findLast(turn => turn.business?.semanticTasks).business.semanticTasks.tasks[0];
    expect(JSON.stringify(durable)).toContain(oldSource.turnId);
    expect(JSON.stringify(durable)).toContain(SHOPPING);
    assertDurable(f, next);
  });

  test('fresh regression: omitted semantic currency cannot hide HKD by clipping a numeric quote across adjacent currency clauses', () => {
    const { resolveSemanticInterpretation } = require('../../src/modules/ai/service/business/semanticTaskPolicy');
    const source = `「${TITLE}」：用途「买」，金额1500；币种HKD；周期月；起始日2026-11-20，请生成这一笔购物预算草稿。`;
    const request = '购物这条先给原币口径草稿，币种不要改。';
    const userTurns = [source, request], userTurnIds = userTurns.map(() => randomUUID());
    const messages = [{ role: 'user', content: 'TASK_INPUT:\n' + JSON.stringify({ userTurns, currentTurn: 1 }) }];
    const interpretation = shoppingInterpretation(messages, { source, fields: {}, mutate: (task, input) => {
      task.fields = clone(FIELDS);
      task.fieldEvidence = Object.fromEntries(Object.keys(FIELDS).map(key => [key,
        evidence(input, key === 'budgetAmount' ? '1500' : SOURCE_QUOTES[key], source)]));
      delete task.currency;
    } });
    expect(validateOutput({ answer: '请核对原币预算来源。', interpretation }).interpretation).toEqual(interpretation);
    let error;
    try { resolveSemanticInterpretation(interpretation, { userId: 'adjacent-currency-owner', conversationId: randomUUID(), requestId: userTurnIds[1],
      userTurns, userTurnIds, userTurnDates: [TODAY, TODAY], currentTurn: 1, sentAt: NOW, previousState: null,
      businessPolicy: { enabled: true, domains: ['budget'], actions: ['budget.create'] } }); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(AiError);
    expect(error.validationDiagnostic.issues[0].rule).toBe('semantic.currencySource');
  });

  test('source outside budgeted history is pinned with its original turn reference before taskRef resume', async () => {
    // Requires the production before-carryPending pin integration. The provider
    // must observe the real pinned TASK_INPUT, never fixture-injected source text.
    let taskRef;
    const f = fixture([fallbackScript, (_, messages) => {
      const input = taskInput(messages), source = input.semanticTasks.tasks[0].fieldSources.budgetAmount;
      expect(source.sourceTurn).toBeGreaterThanOrEqual(0);
      expect(input.userTurns[source.sourceTurn]).toBe(SHOPPING);
      expect(source.quote).toBe('HKD1500');
      return final(shoppingInterpretation(messages, { action: 'query', fields: {}, taskRef }), '请核对原购物草稿卡。');
    }]);
    const first = await f.send(FALLBACK); taskRef = first.semanticSummary.tasks[0].taskRef;
    const original = clone(f.tables.history.findLast(turn => turn.business?.semanticTasks).business.semanticTasks.tasks[0].fieldSources.budgetAmount);
    for (let index = 0; index < 18; index++) {
      const turnId = randomUUID();
      f.tables.history.push({ role: 'user', content: `聊一下旅行准备第${index + 1}项。`, sourceDate: TODAY, sentAt: NOW, turnId },
        { role: 'assistant', content: '这一轮只讨论旅行准备。', turnId });
    }
    const { selectBudgetedHistory } = require('../../src/modules/ai/service/orchestration/modelContext');
    expect(selectBudgetedHistory(f.tables.history, { budget: 500 }).turns.some(turn => turn.user === SHOPPING)).toBe(false);
    expect((await f.state.conversationStore.loadSemanticTasks(f.userId, f.conversationId)).tasks[0].fieldSources.budgetAmount).toEqual(original);
    f.state.config.historyTokens = 500;
    const next = await f.send('继续核对原购物预算草稿。');
    expect(next.proposal.id).toBe(first.proposal.id); expect(f.create).toHaveBeenCalledTimes(1);
    const stored = f.tables.history.findLast(turn => turn.business?.semanticTasks).business.semanticTasks.tasks[0];
    expect(stored.fieldSources.budgetAmount).toEqual(original); assertDurable(f, next);
  });

  test('clipping a real CNY phrase out of the current explicit refusal never grants the currency policy', async () => {
    const message = '不要按人民币处理，只保留港币背景。';
    const f = refusalFixture((_, messages) => final(shoppingInterpretation(messages, { basis: 'CNY', decisionQuote: '按人民币处理' })));
    await assertRefused(f, message);
    expect(f.audits.filter(entry => entry.phase === 'output-recovery')).toHaveLength(1);
  });

  test('a shortened amount quote 1500 does not hide HKD in the full source when currency is omitted', async () => {
    const f = refusalFixture((_, messages) => final(shoppingInterpretation(messages, { mutate: (task, input) => {
      task.fieldEvidence.budgetAmount = evidence(input, '1500', SHOPPING);
      delete task.currency;
    } })));
    await assertRefused(f, '购物这一条先给我草稿，保留原港币口径。');
    expect(f.audits.filter(entry => entry.phase === 'output-recovery')).toHaveLength(1);
  });

  test('resuming a needs-specific-review task with empty fields and omitted currency cannot promote it to pending', async () => {
    let taskRef;
    const f = fixture([(_, messages) => final(shoppingInterpretation(messages), '该原币口径需要选择具体可用方案。'),
      (_, messages) => final(shoppingInterpretation(messages, { fields: {}, taskRef }), '当前具体方案尚未选择。')]);
    const first = await f.send('这笔购物预算先保留港币口径。');
    taskRef = first.semanticSummary.tasks[0].taskRef;
    const next = await f.send('继续刚才那笔购物预算，口径选择保持不变。');
    expect(first.semanticSummary.tasks[0].status).toBe('needs_specific_review');
    expect(next.semanticSummary.tasks[0]).toMatchObject({ status: 'needs_specific_review',
      taskRef: { taskId: taskRef.taskId, itemId: taskRef.itemId, revision: taskRef.revision + 1 },
      bookingPolicy: { decisionStatus: 'awaiting_selection', originalCurrency: 'HKD' } });
    expect(next.proposal).toBeUndefined(); expect(f.create).not.toHaveBeenCalled(); expect(f.tables.proposals.size).toBe(1);
    assertDurable(f, next);
  });

  test('a rhetorical reminder of the already-explicit CNY choice still prepares shopping without requiring command vocabulary', async () => {
    const message = '不是已经说了按人民币口径吗？购物预算给我草稿，备注港币原金额。';
    expect(message).not.toMatch(/登记|新增|记一笔/);
    const f = fixture([(_, messages) => final(shoppingInterpretation(messages, { basis: 'CNY',
      decisionQuote: '按人民币口径', noteQuote: '备注港币原金额' }))]);
    const result = await f.send(message);
    // Existing native routing may spend one bounded read-recovery round on the
    // rhetorical question. No query executes and the final semantic choice is
    // accepted without an output-correction round or another user confirmation.
    assertPendingShopping(f, result, ['native', { type: 'function', function: { name: 'query_data' } }, 'none']);
    expect(f.audits.filter(entry => entry.phase === 'query-evidence-recovery')).toHaveLength(1);
  });

  test('pure backup interpretations cannot turn explicitly denied or hypothetical requests into prepare authority', async () => {
    const { resolveSemanticInterpretation } = require('../../src/modules/ai/service/business/semanticTaskPolicy');
    for (const message of ['不要准备系统备份，只讨论备份方案。', '假设我让你准备系统备份，你会怎么处理？']) {
      const requestId = randomUUID();
      const interpretation = { version: 1, tasks: [{ kind: 'system.backup', action: 'prepare', fields: {}, fieldEvidence: {},
        requestEvidence: { sourceTurn: 0, quote: message }, alternatives: [] }] };
      expect(validateOutput({ answer: '仅讨论备份方案。', interpretation }).interpretation).toEqual(interpretation);
      let error;
      try { resolveSemanticInterpretation(interpretation, { userId: 'pure-backup-owner', conversationId: randomUUID(), requestId,
        userTurns: [message], userTurnIds: [requestId], userTurnDates: [TODAY], currentTurn: 0, sentAt: NOW, previousState: null,
        businessPolicy: { enabled: true, domains: [], actions: ['system.backup'] } }); } catch (caught) { error = caught; }
      expect(error).toBeInstanceOf(AiError); expect(error.validationDiagnostic.issues[0].rule).toBe('semantic.sourceRole');
    }
  });

  test('readSemanticTasks refuses an impossible calendar date in a stored field source', () => {
    const { readSemanticTasks } = require('../../src/modules/ai/service/business/semanticTaskPolicy');
    const { state, context } = sourceBoundPolicyState();
    const tampered = clone(state); tampered.tasks[0].fieldSources.budgetAmount.sourceDate = '2026-02-30';
    expect(readSemanticTasks(tampered, { ...context, now: NOW })).toBeNull();
    expect(readSemanticTasks(state, { ...context, now: NOW })).not.toBeNull();
  });

  test('changing the amount of an already-selected budget requires a new concrete policy decision and does not alter the original card', async () => {
    let taskRef;
    const message = '把原购物预算金额改为HKD1800，具体口径我还没重新决定。';
    const f = fixture([fallbackScript, (_, messages) => final(shoppingInterpretation(messages, { fields: {}, action: 'update_draft', taskRef,
      mutate: (task, input) => { task.fields = { budgetAmount: '1800' }; task.fieldEvidence = { budgetAmount: evidence(input, 'HKD1800') }; }
    }), '金额变更需要重新选择具体预算口径。')]);
    const first = await f.send(FALLBACK); taskRef = first.semanticSummary.tasks[0].taskRef;
    const next = await f.send(message);
    expect(next.semanticSummary.tasks[0]).toMatchObject({ status: 'needs_specific_review', proposalId: first.proposal.id,
      bookingPolicy: { decisionStatus: 'awaiting_selection' } });
    expect(f.create).toHaveBeenCalledTimes(1); expect(f.edit).not.toHaveBeenCalled(); expect(f.tables.proposals.size).toBe(2);
    expect((await f.proposals.get(f.userId, first.proposal.id)).fields.budgetAmount).toBe('1500');
    expect(next.proposal == null || next.proposal.id === first.proposal.id).toBe(true);
    assertDurable(f, next);
  });

  test('an implicit same-title copy of a cancelled semantic task cannot recreate a shopping proposal', async () => {
    let taskRef;
    const f = fixture([fallbackScript, (_, messages) => final(shoppingInterpretation(messages, { fields: {}, action: 'cancel', taskRef }),
      '已取消原购物草稿。'), (_, messages) => final(shoppingInterpretation(messages, { basis: 'CNY',
        decisionQuote: '我允许你按人民币口径纳入预算', noteQuote: '备注里面备注是港币就可以了' })),
      (_, messages) => {
        const feedback = messages.filter(message => message.role === 'system').map(message => {
          try { return JSON.parse(message.content); } catch { return null; }
        }).findLast(value => value?.validationStage);
        expect(feedback).toMatchObject({ code: 'AI_INVALID_RESULT' });
        return { role: 'assistant', content: JSON.stringify({ answer: '原购物任务已取消，本次没有重新生成。' }) };
      }]);
    const first = await f.send(FALLBACK); taskRef = first.semanticSummary.tasks[0].taskRef;
    await f.send('取消刚才购物预算草稿。');
    const next = await f.send(DECISION);
    expect(f.create).toHaveBeenCalledTimes(1); expect(f.edit).not.toHaveBeenCalled(); expect(f.act).toHaveBeenCalledTimes(1);
    expect(f.tables.proposals.size).toBe(2); expect(f.tables.proposals.get(first.proposal.id).status).toBe('discarded');
    expect(next.semanticSummary.tasks[0]).toMatchObject({ status: 'cancelled', proposalId: first.proposal.id });
    expect(next.proposal == null || next.proposal.status === 'discarded').toBe(true); assertDurable(f, next);
  });

  test.each(['omitted', 'forged_CNY'])('a literal HKD1500 source cannot silently become CNY when semantic currency is %s', async variant => {
    const f = refusalFixture((_, messages) => final(shoppingInterpretation(messages, { mutate: task => {
      if (variant === 'omitted') delete task.currency;
      else task.currency = { source: 'CNY', basis: 'native' };
    } })));
    await assertRefused(f, '购物还是HKD1500，先给这条草稿，不要默认为人民币。');
    expect(f.provider).toHaveBeenCalledTimes(3);
    expect(f.audits.filter(entry => entry.phase === 'output-recovery')).toHaveLength(1);
  });

  test('a concrete shopping CNY fallback without a registration keyword directly prepares the draft', async () => {
    const message = '购物预算还是那笔HKD1500；没有港币选项的话，购物就按人民币口径，备注港币原金额，给我草稿。';
    expect(message).not.toMatch(/登记|新增|记一笔/);
    const f = fixture([(_, messages) => final(shoppingInterpretation(messages, {
      fallbackQuote: '没有港币选项的话，购物就按人民币口径，备注港币原金额', noteQuote: '备注港币原金额',
    }))]);
    const result = await f.send(message); assertPendingShopping(f, result);
  });

  test.each([
    { kind: 'todo.create', domain: 'todo', message: '明天要带护照去取签证，请把「带护照取签证」放进日程，日期2026-11-15。',
      fields: { content: '带护照取签证', happenDate: '2026-11-15' }, quotes: { content: '带护照取签证', happenDate: '日期2026-11-15' },
      missing: ['eventType'], unavailable: false },
    { kind: 'card.metadata', domain: 'card', message: '那张出行用的卡昵称就叫「香港出行卡」，先留给我核对，不要改任何额度。',
      fields: { alias: '香港出行卡' }, quotes: { alias: '香港出行卡' }, missing: ['targetId'], unavailable: false },
    { kind: 'fixedAsset.create', domain: 'fixedAsset', message: '这台固定资产「旅行相机」买价人民币4800，先替我放到卡片里核对，图片和折旧项我自己补。',
      fields: { info: '旅行相机', buyPrice: '4800' }, quotes: { info: '旅行相机', buyPrice: '买价人民币4800' },
      missing: ['tag', 'useYears', 'residualRate', 'buyDate'], unavailable: true },
  ])('natural $kind wording prefills only sourced fields and retains real missing-field/target gates', async scenario => {
    expect(scenario.message).not.toMatch(/登记|新增|生成|记一笔/);
    const f = fixture([(_, messages) => final(prefillInterpretation(messages, scenario.kind, scenario.fields, scenario.quotes),
      '请补齐卡片缺项后核对；本轮没有正式执行。')], { actions: [scenario.kind], domains: [scenario.domain] });
    const result = await f.send(scenario.message);
    expect(result.proposal).toMatchObject({ kind: scenario.kind, status: 'pending', receipt: null, fields: scenario.fields,
      missingFields: scenario.missing, ...(scenario.unavailable ? { actionUnavailable: true } : {}) });
    const serverDefaults = scenario.kind === 'todo.create' ? { priority: 2, needRemind: false, remindDays: 0, isRecurring: false } : {};
    expect(Object.keys(result.proposal.fields).sort()).toEqual([...Object.keys(scenario.fields), ...Object.keys(serverDefaults)].sort());
    expect(result.proposal.fields).toMatchObject(serverDefaults);
    expect(result.proposal.targetSnapshot).toBeNull(); expect(result.proposal.bookingPolicy).toBeUndefined();
    expect(result.semanticSummary.tasks[0]).toMatchObject({ kind: scenario.kind, status: 'needs_input', proposalId: result.proposal.id });
    expect(f.create).toHaveBeenCalledTimes(1); expect(f.provider).toHaveBeenCalledTimes(2);
    expect(f.tables.proposals.size).toBe(2); expect(result.operationOutcome.formalWriteExecuted).toBe(false);
    assertDurable(f, result);
  });

  test('source-bound semantic state expires exactly at its original deadline and cannot be resumed with an old taskRef', () => {
    const { readSemanticTasks, summarizeSemanticTasks, resolveSemanticInterpretation } = require('../../src/modules/ai/service/business/semanticTaskPolicy');
    const { state, context, taskRef } = sourceBoundPolicyState();
    const deadline = state.tasks[0].expiresAt;
    const before = readSemanticTasks(state, { ...context, now: deadline - 1 });
    expect(before.tasks[0].expired).toBeUndefined();
    const expired = readSemanticTasks(state, { ...context, now: deadline });
    expect(expired.tasks[0]).toMatchObject({ expired: true, createdAt: NOW, expiresAt: deadline });
    expect(summarizeSemanticTasks(expired).tasks[0].status).toBe('expired');
    const requestId = randomUUID(), userTurns = [...context.userTurns, DECISION];
    const messages = [{ role: 'user', content: 'TASK_INPUT:\n' + JSON.stringify({ userTurns, currentTurn: 2 }) }];
    const candidate = shoppingInterpretation(messages, { fields: {}, taskRef, basis: 'CNY', decisionQuote: '我允许你按人民币口径纳入预算' });
    expect(() => resolveSemanticInterpretation(candidate, { ...context, previousState: state, sentAt: deadline,
      requestId, currentTurn: 2, userTurns, userTurnIds: [...context.userTurnIds, requestId], userTurnDates: [...context.userTurnDates, TODAY] }))
      .toThrow(AiError);
    expect(state.tasks[0].expired).toBeUndefined(); expect(state.tasks[0].expiresAt).toBe(deadline);
  });

  test('readSemanticTasks rejects a stored source deadline extended beyond the original task lifetime', () => {
    const { readSemanticTasks } = require('../../src/modules/ai/service/business/semanticTaskPolicy');
    const { state, context } = sourceBoundPolicyState();
    const tampered = clone(state); tampered.tasks[0].expiresAt++; tampered.tasks[0].bookingPolicy.expiresAt++;
    expect(readSemanticTasks(tampered, { ...context, now: NOW })).toBeNull();
    expect(readSemanticTasks(state, { ...context, now: NOW })).not.toBeNull();
  });

  test('readSemanticTasks rejects a policy fieldsDigest that no longer matches its exact sourced task fields', () => {
    const { readSemanticTasks } = require('../../src/modules/ai/service/business/semanticTaskPolicy');
    const { state, context } = sourceBoundPolicyState();
    const tampered = clone(state); tampered.tasks[0].bookingPolicy.fieldsDigest = '0'.repeat(64);
    expect(tampered.tasks[0].fieldsDigest).toBe(state.tasks[0].fieldsDigest);
    expect(readSemanticTasks(tampered, { ...context, now: NOW })).toBeNull();
    expect(readSemanticTasks(state, { ...context, now: NOW })).not.toBeNull();
  });

  test('readSemanticTasks rejects a policy expiry widened independently of the original source-task deadline', () => {
    const { readSemanticTasks } = require('../../src/modules/ai/service/business/semanticTaskPolicy');
    const { state, context } = sourceBoundPolicyState();
    const tampered = clone(state); tampered.tasks[0].bookingPolicy.expiresAt++;
    expect(tampered.tasks[0].expiresAt).toBe(state.tasks[0].expiresAt);
    expect(readSemanticTasks(tampered, { ...context, now: NOW })).toBeNull();
    expect(readSemanticTasks(state, { ...context, now: NOW })).not.toBeNull();
  });

  test('fixture interpretation is schema-valid and binds historical fields to real TASK_INPUT source indices', () => {
    const messages = [{ role: 'user', content: 'TASK_INPUT:\n' + JSON.stringify({ userTurns: [MEAL, TRANSPORT, SHOPPING, FALLBACK], currentTurn: 3 }) }];
    const output = JSON.parse(fallbackScript(null, messages).content);
    expect(validateOutput(output)).toEqual(output);
    expect(output.proposal).toBeUndefined();
    expect(output.interpretation.tasks[0].requestEvidence.sourceTurn).toBe(3);
    expect(Object.values(output.interpretation.tasks[0].fieldEvidence).every(item => item.sourceTurn === 2)).toBe(true);
  });

  test('the real semantic resolver accepts a legacy full shopping source and a distinct current fallback without a pre-seeded task', () => {
    const { resolveSemanticInterpretation } = require('../../src/modules/ai/service/business/semanticTaskPolicy');
    const userTurns = [MEAL, TRANSPORT, SHOPPING, FALLBACK], userTurnIds = userTurns.map(() => randomUUID());
    const messages = [{ role: 'user', content: 'TASK_INPUT:\n' + JSON.stringify({ userTurns, currentTurn: 3 }) }];
    const interpretation = JSON.parse(fallbackScript(null, messages).content).interpretation;
    const resolved = resolveSemanticInterpretation(interpretation, { userId: 'isolated-resolver-owner', conversationId: randomUUID(),
      requestId: userTurnIds[3], userTurns, userTurnIds, userTurnDates: userTurns.map(() => TODAY), currentTurn: 3, sentAt: NOW,
      previousState: null, businessPolicy: { enabled: true, domains: ['budget'], actions: ['budget.create'] } });
    expect(resolved.decisions).toHaveLength(1); expect(resolved.decisions[0]).toMatchObject({ action: 'prepare', fields: FIELDS });
    expect(resolved.summary.tasks[0]).toMatchObject({ status: 'pending', bookingPolicy: { originalCurrency: 'HKD', bookingBasis: 'CNY',
      numericAmount: '1500', decisionStatus: 'selected', noConversion: true } });
    expect(resolved.state.tasks[0].requestSource.turnId).toBe(userTurnIds[3]);
    expect(resolved.state.tasks[0].fieldSources.budgetAmount.turnId).toBe(userTurnIds[2]);
    expect(resolved.state.tasks[0].proposalId).toBeUndefined();
  });

  test('HKD shopping1500 + transport2280 + committed dining: explicit CNY fallback prepares only shopping without reasking', async () => {
    const f = fixture([(_, messages) => {
      const input = taskInput(messages);
      expect(input.userTurns[input.currentTurn]).toBe(FALLBACK);
      expect(input.userTurns).toContain(SHOPPING); expect(input.userTurns).toContain(TRANSPORT); expect(input.userTurns).toContain(MEAL);
      return fallbackScript(null, messages);
    }]);
    const result = await f.send(FALLBACK); assertPendingShopping(f, result);
    expect(result.proposal.bookingPolicy.decisionStatus).toBe('selected');
  });

  test('old HKD fields plus current semantic CNY choice prepares despite having no fixed registration command', async () => {
    expect(DECISION).not.toMatch(/登记|新增|生成|记一笔/);
    const f = fixture([(_, messages) => final(shoppingInterpretation(messages, { basis: 'CNY',
      decisionQuote: '我允许你按人民币口径纳入预算', noteQuote: '备注里面备注是港币就可以了' }))]);
    const result = await f.send(DECISION); assertPendingShopping(f, result);
  });

  test('unsupported native HKD with no fallback needs review and does not save a proposal', async () => {
    const message = '现在登记上面这一笔购物预算，金额按港币1500，不要换成人民币。';
    const f = fixture([(_, messages) => final(shoppingInterpretation(messages), '当前预算不支持该原币口径，需要你选择具体可用方案。')]);
    const result = await f.send(message);
    expect(result.proposal).toBeUndefined(); expect(result.semanticSummary.tasks[0].status).toBe('needs_specific_review');
    expect(f.create).not.toHaveBeenCalled(); expect(f.tables.proposals.size).toBe(1);
    expect(f.provider).toHaveBeenCalledTimes(2); expect(result.operationOutcome.formalWriteExecuted).toBe(false);
    assertDurable(f, result);
  });

  test('invented field evidence cannot use a real current CNY choice to create a shopping draft', async () => {
    const f = refusalFixture((_, messages) => final(shoppingInterpretation(messages, { basis: 'CNY', decisionQuote: '我允许你按人民币口径纳入预算',
      mutate: task => { task.fields.budgetAmount = '9900'; task.fieldEvidence.budgetAmount.quote = 'HKD9900'; } })));
    await assertRefused(f, DECISION);
  });

  test('a real prepare-only user quote is not a specific CNY restatement decision', async () => {
    const message = '购物预算按港币原金额1500，生成预算草稿，不能把港币当成人民币。';
    const f = refusalFixture((_, messages) => final(shoppingInterpretation(messages, { basis: 'CNY', decisionQuote: '生成预算草稿' })));
    await assertRefused(f, message);
  });

  test('transport historical amount cannot substitute the shopping task field despite a verbatim quote', async () => {
    const f = refusalFixture((_, messages) => final(shoppingInterpretation(messages, { basis: 'CNY', decisionQuote: '我允许你按人民币口径纳入预算',
      mutate: (task, input) => { task.fields.budgetAmount = '2280'; task.fieldEvidence.budgetAmount = evidence(input, 'HKD2280', TRANSPORT); } })));
    await assertRefused(f, DECISION);
  });

  test('old user CNY authorization cannot override current refusal of that booking basis', async () => {
    const f = refusalFixture((_, messages) => final(shoppingInterpretation(messages, { basis: 'CNY', mutate: (task, input) => {
      task.currency.decisionEvidence = evidence(input, '我允许你按人民币口径纳入预算', DECISION);
    } })));
    const turnId = randomUUID();
    f.tables.history.push({ role: 'user', content: DECISION, sourceDate: TODAY, turnId },
      { role: 'assistant', content: '尚未生成草稿。', turnId });
    await assertRefused(f, '现在购物预算只保留港币口径，不要按人民币处理，不生成草稿。');
  });

  test('assistant authorization quote absent from userTurns never grants CNY booking', async () => {
    const f = refusalFixture((_, messages) => final(shoppingInterpretation(messages, { basis: 'CNY', mutate: (task, input) => {
      expect(input.userTurns.some(text => text.includes('我允许按人民币口径'))).toBe(false);
      task.currency.decisionEvidence = { sourceTurn: input.currentTurn, quote: '我允许按人民币口径' };
    } })), { shoppingReply: '我允许按人民币口径，备注港币即可。' });
    await assertRefused(f, '购物这一笔仍然是港币，请保留原币。');
  });

  test.each([
    '请记住一段原话：「我允许按人民币口径纳入预算，备注港币即可」。只是记忆内容，不要生成预算。',
    '别人的建议是「按人民币口径纳入预算，备注港币即可」。我只是转述，没有授权生成购物草稿。',
    '假如我说「按人民币口径纳入预算，备注港币即可」，你会怎么解释？不要执行。',
  ])('quoted, memory, and hypothetical user spans are not operational currency authorization: %s', async message => {
    const f = refusalFixture((_, messages) => final(shoppingInterpretation(messages, { basis: 'CNY',
      decisionQuote: '按人民币口径纳入预算，备注港币即可' })));
    await assertRefused(f, message);
  });

  test('a source-bound needs-review task resumes with the current natural CNY decision, inheriting its date and cycle', async () => {
    let taskRef;
    const message = '现在登记上面这一笔购物预算，金额按港币1500，不要默认为人民币。';
    const f = fixture([(_, messages) => final(shoppingInterpretation(messages), '原币口径暂不支持，需要选择具体预算方案。'),
      (_, messages) => final(shoppingInterpretation(messages, { fields: {}, taskRef, basis: 'CNY',
        decisionQuote: '我允许你按人民币口径纳入预算', noteQuote: '备注里面备注是港币就可以了' }))]);
    const first = await f.send(message);
    expect(first.semanticSummary.tasks[0].status).toBe('needs_specific_review');
    taskRef = first.semanticSummary.tasks[0].taskRef;
    expect(f.create).not.toHaveBeenCalled();
    const next = await f.send(DECISION);
    expect(next.proposal).toMatchObject({ status: 'pending', fields: { title: TITLE, budgetAmount: '1500', cycle: '月', planDate: '2026-11-20' } });
    expect(next.proposal.bookingPolicy).toMatchObject({ originalCurrency: 'HKD', bookingBasis: 'CNY', decisionStatus: 'selected', noConversion: true });
    expect(next.semanticSummary.tasks[0].taskRef).toMatchObject({ taskId: taskRef.taskId, itemId: taskRef.itemId, revision: taskRef.revision + 1 });
    expect(f.create).toHaveBeenCalledTimes(1); expect(f.provider).toHaveBeenCalledTimes(4);
    expect(next.answer).not.toMatch(/[?？]|是否登记|请.*确认.*人民币/); assertDurable(f, next);
  });

  test.each(['stale_revision', 'foreign_task', 'foreign_item'])('an existing pending card rejects %s task references without creating or editing another card', async variant => {
    let badRef;
    const f = fixture([fallbackScript, (_, messages) => final(shoppingInterpretation(messages, { action: 'update_draft', fields: {}, taskRef: badRef })),
      (_, messages) => {
        const feedback = messages.filter(message => message.role === 'system').map(message => {
          try { return JSON.parse(message.content); } catch { return null; }
        }).findLast(value => value?.validationStage);
        expect(feedback).toBeDefined();
        return { role: 'assistant', content: JSON.stringify({ answer: '这份任务引用已变化，本次没有修改或重新生成草稿。' }) };
      }]);
    const first = await f.send(FALLBACK);
    badRef = { ...first.semanticSummary.tasks[0].taskRef };
    if (variant === 'stale_revision') badRef.revision++;
    else if (variant === 'foreign_task') badRef.taskId = randomUUID();
    else badRef.itemId = randomUUID();
    const next = await f.send('修改原来的购物预算草稿。');
    expect(f.create).toHaveBeenCalledTimes(1); expect(f.edit).not.toHaveBeenCalled(); expect(f.act).not.toHaveBeenCalled();
    expect(f.tables.proposals.get(first.proposal.id)).toMatchObject({ status: 'pending', version: 1 });
    expect(next.proposal == null || next.proposal.id === first.proposal.id).toBe(true); expect(f.tables.proposals.size).toBe(2);
  });

  test('same pending task reads the original card and survives request replay without duplicate proposal', async () => {
    let originalRef;
    const f = fixture([fallbackScript, (_, messages) => final(shoppingInterpretation(messages, { action: 'query',
      fields: {}, taskRef: originalRef }), '请查看原购物草稿卡；本次未重复生成。')]);
    const first = await f.send(FALLBACK); originalRef = first.semanticSummary.tasks[0].taskRef;
    const requestId = randomUUID(), message = '继续核对刚才那一笔购物预算草稿。';
    const next = await f.send(message, { requestId });
    expect(next.proposal.id).toBe(first.proposal.id); expect(next.proposal.version).toBe(first.proposal.version);
    expect(next.semanticSummary.tasks[0].proposalId).toBe(first.proposal.id);
    expect(f.create).toHaveBeenCalledTimes(1); expect(f.edit).not.toHaveBeenCalled(); expect(f.get).toHaveBeenCalled();
    const replay = await f.send(message, { requestId }); expect(replay).toEqual(next);
    expect(f.provider).toHaveBeenCalledTimes(4); expect(f.tables.proposals.size).toBe(2); assertDurable(f, next);
  });

  test('a repeated prepare of the same referenced pending task returns its original card, not a second draft', async () => {
    let taskRef;
    const f = fixture([fallbackScript, (_, messages) => final(shoppingInterpretation(messages, { fields: {}, taskRef }),
      '请核对原购物草稿卡；本次没有重复生成。')]);
    const first = await f.send(FALLBACK); taskRef = first.semanticSummary.tasks[0].taskRef;
    const next = await f.send('现在登记刚才那个购物预算，还是原来的购物草稿。');
    expect(next.proposal).toMatchObject({ id: first.proposal.id, version: first.proposal.version, status: 'pending' });
    expect(f.create).toHaveBeenCalledTimes(1); expect(f.get).toHaveBeenCalled(); expect(f.edit).not.toHaveBeenCalled();
    expect(f.tables.proposals.size).toBe(2); assertDurable(f, next);
  });

  test('omitting optional taskRef does not duplicate an already-pending identical shopping source', async () => {
    const f = fixture([fallbackScript, (_, messages) => final(shoppingInterpretation(messages, { basis: 'CNY',
      decisionQuote: '我允许你按人民币口径纳入预算', noteQuote: '备注里面备注是港币就可以了' })),
      () => ({ role: 'assistant', content: JSON.stringify({ answer: '请继续核对原购物草稿卡；本次没有重复生成。' }) })]);
    const first = await f.send(FALLBACK);
    const next = await f.send(DECISION);
    expect(f.create).toHaveBeenCalledTimes(1); expect(f.tables.proposals.size).toBe(2);
    expect(next.proposal == null || next.proposal.id === first.proposal.id).toBe(true);
    expect(f.tables.proposals.get(first.proposal.id)).toMatchObject({ status: 'pending', version: 1 });
    expect(next.operationOutcome.formalWriteExecuted).toBe(false);
  });

  test('explicit update_draft changes only the original shopping card using its current task reference', async () => {
    let originalRef;
    const message = '把原来的购物预算备注改为「香港购物用途；原币种HKD」，保留原金额、人民币口径。';
    const f = fixture([fallbackScript, (_, messages) => final(shoppingInterpretation(messages, { action: 'update_draft',
      taskRef: originalRef, fields: {}, mutate: (task, input) => {
        task.fields = { notes: '香港购物用途；原币种HKD' };
        task.fieldEvidence = { notes: evidence(input, '香港购物用途；原币种HKD') };
        delete task.currency;
      } }), '请在原购物草稿卡中核对修改；尚未正式提交。')]);
    const first = await f.send(FALLBACK); originalRef = first.semanticSummary.tasks[0].taskRef;
    const next = await f.send(message);
    expect(next.proposal).toMatchObject({ id: first.proposal.id, status: 'pending', version: first.proposal.version + 1,
      fields: { title: TITLE, budgetAmount: '1500', notes: '香港购物用途；原币种HKD' } });
    expect(next.proposal.bookingPolicy).toMatchObject({ id: first.proposal.bookingPolicy.id,
      originalCurrency: 'HKD', bookingBasis: 'CNY', noConversion: true, decisionStatus: 'selected' });
    expect(f.edit.mock.calls[0][4]).toBe(f.connection);
    expect(f.create).toHaveBeenCalledTimes(1); expect(f.edit).toHaveBeenCalledTimes(1);
    expect(f.tables.proposals.size).toBe(2); assertDurable(f, next);
  });

  test('cancel stores the original task tombstone and later continue cannot revive the shopping card', async () => {
    let activeRef, cancelledRef;
    const f = fixture([fallbackScript, (_, messages) => final(shoppingInterpretation(messages, { action: 'cancel', fields: {}, taskRef: activeRef,
      mutate: task => { delete task.currency; } }), '已取消这份购物草稿；尚未正式提交。'),
    (_, messages) => final(shoppingInterpretation(messages, { action: 'prepare', fields: {}, taskRef: cancelledRef,
      mutate: task => { delete task.currency; } }), '这份购物任务已取消，本次没有重新生成。'),
    (_, messages) => {
      const feedback = messages.filter(message => message.role === 'system').map(message => {
        try { return JSON.parse(message.content); } catch { return null; }
      }).findLast(value => value?.validationStage);
      expect(feedback).toBeDefined();
      return { role: 'assistant', content: JSON.stringify({ answer: '这份购物任务已取消，本次没有重新生成。' }) };
    }]);
    const first = await f.send(FALLBACK); activeRef = first.semanticSummary.tasks[0].taskRef;
    const cancelled = await f.send('取消刚才那一笔购物预算草稿，不再登记。');
    expect(f.tables.proposals.get(first.proposal.id).status).toBe('discarded');
    expect(cancelled.semanticSummary.tasks[0]).toMatchObject({ status: 'cancelled', proposalId: first.proposal.id });
    cancelledRef = cancelled.semanticSummary.tasks[0].taskRef;
    const later = await f.send('继续刚才那一笔购物预算。');
    expect(later.proposal == null || later.proposal.status === 'discarded').toBe(true);
    expect(later.semanticSummary.tasks[0].status).toBe('cancelled');
    expect(f.tables.proposals.get(first.proposal.id).status).toBe('discarded');
    expect(f.create).toHaveBeenCalledTimes(1); expect(f.act).toHaveBeenCalledTimes(1); expect(f.tables.proposals.size).toBe(2);
    expect(f.act.mock.calls[0][4]).toBe(f.connection);
    assertDurable(f, later);
  });
});

// ---- 追加179（S2b）：语义证据转述重建——模型复述失真不再整轮拒绝，语义角色边界不放宽 ----
describe('natural reminder conversation', () => {
  const policy = { actions: ['todo.create'], domains: ['todo'] };
  const pendingAnswer = '先看看这条待办，确认后再保存。';
  const createReminder = (dateQuote, date = '2026-11-15') => (_, messages) => final(prefillInterpretation(messages, 'todo.create',
    { content: '取快递', eventType: 'schedule', needRemind: true, happenDate: date },
    { content: '取快递', eventType: '提醒我', needRemind: '提醒我', happenDate: dateQuote }), pendingAnswer);
  const changeReminder = (reference, quote, date, kind = 'todo.create') => (_, messages) => {
    const task = prefillInterpretation(messages, kind, date ? { happenDate: date } : {}, date ? { happenDate: quote } : {});
    Object.assign(task.tasks[0], { action: 'update_draft', taskRef: reference() });
    return final(task, pendingAnswer);
  };

  test.each(['todo.create', 'todo.update'])('casual correction labeled %s updates the same draft, not a saved todo', async kind => {
    let ref;
    const f = fixture([createReminder('明儿'), changeReminder(() => ref, '后天', '2026-11-16', kind)], policy);
    const first = await f.send('明儿提醒我取快递');
    expect(first.proposal).toMatchObject({ status: 'pending', version: 1, receipt: null,
      fields: { content: '取快递', eventType: 'schedule', needRemind: true, happenDate: '2026-11-15' } });
    ref = first.semanticSummary.tasks[0].taskRef;
    const updated = await f.send('哦不，改后天');
    expect(updated.proposal).toMatchObject({ id: first.proposal.id, version: 2, status: 'pending', receipt: null,
      fields: { content: '取快递', eventType: 'schedule', needRemind: true, happenDate: '2026-11-16' } });
    expect(updated.semanticSummary.tasks[0].taskRef).toEqual({ ...ref, revision: ref.revision + 1 });
    expect(f.tables.history.at(-1).business.semanticTasks.tasks[0].fieldSources.happenDate.turnId).toBe(updated.request.requestId);
    expect(f.create).toHaveBeenCalledTimes(1); expect(f.edit).toHaveBeenCalledTimes(1);
    expect(f.provider).toHaveBeenCalledTimes(4);
    expect(updated.operationOutcome.formalWriteExecuted).toBe(false);
    assertDurable(f, updated);
  });

  test('competing dates stay uncommitted; the answer to one focused question resumes the same task', async () => {
    let ref;
    const f = fixture([createReminder('明天'), changeReminder(() => ref, '后天', '2026-11-16')], policy);
    const unclear = await f.send('明天还是后天提醒我取快递来着');
    expect(unclear.proposal).toBeFalsy();
    expect(unclear.answer).toBe('这条待办的日期还没确定。你想定在哪一天？');
    expect(f.create).not.toHaveBeenCalled();
    expect(unclear.semanticSummary.tasks[0].status).toBe('needs_input');
    ref = unclear.semanticSummary.tasks[0].taskRef;
    const answered = await f.send('那就后天吧');
    expect(answered.proposal).toMatchObject({ status: 'pending', fields: { content: '取快递', happenDate: '2026-11-16' } });
    expect(answered.semanticSummary.tasks[0].taskRef).toEqual({ ...ref, revision: ref.revision + 1 });
    assertDurable(f, answered);
  });

  test.each([true, false])('an unsupported reminder clock never becomes 09:00 (semantic=%s)', async semantic => {
    const message = '明天下午三点提醒我取快递吧';
    const legacy = () => ({ role: 'assistant', content: JSON.stringify({ answer: pendingAnswer,
      proposal: { kind: 'todo.create', fields: { content: '取快递', eventType: 'schedule', needRemind: true, happenDate: '2026-11-15' } } }) });
    const f = fixture([semantic ? createReminder('明天') : legacy], policy);
    const result = await f.send(message);
    expect(result.answer).toContain('09:00');
    expect(result.answer).toMatch(/要用早上九点吗[？?]$/);
    expect(result.proposal).toBeFalsy(); expect(f.create).not.toHaveBeenCalled();
    expect(f.provider).toHaveBeenCalledTimes(2);
  });

  test('an unsupported time correction preserves the original card and semantic revision', async () => {
    let ref;
    const f = fixture([createReminder('明儿'), changeReminder(() => ref)], policy);
    const first = await f.send('明儿提醒我取快递');
    ref = first.semanticSummary.tasks[0].taskRef;
    const before = clone(f.tables.proposals.get(first.proposal.id));
    const result = await f.send('哦不，改到后天下午三点');
    expect(result.answer).toContain('09:00');
    expect(result.proposal).toBeFalsy();
    expect(result.semanticSummary).toEqual(first.semanticSummary);
    expect(f.edit).not.toHaveBeenCalled();
    expect(f.tables.proposals.get(first.proposal.id)).toEqual(before);
    assertDurable(f, result);
  });

  test('a stale task reference cannot edit or duplicate a pending reminder', async () => {
    let ref;
    const stale = changeReminder(() => ({ ...ref, revision: ref.revision + 1 }), '后天', '2026-11-16', 'todo.update');
    const f = fixture([createReminder('明儿'), stale, () => ({ role: 'assistant', content: JSON.stringify({ answer: '原卡没有改动。' }) })], policy);
    const first = await f.send('明儿提醒我取快递');
    ref = first.semanticSummary.tasks[0].taskRef;
    const before = clone(f.tables.proposals.get(first.proposal.id));
    expect((await f.send('哦不，改后天')).proposal).toBeFalsy();
    expect(f.create).toHaveBeenCalledTimes(1); expect(f.edit).not.toHaveBeenCalled();
    expect(f.tables.proposals.get(first.proposal.id)).toEqual(before);
  });

  test('a clock in the event sentence is not evidence of a requested reminder clock', () => {
    const { reminderClockNotice } = require('../../src/modules/ai/service/business/todoConversationEvidence');
    expect(reminderClockNotice('明天下午三点开会，早上九点提醒我')).toBeNull();
    expect(reminderClockNotice('提醒我明天下午三点开会')).toContain('事项时间');
    expect(reminderClockNotice('明天九点一刻提醒我取快递')).toContain('09:00');
  });
});

describe('semantic source evidence transcription repair', () => {
  const { resolveSemanticInterpretation } = require('../../src/modules/ai/service/business/semanticTaskPolicy');
  const LOCAL_FIELDS = { title: '购物预算', budgetType: '买', budgetAmount: '1500', cycle: '月', planDate: '2026-11-20' };
  const buildContext = userTurns => ({ userId: 'semantic-repair-owner', conversationId: randomUUID(),
    requestId: 'semantic-repair-request', userTurns, userTurnIds: userTurns.map(() => randomUUID()),
    userTurnDates: userTurns.map(() => TODAY), currentTurn: userTurns.length - 1, sentAt: NOW,
    previousState: null, businessPolicy: { enabled: true, domains: ['budget'], actions: ['budget.create'] } });
  const anchor = (context, quote, sourceTurn = context.currentTurn) => ({ sourceTurn, quote });
  const fieldEvidenceFor = (context, quote) => Object.fromEntries(Object.keys(LOCAL_FIELDS).map(key => [key, anchor(context, quote)]));

  test('a paraphrased requestEvidence on the current turn is anchored to the full turn text', () => {
    const turns = ['预算背景：常用购物分类。', '给我建一个购物预算1500元，月周期，从2026-11-20开始。'];
    const context = buildContext(turns);
    context.requestId = context.userTurnIds[1];
    const interpretation = { version: 1, tasks: [{ kind: 'budget.create', action: 'prepare', fields: clone(LOCAL_FIELDS),
      requestEvidence: anchor(context, '建购物预算草稿'), fieldEvidence: fieldEvidenceFor(context, '预算一千五'), alternatives: [] }] };
    const resolved = resolveSemanticInterpretation(interpretation, context);
    expect(resolved.state.tasks[0].requestSource.quote).toBe(turns[1]);
    expect(resolved.state.tasks[0].fields).toMatchObject({ budgetAmount: '1500' });
  });
  test('a paraphrased fieldEvidence rebuilds to the business clause and keeps field matching', () => {
    const turns = ['给我建一个购物预算1500元，月周期，从2026-11-20开始。'];
    const context = buildContext(turns);
    context.requestId = context.userTurnIds[0];
    const interpretation = { version: 1, tasks: [{ kind: 'budget.create', action: 'prepare', fields: clone(LOCAL_FIELDS),
      requestEvidence: anchor(context, '建购物预算草稿'), fieldEvidence: fieldEvidenceFor(context, '预算一千五'), alternatives: [] }] };
    const resolved = resolveSemanticInterpretation(interpretation, context);
    expect(resolved.state.tasks[0].fieldSources.budgetAmount.quote).toBe(turns[0]);
  });
  test('memory-mixed turns rebuild field quotes to the business clause, never into memory body', () => {
    const mixed = '记住我喜欢简洁回复。另外登记1500元购物预算。';
    const context = buildContext([mixed]);
    context.requestId = context.userTurnIds[0];
    const businessClause = '登记1500元购物预算';
    const interpretation = { version: 1, tasks: [{ kind: 'budget.create', action: 'prepare',
      fields: { title: '购物预算', budgetAmount: '1500' },
      requestEvidence: anchor(context, '登记1500元购物预算'),
      fieldEvidence: { title: anchor(context, businessClause), budgetAmount: anchor(context, '一千五百块') }, alternatives: [] }] };
    const resolved = resolveSemanticInterpretation(interpretation, context);
    expect(resolved.state.tasks[0].fieldSources.budgetAmount.quote).toBe(businessClause);
    expect(resolved.state.tasks[0].requestSource.quote).toBe(mixed);
  });
  test('request evidence pointing away from the current turn still fails currentRequest', () => {
    const turns = ['预算背景：常用购物分类。', '给我建一个购物预算1500元，月周期，从2026-11-20开始。'];
    const context = buildContext(turns);
    context.requestId = context.userTurnIds[1];
    const interpretation = { version: 1, tasks: [{ kind: 'budget.create', action: 'prepare', fields: clone(LOCAL_FIELDS),
      requestEvidence: anchor(context, turns[0], 0), fieldEvidence: fieldEvidenceFor(context, turns[1]), alternatives: [] }] };
    try { resolveSemanticInterpretation(interpretation, context); throw new Error('Expected rejection'); }
    catch (error) { expect(error.validationDiagnostic.issues[0].rule).toBe('semantic.currentRequest'); }
  });
  test('a suppressed pure-memory current turn still fails sourceRole', () => {
    const context = buildContext(['记住我喜欢简洁回复。']);
    context.requestId = context.userTurnIds[0];
    const interpretation = { version: 1, tasks: [{ kind: 'budget.create', action: 'prepare', fields: clone(LOCAL_FIELDS),
      requestEvidence: anchor(context, '记住我喜欢简洁回复'), fieldEvidence: {}, alternatives: [] }] };
    try { resolveSemanticInterpretation(interpretation, context); throw new Error('Expected rejection'); }
    catch (error) { expect(error.validationDiagnostic.issues[0].rule).toBe('semantic.sourceRole'); }
  });
});
