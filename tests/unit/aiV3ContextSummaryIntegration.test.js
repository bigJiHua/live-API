// V3 行为锁定（PLAN_AI_V4_CHAT_CAPTURE_20261122）：本套件锁定 persistTransactionBatch 路径的
// summary 调度时序；带金额记账原话现由 V4 管道接管（不经过该分支）。套件级关闭短路锁定 V3 回归。
process.env.AI_V4_CAPTURE_IN_CHAT = '0';
jest.mock('../../src/common/config/db', () => ({ execute: jest.fn(() => { throw new Error('Public DB forbidden'); }) }));
const { fixture, final, calls, now, id } = require('../fixtures/aiV3MemoryFixture');
const { createMemoryRequestGuard } = require('../helpers/aiRequestFixture');
const { createV3Service } = require('../../src/modules/ai/service/orchestration/v3Service');

const owner = 'offline-memory-owner';
const target = { sourceUserMessageId: 11, assistantMessageId: 12, turnId: 'old-request-1',
  user: '之前的问题', answer: '之前的结论', status: 'completed', sourceDate: '2026-11-08' };
function withCoverage(f) {
  f.state.config.contextSummaryModelEnabled = true;
  f.state.conversationStore.advanceContextSummary = jest.fn(async () => ({
    summary: { version: 1, truncated: true, items: [{ text: '之前的问题；答：之前的结论', sourceDate: '2026-11-08', status: 'completed' }] },
    pendingDigestTargets: [target], omittedTurns: [target], coverage: { pending: false } }));
}
const noMemory = () => ({ list: jest.fn(async () => ({ files: [], count: 0, warnings: [] })) });
const drain = () => new Promise(resolve => setImmediate(resolve));

function chatFixture({ failCommit = false, disabled = false } = {}) {
  const order = [], enqueue = jest.fn(async (...args) => { order.push('enqueue'); return { queued: args[2].length }; });
  const f = fixture([final({ answer: '你好' })], { memoryStore: noMemory(), contextSummaryService: { enqueue, close: jest.fn() } });
  withCoverage(f);
  if (disabled) f.state.config.contextSummaryModelEnabled = false;
  const originalGuard = f.state.requestGuard.run;
  f.state.requestGuard.run = async (...args) => { const result = await originalGuard(...args); order.push('guard-completed'); return result; };
  const originalAppend = f.state.conversationStore.append;
  f.state.conversationStore.append = jest.fn(async (...args) => {
    expect(enqueue).not.toHaveBeenCalled();
    const conn = args[3];
    conn.commit.mockImplementation(async () => {
      expect(enqueue).not.toHaveBeenCalled();
      if (failCommit) throw new Error('commit failed');
      order.push('commit');
    });
    return originalAppend(...args);
  });
  return { f, order, enqueue };
}

test('automatic summary is scheduled after commit and durable guard completion', async () => {
  const { f, order, enqueue } = chatFixture();
  const result = await f.send('你好');
  await drain();
  expect(result.answer).toBeTruthy();
  expect(f.state.conversationStore.advanceContextSummary).toHaveBeenCalledTimes(1);
  expect(order.indexOf('commit')).toBeLessThan(order.indexOf('guard-completed'));
  expect(order.indexOf('guard-completed')).toBeLessThan(order.indexOf('enqueue'));
  expect(enqueue).toHaveBeenCalledWith(owner, f.conversationId, [
    { assistantMessageId: 12, sourceUserMessageId: 11, originRequestId: 'old-request-1' }]);
  expect(enqueue.mock.calls[0][2][0]).not.toHaveProperty('user');
  expect(enqueue.mock.calls[0][2][0]).not.toHaveProperty('answer');
});

test('a commit failure never schedules a background paid summary', async () => {
  const { f, enqueue } = chatFixture({ failCommit: true });
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await expect(f.send('你好')).rejects.toThrow();
    await drain();
    expect(enqueue).not.toHaveBeenCalled();
  } finally { quiet.mockRestore(); }
});

test('summary disabled still advances deterministic coverage without an extra call', async () => {
  const { f, enqueue } = chatFixture({ disabled: true });
  await f.send('你好'); await drain();
  expect(f.state.conversationStore.advanceContextSummary).toHaveBeenCalledTimes(1);
  expect(enqueue).not.toHaveBeenCalled();
});

test('replaying a durable chat receipt does not trigger another summary job', async () => {
  const { f, enqueue } = chatFixture();
  const guard = createMemoryRequestGuard({ clock: () => now().getTime() });
  f.state.requestGuard = { ...guard,
    saveV3Recovery: async (_conn, userId, requestId, result) => guard.saveV3Recovery(guard.fixtureExecutor, userId, requestId, result) };
  const request = { requestId: id(), conversationId: f.conversationId, message: '你好', consent: true };
  const result = await f.service.chat(owner, request); await drain();
  const callsBefore = f.provider.mock.calls.length;
  expect(enqueue).toHaveBeenCalledTimes(1);
  expect((await f.service.chat(owner, request)).answer).toBe(result.answer);
  await drain();
  expect(f.provider).toHaveBeenCalledTimes(callsBefore);
  expect(enqueue).toHaveBeenCalledTimes(1);
  expect(f.state.conversationStore.advanceContextSummary).toHaveBeenCalledTimes(1);
});

test('the transaction persistence branch also schedules summary only after its commit', async () => {
  const events = [], enqueue = jest.fn(async () => { events.push('enqueue'); return { queued: 1 }; });
  const f = fixture([calls('list_choices', { domain: 'finance' }), (_config, messages) => {
    const result = JSON.parse(messages.findLast(message => message.role === 'tool').content);
    return final({ answer: '已整理草稿，请核对。', proposal: { kind: 'transaction.create', fields: {
      direction: 0, amount: '8.50', currency: 'CNY', transDate: '2026-11-08',
      accountRef: result.choices.cards[0].ref, categoryRef: result.choices.categories[0].ref,
      payMethod: '微信', remark: '零食' }, evidence: { sourceTurn: 0, quote: '8.5' } } });
  }], { memoryStore: noMemory(), contextSummaryService: { enqueue, close() {} } });
  withCoverage(f);
  const persist = f.legacy.persistTransactionBatch.getMockImplementation();
  f.legacy.persistTransactionBatch.mockImplementation(async (...args) => {
    expect(enqueue).not.toHaveBeenCalled();
    const result = await persist(...args);
    events.push('transaction-commit');
    return result;
  });
  await f.send('今天买零食8.5元，农业银行7476支付'); await drain();
  expect(f.legacy.persistTransactionBatch).toHaveBeenCalledTimes(1);
  expect(events).toEqual(['transaction-commit', 'enqueue']);
});
