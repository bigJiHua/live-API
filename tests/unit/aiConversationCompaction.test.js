const { selectBudgetedHistory } = require('../../src/modules/ai/service/orchestration/modelContext');
const { createV3Service } = require('../../src/modules/ai/service/orchestration/v3Service');

const HISTORY = [];
for (let index = 1; index <= 8; index += 1) {
  const requestId = `req_${index * 10}`, sentAt = index * 1000;
  HISTORY.push({ role: 'user', content: `第${index}问`, messageId: index * 10 - 1,
    sourceUserMessageId: index * 10 - 1, turnId: requestId, requestId, sentAt });
  HISTORY.push({ role: 'assistant', content: `第${index}答`, messageId: index * 10,
    assistantMessageId: index * 10, sourceUserMessageId: index * 10 - 1, turnId: requestId, requestId, sentAt });
}
const cursor = { version: 1, sentAt: 6000, sourceUserMessageId: 59 };

function fixture({ turns = 8, siteEnabled = true, alreadyCompacted = false, pending = false } = {}) {
  const selected = selectBudgetedHistory(HISTORY.slice(0, turns * 2), { budget: 10000,
    compactedBefore: turns > 3 ? cursor : null });
  const plan = { compacted: turns > 3, cursor: turns > 3 ? cursor : null,
    messageId: turns > 3 ? 59 : null, totalTurns: turns, compactedTurns: Math.max(0, turns - 3), keptRecentTurns: 3 };
  const conversationStore = {
    prepareCompaction: jest.fn().mockResolvedValue(plan),
    setCompaction: jest.fn(async (_owner, _id, boundary, options) => {
      await options.assertInactive();
      return { messageId: boundary.sourceUserMessageId, cursor: boundary, alreadyCompacted,
        summary: null, omittedTurns: selected.omitted, pendingDigestTargets: selected.omitted,
        coverage: { processedSources: selected.omitted.length, pending, truncated: pending } };
    }),
  };
  const provider = jest.fn(), enqueue = jest.fn().mockResolvedValue({ queued: selected.omitted.length }), close = jest.fn();
  const summary = { enqueue, close };
  const legacyService = { getRuntime: () => ({ conversationStore,
    config: { mode: 'deepseek', dataSource: 'user-readonly', contextSummaryModelEnabled: siteEnabled,
      baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', apiKey: 'fixture-key' } }) };
  const service = createV3Service({ legacyService, provider, executor: { execute: jest.fn().mockResolvedValue([[]]) },
    callLog: { record: jest.fn() }, contextSummaryService: summary });
  return { service, conversationStore, provider, enqueue, close, legacyService };
}

test('the first retained user source boundary keeps three complete pairs and omits five', () => {
  const selected = selectBudgetedHistory(HISTORY, { budget: 10000, compactedBefore: cursor });
  expect(selected.turns.map(turn => turn.sourceUserMessageId)).toEqual([59, 69, 79]);
  expect(selected.omitted.map(turn => turn.sourceUserMessageId)).toEqual([9, 19, 29, 39, 49]);
  expect(selected.omitted.map(turn => turn.assistantMessageId)).toEqual([10, 20, 30, 40, 50]);
  expect(selected.turns.every(turn => turn.answer)).toBe(true);
});

test('a chronological cursor does not use assistant persistence IDs for membership', () => {
  const reversed = structuredClone(HISTORY);
  reversed[0].messageId = reversed[0].sourceUserMessageId = 999;
  reversed[1].messageId = reversed[1].assistantMessageId = 1000;
  reversed[1].sourceUserMessageId = 999;
  const selected = selectBudgetedHistory(reversed, { budget: 10000, compactedBefore: cursor });
  expect(selected.omitted[0].sourceUserMessageId).toBe(999);
  expect(selected.turns).toHaveLength(3);
});

test('without a watermark history budgeting remains unchanged', () => {
  expect(selectBudgetedHistory(HISTORY, { budget: 40 })).toEqual(selectBudgetedHistory(HISTORY, { budget: 40, compactedBefore: null }));
});

test('manual compaction uses the atomic store result and correct exclusive cursor', async () => {
  const f = fixture();
  const result = await f.service.compactConversation('owner-1', 'conversation-1');
  expect(f.conversationStore.prepareCompaction).toHaveBeenCalledWith('owner-1', 'conversation-1', { keepRecentTurns: 3 });
  expect(f.conversationStore.setCompaction).toHaveBeenCalledWith('owner-1', 'conversation-1', cursor,
    expect.objectContaining({ assertInactive: expect.any(Function), scrub: expect.any(Function) }));
  expect(result).toMatchObject({ compacted: true, watermarkMessageId: 59, compactedTurns: 5, keptRecentTurns: 3, digestQueued: 5 });
  expect(f.enqueue).toHaveBeenCalledWith('owner-1', 'conversation-1', expect.arrayContaining([
    { assistantMessageId: 10, sourceUserMessageId: 9, originRequestId: 'req_10' },
    { assistantMessageId: 50, sourceUserMessageId: 49, originRequestId: 'req_50' },
  ]));
  expect(f.enqueue.mock.calls[0][2]).toHaveLength(5);
  expect(f.provider).not.toHaveBeenCalled();
});

test('summary off never admits background work while deterministic compaction still works', async () => {
  const f = fixture({ siteEnabled: false });
  const result = await f.service.compactConversation('owner-1', 'conversation-1');
  expect(result.digestQueued).toBe(0);
  expect(result.compactedTurns).toBe(5);
  expect(f.enqueue).not.toHaveBeenCalled();
  expect(f.provider).not.toHaveBeenCalled();
});

test('short history does not write a watermark or queue work', async () => {
  const f = fixture({ turns: 3 });
  expect(await f.service.compactConversation('owner-1', 'conversation-1')).toMatchObject({ compacted: false, keptRecentTurns: 3 });
  expect(f.conversationStore.setCompaction).not.toHaveBeenCalled();
  expect(f.enqueue).not.toHaveBeenCalled();
});

test('a stale compaction reports the store CAS decision and pending coverage truthfully', async () => {
  const f = fixture({ alreadyCompacted: true, pending: true });
  const result = await f.service.compactConversation('owner-1', 'conversation-1');
  expect(result).toMatchObject({ alreadyCompacted: true, coverage: { pending: true } });
});

test('backend activity blocks manual compaction even if another client button is enabled', async () => {
  const f = fixture();
  const state = f.legacyService.getRuntime();
  state.conversationSyncStore = {};
  f.legacyService.getRuntime = () => state;
  const execute = jest.fn().mockResolvedValue([[{ request_id: 'active' }]]);
  const service = createV3Service({ legacyService: f.legacyService, executor: { execute },
    contextSummaryService: { enqueue: f.enqueue }, callLog: { record: jest.fn() } });
  await expect(service.compactConversation('owner-1', 'conversation-1')).rejects.toMatchObject({ code: 'AI_REQUEST_BUSY' });
  expect(f.conversationStore.prepareCompaction).not.toHaveBeenCalled();
  expect(f.enqueue).not.toHaveBeenCalled();
});

test('invalid retention settings stop before any write', async () => {
  const f = fixture();
  await expect(f.service.compactConversation('owner-1', 'conversation-1', { keepRecentTurns: 0 }))
    .rejects.toMatchObject({ code: 'AI_REQUEST_INVALID' });
  expect(f.conversationStore.setCompaction).not.toHaveBeenCalled();
});

test('closing V3 closes its background summary queue', async () => {
  const f = fixture();
  await f.service.close();
  expect(f.close).toHaveBeenCalledTimes(1);
});
