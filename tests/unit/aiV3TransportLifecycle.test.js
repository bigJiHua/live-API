jest.mock('../../src/common/config/db', () => ({ execute: jest.fn(() => { throw Error('Live DB forbidden'); }), getConnection: jest.fn(() => { throw Error('Live DB forbidden'); }) }));
jest.mock('mysql2/promise', () => ({ createPool: jest.fn(() => { throw Error('Live SQL pool forbidden'); }) }));
jest.mock('../../src/modules/ai/service/core/config', () => ({ ...jest.requireActual('../../src/modules/ai/service/core/config'), turnTimeoutMs: jest.fn(() => 120000) }));
const { EventEmitter } = require('events');
const { fixture, id } = require('../fixtures/aiV3MemoryFixture');
const { createMemoryRequestGuard } = require('../helpers/aiRequestFixture');
const { createRequestGuard } = require('../../src/modules/ai/service/core/requestGuard');
const { createConversationStore } = require('../../src/modules/ai/service/conversation/conversations');
const { createAiRouter } = require('../../src/modules/ai/api');
const { turnTimeoutMs } = require('../../src/modules/ai/service/core/config');
const { AiError } = require('../../src/modules/ai/service/core/errors');
const owner = 'offline-memory-owner';
const plain = content => ({ role: 'assistant', content });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const flush = () => jest.advanceTimersByTimeAsync(0);
const outcome = promise => promise.then(result => ({ result }), error => ({ error }));
function setup() {
  const f = fixture([plain('你好，可以继续交流。')], { memoryStore: { list: jest.fn(async () => ({ files: [], warnings: [] })) } });
  f.state.requestGuard = createMemoryRequestGuard();
  f.state.conversationSyncStore = { begin: jest.fn(async () => ({ token: 'offline-token' })), update: jest.fn(async () => {}) };
  const input = { requestId: id(), conversationId: f.conversationId, message: '你好', mode: 'chat', consent: true };
  return { ...f, input, send: (overrides = {}, emit, options) => f.service.chat(owner, { ...input, ...overrides }, emit, options) };
}
// Shared in-memory message rows exercise the production appendFailure and
// claimRetry transaction paths, instead of asserting against a mocked claim.
function persistentFailures(f) {
  const rows = [], calls = [];
  const executor = { async getConnection() {
    let checkpoint;
    return { beginTransaction: async () => { checkpoint = structuredClone(rows); }, commit: async () => { checkpoint = null; },
      rollback: async () => { if (checkpoint) rows.splice(0, rows.length, ...checkpoint); }, release() {}, execute: async (sql, params) => {
        calls.push({ sql, params });
        if (sql.startsWith('SELECT') && sql.includes('FROM ai_conversation')) return [params.includes(owner) && params.includes(f.conversationId) ? [{ id: f.conversationId }] : []];
        if (sql.startsWith('SELECT') && sql.includes('FROM ai_message')) {
          const [conversationId, userId, requestId] = params;
          return [structuredClone(rows.filter(row => row.conversation_id === conversationId && row.user_id === userId &&
            [row.meta.requestId, row.meta.failure?.requestId, row.meta.turnId].includes(requestId) && (!sql.includes("role = 'assistant'") || row.role === 'assistant')))];
        }
        if (sql.startsWith('INSERT INTO ai_message')) {
          rows.push({ id: rows.length + 1, conversation_id: params[0], user_id: params[1], role: sql.includes("'user'") ? 'user' : 'assistant', content: params[2], meta: JSON.parse(params[3]) });
          return [{ affectedRows: 1 }];
        }
        if (sql.startsWith('UPDATE ai_message')) {
          const row = rows.find(item => item.id === params[1] && item.conversation_id === params[2] && item.user_id === params[3] && item.role === 'assistant');
          if (!row || row.meta.continuedBy) return [{ affectedRows: 0 }];
          row.meta.continuedBy = params[0]; return [{ affectedRows: 1 }];
        }
        if (sql.startsWith('UPDATE ai_conversation')) return [{ affectedRows: 1 }];
        throw Error('Unexpected failure fixture SQL: ' + sql);
      } };
  } };
  const store = createConversationStore({ executor });
  f.state.conversationStore.appendFailure = jest.fn(store.appendFailure);
  f.state.conversationStore.claimRetry = jest.fn(store.claimRetry);
  return { rows, calls, store };
}
class Response extends EventEmitter {
  constructor() { super(); this.writableEnded = false; this.destroyed = false; this.headersSent = false; this.headers = {}; this.frames = []; }
  status(value) { this.statusCode = value; return this; }
  set(key, value) { Object.assign(this.headers, typeof key === 'object' ? key : { [key]: value }); return this; }
  flushHeaders() { this.headersSent = true; }
  write(frame) { this.frames.push(frame); return true; }
  end() { this.writableEnded = true; }
  json(value) { this.jsonValue = value; this.headersSent = true; this.end(); }
}
function stream(f) {
  const router = createAiRouter({ guard: (_, __, next) => next(), service: {}, business: {}, agent: f.service });
  const handler = router.stack.find(layer => layer.route?.path === '/v3/chat/stream').route.stack[0].handle;
  const res = new Response(), req = { body: { data: f.input }, userId: owner, aiStartedAt: Date.now(), aiTraceId: 'offline', res };
  return { res, pending: handler(req, res) };
}
beforeEach(() => { jest.useFakeTimers(); turnTimeoutMs.mockReturnValue(120000); });
afterEach(() => { jest.clearAllTimers(); jest.useRealTimers(); });

test('SSE headers and heartbeat start while sync preparation is pending; disconnect keeps the turn running to a durable terminal', async () => {
  const f = setup(), gate = deferred();
  const run = jest.spyOn(f.state.requestGuard, 'run');
  f.state.conversationSyncStore.begin.mockReturnValue(gate.promise);
  const { res, pending } = stream(f);
  await flush();
  expect(res.headersSent).toBe(true);
  expect(res.headers['Content-Type']).toContain('text/event-stream');
  expect(res.frames[0]).toContain('"stage":"queued"');
  await jest.advanceTimersByTimeAsync(15000);
  expect(res.frames).toContain(': ping\n\n');
  res.destroyed = true; res.emit('close');
  // PLAN_AI_BACKGROUND_TURNS A3：断流≠取消——准备与准入继续，轮次在后端跑完落终态；
  // 运行期取消只走显式 cancel 端点。
  expect(f.state.conversationSyncStore.begin.mock.calls[0][5].signal.aborted).toBe(false);
  gate.resolve({ token: 'offline-token' }); await flush();
  expect(run).toHaveBeenCalled(); expect(f.provider).toHaveBeenCalledTimes(1);
  const framesAtDisconnect = res.frames.length;
  await pending;
  expect(res.frames.length).toBe(framesAtDisconnect); // 断流后不再写入任何帧
  expect(await f.state.requestGuard.get(owner, f.input.requestId)).toMatchObject({ status: 'completed' });
});

test('explicit cancel aborts the in-flight turn to AI_REQUEST_CANCELLED; late provider output cannot complete it', async () => {
  const f = setup(), providerGate = deferred();
  f.provider.mockReturnValue(providerGate.promise);
  const router = createAiRouter({ guard: (_, __, next) => next(), service: {}, business: {}, agent: f.service });
  const handler = router.stack.find(layer => layer.route?.path === '/v3/chat/stream').route.stack[0].handle;
  const cancelHandler = router.stack.find(layer => layer.route?.path === '/v3/turns/:requestId/cancel').route.stack[0].handle;
  const res = new Response(), req = { body: { data: f.input }, userId: owner, aiStartedAt: Date.now(), aiTraceId: 'offline', res };
  const pending = handler(req, res);
  await flush();
  expect(f.provider).toHaveBeenCalledTimes(1);
  const cancelRes = new Response();
  await cancelHandler({ body: {}, params: { requestId: f.input.requestId }, userId: owner, aiStartedAt: Date.now(), aiTraceId: 'offline', res: cancelRes }, cancelRes);
  expect(cancelRes.jsonValue.data).toMatchObject({ contractVersion: 1, requestId: f.input.requestId, cancelAccepted: true });
  providerGate.resolve(plain('迟到内容')); await jest.advanceTimersByTimeAsync(1100);
  await pending;
  const errorFrame = res.frames.find(value => value.includes('event: error'));
  expect(JSON.parse(errorFrame.split('data: ')[1])).toMatchObject({ code: 'AI_REQUEST_CANCELLED', requestId: f.input.requestId });
  expect(await f.state.requestGuard.get(owner, f.input.requestId)).toMatchObject({ status: 'failed', error: { code: 'AI_REQUEST_CANCELLED' } });
  // 幂等：轮次已结算离册，重复取消不触碰回执。
  const again = new Response();
  await cancelHandler({ body: {}, params: { requestId: f.input.requestId }, userId: owner, aiStartedAt: Date.now(), aiTraceId: 'offline', res: again }, again);
  expect(again.jsonValue.data).toMatchObject({ cancelAccepted: false });
  expect(await f.state.requestGuard.get(owner, f.input.requestId)).toMatchObject({ status: 'failed', error: { code: 'AI_REQUEST_CANCELLED' } });
});

test('cancel is user-scoped: unknown ids and foreign owners are refused without touching the turn', async () => {
  const f = setup(), providerGate = deferred();
  f.provider.mockReturnValue(providerGate.promise);
  const router = createAiRouter({ guard: (_, __, next) => next(), service: {}, business: {}, agent: f.service });
  const handler = router.stack.find(layer => layer.route?.path === '/v3/chat/stream').route.stack[0].handle;
  const cancelHandler = router.stack.find(layer => layer.route?.path === '/v3/turns/:requestId/cancel').route.stack[0].handle;
  const res = new Response(), req = { body: { data: f.input }, userId: owner, aiStartedAt: Date.now(), aiTraceId: 'offline', res };
  const pending = handler(req, res);
  await flush();
  const foreign = new Response();
  await cancelHandler({ body: {}, params: { requestId: f.input.requestId }, userId: 'someone-else', aiStartedAt: Date.now(), aiTraceId: 'offline', res: foreign }, foreign);
  expect(foreign.jsonValue.data).toMatchObject({ cancelAccepted: false });
  const unknown = new Response();
  await cancelHandler({ body: {}, params: { requestId: id() }, userId: owner, aiStartedAt: Date.now(), aiTraceId: 'offline', res: unknown }, unknown);
  expect(unknown.jsonValue.data).toMatchObject({ cancelAccepted: false });
  expect(f.state.conversationSyncStore.begin.mock.calls[0][5].signal.aborted).toBe(false);
  providerGate.resolve(plain('正常完成')); await pending;
  expect(await f.state.requestGuard.get(owner, f.input.requestId)).toMatchObject({ status: 'completed' });
});

test('hanging sync begin consumes the shared turn deadline and late completion cannot invoke a provider', async () => {
  turnTimeoutMs.mockReturnValue(50);
  const f = setup(), gate = deferred(), run = jest.spyOn(f.state.requestGuard, 'run');
  f.state.conversationSyncStore.begin.mockReturnValue(gate.promise);
  const pending = outcome(f.send()); await flush();
  await jest.advanceTimersByTimeAsync(50);
  expect((await pending).error).toMatchObject({ code: 'AI_PREPARATION_TIMEOUT', requestId: f.input.requestId, providerCalls: 0, notAdmitted: true });
  expect(f.state.conversationSyncStore.begin.mock.calls[0][5].signal.aborted).toBe(true);
  gate.resolve({ token: 'late-offline-token' }); await flush();
  expect(run).not.toHaveBeenCalled(); expect(f.provider).not.toHaveBeenCalled();
  expect(f.state.conversationSyncStore.update).toHaveBeenCalledWith({ token: 'late-offline-token' }, 'failed', 'failed', expect.objectContaining({ code: 'AI_PREPARATION_TIMEOUT' }));
});

test('default session resolution is bounded and an already disconnected caller does no preparation SQL', async () => {
  turnTimeoutMs.mockReturnValue(50);
  const f = setup(), gate = deferred();
  f.state.conversationStore.session.mockReturnValue(gate.promise);
  const pending = outcome(f.send({ conversationId: undefined })); await flush();
  await jest.advanceTimersByTimeAsync(50);
  expect((await pending).error.code).toBe('AI_PREPARATION_TIMEOUT');
  gate.resolve({ id: f.conversationId }); await flush();
  expect(f.state.conversationSyncStore.begin).not.toHaveBeenCalled();
  const disconnected = new AbortController(); disconnected.abort();
  await expect(f.send({}, undefined, { signal: disconnected.signal })).rejects.toMatchObject({ code: 'AI_PREPARATION_CANCELLED', providerCalls: 0, notAdmitted: true });
  expect(f.state.conversationSyncStore.begin).not.toHaveBeenCalled(); expect(f.provider).not.toHaveBeenCalled();
});

test('a preparation timeout reaches SSE as an explicit unadmitted failure and a new request needs no failed parent', async () => {
  turnTimeoutMs.mockReturnValue(50);
  const f = setup(), gate = deferred();
  f.state.conversationSyncStore.begin.mockReturnValueOnce(gate.promise);
  const { res, pending } = stream(f); await flush(); await jest.advanceTimersByTimeAsync(50); await pending;
  const frame = res.frames.find(value => value.includes('event: error'));
  expect(JSON.parse(frame.split('data: ')[1])).toMatchObject({ code: 'AI_PREPARATION_TIMEOUT', providerCalls: 0, notAdmitted: true, requestId: f.input.requestId });
  await expect(f.state.requestGuard.get(owner, f.input.requestId)).rejects.toMatchObject({ code: 'AI_REQUEST_NOT_FOUND' });
  expect(f.history).toHaveLength(0); expect(f.provider).not.toHaveBeenCalled();
  f.state.conversationStore.claimRetry = jest.fn();
  const result = await f.send({ requestId: id() });
  expect(result.answer).toBe('你好，可以继续交流。'); expect(result.request).not.toHaveProperty('retryOf');
  expect(f.state.conversationStore.claimRetry).not.toHaveBeenCalled(); expect(f.provider).toHaveBeenCalledTimes(1);
  gate.resolve({ token: 'late-offline-token' }); await flush();
});

test.each([
  ['AI_PREPARATION_TIMEOUT', 0, true, true],
  ['AI_PREPARATION_CANCELLED', 0, true, true],
  ['AI_PREPARATION_TIMEOUT', 0, undefined, false],
  ['AI_PREPARATION_TIMEOUT', 1, true, false],
  ['AI_TURN_TIMEOUT', 0, true, false],
  ['AI_REQUEST_CANCELLED', 0, true, false],
  ['AI_PROVIDER_FAILED', 0, true, false],
])('the HTTP envelope only exposes the strict preparation marker: %s/%s/%s', async (code, providerCalls, notAdmitted, expected) => {
  const error = Object.assign(new AiError('合成错误', 504, code), { providerCalls, notAdmitted, requestId: id() });
  const router = createAiRouter({ guard: (_, __, next) => next(), service: {}, business: {}, agent: { chat: async () => { throw error; } } });
  const handler = router.stack.find(layer => layer.route?.path === '/v3/chat/stream').route.stack[0].handle;
  const res = new Response(), req = { body: {}, userId: owner, aiStartedAt: Date.now(), aiTraceId: 'offline', res };
  await handler(req, res);
  expect(res.jsonValue.notAdmitted).toBe(expected ? true : undefined);
});

test('a real admitted guard timeout keeps its durable failure and never acquires the preparation marker', async () => {
  turnTimeoutMs.mockReturnValue(50);
  const f = setup(), providerGate = deferred();
  f.provider.mockReturnValue(providerGate.promise);
  const pending = outcome(f.send()); await flush(); await jest.advanceTimersByTimeAsync(50);
  expect(await f.state.requestGuard.get(owner, f.input.requestId)).toMatchObject({ status: 'failed', providerCalls: 1, error: { code: 'AI_TURN_TIMEOUT' } });
  providerGate.resolve(plain('迟到内容')); await flush();
  const error = (await pending).error;
  expect(error).toMatchObject({ code: 'AI_TURN_TIMEOUT', providerCalls: 1 }); expect(error).not.toHaveProperty('notAdmitted');
  expect(f.history.find(turn => turn.role === 'assistant')).toMatchObject({ failure: { code: 'AI_TURN_TIMEOUT' } });
});

test('time spent preparing is deducted from guard work rather than granting a second full turn budget', async () => {
  turnTimeoutMs.mockReturnValue(50);
  const f = setup(), gate = deferred(), run = jest.spyOn(f.state.requestGuard, 'run');
  f.state.conversationSyncStore.begin.mockReturnValue(gate.promise);
  const pending = f.send(); await flush(); await jest.advanceTimersByTimeAsync(10);
  gate.resolve({ token: 'offline' }); await pending;
  expect(run.mock.calls[0][1].timeoutMs).toBe(40);
  expect((await f.state.requestGuard.get(owner, f.input.requestId)).status).toBe('completed');
});

test('a stalled progress write cannot delay provider execution or terminal completion', async () => {
  const f = setup(), progress = deferred();
  f.state.conversationSyncStore.update.mockImplementation(async (_, status) => { if (status === 'running') await progress.promise; });
  const result = await f.send();
  expect(result.answer).toBe('你好，可以继续交流。'); expect(f.provider).toHaveBeenCalledTimes(1);
  expect(f.state.conversationSyncStore.update.mock.calls.map(call => call[1])).toContain('completed');
  progress.resolve(); await flush();
  const afterTerminal = f.state.conversationSyncStore.update.mock.calls.slice(f.state.conversationSyncStore.update.mock.calls.findIndex(call => call[1] === 'completed') + 1);
  expect(afterTerminal).toEqual([]);
});

test('a stalled completed activity update cannot hold SSE done, alter a durable receipt, or rerun a replay', async () => {
  const f = setup(), completed = deferred();
  f.state.conversationSyncStore.update.mockImplementation(async (_, status) => { if (status === 'completed') await completed.promise; });
  const { res, pending } = stream(f); await pending;
  expect(res.writableEnded).toBe(true); expect(res.frames.some(frame => frame.includes('event: done'))).toBe(true);
  const receipt = await f.state.requestGuard.get(owner, f.input.requestId);
  expect(receipt).toMatchObject({ status: 'completed', providerCalls: 1, result: { request: { requestId: f.input.requestId } } });
  expect(await f.send()).toEqual(receipt.result); expect(f.provider).toHaveBeenCalledTimes(1);
  await expect(f.send({ message: 'Hello' })).rejects.toMatchObject({ code: 'AI_REQUEST_CONFLICT' });
  expect(f.provider).toHaveBeenCalledTimes(1);
  completed.resolve(); await flush();
});

test('failed sync and history share one short delivery window and late history retains the retry chain', async () => {
  const f = setup(), parent = id(), historyGate = deferred(), syncGate = deferred();
  f.state.conversationStore.claimRetry = jest.fn(async () => {});
  const append = f.state.conversationStore.appendFailure.getMockImplementation();
  f.state.conversationStore.appendFailure.mockImplementation(async (...args) => { await historyGate.promise; return append(...args); });
  f.state.conversationSyncStore.update.mockImplementation(async (_, status) => { if (status === 'failed') await syncGate.promise; });
  f.provider.mockRejectedValue(new AiError('合成供应商失败', 502, 'AI_PROVIDER_FAILED'));
  let delivered;
  const pending = outcome(f.send({ retryOf: parent })).then(value => { delivered = value; return value; });
  await flush();
  expect(await f.state.requestGuard.get(owner, f.input.requestId)).toMatchObject({ status: 'failed', error: { code: 'AI_PROVIDER_FAILED' } });
  expect(f.state.conversationStore.appendFailure).toHaveBeenCalledWith(owner, f.conversationId, expect.objectContaining({ requestId: f.input.requestId, retryOf: parent, message: f.input.message }));
  await jest.advanceTimersByTimeAsync(999); expect(delivered).toBeUndefined();
  await jest.advanceTimersByTimeAsync(1); expect((await pending).error.code).toBe('AI_PROVIDER_FAILED');
  expect(f.history).toHaveLength(0);
  historyGate.resolve(); syncGate.resolve(); await flush();
  expect(f.history).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'user', turnId: f.input.requestId }), expect.objectContaining({ role: 'assistant', turnId: f.input.requestId, failure: { code: 'AI_PROVIDER_FAILED' } })]));
  f.provider.mockResolvedValue(plain('继续原问题。'));
  f.state.conversationStore.claimRetry.mockImplementation(async (_, __, claim) => {
    expect(f.history.some(turn => turn.turnId === claim.retryOf && turn.role === 'assistant' && turn.failure)).toBe(true);
  });
  const next = await f.send({ requestId: id(), retryOf: f.input.requestId });
  expect(next.request.retryOf).toBe(f.input.requestId); expect(f.provider).toHaveBeenCalledTimes(2);
});

test('normal failure history is saved before rejection, while disconnect stops waiting for a stalled append', async () => {
  const f = setup();
  f.provider.mockRejectedValue(new AiError('合成供应商失败', 502, 'AI_PROVIDER_FAILED'));
  await expect(f.send()).rejects.toMatchObject({ code: 'AI_PROVIDER_FAILED' });
  expect(f.history.find(turn => turn.role === 'assistant')).toMatchObject({ turnId: f.input.requestId, failure: { code: 'AI_PROVIDER_FAILED' } });
  const disconnected = new AbortController(), gate = deferred();
  f.state.conversationStore.appendFailure.mockReturnValue(gate.promise);
  const input = { requestId: id() }, pending = outcome(f.send(input, undefined, { signal: disconnected.signal })); await flush();
  disconnected.abort(); await flush();
  expect((await pending).error.code).toBe('AI_PROVIDER_FAILED');
  expect(await f.state.requestGuard.get(owner, input.requestId)).toMatchObject({ status: 'failed', error: { code: 'AI_PROVIDER_FAILED' } });
  gate.resolve(); await flush();
});

test('cancellation during guard SQL admission reconstructs the exact failed parent and a production retry claim succeeds', async () => {
  const f = setup(), saved = persistentFailures(f), reached = deferred(), claimGate = deferred(), disconnected = new AbortController();
  const executor = f.state.requestGuard.fixtureExecutor, getConnection = executor.getConnection;
  let hold = true;
  executor.getConnection = async () => {
    const conn = await getConnection(), execute = conn.execute;
    conn.execute = async (sql, params) => {
      if (hold && sql.startsWith('UPDATE ai_request_lane SET active_request_id=?')) { hold = false; reached.resolve(); await claimGate.promise; }
      return execute(sql, params);
    };
    return conn;
  };
  const proof = jest.spyOn(f.state.requestGuard, 'failureForInput');
  const pending = outcome(f.send({}, undefined, { signal: disconnected.signal }));
  await reached.promise; disconnected.abort(); claimGate.resolve();
  expect((await pending).error).toMatchObject({ code: 'AI_REQUEST_CANCELLED', providerCalls: 0 }); await flush();
  expect(f.state.conversationStore.open).not.toHaveBeenCalled(); expect(f.provider).not.toHaveBeenCalled();
  expect(proof).toHaveBeenCalledWith(owner, f.input.requestId, { lane: 'v3-chat', input: f.input });
  expect(saved.rows).toHaveLength(2);
  expect(saved.rows[0]).toMatchObject({ role: 'user', content: f.input.message, meta: { requestId: f.input.requestId } });
  expect(saved.rows[1].meta.failure).toMatchObject({ requestId: f.input.requestId, status: 'failed', code: 'AI_REQUEST_CANCELLED' });
  await expect(f.send({ message: '盗用同编号的新原话' })).rejects.toMatchObject({ code: 'AI_REQUEST_CONFLICT' });
  expect(saved.rows).toHaveLength(2); expect(saved.rows[0].content).toBe(f.input.message);
  await expect(f.send()).rejects.toMatchObject({ code: 'AI_REQUEST_CANCELLED' }); expect(saved.rows).toHaveLength(2);
  const childId = id(), result = await f.send({ requestId: childId, retryOf: f.input.requestId });
  expect(result.request.retryOf).toBe(f.input.requestId); expect(saved.rows[1].meta.continuedBy).toBe(childId);
  expect(f.provider).toHaveBeenCalledTimes(1);
});

test('a zero-call timeout before open resolves reconstructs a failed parent and late open cannot claim a retry', async () => {
  turnTimeoutMs.mockReturnValue(50);
  const f = setup(), saved = persistentFailures(f), openGate = deferred();
  f.state.conversationStore.open.mockReturnValueOnce(openGate.promise);
  const pending = outcome(f.send({ retryOf: id() })); await flush(); await jest.advanceTimersByTimeAsync(50);
  expect(await f.state.requestGuard.get(owner, f.input.requestId)).toMatchObject({ status: 'failed', providerCalls: 0, error: { code: 'AI_TURN_TIMEOUT' } });
  await jest.advanceTimersByTimeAsync(1000);
  expect((await pending).error).toMatchObject({ code: 'AI_TURN_TIMEOUT', providerCalls: 0 });
  expect(saved.rows).toHaveLength(2); expect(saved.rows[0].content).toBe('你好'); expect(saved.rows[1].meta).not.toHaveProperty('retryOf');
  openGate.resolve({ id: f.conversationId, history: [] }); await flush();
  expect(f.state.conversationStore.claimRetry).not.toHaveBeenCalled(); expect(f.provider).not.toHaveBeenCalled();
  const childId = id(), child = await f.send({ requestId: childId, retryOf: f.input.requestId });
  expect(child.request.retryOf).toBe(f.input.requestId); expect(saved.rows[1].meta.continuedBy).toBe(childId);
  expect(f.provider).toHaveBeenCalledTimes(1);
});

test('slow authoritative failure confirmation shares the existing delivery window and still saves its parent afterward', async () => {
  const f = setup(), saved = persistentFailures(f), gate = deferred();
  f.state.conversationStore.open.mockRejectedValueOnce(new AiError('合成会话读取超时', 504, 'AI_TURN_TIMEOUT'));
  const original = f.state.requestGuard.failureForInput;
  jest.spyOn(f.state.requestGuard, 'failureForInput').mockImplementation(async (...args) => { await gate.promise; return original(...args); });
  let delivered;
  const pending = outcome(f.send()).then(value => { delivered = value; return value; }); await flush();
  await jest.advanceTimersByTimeAsync(999); expect(delivered).toBeUndefined();
  await jest.advanceTimersByTimeAsync(1); expect((await pending).error.code).toBe('AI_TURN_TIMEOUT'); expect(saved.rows).toHaveLength(0);
  gate.resolve(); await flush(); expect(saved.rows).toHaveLength(2);
  expect(saved.rows[1].meta.failure.requestId).toBe(f.input.requestId); expect(f.provider).not.toHaveBeenCalled();
});

test('failure reconstruction binds the default conversation filled before guard admission, not the incomplete caller input', async () => {
  const f = setup(), saved = persistentFailures(f), proof = jest.spyOn(f.state.requestGuard, 'failureForInput');
  f.state.conversationStore.open.mockRejectedValueOnce(new AiError('合成会话读取失败', 504, 'AI_TURN_TIMEOUT'));
  await expect(f.send({ conversationId: undefined })).rejects.toMatchObject({ code: 'AI_TURN_TIMEOUT', providerCalls: 0 });
  expect(f.state.conversationStore.session).toHaveBeenCalledWith(owner, 'default');
  expect(proof).toHaveBeenCalledWith(owner, f.input.requestId, { lane: 'v3-chat', input: f.input });
  expect(saved.rows).toHaveLength(2); expect(saved.rows[0]).toMatchObject({ conversation_id: f.conversationId, content: f.input.message });
  await expect(f.state.requestGuard.failureForInput(owner, f.input.requestId, { lane: 'v3-chat', input: { ...f.input, conversationId: undefined } })).resolves.toBeNull();
  expect(f.provider).not.toHaveBeenCalled();
});

test.each(['AI_REQUEST_BUSY', 'AI_RATE_LIMIT'])('a real temporary guard refusal creates no failed parent: %s', async code => {
  const f = setup(), saved = persistentFailures(f), providerGate = deferred();
  f.state.requestGuard = createRequestGuard({ executor: f.state.requestGuard.fixtureExecutor, queueWaitMs: 0, maxRequests: code === 'AI_RATE_LIMIT' ? 1 : 6 });
  const proof = jest.spyOn(f.state.requestGuard, 'failureForInput');
  if (code === 'AI_REQUEST_BUSY') f.provider.mockReturnValueOnce(providerGate.promise);
  const first = f.send(); await flush();
  if (code === 'AI_RATE_LIMIT') await first;
  await expect(f.send({ requestId: id() })).rejects.toMatchObject({ code, providerCalls: 0 });
  expect(saved.rows).toHaveLength(0); expect(f.state.conversationStore.appendFailure).not.toHaveBeenCalled(); expect(proof).not.toHaveBeenCalled();
  providerGate.resolve(plain('合成正常结束')); await first;
});

test.each(['AI_RETRY_INVALID', 'AI_RETRY_CONSUMED', 'AI_RETRY_UNAVAILABLE'])('retry rejection cannot use the fallback to fabricate another failed parent: %s', async code => {
  const f = setup(), saved = persistentFailures(f);
  f.state.conversationStore.claimRetry.mockRejectedValue(new AiError('合成拒绝', 409, code));
  const proof = jest.spyOn(f.state.requestGuard, 'failureForInput');
  await expect(f.send({ retryOf: id() })).rejects.toMatchObject({ code });
  expect(saved.rows).toHaveLength(0); expect(f.state.conversationStore.appendFailure).not.toHaveBeenCalled(); expect(proof).not.toHaveBeenCalled();
  expect(f.provider).not.toHaveBeenCalled();
});

// ---- 追加181（PLAN_AI_LIVE_TURN_RESUME R2）：轮次活流重挂载 ----
function routes(f, options = {}) {
  const router = createAiRouter({ guard: (_, __, next) => next(), service: {}, business: {}, agent: f.service, ...options });
  const pick = path => router.stack.find(layer => layer.route?.path === path).route.stack[0].handle;
  return { router, streamHandler: pick('/v3/chat/stream'), resumeHandler: pick('/v3/turns/:requestId/stream'),
    cancelHandler: pick('/v3/turns/:requestId/cancel') };
}
test('resume stream replays buffered frames with replay marker, follows the live tail and ends on the terminal frame', async () => {
  const f = setup(), gate = deferred();
  f.state.conversationSyncStore.begin.mockReturnValue(gate.promise);
  const { streamHandler, resumeHandler: resume } = routes(f);
  const res = new Response(), req = { body: { data: f.input }, userId: owner, aiStartedAt: Date.now(), aiTraceId: 'offline', res };
  const pending = streamHandler(req, res);
  await flush();
  expect(res.frames[0]).toContain('"stage":"queued"');
  const res2 = new Response();
  const resumePending = resume({ params: { requestId: f.input.requestId }, userId: owner, aiStartedAt: Date.now(), res: res2 }, res2);
  await flush();
  expect(res2.headers['Content-Type']).toContain('text/event-stream');
  expect(res2.frames[0]).toContain('"requestId"'); expect(res2.frames[0]).toContain('"message":"你好"');
  const joined = res2.frames.join('');
  expect(joined).toContain('"stage":"queued"'); expect(joined).toContain('"replay":true');
  gate.resolve({ token: 'offline-token' }); await flush(); await pending;
  const tail = res2.frames.join('');
  expect(tail).toContain('event: done'); expect(tail).toContain('"status":200');
  expect(res2.writableEnded).toBe(true);
  await resumePending;
});
test('a finished turn replays its buffer and terminal frame immediately', async () => {
  const f = setup();
  const { streamHandler, resumeHandler: resume } = routes(f);
  const res = new Response(), req = { body: { data: f.input }, userId: owner, aiStartedAt: Date.now(), aiTraceId: 'offline', res };
  await streamHandler(req, res);
  expect(res.writableEnded).toBe(true);
  const res2 = new Response();
  await resume({ params: { requestId: f.input.requestId }, userId: owner, aiStartedAt: Date.now(), res: res2 }, res2);
  const joined = res2.frames.join('');
  expect(joined).toContain('"finished":true');
  expect(joined).toContain('event: done');
  expect(res2.writableEnded).toBe(true);
});
test('resume is owner-bound and unknown turns are a structured 404, not a replay', async () => {
  const f = setup(), gate = deferred();
  f.state.conversationSyncStore.begin.mockReturnValue(gate.promise);
  const { streamHandler, resumeHandler: resume } = routes(f);
  const res = new Response(), req = { body: { data: f.input }, userId: owner, aiStartedAt: Date.now(), aiTraceId: 'offline', res };
  const pending = streamHandler(req, res);
  await flush();
  const stranger = new Response();
  await resume({ params: { requestId: f.input.requestId }, userId: 'someone-else', aiStartedAt: Date.now(), res: stranger }, stranger);
  expect(stranger.statusCode).toBe(404);
  expect(stranger.jsonValue.error).toMatchObject({ code: 'AI_TURN_NOT_LIVE' });
  const unknown = new Response();
  await resume({ params: { requestId: id() }, userId: owner, aiStartedAt: Date.now(), res: unknown }, unknown);
  expect(unknown.statusCode).toBe(404);
  expect(unknown.jsonValue.error).toMatchObject({ code: 'AI_TURN_NOT_LIVE' });
  gate.resolve({ token: 'offline-token' }); await flush(); await pending;
});

const frames = res => res.frames.filter(text => text.startsWith('event: ')).map(text => ({
  event: text.slice(7, text.indexOf('\n')), data: JSON.parse(text.split('data: ')[1]),
}));
const postReq = (f, res, input = f.input, userId = owner) => ({ body: { data: input }, userId,
  aiStartedAt: Date.now(), aiTraceId: 'offline', res });
const getReq = (f, res, query = {}, userId = owner) => ({ params: { requestId: f.input.requestId }, query, userId,
  aiStartedAt: Date.now(), aiTraceId: 'offline', res });

test('two subscribers on the same router receive live reasoning before provider completion; first POST disconnect resumes by stable sequence with one provider call', async () => {
  const f = setup(), providerGate = deferred(); let delta;
  f.input = { ...f.input, conversationId: undefined };
  f.provider.mockImplementation(async (_config, _messages, _tools, _options, onDelta) => { delta = onDelta; return providerGate.promise; });
  const r = routes(f), first = new Response(), pending = r.streamHandler(postReq(f, first), first);
  await flush(); expect(f.provider).toHaveBeenCalledTimes(1);
  const metadata = frames(first).find(frame => frame.event === 'turn').data;
  expect(metadata).toMatchObject({ contractVersion: 1, requestId: f.input.requestId, conversationId: f.conversationId, message: f.input.message, finished: false });
  const cursor = frames(first).filter(frame => frame.event !== 'turn').at(-1).data.streamSequence;
  first.destroyed = true; first.emit('close'); const stoppedAt = first.frames.length;
  const a = new Response(), b = new Response();
  r.resumeHandler(getReq(f, a, { since: String(cursor) }), a); r.resumeHandler(getReq(f, b), b);
  expect(frames(a)[0].data.conversationId).toBe(f.conversationId);
  delta({ type: 'reasoning', text: '先整理输入。' }); await flush();
  for (const res of [a, b]) {
    const live = frames(res).find(frame => frame.event === 'reasoning_delta');
    expect(live.data).toMatchObject({ round: 1, sequence: 1, mode: 'snapshot', text: '先整理输入。', provisional: true });
    expect(live.data.streamSequence).toBeGreaterThan(cursor); expect(live.data.streamAt).toEqual(expect.any(Number));
    expect(live.data.replay).toBeUndefined(); expect(res.writableEnded).toBe(false);
  }
  expect(frames(a).find(frame => frame.event === 'reasoning_delta').data).toEqual(frames(b).find(frame => frame.event === 'reasoning_delta').data);
  expect(first.frames.length).toBe(stoppedAt); expect(f.state.conversationStore.append).not.toHaveBeenCalled();
  const lastSeen = frames(a).filter(frame => frame.event !== 'turn').at(-1).data.streamSequence;
  a.destroyed = true; a.emit('close');
  await jest.advanceTimersByTimeAsync(130); delta({ type: 'reasoning', text: '再核对目标。' });
  const c = new Response(); r.resumeHandler(getReq(f, c, { since: String(lastSeen) }), c);
  const replay = frames(c).filter(frame => frame.event !== 'turn');
  expect(replay.every(frame => frame.data.streamSequence > lastSeen && frame.data.replay === true)).toBe(true);
  expect(replay.find(frame => frame.event === 'reasoning_delta').data.text).toBe('先整理输入。再核对目标。');
  providerGate.resolve(plain('正常答复')); await pending;
  for (const res of [b, c]) { expect(frames(res).at(-1)).toMatchObject({ event: 'done', data: { status: 200, data: { answer: '正常答复' } } }); expect(res.writableEnded).toBe(true); }
  expect(f.provider).toHaveBeenCalledTimes(1);
  const terminalCursor = frames(c).at(-1).data.streamSequence;
  for (let attempt = 0; attempt < 2; attempt++) {
    const replayDone = new Response(); r.resumeHandler(getReq(f, replayDone, { since: String(terminalCursor) }), replayDone);
    expect(frames(replayDone).map(frame => frame.event)).toEqual(['turn']); expect(replayDone.writableEnded).toBe(true);
    expect(frames(replayDone)[0].data).toMatchObject({ finished: true, lastSequence: terminalCursor });
    // helper 可据此 settle，不追加重复终态 UI，也不安排下一次重连。
    expect(frames(replayDone)[0].data.finished && frames(replayDone)[0].data.lastSequence <= terminalCursor).toBe(true);
  }
  expect(f.provider).toHaveBeenCalledTimes(1);
});

test('duplicate POST with conflicting input or replay cannot overwrite original metadata, cancel controller, or terminal frames', async () => {
  const f = setup(), gate = deferred(); f.provider.mockReturnValue(gate.promise);
  const r = routes(f), first = new Response(), pending = r.streamHandler(postReq(f, first), first);
  const run = jest.spyOn(f.state.requestGuard, 'run'); await flush();
  const follower = new Response(); r.resumeHandler(getReq(f, follower), follower);
  const conflicting = new Response(); await r.streamHandler(postReq(f, conflicting, { ...f.input, message: '别的内容' }), conflicting);
  expect(conflicting.jsonValue).toMatchObject({ status: 409, code: 'AI_REQUEST_BUSY' });
  const duplicate = new Response(); await r.streamHandler(postReq(f, duplicate), duplicate);
  expect(duplicate.jsonValue).toMatchObject({ status: 409, code: 'AI_REQUEST_BUSY' });
  expect(run).toHaveBeenCalledTimes(1); expect(f.provider).toHaveBeenCalledTimes(1);
  expect(frames(follower).some(frame => frame.event === 'error' || frame.event === 'done')).toBe(false);
  expect(frames(follower).filter(frame => frame.event === 'turn').every(frame => frame.data.message === f.input.message)).toBe(true);
  const cancel = new Response(); r.cancelHandler(getReq(f, cancel), cancel);
  expect(cancel.jsonValue.data.cancelAccepted).toBe(true);
  expect(f.state.conversationSyncStore.begin.mock.calls[0][5].signal.aborted).toBe(false); // preparation signal is already settled
  gate.resolve(plain('迟到内容')); await jest.advanceTimersByTimeAsync(1100); await pending;
  expect(frames(follower).at(-1).data.code).toBe('AI_REQUEST_CANCELLED'); expect(follower.writableEnded).toBe(true);
  const again = new Response(); r.cancelHandler(getReq(f, again), again); expect(again.jsonValue.data.cancelAccepted).toBe(false);
  const completedConflict = new Response(); await r.streamHandler(postReq(f, completedConflict, { ...f.input, message: '不同输入' }), completedConflict);
  expect(frames(completedConflict).at(-1).data.code).toBe('AI_REQUEST_CONFLICT');
  expect(run).toHaveBeenCalledTimes(2); expect(f.provider).toHaveBeenCalledTimes(1);
  const original = new Response(); r.resumeHandler(getReq(f, original), original);
  expect(frames(original).at(-1).data.code).toBe('AI_REQUEST_CANCELLED');
});

test('preparing duplicate POST immediately refuses without competing for admission; completed duplicate uses the real guard replay and does not replace retained live', async () => {
  const f = setup(), prep = deferred(); f.state.conversationSyncStore.begin.mockReturnValueOnce(prep.promise);
  const r = routes(f), first = new Response(), pending = r.streamHandler(postReq(f, first), first); await flush();
  const duplicate = new Response(); await r.streamHandler(postReq(f, duplicate, { ...f.input, message: '新内容' }), duplicate);
  expect(duplicate.jsonValue).toMatchObject({ status: 409, code: 'AI_REQUEST_BUSY', requestId: f.input.requestId });
  expect(duplicate.jsonValue).not.toHaveProperty('notAdmitted'); expect(duplicate.jsonValue).not.toHaveProperty('conversationId');
  expect(f.state.conversationSyncStore.begin).toHaveBeenCalledTimes(1); expect(f.state.requestGuard.fixtureExecutor).toBeDefined(); expect(f.provider).not.toHaveBeenCalled();
  prep.resolve({ token: 'owned' }); await pending;
  const saved = new Response(); r.resumeHandler(getReq(f, saved), saved); const original = frames(saved);
  const replay = new Response(); await r.streamHandler(postReq(f, replay), replay);
  expect(frames(replay).at(-1)).toMatchObject({ event: 'done', data: { status: 200, data: { answer: '你好，可以继续交流。' } } });
  expect(f.provider).toHaveBeenCalledTimes(1);
  const after = new Response(); r.resumeHandler(getReq(f, after), after); expect(frames(after)).toEqual(original);
  const conflict = new Response(); await r.streamHandler(postReq(f, conflict, { ...f.input, message: '不同输入' }), conflict);
  expect(frames(conflict).at(-1).data.code).toBe('AI_REQUEST_CONFLICT'); expect(f.provider).toHaveBeenCalledTimes(1);
});

test('same UUID under two owners has independent live content and cancellation on the same router', async () => {
  const f = setup(), other = fixture([plain('另一个回答')], { userId: 'other-owner', memoryStore: { list: jest.fn(async () => ({ files: [], warnings: [] })) } });
  other.state.requestGuard = createMemoryRequestGuard();
  other.state.conversationSyncStore = { begin: jest.fn(async () => ({ token: 'other-token' })), update: jest.fn(async () => {}) };
  const gateA = deferred(), gateB = deferred(); f.provider.mockReturnValue(gateA.promise); other.provider.mockReturnValue(gateB.promise);
  const chat = jest.fn((userId, ...args) => (userId === owner ? f.service : other.service).chat(userId, ...args));
  const r = routes({ service: { chat } }), a = new Response(), b = new Response();
  const pendingA = r.streamHandler(postReq(f, a), a);
  const otherInput = { ...f.input, conversationId: other.conversationId, message: '另一账号原话' };
  const pendingB = r.streamHandler(postReq(f, b, otherInput, 'other-owner'), b); await flush();
  const viewA = new Response(), viewB = new Response(); r.resumeHandler(getReq(f, viewA), viewA); r.resumeHandler(getReq(f, viewB, {}, 'other-owner'), viewB);
  expect(frames(viewA)[0].data).toMatchObject({ conversationId: f.conversationId, message: '你好' });
  expect(frames(viewB)[0].data).toMatchObject({ conversationId: other.conversationId, message: '另一账号原话' });
  const stranger = new Response(); r.resumeHandler(getReq(f, stranger, {}, 'stranger'), stranger); expect(stranger.statusCode).toBe(404);
  const cancel = new Response(); r.cancelHandler(getReq(f, cancel), cancel); expect(cancel.jsonValue.data.cancelAccepted).toBe(true);
  gateA.resolve(plain('迟到')); gateB.resolve(plain('另一个回答')); await jest.advanceTimersByTimeAsync(1100); await Promise.all([pendingA, pendingB]);
  expect(frames(viewA).at(-1).data.code).toBe('AI_REQUEST_CANCELLED'); expect(frames(viewB).at(-1).data).toMatchObject({ status: 200, data: { answer: '另一个回答' } });
  expect(f.provider).toHaveBeenCalledTimes(1); expect(other.provider).toHaveBeenCalledTimes(1);
  expect(viewA.frames.join('')).not.toContain('另一个回答'); expect(viewB.frames.join('')).not.toContain('AI_REQUEST_CANCELLED');
});

test('router recovery after 300+ activity frames retains latest reasoning per round and original sequence/time including terminal', async () => {
  const gate = deferred(); let emit;
  const chat = jest.fn(async (_owner, input, send) => { emit = send; send('turn', { requestId: input.requestId, conversationId: 'owned' }); return gate.promise; });
  const f = { service: { chat }, input: { requestId: id(), message: '原话' } }, r = routes(f), first = new Response();
  const pending = r.streamHandler(postReq(f, first), first);
  emit('reasoning_status', { round: 1, state: 'working', elapsedMs: 50 });
  emit('reasoning_delta', { round: 1, sequence: 1, mode: 'snapshot', text: '早期' });
  for (let i = 0; i < 350; i++) emit('status', { stage: 'running', i });
  emit('reasoning_delta', { round: 1, sequence: 2, mode: 'snapshot', text: '最新快照' });
  emit('reasoning_delta', { round: 2, sequence: 1, mode: 'snapshot', text: '下一轮' });
  const latest = frames(first).findLast(frame => frame.event === 'reasoning_delta' && frame.data.round === 1);
  first.destroyed = true; first.emit('close'); const resumed = new Response(); r.resumeHandler(getReq(f, resumed), resumed);
  const replay = frames(resumed).filter(frame => frame.event !== 'turn');
  expect(replay.filter(frame => frame.event === 'status')).toHaveLength(300);
  expect(replay.filter(frame => frame.event === 'reasoning_delta').map(frame => frame.data.text)).toEqual(['最新快照', '下一轮']);
  expect(replay.find(frame => frame.event === 'reasoning_delta' && frame.data.round === 1).data).toEqual({ ...latest.data, replay: true });
  expect(replay.map(frame => frame.data.streamSequence)).toEqual([...replay.map(frame => frame.data.streamSequence)].sort((a, b) => a - b));
  gate.resolve({ answer: '结果' }); await pending;
  const terminal = frames(resumed).at(-1); expect(terminal.data).toMatchObject({ status: 200, data: { answer: '结果' }, streamSequence: 355 });
  const completed = new Response(); r.resumeHandler(getReq(f, completed, { since: String(terminal.data.streamSequence - 1) }), completed);
  expect(frames(completed).map(frame => frame.event)).toEqual(['turn', 'done']);
  expect(frames(completed).at(-1).data).toEqual({ ...terminal.data, replay: true }); expect(completed.writableEnded).toBe(true); expect(chat).toHaveBeenCalledTimes(1);
});

test('GET sends ping, rotates at 60s without cancelling execution, and close/error/backpressure remove transport listeners and timers', async () => {
  const f = setup(), gate = deferred(); f.provider.mockReturnValue(gate.promise);
  // 本文件内存 executor 不实现续租 SQL；测试长连接轮换时明确延长本地租约。
  f.state.requestGuard = createRequestGuard({ executor: f.state.requestGuard.fixtureExecutor, leaseMs: 180000, heartbeatMs: 0 });
  const r = routes(f), first = new Response(), pending = r.streamHandler(postReq(f, first), first); await flush();
  const baseline = jest.getTimerCount(), rotating = new Response(); r.resumeHandler(getReq(f, rotating), rotating);
  expect(jest.getTimerCount()).toBe(baseline + 2);
  await jest.advanceTimersByTimeAsync(15000); expect(rotating.frames).toContain(': ping\n\n');
  await jest.advanceTimersByTimeAsync(45000); expect(rotating.writableEnded).toBe(true); expect(jest.getTimerCount()).toBe(baseline);
  expect(rotating.listenerCount('close')).toBe(0); expect(rotating.listenerCount('error')).toBe(0);
  const stopped = rotating.frames.length;
  for (const mode of ['close', 'error', 'backpressure', 'throw']) {
    const res = new Response();
    if (mode === 'backpressure') res.write = text => { res.frames.push(text); return false; };
    if (mode === 'throw') res.write = () => { throw Error('closed socket'); };
    r.resumeHandler(getReq(f, res), res);
    if (mode === 'close') { res.destroyed = true; res.emit('close'); }
    if (mode === 'error') res.emit('error', Error('socket error'));
    expect(res.listenerCount('close')).toBe(0); expect(res.listenerCount('error')).toBe(0); expect(jest.getTimerCount()).toBe(baseline);
    if (mode !== 'close') expect(res.writableEnded).toBe(true);
  }
  const finalView = new Response(); r.resumeHandler(getReq(f, finalView), finalView);
  gate.resolve(plain('正常完成')); await pending;
  expect(rotating.frames.length).toBe(stopped); expect(finalView.writableEnded).toBe(true);
  expect(finalView.listenerCount('close')).toBe(0); expect(finalView.listenerCount('error')).toBe(0); expect(jest.getTimerCount()).toBe(0);
  expect(await f.state.requestGuard.get(owner, f.input.requestId)).toMatchObject({ status: 'completed' });
});

test.each(['-1', '1.5', 'NaN', '', '1e3', '9007199254740992', ['0'], { since: '0' }])('GET rejects invalid since without attaching: %j', async since => {
  const f = setup(), r = routes(f), res = new Response();
  r.resumeHandler(getReq(f, res, { since }), res);
  expect(res.statusCode).toBe(400); expect(res.jsonValue.error.code).toBe('AI_TURN_CURSOR_INVALID'); expect(res.frames).toEqual([]);
});

test('unowned input conversationId never appears in GET metadata; default and no-sync open publish reliable conversationId', async () => {
  const f = setup(), gate = deferred(), unownedConversation = id(); f.state.conversationSyncStore.begin.mockReturnValue(gate.promise);
  const r = routes(f), first = new Response(), pending = r.streamHandler(postReq(f, first, { ...f.input, conversationId: unownedConversation }), first);
  await flush(); const observer = new Response(); r.resumeHandler(getReq(f, observer), observer);
  expect(frames(observer)[0].data.conversationId).toBeNull(); expect(observer.frames.join('')).not.toContain(unownedConversation);
  gate.resolve({ token: 'owned-token' }); await pending; // mocked begin is the ownership authority in this test
  const rejected = setup(); rejected.state.conversationSyncStore.begin.mockRejectedValue(new AiError('会话不存在', 404, 'AI_CONVERSATION_EXPIRED'));
  const rr = routes(rejected), badPost = new Response(); await rr.streamHandler(postReq(rejected, badPost, { ...rejected.input, conversationId: unownedConversation }), badPost);
  const badResume = new Response(); rr.resumeHandler(getReq(rejected, badResume), badResume);
  expect(frames(badResume)[0].data.conversationId).toBeNull(); expect(badResume.frames.join('')).not.toContain(unownedConversation);
  expect(rejected.provider).not.toHaveBeenCalled(); expect(frames(badResume).at(-1).data.code).toBe('AI_CONVERSATION_EXPIRED');
  const noSync = setup(), providerGate = deferred(); noSync.state.conversationSyncStore = null; noSync.provider.mockReturnValue(providerGate.promise);
  noSync.input.conversationId = undefined;
  const r2 = routes(noSync), res = new Response(), pending2 = r2.streamHandler(postReq(noSync, res), res); await flush();
  expect(frames(res).find(frame => frame.event === 'turn').data.conversationId).toBe(noSync.conversationId);
  const attached = new Response(); r2.resumeHandler(getReq(noSync, attached), attached); expect(frames(attached)[0].data.conversationId).toBe(noSync.conversationId);
  providerGate.resolve(plain('正常完成')); await pending2;
});

test('router attach TTL starts at terminal completion, preserves long-running turns beyond TTL and emits one terminal before immediate end', async () => {
  const f = setup(), gate = deferred(); f.provider.mockReturnValue(gate.promise);
  const r = routes(f, { liveTurnOptions: { ttlMs: 50 } }), first = new Response(), pending = r.streamHandler(postReq(f, first), first); await flush();
  await jest.advanceTimersByTimeAsync(1000);
  const stillRunning = new Response(); r.resumeHandler(getReq(f, stillRunning), stillRunning); expect(stillRunning.headers['Content-Type']).toContain('text/event-stream');
  gate.resolve(plain('完成')); await pending;
  const postTerminal = frames(first).at(-1), terminal = frames(stillRunning).at(-1);
  expect(terminal).toEqual(postTerminal); expect(terminal.event).toBe('done'); expect(stillRunning.writableEnded).toBe(true);
  await jest.advanceTimersByTimeAsync(49); const retained = new Response(); r.resumeHandler(getReq(f, retained), retained);
  expect(frames(retained).at(-1).data).toEqual({ ...terminal.data, replay: true }); expect(retained.writableEnded).toBe(true);
  await jest.advanceTimersByTimeAsync(1); const expired = new Response(); r.resumeHandler(getReq(f, expired), expired);
  expect(expired.statusCode).toBe(404); expect(expired.frames).toEqual([]); expect(expired.jsonValue.error.code).toBe('AI_TURN_NOT_LIVE');
  expect(f.provider).toHaveBeenCalledTimes(1); expect(jest.getTimerCount()).toBe(0);
});

test('POST backpressure closes only the connection; later GET still receives reasoning and terminal without a second provider', async () => {
  const f = setup(), gate = deferred(); let delta;
  f.provider.mockImplementation(async (_config, _messages, _tools, _options, onDelta) => { delta = onDelta; return gate.promise; });
  const r = routes(f), first = new Response(); first.write = text => { first.frames.push(text); return false; };
  const pending = r.streamHandler(postReq(f, first), first); await flush(); expect(first.writableEnded).toBe(true);
  expect(first.listenerCount('close')).toBe(0); expect(first.listenerCount('error')).toBe(0);
  const observer = new Response(); r.resumeHandler(getReq(f, observer), observer);
  delta({ type: 'reasoning', text: '正在继续。' }); expect(frames(observer).find(frame => frame.event === 'reasoning_delta').data.text).toBe('正在继续。');
  gate.resolve(plain('正常完成')); await pending; expect(frames(observer).at(-1).event).toBe('done'); expect(observer.writableEnded).toBe(true);
  expect(f.provider).toHaveBeenCalledTimes(1); expect(jest.getTimerCount()).toBe(0);
});
