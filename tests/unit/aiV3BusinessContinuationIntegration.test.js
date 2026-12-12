jest.mock('../../src/common/config/db', () => ({
  execute: jest.fn(() => { throw new Error('Live DB forbidden in continuation integration'); }),
  getConnection: jest.fn(() => { throw new Error('Live DB forbidden in continuation integration'); }),
}));
jest.mock('mysql2/promise', () => ({ createPool: jest.fn(() => { throw new Error('MySQL forbidden in continuation integration'); }) }));
jest.mock('../../src/modules/ai/service/core/deepseek', () => ({
  deepseekChat: jest.fn(() => { throw new Error('Paid provider forbidden in continuation integration'); }),
  deepseekChatStream: jest.fn(() => { throw new Error('Paid stream provider forbidden in continuation integration'); }),
}));
jest.mock('axios', () => ({ get: jest.fn(() => { throw new Error('Provider HTTP forbidden'); }),
  post: jest.fn(() => { throw new Error('Provider HTTP forbidden'); }) }));

const { randomUUID } = require('crypto');
const { createV3Service } = require('../../src/modules/ai/service/orchestration/v3Service');
const { createConversationStore } = require('../../src/modules/ai/service/conversation/conversations');
const { createMemoryRequestGuard } = require('../helpers/aiRequestFixture');
const { normalizeBusinessFields } = require('../../src/common/services/aiBusinessActions');
const { classifyCurrentTurn } = require('../../src/modules/ai/service/conversation/currentTurnIntent');
const continuation = require('../../src/modules/ai/service/business/businessContinuation');
const { AiError } = require('../../src/modules/ai/service/core/errors');
const publicDb = require('../../src/common/config/db');
const defaultProvider = require('../../src/modules/ai/service/core/deepseek');
const fixtures = [];
const NOW = Date.parse('2026-11-14T04:00:00Z');
const SOURCE_DATE = '2026-11-14';
const BATCH = '请登记下月预算，周期：月\n餐饮：3000元\n交通：800元\n购物：1200元';
const scope = (task, index = 0, changes = {}) => ({ taskId: task.taskId, revision: task.revision, itemId: task.items[index].itemId, ...changes });
const clone = value => value instanceof Map ? new Map([...value].map(([key, entry]) => [key, clone(entry)])) :
  // Match mysql2 JSON.parse storage objects in this Jest realm. Native
  // structuredClone crosses the vm boundary and fails the plain-object gate.
  value == null ? value : JSON.parse(JSON.stringify(value));

// Real V3 + real request guard/recovery + real continuation parser/loader.
// Only storage is in-memory. No permissive SQL sink or scripted model output.
// Fixture commit/rollback includes state, source history and proposal rows, and
// the guard's durable recovery SQL runs inside that SAME infrastructure transaction.
function fixture() {
  const owner = `continuation-owner-${randomUUID()}`, conversationId = randomUUID();
  let clock = NOW, history = [], marker = null, topicBoundary = null;
  const proposalRows = new Map(), connections = [], audits = [];
  const now = () => new Date(clock);
  const requestGuard = createMemoryRequestGuard({ clock: () => clock });
  const options = () => ({ userId: owner, conversationId, now: clock });
  const assertOwner = (userId, id) => {
    if (userId !== owner || id !== conversationId) throw new AiError('对话不属于当前用户', 404, 'AI_CONVERSATION_EXPIRED');
  };
  const sourceQuery = jest.fn(async (sql, params) => {
    if (sql === 'SELECT id FROM ai_conversation WHERE id=? AND user_id=? FOR UPDATE') {
      return [[...(params[0] === conversationId && params[1] === owner ? [{ id: conversationId }] : [])]];
    }
    if (sql.startsWith('SELECT id, meta FROM ai_message') && sql.includes('business.businessContinuation')) {
      expect(params).toEqual([conversationId, owner]);
      return [[...(marker == null ? [] : [{ id: 1, meta: { business: { businessContinuation: clone(marker) } } }])]];
    }
    if (sql.startsWith('SELECT content') && sql.includes("$.turnId")) {
      expect(params.slice(0, 2)).toEqual([conversationId, owner]);
      return [history.filter(item => item.role === 'user' && item.turnId === params[2]).slice(0, 1)
        .map(item => ({ content: item.content, meta: { sentAt: item.sentAt }, turn_sent_at: item.sentAt }))];
    }
    throw new Error(`Unexpected continuation fixture SQL: ${sql}`);
  });
  const executor = {
    execute: sourceQuery,
    getConnection: jest.fn(async () => {
      const infrastructure = await requestGuard.fixtureExecutor.getConnection();
      let checkpoint = null, active = false;
      const conn = {
        beginTransaction: jest.fn(async () => {
          await infrastructure.beginTransaction(); active = true;
          checkpoint = { history: clone(history), marker: clone(marker), topicBoundary: clone(topicBoundary), proposals: clone(proposalRows) };
        }),
        execute: jest.fn(async (sql, params) => {
          if (!active) throw new Error('Continuation SQL outside active transaction');
          if (sql.startsWith('UPDATE ai_request_run SET result_payload=?')) return infrastructure.execute(sql, params);
          return sourceQuery(sql, params);
        }),
        commit: jest.fn(async () => { await infrastructure.commit(); checkpoint = null; active = false; }),
        rollback: jest.fn(async () => {
          await infrastructure.rollback();
          if (checkpoint) {
            history = checkpoint.history; marker = checkpoint.marker; topicBoundary = checkpoint.topicBoundary;
            proposalRows.clear(); for (const [id, row] of checkpoint.proposals) proposalRows.set(id, row);
          }
          checkpoint = null; active = false;
        }),
        release: jest.fn(() => infrastructure.release()),
        isActive: () => active,
      };
      connections.push(conn); return conn;
    }),
  };
  const realConversationLoader = createConversationStore({ executor, now: () => clock });
  const conversationStore = {
    open: jest.fn(async (userId, id) => { assertOwner(userId, id); return { id, history: clone(history), latestDraftId: null, topicBoundary }; }),
    session: jest.fn(async userId => { assertOwner(userId, conversationId); return { id: conversationId }; }),
    loadBusinessContinuation: jest.fn(async (userId, id, conn) => {
      assertOwner(userId, id); return realConversationLoader.loadBusinessContinuation(userId, id, conn || executor);
    }),
    append: jest.fn(async (userId, id, payload, conn) => {
      assertOwner(userId, id); expect(conn?.isActive()).toBe(true);
      expect(payload.business?.businessContinuation == null || continuation.readBusinessContinuation(payload.business.businessContinuation, options())).toBeTruthy();
      if (payload.message) history.push({ role: 'user', content: payload.message, turnId: payload.requestId, sourceDate: SOURCE_DATE, sentAt: payload.sentAt });
      history.push({ role: 'assistant', content: payload.answer, turnId: payload.requestId, meta: { business: clone(payload.business) } });
      if (Object.hasOwn(payload.business || {}, 'businessContinuation')) marker = clone(payload.business.businessContinuation);
      if (payload.topicBoundary) topicBoundary = clone(payload.topicBoundary);
    }),
    appendFailure: jest.fn(async (userId, id, payload) => {
      assertOwner(userId, id);
      history.push({ role: 'user', content: payload.message, turnId: payload.requestId, sourceDate: SOURCE_DATE },
        { role: 'assistant', content: payload.notice, turnId: payload.requestId, failure: { code: payload.errorCode } });
    }),
  };
  const proposals = {
    create: jest.fn(async (userId, input, conn) => {
      assertOwner(userId, input.conversationId); expect(conn?.isActive()).toBe(true); expect(input.kind).toBe('budget.create');
      expect(input.source).toBe('user-readonly'); expect(input.sourceDigest).toMatch(/^[a-f0-9]{64}$/);
      if (input.check) await input.check(conn);
      const checked = normalizeBusinessFields(input.kind, input.fields, { now: clock });
      expect(checked.missingFields).toEqual([]);
      const row = { id: randomUUID(), userId, conversationId: input.conversationId, kind: input.kind, fields: clone(checked.fields),
        sourceDigest: input.sourceDigest, status: 'pending', version: 1, missingFields: [], expiresAt: clock + continuation.TTL_MS };
      proposalRows.set(row.id, row); const { userId: _, ...publicRow } = row; return clone(publicRow);
    }),
    get: jest.fn(async (userId, id, conn) => {
      expect(conn?.isActive()).toBe(true);
      const row = proposalRows.get(id);
      if (!row || row.userId !== userId) throw new AiError('原提案不存在', 404, 'AI_PROPOSAL_NOT_FOUND');
      if (row.expiresAt <= clock || row.status === 'expired') throw new AiError('原提案过期', 410, 'AI_PROPOSAL_EXPIRED');
      const { userId: _, ...publicRow } = row; return clone(publicRow);
    }),
    execute: jest.fn(() => { throw new Error('Automatic formal execution forbidden'); }),
  };
  const grants = {
    get: jest.fn(async userId => ({ granted: userId === owner, providerHost: 'continuation.invalid', access: 'operate', lifetime: 'conversation', expiresAt: null })),
    requireCoverage: jest.fn(async (userId, domains, host, args) => {
      assertOwner(userId, args.conversationId || conversationId);
      expect(domains).toEqual(['budget']); expect(host).toBe('continuation.invalid');
    }),
  };
  const state = { config: { mode: 'deepseek', dataSource: 'user-readonly', baseUrl: 'https://continuation.invalid', apiKey: 'fixture-only-no-egress',
    model: 'never-called', dailyProviderLimit: 100, maxProviderCalls: 5, maxToolCalls: 8 }, connectionId: randomUUID(),
    businessPolicy: { enabled: true, domains: ['budget'], actions: ['budget.create'] }, conversationStore, requestGuard };
  const provider = jest.fn(() => { throw new Error('Injected paid provider forbidden'); });
  const repository = { query: jest.fn(() => { throw new Error('Business query forbidden in deterministic continuation'); }) };
  const legacy = { getRuntime: jest.fn(() => state), prepareTransactionProposal: jest.fn(() => { throw new Error('Transaction preparation forbidden'); }),
    persistTransactionBatch: jest.fn(() => { throw new Error('Transaction persistence forbidden'); }) };
  const service = createV3Service({ legacyService: legacy, businessService: {}, executor, proposals, grants, provider, repository,
    previews: {}, memoryStore: { list: jest.fn(async () => ({ files: [], warnings: [] })) }, historyReader: {}, searchBudget: {}, webSearchTools: {},
    callLog: { record: jest.fn(entry => audits.push(entry)) }, now });
  const send = (message, extra = {}) => service.chat(owner, { requestId: randomUUID(), conversationId, mode: 'operate', message, consent: true, ...extra });
  const f = { owner, conversationId, state, service, send, options, proposals, proposalRows, conversationStore, requestGuard, executor, connections,
    provider, repository, legacy, grants, audits, sourceQuery,
    get marker() { return marker; }, set marker(value) { marker = clone(value); },
    get history() { return history; }, get topicBoundary() { return topicBoundary; },
    advance(ms) { clock += ms; },
    seed(text = BATCH) {
      const turnId = randomUUID(); marker = continuation.buildBusinessContinuation({ ...options(), originTurnId: turnId, message: text, sourceDate: SOURCE_DATE });
      history.push({ role: 'user', content: text, turnId, sourceDate: SOURCE_DATE, sentAt: clock }); return clone(marker);
    },
    settleProposal(id, status) {
      const row = proposalRows.get(id); if (!row) throw new Error('Missing original proposal');
      row.status = status; row.version++; if (status === 'committed') row.receipt = { kind: row.kind, recordId: randomUUID(), committedAt: clock };
    },
  };
  fixtures.push(f); return f;
}
function zeroProvider(result) {
  expect(result.request).toMatchObject({ providerCalls: 0, toolCalls: 0, maxProviderCalls: 5, maxToolCalls: 8,
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } });
  expect(result.toolTrace).toEqual([]); expect(result.datasets).toEqual([]);
  expect(result.operationOutcome.formalWriteExecuted).toBe(false);
  expect(JSON.stringify(result)).not.toContain('fixture-only-no-egress');
  expect(result.businessContinuation?.userId).toBeUndefined();
  expect(result.businessContinuation?.items.some(item => Object.hasOwn(item, 'supplementSources')) || false).toBe(false);
}
afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    expect(f.provider).not.toHaveBeenCalled(); expect(f.repository.query).not.toHaveBeenCalled(); expect(f.proposals.execute).not.toHaveBeenCalled();
    expect(f.legacy.prepareTransactionProposal).not.toHaveBeenCalled(); expect(f.legacy.persistTransactionBatch).not.toHaveBeenCalled();
    for (const conn of f.connections) expect(conn.release).toHaveBeenCalledTimes(1);
    await f.requestGuard.shutdownAll();
  }
  expect(publicDb.execute).not.toHaveBeenCalled(); expect(publicDb.getConnection).not.toHaveBeenCalled();
  expect(defaultProvider.deepseekChat).not.toHaveBeenCalled(); expect(defaultProvider.deepseekChatStream).not.toHaveBeenCalled();
  expect(require('mysql2/promise').createPool).not.toHaveBeenCalled();
  expect(require('axios').get).not.toHaveBeenCalled(); expect(require('axios').post).not.toHaveBeenCalled();
});

describe('real V3 deterministic budget continuation, no DB or paid provider', () => {
  test('a new budget batch cannot replace an existing prepared source card', async () => {
    const f = fixture(); const task = await f.send(BATCH);
    const first = await f.send('准备这一项', { continuation: scope(task.businessContinuation, 0) });
    const next = await f.send('请登记下月预算，周期：月\n餐饮：2000元\n购物：600元');
    expect(next.proposal.id).toBe(first.proposal.id);
    expect(next.businessContinuation.taskId).toBe(task.businessContinuation.taskId);
    expect(f.proposals.create).toHaveBeenCalledTimes(1);
  });
  test('stored source dates and creation time cannot be rewritten to change relative budget months', async () => {
    const f = fixture(); const task = await f.send(BATCH);
    const changed = continuation.buildBusinessContinuation({ ...f.options(), originTurnId: task.businessContinuation.originTurnId,
      message: BATCH, sourceDate: '2026-10-14', now: NOW });
    f.marker = changed;
    expect(await f.conversationStore.loadBusinessContinuation(f.owner, f.conversationId)).toBeNull();
  });
  test('another same-owner budget proposal cannot lend its receipt to a different source item', async () => {
    const f = fixture(); const task = await f.send(BATCH);
    const first = await f.send('准备这一项', { continuation: scope(task.businessContinuation, 0) });
    f.proposalRows.get(first.proposal.id).sourceDigest = 'a'.repeat(64);
    await expect(f.send('继续')).rejects.toMatchObject({ code: 'AI_CONTINUATION_CONFLICT' });
    expect(f.proposals.create).toHaveBeenCalledTimes(1);
  });

  test.each([
    BATCH,
    '请登记预算 {"周期":"月","日期":"2026-12-01","预算":[{"标题":"餐饮","金额":3000},{"标题":"交通","金额":800},{"标题":"购物","金额":1200}]}',
  ])('explicit budget batch builds three source-bound choices, zero proposal/provider, durable exact receipt', async message => {
    const f = fixture(), requestId = randomUUID();
    const result = await f.send(message, { requestId }); zeroProvider(result);
    expect(result.businessContinuation).toMatchObject({ version: 1, taskId: requestId, revision: 1, conversationId: f.conversationId,
      originTurnId: requestId, status: 'awaiting_selection' });
    expect(result.businessContinuation.items.map(item => [item.fields.title, item.fields.budgetAmount])).toEqual([
      ['餐饮', '3000.00'], ['交通', '800.00'], ['购物', '1200.00'],
    ]);
    expect(f.proposals.create).not.toHaveBeenCalled(); expect(f.proposalRows.size).toBe(0);
    expect(f.marker.userId).toBe(f.owner); expect(f.marker.items.every(item => item.sourceText === message)).toBe(true);
    expect(result.operationOutcome).toMatchObject({ state: 'none', artifacts: [] });
    const replay = await f.send(message, { requestId }); expect(replay).toEqual(result);
    expect(f.conversationStore.append).toHaveBeenCalledTimes(1);
    const receipt = await f.requestGuard.get(f.owner, requestId);
    expect(receipt.status).toBe('completed'); expect(receipt.result).toEqual(result);
    expect(f.connections[0].commit).toHaveBeenCalledTimes(1);
    // Authoritative restoration uses owner-bound history, not public DTO fields.
    expect(await f.conversationStore.loadBusinessContinuation(f.owner, f.conversationId)).toMatchObject({ taskId: requestId, revision: 1 });
  });
  test.each(['继续', '两个都提交', '都提交'])('%s renders actual remaining choices without selecting first or executing', async text => {
    const f = fixture(), initial = await f.send(BATCH), result = await f.send(text); zeroProvider(result);
    expect(result.proposal).toBeUndefined(); expect(result.businessContinuation).toEqual(initial.businessContinuation);
    expect(result.businessContinuation.items.filter(item => item.status === 'remaining')).toHaveLength(3);
    expect(f.proposals.create).not.toHaveBeenCalled();
  });
  test('select explicit second item creates exactly one owner/source-bound pending card; same-request replay is idempotent', async () => {
    const f = fixture(), initial = await f.send(BATCH), requestId = randomUUID();
    const input = { continuation: scope(initial.businessContinuation, 1), requestId };
    const selected = await f.send('准备预算分项：交通，只生成待核对草稿，不自动提交。', input); zeroProvider(selected);
    expect(selected.proposal).toMatchObject({ kind: 'budget.create', status: 'pending', version: 1, conversationId: f.conversationId,
      fields: { title: '交通', budgetAmount: '800.00', budgetType: '行', cycle: '月', planDate: '2026-12-01' } });
    expect(selected.operationOutcome).toMatchObject({ state: 'awaiting_confirmation', artifacts: [{ id: selected.proposal.id, type: 'proposal' }] });
    expect(selected.businessContinuation.items.map(item => item.status)).toEqual(['remaining', 'prepared', 'remaining']);
    expect(selected.businessContinuation.revision).toBe(2); expect(f.proposals.create).toHaveBeenCalledTimes(1);
    const again = await f.send('准备预算分项：交通，只生成待核对草稿，不自动提交。', input);
    expect(again).toEqual(selected); expect(f.proposals.create).toHaveBeenCalledTimes(1); expect(f.proposalRows.size).toBe(1);
    expect((await f.requestGuard.get(f.owner, requestId)).result.proposal.id).toBe(selected.proposal.id);
  });
  test('prepared item forces reading the original pending/reviewed card even when another item is selected; no duplicate', async () => {
    const f = fixture(), batch = await f.send(BATCH), selected = await f.send('准备交通', { continuation: scope(batch.businessContinuation, 1) });
    for (const status of ['pending', 'reviewed']) {
      f.settleProposal(selected.proposal.id, status);
      const result = await f.send('准备餐饮', { continuation: scope(selected.businessContinuation, 0) }); zeroProvider(result);
      expect(result.proposal.id).toBe(selected.proposal.id); expect(result.proposal.status).toBe(status);
      expect(result.businessContinuation.items[1].proposalId).toBe(selected.proposal.id);
    }
    expect(f.proposals.get).toHaveBeenCalledTimes(2); expect(f.proposals.create).toHaveBeenCalledTimes(1);
  });
  test('actual committed receipt completes original item and explicit selection prepares only the next budget', async () => {
    const f = fixture(), batch = await f.send(BATCH), first = await f.send('准备餐饮', { continuation: scope(batch.businessContinuation) });
    f.settleProposal(first.proposal.id, 'committed');
    const second = await f.send('准备交通', { continuation: scope(first.businessContinuation, 1) }); zeroProvider(second);
    expect(second.proposal.id).not.toBe(first.proposal.id); expect(second.proposal.fields.title).toBe('交通');
    expect(second.businessContinuation.items.map(item => item.status)).toEqual(['completed', 'prepared', 'remaining']);
    expect(second.businessContinuation.items[0].proposalId).toBe(first.proposal.id);
    expect(second.businessContinuation.revision).toBe(4); expect(f.proposals.create).toHaveBeenCalledTimes(2);
    expect(f.proposals.get).toHaveBeenCalledWith(f.owner, first.proposal.id, expect.any(Object));
    f.settleProposal(second.proposal.id, 'committed');
    const remaining = await f.send('两个都提交'); zeroProvider(remaining);
    expect(remaining.proposal).toBeUndefined(); expect(remaining.businessContinuation.items.map(item => item.status)).toEqual(['completed', 'completed', 'remaining']);
    expect(f.proposals.create).toHaveBeenCalledTimes(2);
  });
  test('all three original proposal receipts complete the batch; no continuation automatically executes remaining work', async () => {
    const f = fixture(); let result = await f.send(BATCH);
    for (let index = 0; index < 3; index++) {
      result = await f.send(`准备第${index + 1}项预算`, { continuation: scope(result.businessContinuation, index) }); zeroProvider(result);
      expect(result.proposal.fields.title).toBe(['餐饮', '交通', '购物'][index]);
      f.settleProposal(result.proposal.id, 'committed');
      result = await f.send('继续'); zeroProvider(result);
      expect(result.proposal).toBeUndefined();
    }
    expect(result.businessContinuation.status).toBe('completed');
    expect(result.businessContinuation.items.every(item => item.status === 'completed')).toBe(true);
    expect(f.proposals.create).toHaveBeenCalledTimes(3); expect(f.proposalRows.size).toBe(3);
    const ended = await f.send('两个都提交'); zeroProvider(ended);
    expect(ended.businessContinuation.status).toBe('completed'); expect(ended.proposal).toBeUndefined();
    expect(f.proposals.create).toHaveBeenCalledTimes(3);
  });
  test('discarded original proposal advances only that item and does not treat a whole group as executed', async () => {
    const f = fixture(), batch = await f.send(BATCH), first = await f.send('准备餐饮', { continuation: scope(batch.businessContinuation) });
    f.settleProposal(first.proposal.id, 'discarded');
    const next = await f.send('准备购物', { continuation: scope(first.businessContinuation, 2) }); zeroProvider(next);
    expect(next.businessContinuation.items.map(item => item.status)).toEqual(['cancelled', 'remaining', 'prepared']);
    expect(next.proposal.fields.title).toBe('购物'); expect(f.proposals.create).toHaveBeenCalledTimes(2);
  });
  test('TTL expiry rejects selection and current-state GET remains non-executing, expired source history stays intact', async () => {
    const f = fixture(), batch = await f.send(BATCH); f.advance(continuation.TTL_MS);
    const displayed = await f.service.getBusinessContinuation(f.owner, { conversationId: f.conversationId });
    expect(displayed.businessContinuation.status).toBe('expired'); expect(displayed.businessContinuation.items.every(item => item.status === 'expired')).toBe(true);
    await expect(f.send('准备餐饮', { continuation: scope(batch.businessContinuation) })).rejects.toMatchObject({ code: 'AI_CONTINUATION_ENDED' });
    expect(f.proposals.create).not.toHaveBeenCalled(); expect(f.marker.items[0].sourceText).toBe(BATCH);
  });
  test('cancel group stores tombstone; later continue/old selection cannot revive or execute source', async () => {
    const f = fixture(), batch = await f.send(BATCH), cancelled = await f.send('取消这组预算'); zeroProvider(cancelled);
    expect(cancelled.businessContinuation).toMatchObject({ taskId: batch.businessContinuation.taskId, revision: 2, status: 'cleared' });
    expect(f.marker.clearReason).toBe('cancelled'); expect(f.marker.items.every(item => item.status === 'cancelled')).toBe(true);
    const later = await f.send('继续'); zeroProvider(later); expect(later.businessContinuation.status).toBe('cleared');
    expect(f.proposals.create).not.toHaveBeenCalled();
    await expect(f.send('准备餐饮', { continuation: scope(batch.businessContinuation) })).rejects.toMatchObject({ code: 'AI_CONTINUATION_CONFLICT' });
    expect(f.proposals.create).not.toHaveBeenCalled(); expect(f.marker.status).toBe('cleared');
  });
  test('explicit topic reset stores topic boundary + cleared continuation instead of letting good query context authorize', async () => {
    const f = fixture(), batch = await f.send(BATCH), reset = await f.send('换个话题'); zeroProvider(reset);
    expect(classifyCurrentTurn('换个话题').topicReset).toBe(true);
    expect(reset.businessContinuation.status).toBe('cleared'); expect(f.marker.clearReason).toBe('topic_changed');
    expect(f.topicBoundary).toMatchObject({ version: 1, kind: 'explicit-reset' }); expect(f.proposals.create).not.toHaveBeenCalled();
    await expect(f.send('准备餐饮', { continuation: scope(batch.businessContinuation) })).rejects.toMatchObject({ code: 'AI_CONTINUATION_CONFLICT' });
  });
  test('stale revision with a prepared original card must reject rather than bypassing version check by returning it', async () => {
    const f = fixture(), batch = await f.send(BATCH);
    await f.send('准备餐饮', { continuation: scope(batch.businessContinuation) });
    await expect(f.send('准备交通', { continuation: scope(batch.businessContinuation, 1) })).rejects.toMatchObject({ code: 'AI_CONTINUATION_CONFLICT' });
    expect(f.proposals.create).toHaveBeenCalledTimes(1);
  });
  test('foreign task/item, unsafe request extras and caller conversation ownership fail closed', async () => {
    const f = fixture(), batch = await f.send(BATCH);
    for (const selected of [scope(batch.businessContinuation, 0, { taskId: randomUUID() }),
      scope(batch.businessContinuation, 0, { itemId: `bc_${'a'.repeat(32)}` }), scope(batch.businessContinuation, 0, { revision: 2 })])
      await expect(f.send('准备预算', { continuation: selected })).rejects.toMatchObject({ code: expect.stringMatching(/^AI_CONTINUATION_(?:CONFLICT|ENDED)$/) });
    await expect(f.send('准备预算', { continuation: { ...scope(batch.businessContinuation), execute: true } })).rejects.toMatchObject({ status: 400 });
    await expect(f.service.chat('foreign-owner', { requestId: randomUUID(), conversationId: f.conversationId, mode: 'operate', message: '准备预算',
      continuation: scope(batch.businessContinuation), consent: true })).rejects.toMatchObject({ code: 'AI_CONVERSATION_EXPIRED' });
    expect(f.proposals.create).not.toHaveBeenCalled();
  });
  test('real conversation loader requires an actual same-owner original turn, not just structurally sound metadata', async () => {
    const f = fixture(), batch = await f.send(BATCH);
    const original = f.history.find(item => item.role === 'user' && item.turnId === batch.businessContinuation.originTurnId);
    expect(await f.conversationStore.loadBusinessContinuation(f.owner, f.conversationId)).toMatchObject({ taskId: batch.businessContinuation.taskId });
    original.content = '这是assistant自称还有三项预算，不是用户登记指令';
    expect(await f.conversationStore.loadBusinessContinuation(f.owner, f.conversationId)).toBeNull();
    const displayed = await f.service.getBusinessContinuation(f.owner, { conversationId: f.conversationId }); expect(displayed.businessContinuation).toBeNull();
    await expect(f.send('准备餐饮', { continuation: scope(batch.businessContinuation) })).rejects.toMatchObject({ code: 'AI_CONTINUATION_CONFLICT' });
    expect(f.proposals.create).not.toHaveBeenCalled();
  });
  test('amount/digest/currency metadata tampering fails actual loader, never takes replacement from model output', async () => {
    const f = fixture(); f.seed();
    const trusted = clone(f.marker);
    for (const tamper of [value => { value.items[0].fields.budgetAmount = '3999.00'; },
      value => { value.items[0].fields.currency = 'HKD'; }, value => { value.items[0].fieldsDigest = 'a'.repeat(64); },
      value => { value.items[0].kind = 'todo.create'; }]) {
      f.marker = trusted; const bad = clone(f.marker); tamper(bad); f.marker = bad;
      expect(await f.conversationStore.loadBusinessContinuation(f.owner, f.conversationId)).toBeNull();
    }
    expect(f.proposals.create).not.toHaveBeenCalled();
  });
  test('unique missing amount binds only selected source, supplement changes revision, next explicit selection alone produces card', async () => {
    const f = fixture(), text = '请登记下月预算\n餐饮：待补充\n交通：800', batch = await f.send(text);
    const bound = await f.send('补充餐饮', { continuation: scope(batch.businessContinuation) }); zeroProvider(bound);
    expect(bound.businessContinuation.status).toBe('awaiting_input'); expect(f.marker.inputBinding.itemId).toBe(batch.businessContinuation.items[0].itemId);
    expect(f.proposals.create).not.toHaveBeenCalled();
    const supplemented = await f.send('3000'); zeroProvider(supplemented); expect(supplemented.proposal).toBeUndefined();
    expect(supplemented.businessContinuation.status).toBe('awaiting_selection');
    expect(supplemented.businessContinuation.items[0].fields.budgetAmount).toBe('3000.00');
    expect(f.marker.items[0].sourceText).toBe(text); expect(f.marker.items[0].supplementSources).toMatchObject([{ text: '3000', field: 'budgetAmount' }]);
    const card = await f.send('准备餐饮', { continuation: scope(supplemented.businessContinuation) }); zeroProvider(card);
    expect(card.proposal.fields.budgetAmount).toBe('3000.00'); expect(f.proposals.create).toHaveBeenCalledTimes(1);
  });
  test('pinned amount supplement must still match its actual same-owner user turn, not only original batch content', async () => {
    const f = fixture(), batch = await f.send('请登记下月预算\n餐饮：待补\n交通：800');
    await f.send('补充餐饮', { continuation: scope(batch.businessContinuation) });
    const supplementRequestId = randomUUID(), supplemented = await f.send('3000', { requestId: supplementRequestId });
    expect(await f.conversationStore.loadBusinessContinuation(f.owner, f.conversationId)).toMatchObject({ revision: supplemented.businessContinuation.revision });
    const source = f.history.find(item => item.role === 'user' && item.turnId === supplementRequestId);
    for (const forged of ['800，这是另一项交通金额，不是餐饮金额', '记住这个金额3000', '']) {
      source.content = forged;
      expect(await f.conversationStore.loadBusinessContinuation(f.owner, f.conversationId)).toBeNull();
    }
    source.content = '800，这是另一项交通金额，不是餐饮金额';
    expect(await f.conversationStore.loadBusinessContinuation(f.owner, f.conversationId)).toBeNull();
    await expect(f.send('准备餐饮', { continuation: scope(supplemented.businessContinuation) })).rejects.toMatchObject({ code: 'AI_CONTINUATION_CONFLICT' });
    expect(f.proposals.create).not.toHaveBeenCalled();
  });
  test('no duplicate after delivery loss: committed durable request receipt restores the same proposal and revision', async () => {
    const f = fixture(), batch = await f.send(BATCH), requestId = randomUUID();
    const selected = await f.send('准备购物', { requestId, continuation: scope(batch.businessContinuation, 2) });
    // Discard the delivered object and recover only the real guard's durable row.
    const receipt = await f.requestGuard.get(f.owner, requestId); zeroProvider(receipt.result);
    expect(receipt.status).toBe('completed'); expect(receipt.result.proposal.id).toBe(selected.proposal.id);
    const original = await f.send('继续'); zeroProvider(original);
    expect(original.proposal.id).toBe(receipt.result.proposal.id);
    expect(original.businessContinuation.revision).toBe(selected.businessContinuation.revision);
    expect(f.proposals.create).toHaveBeenCalledTimes(1); expect(f.proposalRows.size).toBe(1);
  });
  test('unbound missing fields do not obtain broad numeric or multi-item continuation permission', async () => {
    const f = fixture(), batch = await f.send('请登记下月预算\n餐饮：待补\n交通：待补');
    await expect(f.send('补充餐饮', { continuation: scope(batch.businessContinuation) })).rejects.toMatchObject({ code: 'AI_CONTINUATION_CONFLICT' });
    expect(f.marker.inputBinding).toBeNull(); expect(f.proposals.create).not.toHaveBeenCalled();
  });
  test('GET validates owner and schema, reads same sanitized state, no new transaction/receipt/proposal', async () => {
    const f = fixture(), initial = await f.send(BATCH), transactions = f.executor.getConnection.mock.calls.length, runs = f.conversationStore.append.mock.calls.length;
    const displayed = await f.service.getBusinessContinuation(f.owner, { conversationId: f.conversationId });
    expect(displayed).toEqual({ contractVersion: 3, conversationId: f.conversationId, businessContinuation: initial.businessContinuation });
    expect(f.executor.getConnection).toHaveBeenCalledTimes(transactions); expect(f.conversationStore.append).toHaveBeenCalledTimes(runs);
    expect(f.grants.requireCoverage).toHaveBeenLastCalledWith(f.owner, ['budget'], 'continuation.invalid', { conversationId: f.conversationId, access: 'read' });
    await expect(f.service.getBusinessContinuation('foreign-owner', { conversationId: f.conversationId })).rejects.toMatchObject({ status: 404 });
    await expect(f.service.getBusinessContinuation(f.owner, { conversationId: f.conversationId, execute: true })).rejects.toMatchObject({ status: 400 });
    expect(f.proposals.create).not.toHaveBeenCalled();
  });
  test('GET HTTP route enforces authentication and owner scope, uses no-store and never starts paid/write work', async () => {
    const express = require('express');
    const { createAiRouter } = require('../../src/modules/ai/api');
    const f = fixture(); f.seed();
    const app = express(); app.use(express.json());
    app.use('/ai', createAiRouter({ service: { getRuntime: () => f.state }, business: {}, agent: f.service,
      memoryStore: {}, personalizationStore: {}, memoryManagement: {}, profileGeneration: {},
      env: { NODE_ENV: 'test', AI_ENABLED: 'true', AI_MODE: 'deepseek', AI_BUSINESS_ENABLED: 'true' }, clock: () => NOW,
      guard: (req, res, next) => { const user = req.headers['x-test-owner']; if (!user) return res.status(401).json({ status: 401 });
        req.userId = user; next(); } }));
    const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
    const base = `http://127.0.0.1:${server.address().port}/ai/v3/business/continuation?conversationId=${f.conversationId}`;
    try {
      expect((await fetch(base)).status).toBe(401);
      const response = await fetch(base, { headers: { 'x-test-owner': f.owner } });
      expect(response.status).toBe(200); expect(response.headers.get('cache-control')).toBe('no-store');
      const payload = await response.json(); expect(payload.status).toBe(200);
      expect(payload.data).toMatchObject({ contractVersion: 3, conversationId: f.conversationId,
        businessContinuation: { taskId: f.marker.taskId, revision: 1 } });
      expect(payload.data.businessContinuation.userId).toBeUndefined();
      expect((await fetch(base, { headers: { 'x-test-owner': 'foreign-owner' } })).status).toBe(404);
      expect((await fetch(`${base}&execute=true`, { headers: { 'x-test-owner': f.owner } })).status).toBe(400);
      expect(f.executor.getConnection).not.toHaveBeenCalled(); expect(f.proposals.create).not.toHaveBeenCalled();
      expect(f.conversationStore.append).not.toHaveBeenCalled();
    } finally { await new Promise(resolve => server.close(resolve)); }
  });
  test('cancel and topicReset after an original pending card never cancel or resurrect that proposal automatically', async () => {
    for (const text of ['取消这组预算', '换个话题']) {
      const f = fixture(), initial = await f.send(BATCH), card = await f.send('准备交通', { continuation: scope(initial.businessContinuation, 1) });
      const stopped = await f.send(text); zeroProvider(stopped);
      expect(stopped.businessContinuation.status).toBe('cleared');
      expect(f.proposalRows.get(card.proposal.id).status).toBe('pending');
      expect(f.proposals.create).toHaveBeenCalledTimes(1);
      const later = await f.send('继续'); zeroProvider(later);
      expect(later.proposal).toBeUndefined(); expect(later.businessContinuation.status).toBe('cleared');
    }
  });
  test('relaxed modes cannot use concrete operation selection even for an otherwise trusted budget source', async () => {
    const f = fixture(), initial = await f.send(BATCH);
    for (const mode of ['chat', 'analysis']) await expect(f.send('准备交通', { continuation: scope(initial.businessContinuation, 1), mode }))
      .rejects.toMatchObject({ code: 'AI_CONTINUATION_CONFLICT' });
    expect(f.proposals.create).not.toHaveBeenCalled();
  });
  test('source-relative dates stay pinned across later turns rather than recomputing next month or taking history numbers', async () => {
    const f = fixture(), initial = await f.send(BATCH); f.advance(60 * 60 * 1000);
    const result = await f.send('准备交通', { continuation: scope(initial.businessContinuation, 1) }); zeroProvider(result);
    expect(result.proposal.fields.planDate).toBe('2026-12-01');
    expect(result.businessContinuation.items[1]).toMatchObject({ sourceDate: SOURCE_DATE, sourceText: BATCH, originTurnId: initial.request.requestId });
    expect(result.proposal.fields.budgetAmount).toBe('800.00');
  });
  test('prepared original proposal ownership/kind mismatch rejects and rolls back instead of restoring another business card', async () => {
    const f = fixture(), batch = await f.send(BATCH), card = await f.send('准备餐饮', { continuation: scope(batch.businessContinuation) });
    const row = f.proposalRows.get(card.proposal.id), before = clone(f.marker);
    row.conversationId = randomUUID();
    await expect(f.send('准备交通', { continuation: scope(card.businessContinuation, 1) })).rejects.toMatchObject({ code: 'AI_CONTINUATION_CONFLICT' });
    expect(f.marker).toEqual(before); expect(f.proposals.create).toHaveBeenCalledTimes(1);
    row.conversationId = f.conversationId; row.kind = 'todo.create';
    await expect(f.send('准备交通', { continuation: scope(card.businessContinuation, 1) })).rejects.toMatchObject({ code: 'AI_CONTINUATION_CONFLICT' });
    expect(f.marker).toEqual(before); expect(f.proposals.create).toHaveBeenCalledTimes(1);
  });
  test('concurrent revision change during lock/load rejects without saving proposal or overwriting latest marker', async () => {
    const f = fixture(), batch = await f.send(BATCH), originalLoad = f.conversationStore.loadBusinessContinuation.getMockImplementation();
    f.conversationStore.loadBusinessContinuation.mockImplementation(async (userId, id, conn) => {
      if (conn) f.marker = continuation.clearBusinessContinuation(f.marker,
        { taskId: f.marker.taskId, revision: f.marker.revision, reason: 'topic_changed' }, f.options());
      return originalLoad(userId, id, conn);
    });
    await expect(f.send('准备餐饮', { continuation: scope(batch.businessContinuation) })).rejects.toMatchObject({ code: 'AI_CONTINUATION_CONFLICT' });
    expect(f.proposals.create).not.toHaveBeenCalled();
    expect(f.connections.at(-1).rollback).toHaveBeenCalledTimes(1); expect(f.connections.at(-1).commit).not.toHaveBeenCalled();
  });
  test('failed recovery receipt persistence rolls proposal/source mutation back with the same transaction', async () => {
    const f = fixture(), batch = await f.send(BATCH), before = clone(f.marker), save = f.requestGuard.saveV3Recovery;
    f.requestGuard.saveV3Recovery = jest.fn(async () => { throw new AiError('fixture recovery persistence failure', 409, 'AI_RECEIPT_UNAVAILABLE'); });
    await expect(f.send('准备餐饮', { continuation: scope(batch.businessContinuation) })).rejects.toMatchObject({ code: 'AI_RECEIPT_UNAVAILABLE' });
    expect(f.marker).toEqual(before); expect(f.proposalRows.size).toBe(0);
    expect(f.proposals.create).toHaveBeenCalledTimes(1); expect(f.connections.at(-1).rollback).toHaveBeenCalledTimes(1);
    f.requestGuard.saveV3Recovery = save;
  });
  test('expired original proposal stops the group and never creates duplicate under a new request', async () => {
    const f = fixture(), batch = await f.send(BATCH), first = await f.send('准备餐饮', { continuation: scope(batch.businessContinuation) });
    f.settleProposal(first.proposal.id, 'expired');
    const stopped = await f.send('准备交通', { continuation: scope(first.businessContinuation, 1) }); zeroProvider(stopped);
    expect(stopped.businessContinuation.status).toBe('cleared'); expect(f.marker.clearReason).toBe('replaced');
    expect(stopped.proposal).toBeUndefined(); expect(f.proposals.create).toHaveBeenCalledTimes(1);
  });
});
