jest.mock('../../src/common/config/db', () => ({ execute: jest.fn(() => { throw new Error('Real database forbidden'); }) }));
jest.mock('../../src/modules/ai/service/core/deepseek', () => ({ deepseekChat: jest.fn(() => { throw new Error('Real provider forbidden'); }) }));
const { createConversationStore } = require('../../src/modules/ai/service/conversation/conversations');
const { selectHistoryTurns } = require('../../src/modules/ai/service/conversation/historyContext');
const { selectBudgetedHistory, buildContextSummaryState, buildContextSummaryItem, redactContextData } = require('../../src/modules/ai/service/orchestration/modelContext');
const { contextCursorForSource, compareContextCursors } = require('../../src/modules/ai/service/conversation/contextCursor');

const OWNER = 'owner-A', CHAT = 'chat-A';
const stamp = row => row.meta?.sentAt || row.turn_sent_at || (row.created_at ? new Date(row.created_at).getTime() : 0);
const compare = (a, b) => stamp(a) - stamp(b) || a.id - b.id;
const turnKey = row => row.meta?.turnId || row.meta?.requestId || row.meta?.failure?.requestId;
function pair(index, overrides = {}) {
  const id = index * 10 - 1, sentAt = 1795000000000 + index * 1000, turnId = `turn_${index}`;
  return [
    { id, conversation_id: CHAT, user_id: OWNER, role: 'user', content: `问题${index}`, created_at: null, meta: { turnId, sentAt }, ...overrides.user },
    { id: id + 1, conversation_id: CHAT, user_id: OWNER, role: 'assistant', content: `答案${index}`, created_at: null,
      meta: { turnId, sentAt }, ...overrides.assistant },
  ];
}

// Row-driven SQL double: reads derive from current persisted rows, not canned
// selector results. It models owned scope, topic tuples, source/reply joins,
// JSON_SET receipts and transaction row-lock serialization without any DB I/O.
function fixture(rows, { legacyColumn = false } = {}) {
  let data = structuredClone(rows), legacy = null, tail = Promise.resolve();
  const calls = [], connections = [];
  const scoped = (conversationId, owner) => data.filter(row => row.conversation_id === conversationId && row.user_id === owner);
  const topic = (conversationId, owner) => scoped(conversationId, owner)
    .filter(row => row.role === 'user' && row.meta?.topicBoundary?.version === 1
      && row.meta.topicBoundary.kind === 'explicit-reset' && row.meta.topicBoundary.turnId === turnKey(row)).sort(compare).at(-1);
  const current = (conversationId, owner) => {
    const boundary = topic(conversationId, owner);
    return scoped(conversationId, owner).filter(row => !boundary || compare(row, boundary) >= 0);
  };
  const replyFor = source => {
    const owned = scoped(source.conversation_id, source.user_id);
    const following = owned.filter(row => row.id > source.id).sort((a, b) => a.id - b.id)[0];
    return owned.filter(row => row.role === 'assistant' && !row.meta?.standalone &&
      (row.meta?.sourceUserMessageId != null ? Number(row.meta.sourceUserMessageId) === source.id
        : turnKey(source) ? turnKey(source) === turnKey(row) : following?.id === row.id))
      .sort((a, b) => a.id - b.id).at(-1);
  };
  async function execute(raw, params = []) {
    const sql = raw.replace(/\s+/g, ' ').trim(); calls.push([sql, params]);
    if (/^(CREATE|ALTER|DROP|DELETE|INSERT)\b/.test(sql)) throw new Error(`Forbidden SQL: ${sql}`);
    if (/^(SELECT id, latest_draft_id|SELECT id FROM ai_conversation)/.test(sql)) {
      return [[...(params[0] === CHAT && params[1] === OWNER ? [{ id: CHAT }] : [])]];
    }
    if (sql.startsWith('SELECT context_compacted_message_id')) {
      if (!legacyColumn) throw Object.assign(new Error('Optional column absent'), { code: 'ER_BAD_FIELD_ERROR' });
      return [[{ context_compacted_message_id: legacy }]];
    }
    if (sql.startsWith('UPDATE ai_conversation SET context_compacted_message_id')) {
      if (!legacyColumn) throw Object.assign(new Error('Optional column absent'), { code: 'ER_BAD_FIELD_ERROR' });
      if (params[1] !== CHAT || params[2] !== OWNER) return [{ affectedRows: 0 }];
      legacy = params[0]; return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('UPDATE ai_message SET meta = JSON_SET')) {
      expect(sql).toContain('WHERE conversation_id = ? AND user_id = ? AND id = ? AND role = \'user\'');
      const row = data.find(row => row.conversation_id === params[1] && row.user_id === params[2] && row.id === params[3] && row.role === 'user');
      if (!row) return [{ affectedRows: 0 }];
      const key = sql.includes("'$.contextCompression'") ? 'contextCompression' : 'contextSummaryCoverage';
      row.meta = { ...row.meta, [key]: JSON.parse(params[0]) }; return [{ affectedRows: 1 }];
    }
    expect(sql).toMatch(/(?:ai_message\.)?conversation_id = \? AND (?:ai_message\.)?user_id = \?|source\.conversation_id = \? AND source\.user_id = \?/);
    const [conversationId, owner] = params;
    const active = current(conversationId, owner), users = active.filter(row => row.role === 'user');
    if (sql.startsWith('SELECT COUNT(*) AS total')) return [[{ total: users.length }]];
    if (sql.includes('LEFT JOIN ai_message reply')) {
      expect(sql).toContain('candidate.conversation_id = ai_message.conversation_id AND candidate.user_id = ai_message.user_id');
      const bounded = sql.includes('AND 1 = 0') ? [] : users.filter(row => compare(row, { id: params[3], turn_sent_at: params[2] }) < 0);
      const scope = sql.includes('AND 1 = 0') ? params[2] : params[4];
      const pending = bounded.filter(row => {
        const receipt = row.meta?.contextSummaryCoverage, reply = replyFor(row);
        return receipt?.scope !== scope || reply && (Number(receipt.assistantMessageId) !== reply.id
          || (receipt.digest || '') !== (reply.meta?.turnDigest || ''));
      }).sort(compare);
      return sql.startsWith('SELECT COUNT(*) AS pending') ? [[{ pending: pending.length }]]
        : [pending.slice(0, params.at(-1)).map(row => ({ id: row.id }))];
    }
    if (sql.includes('FROM ai_message source JOIN ai_message reply')) {
      expect(sql).toContain('candidate.conversation_id = source.conversation_id AND candidate.user_id = source.user_id');
      expect(sql).not.toContain('source.id + 1');
      const ids = params.slice(2);
      return [users.filter(row => ids.includes(row.id)).flatMap(row => {
        const reply = replyFor(row); return reply ? [{ ...structuredClone(reply), source_user_message_id: row.id }] : [];
      })];
    }
    if (sql.includes('AND id IN (')) return [structuredClone(users.filter(row => params.slice(2).includes(row.id)).sort(compare))];
    if (sql.includes('AND id = ? AND role = \'user\'')) return [structuredClone(users.filter(row => row.id === params[2]))];
    if (sql.includes('ORDER BY id ASC LIMIT 1')) {
      const boundary = topic(conversationId, owner), anchor = users.sort((a, b) => a.id - b.id)[0];
      return [[...(anchor ? [{ ...structuredClone(anchor), topic_boundary: boundary ? {
        version: 1, kind: 'explicit-reset', turnId: turnKey(boundary), messageId: boundary.id, sentAt: stamp(boundary),
      } : null }] : [])]];
    }
    if (sql.includes("JSON_EXTRACT(meta, '$.contextSummary') IS NOT NULL")) {
      return [structuredClone(active.filter(row => row.role === 'assistant' && !row.meta?.standalone && row.meta?.contextSummary).sort(compare).reverse())];
    }
    if (sql.includes('recent_user')) {
      const boundary = users.sort(compare).slice(-params[4])[0];
      return [structuredClone(active.filter(row => !row.meta?.standalone && boundary && compare(row, boundary) >= 0).sort(compare).reverse())];
    }
    if (sql.includes("role = 'user'") && sql.endsWith('LIMIT ?')) {
      return [structuredClone(users.sort(compare).reverse().slice(0, params[2]))];
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  }
  const executor = { execute: jest.fn(execute), getConnection: jest.fn(async () => {
    let releaseLock, held = false, snapshot;
    const previous = tail; tail = new Promise(resolve => { releaseLock = resolve; });
    const connection = {
      beginTransaction: jest.fn(async () => { await previous; held = true; snapshot = structuredClone(data); }),
      execute: jest.fn(execute), commit: jest.fn(async () => {}),
      rollback: jest.fn(async () => { data = snapshot; }),
      release: jest.fn(() => { if (held) releaseLock(); }),
    }; connections.push(connection); return connection;
  }) };
  return { store: createConversationStore({ executor }), executor, connections, calls,
    get rows() { return data; }, replyFor, topic, current };
}
const sources = count => Array.from({ length: count }, (_, index) => pair(index + 1)).flat();
const scrub = value => String(value).replaceAll('SECRET', '[redacted]');

test('real store row projection supplies complete source and assistant IDs, and 8 keep3 compresses exactly five', async () => {
  const f = fixture(sources(8));
  const history = (await f.store.open(OWNER, CHAT, { historyLimit: 12 })).history;
  expect(history.filter(row => row.role === 'assistant').map(row => [row.sourceUserMessageId, row.assistantMessageId, row.messageId]))
    .toEqual(Array.from({ length: 8 }, (_, i) => [i * 10 + 9, i * 10 + 10, i * 10 + 10]));
  const plan = await f.store.prepareCompaction(OWNER, CHAT, { keepRecentTurns: 3 });
  expect(plan).toMatchObject({ compacted: true, totalTurns: 8, compactedTurns: 5, keptRecentTurns: 3, messageId: 59 });
  const assertInactive = jest.fn();
  const saved = await f.store.setCompaction(OWNER, CHAT, plan.cursor, { assertInactive, scrub });
  expect(assertInactive).toHaveBeenCalledWith(f.connections[0]);
  expect(saved.coverage).toMatchObject({ processedSources: 5, coveredSources: 5, pending: 0 });
  expect(saved.pendingDigestTargets.map(turn => [turn.sourceUserMessageId, turn.assistantMessageId])).toEqual([[9, 10], [19, 20], [29, 30], [39, 40], [49, 50]]);
  const selected = selectBudgetedHistory(history, { budget: 12000, compactedBefore: saved.cursor });
  expect(selected.turns.map(turn => [turn.user, turn.answer])).toEqual([['问题6', '答案6'], ['问题7', '答案7'], ['问题8', '答案8']]);
  expect(selected.omitted).toHaveLength(5);
  expect(await f.store.loadContextSummary(OWNER, CHAT)).toEqual(saved.summary);
  expect(Object.keys(saved.summary.items[0]).sort()).toEqual(['sourceDate', 'status', 'text']);
  expect(f.rows).toHaveLength(16);
});

test('late out-of-order persistence and equal timestamps use USER source tuple, not assistant IDs', async () => {
  const rows = sources(8);
  rows[0].id = 999; rows[1].id = 1000;
  rows[1].meta.sourceUserMessageId = 999;
  rows[10].meta.sentAt = rows[8].meta.sentAt;
  const f = fixture(rows, { legacyColumn: true });
  const history = (await f.store.open(OWNER, CHAT, { historyLimit: 12 })).history;
  expect(selectHistoryTurns(history, { limit: 12 })[0]).toMatchObject({ sourceUserMessageId: 999, assistantMessageId: 1000, answer: '答案1' });
  const plan = await f.store.prepareCompaction(OWNER, CHAT, { keepRecentTurns: 3 });
  const saved = await f.store.setCompaction(OWNER, CHAT, plan.cursor, { scrub });
  expect(saved.cursor.sourceUserMessageId).toBe(59);
  const selected = selectBudgetedHistory(history, { budget: 12000, compactedBefore: saved.cursor });
  expect(selected.omitted.map(turn => turn.sourceUserMessageId)).toContain(999);
  expect(selected.turns.map(turn => turn.sourceUserMessageId)).toEqual([59, 69, 79]);
  expect(compareContextCursors({ version: 1, sentAt: 0, sourceUserMessageId: 999 }, saved.cursor)).toBeLessThan(0);
});

test('explicit source IDs prevent conflicting turn IDs or adjacency from borrowing replies', () => {
  const history = [
    { role: 'user', messageId: 1, content: 'first', turnId: 'same', sentAt: 1 },
    { role: 'assistant', messageId: 4, sourceUserMessageId: 3, turnId: 'same', content: 'second reply' },
    { role: 'user', messageId: 3, content: 'second', turnId: 'same', sentAt: 2 },
    { role: 'assistant', messageId: 5, sourceUserMessageId: 1, content: 'first reply' },
  ];
  expect(selectHistoryTurns(history).map(turn => turn.answer)).toEqual(['first reply', 'second reply']);
  expect(selectHistoryTurns(history.slice(0, 2))[0]).toMatchObject({ answer: null, status: 'unknown', assistantMessageId: null });
  expect(selectHistoryTurns([{ role: 'user', messageId: 1, content: 'orphan' }, history[1]])[0].answer).toBeNull();
});

test('owned legacy adjacent pairs tolerate interleaved global IDs and exclude standalone cards', async () => {
  const rows = pair(1);
  rows[0].created_at = rows[1].created_at = new Date(rows[0].meta.sentAt).toISOString();
  rows[0].meta = {}; rows[1].meta = {}; rows[1].id = 42;
  rows.push({ ...pair(2)[0], user_id: 'owner-B', id: 10 },
    { ...pair(2)[1], user_id: 'owner-B', id: 11 },
    { ...pair(3)[1], id: 43, meta: { standalone: true } }, ...pair(6));
  const f = fixture(rows);
  const history = (await f.store.open(OWNER, CHAT, { historyLimit: 12 })).history;
  expect(selectHistoryTurns(history)[0]).toMatchObject({ sourceUserMessageId: 9, assistantMessageId: 42, answer: '答案1' });
  const result = await f.store.setCompaction(OWNER, CHAT, contextCursorForSource(pair(6)[0]), { scrub });
  expect(result.omittedTurns[0]).toMatchObject({ sourceUserMessageId: 9, assistantMessageId: 42, answer: '答案1' });
  expect(result.pendingDigestTargets).toEqual([]);
});

test('more than twelve short sources receive bounded durable coverage across rolling calls', async () => {
  const f = fixture(sources(80));
  const history = (await f.store.open(OWNER, CHAT, { historyLimit: 12 })).history;
  expect(selectBudgetedHistory(history, { budget: 12000 }).omitted).toEqual([]);
  const first = await f.store.advanceContextSummary(OWNER, CHAT, { history, omitted: [], scrub, limit: 32 });
  expect(first.coverage).toMatchObject({ processedSources: 32, coveredSources: 32, pending: 36, truncated: true });
  const second = await f.store.advanceContextSummary(OWNER, CHAT, { history, omitted: [], scrub, limit: 32 });
  expect(second.coverage).toMatchObject({ processedSources: 32, coveredSources: 64, pending: 4 });
  const third = await f.store.advanceContextSummary(OWNER, CHAT, { history, omitted: [], scrub, limit: 32 });
  expect(third.coverage).toMatchObject({ processedSources: 4, coveredSources: 68, pending: 0 });
  expect(f.rows.filter(row => row.meta?.contextSummaryCoverage)).toHaveLength(68);
  expect(third.summary.items).toHaveLength(8);
  expect(third.summary.items.at(-1).text).toContain('问题68');
});

test('budget-omitted sources inside the prose window are covered by their stored IDs, never supplied prose', async () => {
  const f = fixture(sources(8));
  const history = (await f.store.open(OWNER, CHAT, { historyLimit: 12 })).history;
  const omitted = selectBudgetedHistory(history, { budget: 0 }).omitted.map(turn => ({ ...turn, user: 'SECRET fabricated' }));
  const result = await f.store.advanceContextSummary(OWNER, CHAT, { history, omitted, scrub });
  expect(result.coverage.coveredSources).toBe(8);
  expect(result.summary.items[0].text).toBe('问题1；答：答案1');
  expect(JSON.stringify(result.summary)).not.toContain('fabricated');
});

test('late incomplete source completion and digest revisions outside the retained eight update coverage exactly once', async () => {
  const rows = sources(24).filter(row => row.id !== 10);
  const f = fixture(rows);
  const history = (await f.store.open(OWNER, CHAT, { historyLimit: 12 })).history;
  const first = await f.store.advanceContextSummary(OWNER, CHAT, { history, scrub });
  expect(first.coverage.coveredSources).toBe(12);
  expect(f.rows.find(row => row.id === 9).meta.contextSummaryCoverage.assistantMessageId).toBeNull();
  f.rows.push({ ...pair(1)[1], id: 999 });
  const completed = await f.store.advanceContextSummary(OWNER, CHAT, { history, scrub });
  expect(completed.coverage).toMatchObject({ processedSources: 0, coveredSources: 12, pending: 0 });
  expect(completed.pendingDigestTargets).toEqual(expect.arrayContaining([expect.objectContaining({ sourceUserMessageId: 9, assistantMessageId: 999 })]));
  f.rows.find(row => row.id === 999).meta.turnDigest = '新的语义约束';
  const revised = await f.store.advanceContextSummary(OWNER, CHAT, { history, scrub });
  expect(revised.coverage.coveredSources).toBe(12);
  expect(f.rows.find(row => row.id === 9).meta.contextSummaryCoverage.item.text).toContain('新的语义约束');
  expect(f.rows.find(row => row.id === 9).meta.contextSummaryCoverage.digest).toBe('新的语义约束');
});

test('same-source digest replaces the mechanical excerpt without duplicate public items after restart', async () => {
  const f = fixture(sources(8));
  const plan = await f.store.prepareCompaction(OWNER, CHAT, { keepRecentTurns: 3 });
  await f.store.setCompaction(OWNER, CHAT, plan.cursor, { scrub });
  f.rows.find(row => row.id === 20).meta.turnDigest = '新摘要 SECRET 与尾约束';
  const revised = await f.store.advanceContextSummary(OWNER, CHAT, { scrub });
  expect(revised.summary.items).toHaveLength(5);
  expect(revised.summary.items.filter(item => item.text.startsWith('问题2'))).toEqual([
    expect.objectContaining({ text: '问题2；新摘要 [redacted] 与尾约束' }),
  ]);
  const reloaded = fixture(f.rows);
  expect(await reloaded.store.loadContextSummary(OWNER, CHAT)).toEqual(revised.summary);
  expect(JSON.stringify(redactContextData(revised.summary, scrub))).not.toMatch(/sourceUserMessageId|assistantMessageId|turnId|cursor|SECRET/);
});

test('concurrent backward cursor is rejected by the locked chronological CAS and transaction commits', async () => {
  const f = fixture(sources(8), { legacyColumn: true });
  let release, entered;
  const waiting = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { entered = resolve; });
  const newer = contextCursorForSource(pair(7)[0]), older = contextCursorForSource(pair(5)[0]);
  const first = f.store.setCompaction(OWNER, CHAT, newer, { scrub, assertInactive: async () => { entered(); await waiting; } });
  await ready;
  const stale = f.store.setCompaction(OWNER, CHAT, older, { scrub });
  release();
  const [saved, ignored] = await Promise.all([first, stale]);
  expect(saved).toMatchObject({ cursor: newer, alreadyCompacted: false });
  expect(ignored).toMatchObject({ cursor: newer, alreadyCompacted: true });
  expect(await f.store.getCompaction(OWNER, CHAT)).toEqual({ messageId: newer.sourceUserMessageId, cursor: newer });
  expect(f.connections.every(connection => connection.commit.mock.calls.length === 1 && !connection.rollback.mock.calls.length)).toBe(true);
  expect(f.calls.filter(([sql]) => sql.includes('FOR UPDATE')).every(([, params]) => params[0] === CHAT && params[1] === OWNER)).toBe(true);
});

test('forged cursor time, owner mismatch and active request stop before any compression writes', async () => {
  const f = fixture(sources(8));
  const boundary = contextCursorForSource(pair(6)[0]);
  await expect(f.store.setCompaction(OWNER, CHAT, { ...boundary, sentAt: boundary.sentAt + 1 }, { scrub }))
    .rejects.toMatchObject({ code: 'AI_CONTEXT_SOURCE_CONFLICT' });
  await expect(f.store.setCompaction('owner-B', CHAT, boundary, { scrub })).rejects.toMatchObject({ code: 'AI_CONVERSATION_EXPIRED' });
  await expect(f.store.setCompaction(OWNER, CHAT, boundary, { scrub, assertInactive: () => { throw Object.assign(new Error('busy'), { code: 'AI_REQUEST_BUSY' }); } }))
    .rejects.toMatchObject({ code: 'AI_REQUEST_BUSY' });
  expect(f.calls.some(([sql]) => sql.startsWith('UPDATE'))).toBe(false);
  expect(f.connections.every(connection => connection.rollback.mock.calls.length === 1)).toBe(true);
});

test('topic reset never resurrects the old cursor, receipts, summary or a late pre-reset source', async () => {
  const f = fixture(sources(8), { legacyColumn: true });
  const plan = await f.store.prepareCompaction(OWNER, CHAT, { keepRecentTurns: 3 });
  await f.store.setCompaction(OWNER, CHAT, plan.cursor, { scrub });
  const reset = pair(9);
  reset[0].content = '换个话题';
  reset[0].meta.topicBoundary = { version: 1, kind: 'explicit-reset', turnId: 'turn_9' };
  f.rows.push(...reset, ...pair(10), ...pair(11), ...pair(12), { ...pair(2)[0], id: 999 });
  expect(await f.store.getCompaction(OWNER, CHAT)).toBeNull();
  expect(await f.store.loadContextSummary(OWNER, CHAT)).toBeNull();
  const updated = await f.store.prepareCompaction(OWNER, CHAT, { keepRecentTurns: 3 });
  expect(updated).toMatchObject({ totalTurns: 4, compactedTurns: 1, messageId: 99 });
  const result = await f.store.setCompaction(OWNER, CHAT, updated.cursor, { scrub });
  expect(result.summary.items.map(item => item.text)).toEqual(['换个话题；答：答案9']);
  expect(result.coverage.coveredSources).toBe(1);
  expect(f.rows.find(row => row.id === 89).meta.contextCompression.scope).toBe('topic:89');
});

test('long question keeps a full 160-codepoint digest tail plus observed failure and tools within v1 bounds', () => {
  const digest = '摘'.repeat(151) + '最后不能保存约束🙂';
  expect(Array.from(digest)).toHaveLength(160);
  const item = buildContextSummaryItem({ user: '问'.repeat(400) + '问尾', sourceDate: null, status: 'failed',
    turnDigest: digest, failure: { code: 'AI_VALIDATION_FAILED' }, historyToolsSummary: { tools: [{ name: 'query_data', datasetId: 'finance-transactions' }] } }, scrub);
  expect(item.text).toContain(digest);
  expect(item.text).toContain('问尾');
  expect(item.text).toContain('失败：AI_VALIDATION_FAILED');
  expect(item.text).toContain('工具：query_data(finance-transactions)');
  expect(Array.from(item.text).length).toBeLessThanOrEqual(320);
});

test('prior summaries re-scrub even when no new source is omitted, and metadata stays server-only', () => {
  const prior = { summary: { version: 1, items: [{ text: 'SECRET旧摘要', sourceDate: null, status: 'completed' }], truncated: false },
    sources: [{ identity: 'source:9', sourceUserMessageId: 9, cursor: { version: 1, sentAt: 1000, sourceUserMessageId: 9 } }] };
  const state = buildContextSummaryState(prior, [], scrub);
  expect(state.summary.items[0].text).toBe('[redacted]旧摘要');
  expect(prior.summary.items[0].text).toBe('SECRET旧摘要');
  expect(redactContextData({ turns: [{ messageId: 10, assistantMessageId: 10, sourceUserMessageId: 9, contextCursor: prior.sources[0].cursor, turnId: 'private', user: 'SECRET' }] }, scrub))
    .toEqual({ turns: [{ user: '[redacted]' }] });
});

test('JSON_SET anchors and receipts preserve unrelated opaque metadata and source ciphertext envelopes', async () => {
  const f = fixture(sources(8));
  const anchor = f.rows.find(row => row.id === 9);
  anchor.meta.encrypted = { version: 1, iv: 'opaque-iv', ciphertext: 'opaque-source-envelope', tag: 'opaque-tag' };
  anchor.meta.retryOf = 'unchanged-lineage';
  const old = structuredClone(anchor.meta);
  const plan = await f.store.prepareCompaction(OWNER, CHAT, { keepRecentTurns: 3 });
  await f.store.setCompaction(OWNER, CHAT, plan.cursor, { scrub });
  expect(anchor.meta.encrypted).toEqual(old.encrypted);
  expect(anchor.meta.retryOf).toBe(old.retryOf);
  expect(anchor.meta.turnId).toBe(old.turnId);
  expect(anchor.meta.sentAt).toBe(old.sentAt);
  expect(anchor.meta.contextCompression.cursor).toEqual(plan.cursor);
  expect(f.calls.filter(([sql]) => sql.startsWith('UPDATE ai_message')).every(([sql]) => sql.includes('JSON_SET(COALESCE(meta, JSON_OBJECT())'))).toBe(true);
});
