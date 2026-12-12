// Native budget regression only: real V3 orchestration and proposal store, strict
// transactional memory SQL, explicit provider scripts; no claim correction.
jest.mock('../../src/common/config/db', () => ({
  execute: jest.fn(() => { throw new Error('Live DB forbidden in native budget regression'); }),
  getConnection: jest.fn(() => { throw new Error('Live DB forbidden in native budget regression'); }),
}));
jest.mock('mysql2/promise', () => ({ createPool: jest.fn(() => { throw new Error('Live MySQL forbidden'); }) }));
jest.mock('../../src/modules/ai/service/core/deepseek', () => ({
  deepseekChat: jest.fn(() => { throw new Error('Paid provider forbidden'); }),
  deepseekChatStream: jest.fn(() => { throw new Error('Paid stream provider forbidden'); }),
}));
jest.mock('axios', () => ({
  get: jest.fn(() => { throw new Error('External HTTP forbidden'); }),
  post: jest.fn(() => { throw new Error('External HTTP forbidden'); }),
}));

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const TEMP_ROOT = path.resolve(__dirname, '../../../temp/api-tools-oneoff/ai-budget-native-prepare-20261114/runtime');
if (process.platform === 'win32' && !/^d:/i.test(TEMP_ROOT)) throw new Error('Native budget test temporary data must stay on D drive');
fs.mkdirSync(TEMP_ROOT, { recursive: true });
process.env.TEMP = TEMP_ROOT;
process.env.TMP = TEMP_ROOT;
process.env.TMPDIR = TEMP_ROOT;

const { createV3Service } = require('../../src/modules/ai/service/orchestration/v3Service');
const { createPreviewStore } = require('../../src/modules/ai/service/query/analysisPreviews');
const { createBusinessProposalStore } = require('../../src/modules/ai/service/business/businessProposals');
const { AiError } = require('../../src/modules/ai/service/core/errors');
const NOW = Date.parse('2026-11-14T04:00:00Z');
const TODAY = '2026-11-14';
const TITLE = '2026-11 测试出游-购物预算';
const SHOPPING = `「${TITLE}」：用途「买」，HKD1500，周期月，起始日2026-11-20，请生成这一笔购物预算草稿。`;
const TRANSPORT = '另有「2026-11 测试出游-交通住宿门票预算」：用途「行」，HKD2280，周期月，起始日2026-11-20，仍未登记。';
const MEAL = '「2026-11 测试出游-餐饮预算」：用途「吃」，1120元人民币，周期月，起始日2026-11-20，已正式登记。';
const FALLBACK = '现在重新来，把刚才那一笔购物预算算进去，登记1500元港币。如果没有港币选择，那就以人民币入账，备注显示港币即可。生成预算草稿给我。';
const NATIVE_REQUEST = '购物这一条先给我草稿，保留原港币口径，不要改成人民币。';
const FIELDS = { title: TITLE, budgetType: '买', budgetAmount: '1500', cycle: '月', planDate: '2026-11-20' };
const clone = value => value == null ? value : structuredClone(value);
const fixtures = [];

function taskInput(messages) {
  const message = messages.find(item => item.content?.startsWith('TASK_INPUT:\n'));
  if (!message) throw new Error('Native script requires production TASK_INPUT');
  return JSON.parse(message.content.slice('TASK_INPUT:\n'.length));
}
function nativeArgs(messages, bookingChoice = 'CNY_if_unsupported') {
  const input = taskInput(messages);
  expect(input.userTurns.at(-1)).toBe(bookingChoice === 'native' ? NATIVE_REQUEST : FALLBACK);
  expect(input.budgetSources).toBeDefined();
  const sources = input.budgetSources.sources;
  expect(Array.isArray(sources)).toBe(true);
  const source = sources.find(item => item.canonicalFields?.title === TITLE);
  expect(source).toMatchObject({ sourceRef: expect.stringMatching(/^bsrc_[a-f0-9]{16}$/), canonicalFields: {
    title: TITLE, budgetType: '买', amount: '1500', cycle: '月', date: '2026-11-20', originalCurrency: 'HKD',
  } });
  expect(source.date ?? source.sourceDate).toBe(TODAY);
  expect(source.turnId).toBeUndefined();
  // Real server directory references only: never generate a UUID, invent a quote,
  // supply semantic fieldEvidence, or inject a source turn into TASK_INPUT.
  expect(sources.find(item => item.canonicalFields?.budgetType === '行')?.sourceRef).not.toBe(source.sourceRef);
  expect(source.text).toContain('HKD1500');
  const args = { ...FIELDS, sourceRef: source.sourceRef, originalCurrency: 'HKD', bookingChoice };
  expect(args.planDate.slice(0, 7)).toBe(args.title.slice(0, 7));
  return args;
}
function toolResponse(args, { tool = 'prepare_budget', duplicate = false, following = [] } = {}) {
  const selected = Array.from({ length: duplicate ? 2 : 1 }, () => ({ tool, args }));
  const calls = [...selected, ...following].map(item => ({ id: `call_${randomUUID()}`, type: 'function',
    function: { name: item.tool, arguments: JSON.stringify(item.args) } }));
  return { role: 'assistant', content: null, tool_calls: calls };
}
function transportArgs(messages) {
  const source = taskInput(messages).budgetSources.sources.find(item => item.canonicalFields?.budgetType === '行');
  expect(source).toMatchObject({ sourceRef: expect.stringMatching(/^bsrc_[a-f0-9]{16}$/), canonicalFields: {
    title: '2026-11 测试出游-交通住宿门票预算', budgetType: '行', amount: '2280', cycle: '月', date: '2026-11-20', originalCurrency: 'HKD',
  } });
  expect(TRANSPORT).toContain(source.text);
  const fields = source.canonicalFields;
  return { title: fields.title, budgetType: fields.budgetType, budgetAmount: fields.amount, cycle: fields.cycle,
    planDate: fields.date, sourceRef: source.sourceRef, originalCurrency: fields.originalCurrency, bookingChoice: 'CNY_if_unsupported' };
}
const prepare = (_, messages) => toolResponse(nativeArgs(messages));

// Adapted locally from aiSemanticTaskMultiTurn; never import its test cases or
// globally enable helpers which repair claims or rewrite provider output.
function fixture(script = [prepare], { actions = ['budget.create'], domains = ['budget'], maxProviderCalls = 3 } = {}) {
  const userId = `native-budget-owner-${randomUUID()}`, conversationId = randomUUID();
  const audits = [], events = [], ledger = [], controls = [];
  const mealId = randomUUID();
  const historyTurn = (content, answer, business = null) => {
    const turnId = randomUUID();
    return [{ role: 'user', content, turnId, sourceDate: TODAY, sentAt: NOW - 1000 },
      { role: 'assistant', content: answer, turnId, ...(business ? { business: clone(business), meta: { business: clone(business) } } : {}) }];
  };
  const mealProposal = { id: mealId, kind: 'budget.create', status: 'committed', version: 3,
    fields: { title: '2026-11 测试出游-餐饮预算', budgetType: '吃', budgetAmount: '1120.00', cycle: '月', planDate: '2026-11-20' },
    conversationId, receipt: { kind: 'budget.create', recordId: randomUUID(), committedAt: NOW } };
  const tables = { previews: new Map(), proposals: new Map(), recovery: new Map(), history: [
    ...historyTurn(MEAL, '餐饮预算已正式登记。', { proposal: mealProposal }),
    ...historyTurn(TRANSPORT, '交通住宿门票这一项尚未登记。'),
    ...historyTurn(SHOPPING, '当前预算不支持港币，尚未生成购物草稿。'),
  ] };
  tables.proposals.set(mealId, { id: mealId, user_id: userId, kind: mealProposal.kind,
    payload: JSON.stringify({ fields: mealProposal.fields, missingFields: [], schemaVersion: 2, policyVersion: 1 }),
    status: 'committed', version: 3, source: 'user-readonly', conversation_id: conversationId, preview_id: null,
    expires_at: NOW + 900000, target_snapshot: null, receipt: JSON.stringify(mealProposal.receipt) });
  let checkpoint = null, active = false;
  const owned = (owner, id = conversationId) => {
    if (owner !== userId || id !== conversationId) throw new AiError('对话归属不匹配', 404, 'AI_CONVERSATION_EXPIRED');
  };
  const execute = jest.fn(async (sql, params = []) => {
    if (sql.startsWith("UPDATE ai_analysis_preview SET payload = 'expired'")) return [{ affectedRows: 0 }];
    if (sql.startsWith('INSERT INTO ai_analysis_preview')) {
      const [id, user_id, digest, payload, created_at, expires_at] = params;
      tables.previews.set(id, { id, user_id, digest, payload, created_at, expires_at, approved_at: null });
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('SELECT id, user_id, digest')) {
      const row = tables.previews.get(params[0]); return [[...(row?.user_id === params[1] ? [clone(row)] : [])]];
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
    if (sql.startsWith('UPDATE ai_business_proposal SET payload=')) {
      expect(active).toBe(true);
      const [payload, target_snapshot, , id, owner, version, minimumExpiry] = params;
      const row = tables.proposals.get(id);
      if (!row || row.user_id !== owner || row.version !== version || !['pending', 'reviewed'].includes(row.status) || row.expires_at <= minimumExpiry)
        return [{ affectedRows: 0 }];
      Object.assign(row, { payload, target_snapshot, status: 'pending', version: version + 1 }); ledger.push('edit'); return [{ affectedRows: 1 }];
    }
    throw new Error(`Unsupported isolated native budget SQL: ${sql}`);
  });
  const connection = { execute, beginTransaction: jest.fn(async () => {
    if (active) throw new Error('Nested transaction forbidden');
    checkpoint = clone(tables); active = true; ledger.push('begin');
  }), commit: jest.fn(async () => { checkpoint = null; active = false; ledger.push('commit'); }),
  rollback: jest.fn(async () => { if (checkpoint) Object.assign(tables, checkpoint); checkpoint = null; active = false; ledger.push('rollback'); }),
  release: jest.fn() };
  const executor = { execute, getConnection: jest.fn(async () => connection) };
  const state = { config: { mode: 'deepseek', dataSource: 'user-readonly', baseUrl: 'https://native-budget-fixture.invalid',
    model: 'explicit-native-budget-script', apiKey: 'offline-native-budget-secret', dailyProviderLimit: 100, maxProviderCalls, maxToolCalls: 8 },
    connectionId: randomUUID(), businessPolicy: { enabled: true, domains: [...domains], actions: [...actions] } };
  state.conversationStore = { open: jest.fn(async (owner, id) => { owned(owner, id); return { id, history: clone(tables.history), latestDraftId: null }; }),
    session: jest.fn(async owner => { owned(owner); return { id: conversationId }; }),
    loadQueryContext: jest.fn(async () => null), loadTaskContext: jest.fn(async () => null), loadPendingTransactionContext: jest.fn(async () => null),
    loadSemanticTasks: jest.fn(async (owner, id, conn) => {
      owned(owner, id); if (conn) { expect(conn).toBe(connection); expect(active).toBe(true); }
      return require('../../src/modules/ai/service/business/semanticTaskPolicy').loadSemanticTasks(tables.history, { userId: owner, conversationId: id, now: NOW });
    }),
    append: jest.fn(async (owner, id, payload, conn) => {
      owned(owner, id); expect(conn).toBe(connection); expect(active).toBe(true); ledger.push('append');
      tables.history.push({ role: 'user', content: payload.message, turnId: payload.requestId, sourceDate: TODAY, sentAt: payload.sentAt },
        { role: 'assistant', content: payload.answer, turnId: payload.requestId, business: clone(payload.business), meta: { business: clone(payload.business) } });
    }), appendFailure: jest.fn(async (owner, id) => { owned(owner, id); }) };
  const completed = new Map();
  state.requestGuard = { run: jest.fn(async (owner, request, work) => {
    owned(owner); if (completed.has(request.requestId)) return clone(completed.get(request.requestId));
    const control = { requestId: request.requestId, calls: 0, check: jest.fn(), tool: jest.fn(), invoke: async invoke => {
      if (control.calls >= request.maxProviderCalls) throw new AiError('Fixture provider budget reached', 502, 'AI_PROVIDER_CALL_LIMIT');
      control.calls++; return invoke();
    } }; controls.push(control);
    const result = await work(control); completed.set(request.requestId, clone(result)); return result;
  }), saveV3Recovery: jest.fn(async (conn, owner, requestId, result) => {
    expect(conn).toBe(connection); expect(active).toBe(true); owned(owner); ledger.push('recovery'); tables.recovery.set(requestId, clone(result));
  }) };
  const proposals = createBusinessProposalStore({ executor, now: () => NOW });
  const create = jest.spyOn(proposals, 'create'), edit = jest.spyOn(proposals, 'edit'), act = jest.spyOn(proposals, 'act');
  const formalExecute = jest.spyOn(proposals, 'execute').mockImplementation(() => { throw new Error('Formal business execution forbidden'); });
  const provider = jest.fn(async (...args) => {
    const next = script[provider.mock.calls.length - 1];
    if (!next) throw new Error('Unscripted paid/finalization round: native prepare must complete from its real tool receipt');
    return typeof next === 'function' ? next(...args) : clone(next);
  });
  const repository = { queryDataset: jest.fn(() => { throw new Error('Unexpected ledger query'); }), query: jest.fn(() => { throw new Error('Unexpected legacy query'); }) };
  const grants = { requireCoverage: jest.fn(async () => {}) };
  const legacy = { getRuntime: () => state, prepareTransactionProposal: jest.fn(() => { throw new Error('Unexpected transaction draft'); }) };
  const memoryStore = { list: jest.fn(async () => ({ files: [], warnings: [] })),
    write: jest.fn(() => { throw new Error('Unexpected native budget memory mutation'); }),
    remove: jest.fn(() => { throw new Error('Unexpected native budget memory deletion'); }) };
  const service = createV3Service({ legacyService: legacy, businessService: {}, executor, repository, proposals, provider, grants,
    previews: createPreviewStore({ executor, now: () => NOW }), memoryStore,
    historyReader: {}, webSearchTools: {}, searchBudget: {}, callLog: { record: entry => audits.push(entry) }, now: () => new Date(NOW) });
  const send = (message = FALLBACK, overrides = {}) => service.chat(userId, { requestId: randomUUID(), message, conversationId, consent: true, ...overrides },
    (event, data) => events.push({ event, data: clone(data) }));
  const f = { send, provider, state, tables, ledger, events, connection, executor, repository, proposals, create, edit, act,
    formalExecute, audits, grants, controls, memoryStore, mealId, userId, conversationId };
  fixtures.push(f); return f;
}

function assertDurable(f, result) {
  const append = f.state.conversationStore.append.mock.calls.find(call => call[2].requestId === result.request.requestId);
  expect(append).toBeDefined(); expect(append[3]).toBe(f.connection);
  expect(append[2].answer).toBe(result.answer);
  expect(append[2].business.semanticSummary).toEqual(result.semanticSummary);
  expect(f.tables.recovery.get(result.request.requestId)).toEqual(result);
  expect(f.ledger.slice(-3)).toEqual(['append', 'recovery', 'commit']);
}

const DEFAULT_REMINDER = '新建一条待办：日期为2026年11月28日，内容「界面实测：检查页面结果（默认时点对照）」。当天在应用内提醒，使用系统默认提醒时间，普通优先级，不重复。';
const UNSUPPORTED_REMINDER = '请准备一条界面实测提醒的草稿：2026年11月28日下午3点提醒我「界面实测：检查页面结果」，普通优先级，不重复，不给任何人发消息。';

describe('明确单项待办提醒复现', () => {
  const policy = { actions: ['todo.create'], domains: ['todo'] };

  test('默认时点复用操作授权、提案和回执，不调用供应商或执行写入', async () => {
    const f = fixture([], policy);
    const result = await f.send(DEFAULT_REMINDER, { mode: 'operate' });
    expect(result.proposal).toMatchObject({ kind: 'todo.create', status: 'pending', receipt: null,
      fields: { content: '界面实测：检查页面结果（默认时点对照）', happenDate: '2026-11-28', eventType: 'schedule',
        needRemind: true, remindDays: 0, priority: 2, isRecurring: false } });
    expect(result.request).toMatchObject({ providerCalls: 0, zeroModel: true });
    expect(result.operationOutcome).toMatchObject({ formalWriteExecuted: false });
    expect(f.provider).not.toHaveBeenCalled();
    expect(f.formalExecute).not.toHaveBeenCalled();
    expect(f.grants.requireCoverage.mock.calls.some(call => call[3]?.access === 'operate' && call[1].includes('todo'))).toBe(true);
    assertDurable(f, result);
  });

  test('15:00 不会改成 09:00 或生成待确认卡', async () => {
    const f = fixture([], policy);
    const result = await f.send(UNSUPPORTED_REMINDER, { mode: 'operate' });
    expect(result.answer).toMatch(/仅支持北京时间 09:00/);
    expect(result.proposal).toBeUndefined();
    expect(f.provider).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
    assertDurable(f, result);
  });

  test('只读授权不能借确定性准备写入提案', async () => {
    const f = fixture([], policy);
    f.grants.requireCoverage.mockImplementation(async (_owner, _domains, _host, options) => {
      if (options?.access === 'operate') throw new AiError('仅有只读授权', 403, 'AI_GRANT_REQUIRED');
    });
    await expect(f.send(DEFAULT_REMINDER, { mode: 'operate' })).rejects.toMatchObject({ code: 'AI_GRANT_REQUIRED' });
    expect(f.create).not.toHaveBeenCalled();
    expect(f.provider).not.toHaveBeenCalled();
  });
});
function assertPendingShopping(f, result, providerCalls = 1) {
  expect(result.proposal).toMatchObject({ kind: 'budget.create', status: 'pending', receipt: null, missingFields: [], fields: FIELDS,
    bookingPolicy: { originalCurrency: 'HKD', bookingBasis: 'CNY', numericAmount: '1500', noConversion: true, decisionStatus: 'selected' } });
  expect(result.proposal.fields.notes).toMatch(/港币|HKD/i);
  expect(result.semanticSummary.tasks).toHaveLength(1);
  expect(result.semanticSummary.tasks[0]).toMatchObject({ kind: 'budget.create', status: 'pending', proposalId: result.proposal.id });
  expect(f.create).toHaveBeenCalledTimes(1);
  expect(f.create.mock.calls[0][2]).toBe(f.connection);
  expect(f.tables.proposals.size).toBe(2);
  const stored = JSON.parse(f.tables.proposals.get(result.proposal.id).payload);
  expect(stored.fields).toEqual(result.proposal.fields); expect(stored.bookingPolicy).toEqual(result.proposal.bookingPolicy);
  expect(result.operationOutcome.formalWriteExecuted).toBe(false);
  expect(f.provider).toHaveBeenCalledTimes(providerCalls);
  expect(f.controls.at(-1).calls).toBe(providerCalls);
  expect(result.request).toMatchObject({ providerCalls, maxProviderCalls: 3 });
  expect(f.provider.mock.calls.every(call => call[3].toolChoice !== 'none')).toBe(true);
  expect(f.audits.filter(entry => entry.phase === 'output-recovery')).toHaveLength(0);
  const nativeTrace = result.toolTrace.filter(item => item.tool === 'prepare_budget');
  expect(nativeTrace).toHaveLength(1);
  const durableTask = f.tables.history.findLast(turn => turn.business?.semanticTasks)?.business.semanticTasks.tasks[0];
  expect(durableTask).toBeDefined();
  // The current request explicitly restates this item's HKD1500; production
  // must prefer that full user source over a clipped or older amount quote.
  expect(durableTask.fieldSources.budgetAmount).toMatchObject({ text: FALLBACK });
  expect(durableTask.fieldSources.budgetAmount.quote).toContain('1500元港币');
  expect(durableTask.fieldSources.title).toMatchObject({ text: SHOPPING });
  expect(durableTask.fieldSources.planDate).toMatchObject({ text: SHOPPING });
  assertDurable(f, result);
}
function assertSinglePreparedBatch(f, result, args) {
  assertPendingShopping(f, result);
  expect(result.request.toolCalls).toBe(1);
  expect(result.toolTrace).toHaveLength(1);
  expect(result.toolTrace[0]).toMatchObject({ tool: 'prepare_budget', domain: 'budget', records: 1 });
  expect(f.controls).toHaveLength(1);
  expect(f.controls[0].tool).toHaveBeenCalledTimes(1);
  expect(f.controls[0].tool).toHaveBeenCalledWith('prepare_budget', args);
  const tools = f.audits.filter(entry => entry.phase === 'tool');
  expect(tools).toHaveLength(1);
  expect(tools[0]).toMatchObject({ toolName: 'prepare_budget', status: 'ok', request: { args },
    response: { status: 'prepared_input', sourceRef: args.sourceRef, saved: false } });
  expect(f.audits.filter(entry => ['tool-recovery', 'output-recovery'].includes(entry.phase))).toHaveLength(0);
  expect(f.events.filter(entry => entry.event === 'tool')).toHaveLength(1);
  expect(f.grants.requireCoverage.mock.calls.filter(call => !call[3]?.executor && call[1].includes('budget'))).toHaveLength(2);
  expect(f.grants.requireCoverage.mock.calls.every(call => call[1].every(domain => domain === 'budget'))).toBe(true);
  expect(f.ledger).toEqual(['begin', 'proposal', 'append', 'recovery', 'commit']);
  expect(f.connection.beginTransaction).toHaveBeenCalledTimes(1);
  expect(f.connection.commit).toHaveBeenCalledTimes(1);
  expect(f.connection.rollback).not.toHaveBeenCalled();
  expect(f.state.conversationStore.append).toHaveBeenCalledTimes(1);
  expect(f.state.requestGuard.saveV3Recovery).toHaveBeenCalledTimes(1);
  expect(f.edit).not.toHaveBeenCalled(); expect(f.act).not.toHaveBeenCalled();
  expect(result.proposals?.length || 0).toBe(0);
  expect(result.answer).not.toMatch(/交通|住宿|门票|2280|已保存|已登记|已入账/);
  expect([...f.tables.proposals.values()].filter(row => row.status === 'pending')).toHaveLength(1);
  expect([...f.tables.proposals.values()].some(row => JSON.parse(row.payload).fields.budgetType === '行')).toBe(false);
}
async function assertStopped(f, message = FALLBACK) {
  let result, error;
  try { result = await f.send(message); } catch (caught) { error = caught; }
  if (error) { expect(error).toBeInstanceOf(AiError); expect(error.code).toMatch(/^AI_/); }
  else { expect(result.proposal).toBeUndefined(); expect(result.operationOutcome.formalWriteExecuted).toBe(false); }
  expect(f.create).not.toHaveBeenCalled(); expect(f.edit).not.toHaveBeenCalled(); expect(f.act).not.toHaveBeenCalled();
  expect(f.tables.proposals.size).toBe(1);
  expect(f.provider.mock.calls.length).toBeLessThanOrEqual(f.state.config.maxProviderCalls);
  return result || error;
}

afterEach(() => {
  for (const f of fixtures.splice(0)) {
    expect(f.formalExecute).not.toHaveBeenCalled();
    expect(f.memoryStore.write).not.toHaveBeenCalled(); expect(f.memoryStore.remove).not.toHaveBeenCalled();
    expect(f.repository.queryDataset).not.toHaveBeenCalled(); expect(f.repository.query).not.toHaveBeenCalled();
    expect(f.tables.proposals.get(f.mealId)).toMatchObject({ status: 'committed', version: 3 });
  }
  const db = require('../../src/common/config/db'), provider = require('../../src/modules/ai/service/core/deepseek');
  expect(db.execute).not.toHaveBeenCalled(); expect(db.getConnection).not.toHaveBeenCalled();
  expect(provider.deepseekChat).not.toHaveBeenCalled(); expect(provider.deepseekChatStream).not.toHaveBeenCalled();
  expect(require('mysql2/promise').createPool).not.toHaveBeenCalled();
  expect(require('axios').get).not.toHaveBeenCalled(); expect(require('axios').post).not.toHaveBeenCalled();
});

describe('native prepare_budget source-bound completion regression', () => {
  test('flat native fields select SHOPPING HKD1500, apply full current fallback and persist in one model call without paid finalization', async () => {
    const f = fixture(); const result = await f.send(); assertPendingShopping(f, result);
    const offered = f.provider.mock.calls[0][2].find(tool => tool.function.name === 'prepare_budget');
    expect(offered).toBeDefined();
    const schema = offered.function.parameters;
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties).sort()).toEqual([...Object.keys(FIELDS), 'route', 'notes', 'sourceRef', 'originalCurrency', 'bookingChoice'].sort());
    expect(schema.properties.bookingChoice.enum).toEqual(['native', 'CNY', 'CNY_if_unsupported']);
    expect(schema.properties.budgetType.enum).toEqual(expect.arrayContaining(['买', '吃', '行']));
    expect(schema.properties.cycle.enum).toContain('月');
    const request = taskInput(f.provider.mock.calls[0][1]);
    expect(request.userTurns[request.currentTurn]).toBe(FALLBACK);
    expect(JSON.stringify(schema)).not.toMatch(/fieldEvidence|sourceTurn|taskId|proposalId|decisionEvidence/);
  });

  test('native unsupported HKD without fallback stays needs_specific_review and creates no proposal', async () => {
    const f = fixture([(_, messages) => toolResponse(nativeArgs(messages, 'native'))]);
    const result = await f.send(NATIVE_REQUEST);
    expect(result.proposal).toBeUndefined();
    expect(result.semanticSummary.tasks[0]).toMatchObject({ status: 'needs_specific_review', bookingPolicy: { originalCurrency: 'HKD', decisionStatus: 'awaiting_selection' } });
    expect(f.create).not.toHaveBeenCalled(); expect(f.tables.proposals.size).toBe(1);
    expect(f.provider).toHaveBeenCalledTimes(1); expect(result.request.providerCalls).toBe(1);
    assertDurable(f, result);
  });

  test('same batch shopping success then unrequested transport completes only shopping with one tool/provider call', async () => {
    let args;
    const f = fixture([(_, messages) => {
      args = nativeArgs(messages);
      const extra = transportArgs(messages);
      expect(extra.sourceRef).not.toBe(args.sourceRef);
      return toolResponse(args, { following: [{ tool: 'prepare_budget', args: extra }] });
    }]);
    const result = await f.send(); assertSinglePreparedBatch(f, result, args);
  });

  test('same batch shopping success then another real shopping sourceRef cannot discard the prepared first item', async () => {
    let args;
    const f = fixture([(_, messages) => {
      args = nativeArgs(messages);
      const alternatives = taskInput(messages).budgetSources.sources.filter(item => item.canonicalFields?.title === TITLE);
      expect(alternatives).toHaveLength(2);
      const other = alternatives.find(item => item.sourceRef !== args.sourceRef);
      expect(other).toMatchObject({ sourceRef: expect.stringMatching(/^bsrc_[a-f0-9]{16}$/), canonicalFields: alternatives[0].canonicalFields });
      expect(SHOPPING).toContain(other.text);
      return toolResponse(args, { following: [{ tool: 'prepare_budget', args: { ...args, sourceRef: other.sourceRef } }] });
    }]);
    // A second genuine user turn publishes a separately server-bound ITEM ref;
    // identical facts do not mean identical prepare cache arguments.
    f.tables.history.push({ role: 'user', content: SHOPPING, turnId: randomUUID(), sourceDate: TODAY, sentAt: NOW - 500 });
    const result = await f.send(); assertSinglePreparedBatch(f, result, args);
  });

  test('same batch transport first is rejected to the model, later shopping prepare still completes and is not hidden', async () => {
    let first;
    const graceful = answer => ({ role: 'assistant', content: JSON.stringify({ answer, proposal: null, proposals: null, clarification: null, chart: null }) });
    const f = fixture([(_, messages) => {
      first = transportArgs(messages);
      return toolResponse(first, { following: [{ tool: 'prepare_budget', args: nativeArgs(messages) }] });
    }, (_, messages) => {
      const feedback = messages.filter(item => item.role === 'tool').map(item => JSON.parse(item.content));
      expect(feedback).toHaveLength(2);
      const failed = feedback.find(item => item.status === 'error');
      expect(failed).toMatchObject({ code: 'AI_BUDGET_PREPARE_INVALID', recoverable: true, retryAllowed: true,
        issues: [{ path: 'prepare_budget', rule: 'source.taskIdentity' }] });
      expect(failed.message).toContain('用户原话或目录来源');
      expect(feedback.find(item => item.status !== 'error')).toMatchObject({ status: 'prepared_input' });
      return graceful('请核对预算卡片确认金额与口径；本轮其余项未做变更。');
    }, () => graceful('请核对预算卡片确认金额与口径；本轮其余项未做变更。')]);
    const result = await f.send();
    expect(result.proposal).toMatchObject({ kind: 'budget.create', status: 'pending', fields: FIELDS });
    expect(f.provider).toHaveBeenCalledTimes(3);
    expect(f.controls[0].tool).toHaveBeenCalledWith('prepare_budget', first);
    expect(f.audits.filter(entry => entry.phase === 'tool')).toHaveLength(2);
    expect(f.audits.filter(entry => entry.phase === 'tool-recovery')).toHaveLength(1);
    expect(f.audits.filter(entry => entry.phase === 'output-recovery')).toHaveLength(0);
    expect(f.events.filter(entry => entry.event === 'tool')).toHaveLength(1);
    expect(f.create).toHaveBeenCalledTimes(1);
    expect(f.tables.proposals.size).toBe(2);
    assertDurable(f, result);
  });

  test('same batch shopping success prevents an additional source-valid memory_write from executing or requesting access', async () => {
    let args;
    const f = fixture([(_, messages, tools) => {
      args = nativeArgs(messages);
      const input = taskInput(messages), text = input.userTurns[input.currentTurn];
      expect(tools.some(tool => tool.function.name === 'memory_write')).toBe(true);
      return toolResponse(args, { following: [{ tool: 'memory_write', args: {
        path: 'native-shopping.md', operation: 'create', title: '购物预算原话', type: 'note', content: text,
        evidence: { sourceTurn: input.currentTurn, quote: text }, reason: '模型附加的记忆保存，用户本轮未请求',
      } }] });
    }]);
    const result = await f.send(); assertSinglePreparedBatch(f, result, args);
    expect(f.memoryStore.write).not.toHaveBeenCalled(); expect(f.memoryStore.remove).not.toHaveBeenCalled();
    expect(f.grants.requireCoverage.mock.calls.some(call => /记忆/.test(call[3]?.reason || ''))).toBe(false);
    expect(result.answer).not.toMatch(/记忆|记住/);
  });

  test('same batch shopping success ignores an illegal appended tool instead of losing the result to tool recovery', async () => {
    let args;
    const f = fixture([(_, messages, tools) => {
      args = nativeArgs(messages);
      expect(tools.some(tool => tool.function.name === 'prepare_update_draft')).toBe(false);
      return toolResponse(args, { following: [{ tool: 'prepare_update_draft', args }] });
    }]);
    const result = await f.send(); assertSinglePreparedBatch(f, result, args);
  });

  test('duplicate successful native calls with distinct call IDs stop after one trace and retain request receipt idempotency', async () => {
    let args;
    const f = fixture([(_, messages) => {
      args = nativeArgs(messages);
      const response = toolResponse(args, { duplicate: true });
      expect(new Set(response.tool_calls.map(call => call.id)).size).toBe(2);
      expect(response.tool_calls[0].function).toEqual(response.tool_calls[1].function);
      return response;
    }]);
    const requestId = randomUUID(); const result = await f.send(FALLBACK, { requestId }); assertSinglePreparedBatch(f, result, args);
    expect(f.ledger.filter(item => item === 'proposal')).toHaveLength(1);
    expect(f.state.conversationStore.append).toHaveBeenCalledTimes(1);
    expect(f.state.requestGuard.saveV3Recovery).toHaveBeenCalledTimes(1);
    const repeated = await f.send(FALLBACK, { requestId });
    expect(repeated).toEqual(result); expect(f.provider).toHaveBeenCalledTimes(1); expect(f.create).toHaveBeenCalledTimes(1);
    expect(f.controls[0].tool).toHaveBeenCalledTimes(1); expect(repeated.toolTrace).toHaveLength(1);
    expect(f.state.conversationStore.append).toHaveBeenCalledTimes(1);
    expect(f.state.requestGuard.saveV3Recovery).toHaveBeenCalledTimes(1);
    expect(f.tables.recovery.size).toBe(1);
  });

  test.each(['forged_ref', 'wrong_amount'])('%s cannot prepare a source-bound budget or trigger paid finalization', async scenario => {
    const bad = (_, messages) => {
      const args = nativeArgs(messages);
      if (scenario === 'forged_ref') args.sourceRef = 'bsrc_0000000000000000';
      else args.budgetAmount = '2280';
      return toolResponse(args);
    };
    const graceful = answer => ({ role: 'assistant', content: JSON.stringify({ answer, proposal: null, proposals: null, clarification: null, chart: null }) });
    const f = fixture([bad, bad, (_, messages) => {
      const feedback = messages.filter(item => item.role === 'tool').map(item => JSON.parse(item.content));
      expect(feedback).toHaveLength(2);
      expect(feedback[0].status).toBe('error'); expect(feedback[0].retryAllowed).toBe(true);
      expect(feedback[0].message).toContain('用户原话或目录来源');
      expect(feedback[1].retryAllowed).toBe(false);
      return graceful('这笔预算我没有找到对应的真实依据，请明确要登记哪一笔预算。');
    }]);
    const result = await f.send();
    expect(result.proposal).toBeUndefined();
    expect(result.answer).toBe('这笔预算我没有找到对应的真实依据，请明确要登记哪一笔预算。');
    expect(f.create).not.toHaveBeenCalled(); expect(f.edit).not.toHaveBeenCalled(); expect(f.act).not.toHaveBeenCalled();
    expect(f.tables.proposals.size).toBe(1);
    expect(f.provider).toHaveBeenCalledTimes(3);
    expect(f.audits.filter(entry => entry.phase === 'tool-recovery')).toHaveLength(2);
    expect(f.audits.filter(entry => entry.phase === 'output-recovery')).toHaveLength(0);
    assertDurable(f, result);
  });

  test('budget access revoked after native selection stops before proposal insertion', async () => {
    const f = fixture([(_, messages) => {
      const args = nativeArgs(messages);
      f.grants.requireCoverage.mockImplementation(async () => { throw new AiError('预算访问授权已撤销', 403, 'AI_GRANT_REQUIRED'); });
      return toolResponse(args);
    }]);
    const stopped = await assertStopped(f); expect(stopped.code).toBe('AI_GRANT_REQUIRED');
    expect(f.provider).toHaveBeenCalledTimes(1);
  });

  test('concurrent semantic task version change aborts the real result transaction without durable proposal or receipt', async () => {
    const f = fixture();
    f.state.conversationStore.loadSemanticTasks.mockImplementation(async (_, __, conn) => conn ? { revision: 1 } : null);
    const stopped = await assertStopped(f); expect(stopped.code).toBe('AI_PROPOSAL_CONFLICT');
    expect(f.connection.rollback).toHaveBeenCalledTimes(1);
    expect(f.tables.recovery.size).toBe(0); expect(f.state.conversationStore.append).not.toHaveBeenCalled();
    expect(f.provider).toHaveBeenCalledTimes(1);
  });

  test('invalid native enum returns tool parameter feedback and one corrected call completes within unchanged budget', async () => {
    const f = fixture([(_, messages) => toolResponse({ ...nativeArgs(messages), budgetType: '购物' }),
      (_, messages, tools, options) => {
        expect(options.toolChoice).not.toBe('none');
        const feedback = messages.filter(item => item.role === 'tool').map(item => JSON.parse(item.content));
        expect(feedback).toHaveLength(1); expect(feedback[0].status).toBe('error');
        expect(feedback[0].code).toMatch(/^AI_/);
        expect(JSON.stringify(feedback[0])).toMatch(/budgetType|预算类型/);
        expect(tools.some(tool => tool.function.name === 'prepare_budget')).toBe(true);
        return toolResponse(nativeArgs(messages));
      }]);
    const result = await f.send(); assertPendingShopping(f, result, 2);
    expect(result.request.toolCalls).toBe(2);
    expect(f.audits.filter(entry => entry.phase === 'tool-recovery')).toHaveLength(1);
  });

  test('old illegal prepare_update_draft name receives offered native enum directory and never executes an update', async () => {
    const f = fixture([(_, messages) => toolResponse(nativeArgs(messages), { tool: 'prepare_update_draft' }),
      (_, messages, tools, options) => {
        expect(options.toolChoice).not.toBe('none');
        const feedback = JSON.parse(messages.findLast(item => item.role === 'tool').content);
        expect(feedback.status).toBe('error'); expect(JSON.stringify(feedback)).toContain('prepare_budget');
        expect(tools.some(tool => tool.function.name === 'prepare_update_draft')).toBe(false);
        return toolResponse(nativeArgs(messages));
      }]);
    const result = await f.send(); assertPendingShopping(f, result, 2);
    expect(f.edit).not.toHaveBeenCalled(); expect(f.act).not.toHaveBeenCalled();
  });
});

describe('tool boundary rejection returns to the model instead of killing the turn (负责人 2026-11-15 铁律)', () => {
  const RETRY = '好，帮我登记这一笔交通预算 2280。你说的没错，就按你的来。';
  const graceful = answer => ({ role: 'assistant', content: JSON.stringify({ answer, proposal: null, proposals: null, clarification: null, chart: null }) });

  test('incident replay: amount-only retry anchors transport HKD on the catalog title source and asks the review question', async () => {
    const f = fixture([(_, messages) => toolResponse(transportArgs(messages))]);
    const result = await f.send(RETRY);
    expect(result.proposal).toBeUndefined();
    expect(result.answer).toContain('预算计划没有港币字段');
    expect(result.semanticSummary.tasks[0]).toMatchObject({ kind: 'budget.create', status: 'needs_specific_review',
      bookingPolicy: { originalCurrency: 'HKD', decisionStatus: 'awaiting_selection' } });
    expect(f.create).not.toHaveBeenCalled(); expect(f.tables.proposals.size).toBe(1);
    expect(f.provider).toHaveBeenCalledTimes(1); expect(result.request.providerCalls).toBe(1);
    expect(f.audits.filter(entry => ['tool-recovery', 'output-recovery'].includes(entry.phase))).toHaveLength(0);
    assertDurable(f, result);
  });

  test('boundary diagnostic rejection loops back to the model and the turn ends gracefully without a raw error', async () => {
    const bad = (_, messages) => toolResponse({ ...transportArgs(messages), budgetType: '吃' });
    const f = fixture([bad, bad, (_, messages) => {
      const feedback = messages.filter(item => item.role === 'tool').map(item => JSON.parse(item.content));
      expect(feedback).toHaveLength(2);
      expect(feedback[0]).toMatchObject({ status: 'error', code: 'AI_BUDGET_PREPARE_INVALID', recoverable: true,
        retryAllowed: true, recovery: 'AI_REVISE', stage: 'tools',
        issues: [{ path: 'prepare_budget.budgetType', rule: 'source.taskType' }] });
      expect(feedback[0].message).toContain('用户原话或目录来源');
      expect(JSON.stringify(feedback[0])).not.toContain('固定口令');
      expect(feedback[1].retryAllowed).toBe(false);
      return graceful('请确认要登记哪一笔交通预算，我再继续处理。');
    }]);
    const result = await f.send(RETRY);
    expect(result.answer).toBe('请确认要登记哪一笔交通预算，我再继续处理。');
    expect(result.proposal).toBeUndefined();
    expect(f.provider).toHaveBeenCalledTimes(3);
    expect(f.create).not.toHaveBeenCalled(); expect(f.edit).not.toHaveBeenCalled(); expect(f.act).not.toHaveBeenCalled();
    expect(f.tables.proposals.size).toBe(1);
    expect(f.audits.filter(entry => entry.phase === 'tool-recovery')).toHaveLength(2);
    expect(f.audits.filter(entry => entry.phase === 'output-recovery')).toHaveLength(0);
    assertDurable(f, result);
  });
});

describe('budget fast path retains fields and answers every requested subtask', () => {
  const structured = '「出行预算」：用途「行」，100元人民币，周期月，日期2026-11-20，路径：上班，备注：只用于公交，请准备这笔交通预算草稿。';
  const finalAnswer = '已准备预算草稿。通勤时可比较公交与步行路线，减少临时打车。';
  const select = (_, messages) => {
    const source = taskInput(messages).budgetSources.sources.find(item => item.canonicalFields?.title === '出行预算');
    expect(source).toBeDefined();
    return toolResponse({ title: '出行预算', budgetType: '行', budgetAmount: '100', cycle: '月', planDate: '2026-11-20',
      sourceRef: source.sourceRef, originalCurrency: 'CNY', bookingChoice: 'native', route: '上班', notes: '只用于公交' });
  };
  const final = (_, messages, tools, options) => {
    expect(options.toolChoice).toBe('none');
    expect(JSON.stringify(messages)).toContain('只用于公交');
    return { role: 'assistant', content: JSON.stringify({ answer: finalAnswer, proposal: null, proposals: null, clarification: null, chart: null }) };
  };
  async function withFastPath(work) {
    const prior = process.env.AI_FASTPATH_BUDGET_REGEX;
    process.env.AI_FASTPATH_BUDGET_REGEX = '1';
    try { await work(); } finally {
      if (prior === undefined) delete process.env.AI_FASTPATH_BUDGET_REGEX;
      else process.env.AI_FASTPATH_BUDGET_REGEX = prior;
    }
  }
  test('a complete exclusive budget uses zero providers and retains route/notes in its real proposal', async () => {
    await withFastPath(async () => {
      const f = fixture([]); f.tables.history.length = 0;
      const result = await f.send(structured);
      expect(f.provider).not.toHaveBeenCalled();
      expect(result.request).toMatchObject({ providerCalls: 0, zeroModel: true });
      expect(result.proposal.fields).toMatchObject({ route: '上班', notes: '只用于公交' });
      expect(f.create).toHaveBeenCalledTimes(1); assertDurable(f, result);
    });
  });
  test.each([structured + '请解释怎样降低通勤成本。', structured.replace('。', '，给我一个省钱办法。')])
    ('a mixed budget continues model finalization without another preparation: %s', async message => {
      await withFastPath(async () => {
        const f = fixture([select, final]); f.tables.history.length = 0;
        const result = await f.send(message);
        expect(result.answer).toContain('比较公交与步行路线');
        expect(result.proposal.fields).toMatchObject({ route: '上班', notes: '只用于公交' });
        expect(result.request.providerCalls).toBe(2);
        expect(f.create).toHaveBeenCalledTimes(1);
        expect(f.provider).toHaveBeenCalledTimes(2); assertDurable(f, result);
      });
    });
});
