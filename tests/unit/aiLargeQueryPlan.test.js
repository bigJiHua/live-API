const { planQuery, pageInfo, CURSOR_TTL_MS, pageCompactionIdentity, verifyPageCompactionIdentity } = require('../../src/modules/ai/service/query/largeQuery');
const crypto = require('crypto');
const { prepareFinanceDatasetQuery, readFinanceDataset } = require('../../src/modules/ai/service/query/financeDatasetRead');
const { compactToolReceipts } = require('../../src/modules/ai/service/conversation/contextCompaction');
const { resolveSecret } = require('../../src/common/utils/secretGuard');
const { fitQueryWindow } = require('../../src/modules/ai/service/query/queryWindow');
const { resumePageInput } = require('../../src/modules/ai/service/query/queryWindow');
const { buildTaskContext } = require('../../src/modules/ai/service/conversation/taskContext');
const { explicitPeriod } = require('../../src/modules/ai/service/query/queryContext');
const { validateTool } = require('../../src/modules/ai/service/orchestration/v3Tools');
const { redactContextData } = require('../../src/modules/ai/service/orchestration/modelContext');
const clock = new Date('2026-11-12T04:00:00Z');
const scope = { domains: ['finance'], startDate: '2023-11-12', endDate: '2026-11-12' };
const input = { datasetId: 'finance-transactions', scope, requestedScope: { startDate: scope.startDate, endDate: scope.endDate },
  direction: 'both', sort: 'dateDesc', filter: '', resolution: 'detail', limit: 20 };

test('V3 preserves three years while retaining explicit display limits', () => {
  const args = validateTool('query_data', { datasetId: 'finance-monthly', startDate: scope.startDate, endDate: scope.endDate }, '2026-11-12');
  expect(args.scope).toEqual(scope);
  expect(args).not.toHaveProperty('queryNotice.rangeIncomplete');
  expect(planQuery(args, 'owner', clock)).toMatchObject({ resolution: 'month', limit: 50, offset: 0 });
  expect(() => validateTool('query_data', { datasetId: 'finance-monthly', startDate: '2000-01-01', endDate: scope.endDate }, '2026-11-12')).toThrow('十年');
});

test('multi-year wording resolves its full range before 截至今天 can become one day', () => {
  for (const phrase of ['近3年', '近三年', '过去三年，截至今天'])
    expect(explicitPeriod(phrase, '2026-11-12')).toEqual({ startDate: '2023-11-12', endDate: '2026-11-12' });
  expect(explicitPeriod('最近36个月，截至今天', '2026-11-12')).toEqual({ startDate: '2023-12-01', endDate: '2026-11-12' });
  expect(explicitPeriod('近三年', '2024-02-29')).toEqual({ startDate: '2021-02-28', endDate: '2024-02-29' });
  expect(explicitPeriod('2023年至2026年', '2026-11-12')).toEqual({ startDate: '2023-01-01', endDate: '2026-12-31' });
});

test('signed continuation resumes the exact owner and scope, allowing a new page size', () => {
  const cursor = pageInfo(planQuery(input, 'owner', clock), 4984, 20).nextCursor;
  expect(planQuery({ ...input, limit: 10, cursor }, 'owner', clock).offset).toBe(20);
  for (const changed of [{ scope: { ...scope, startDate: '2024-01-01' } }, { filter: '吃饭' }, { sort: 'amountDesc' }, { resolution: 'year' }])
    expect(() => planQuery({ ...input, ...changed, cursor }, 'owner', clock)).toThrow();
  expect(() => planQuery({ ...input, cursor }, 'another-owner', clock)).toThrow('续查凭据');
  expect(() => planQuery({ ...input, cursor: cursor.slice(0, -1) + (cursor.endsWith('A') ? 'B' : 'A') }, 'owner', clock)).toThrow('续查凭据');
  expect(() => planQuery({ ...input, cursor }, 'owner', new Date(clock.getTime() + CURSOR_TTL_MS))).toThrow('续查凭据');
});

test('unknown row counts issue no unverifiable continuation', () => {
  expect(pageInfo(planQuery(input, 'owner', clock), null, 20)).toMatchObject({ hasMore: false, nextCursor: null });
});

test('capacity trimming preserves full totals and resumes after disclosed rows', () => {
  const args = { ...input, limit: 50 };
  const plan = planQuery(args, 'owner', clock);
  const dataset = { datasetId: args.datasetId, columns: [{ key: 'remark', label: '备注', type: 'text' }],
    rows: Array.from({ length: 50 }, (_, id) => ({ id: String(id), remark: '长备注'.repeat(170) })),
    summary: { income: '12000.00', expense: '9900.00', count: 4984 }, policy: '完整SQL汇总',
    queryMeta: { resolution: 'detail', matchedRowCount: 4984, returnedRowCount: 50, rowsComplete: false,
      summaryComplete: true, rankingComplete: false, sort: 'dateDesc', filters: { direction: 'both', text: '' },
      page: pageInfo(plan, 4984, 50), asOf: clock.toISOString(), returnedDateRange: null } };
  const snapshot = { scope, datasets: [dataset], choices: {} };
  fitQueryWindow(snapshot, args, 'owner', 6000, clock);
  expect(dataset.rows.length).toBeLessThan(50);
  expect(dataset.summary).toEqual({ income: '12000.00', expense: '9900.00', count: 4984 });
  expect(dataset.queryMeta).toMatchObject({ returnedRowCount: dataset.rows.length, summaryComplete: true, rowsComplete: false });
  expect(planQuery({ ...args, cursor: dataset.queryMeta.page.nextCursor }, 'owner', clock).offset).toBe(dataset.rows.length);
});

test('validated machine cursors survive history text redaction', () => {
  const cursor = pageInfo(planQuery(input, 'owner', clock), 100, 20).nextCursor;
  expect(redactContextData({ page: { nextCursor: cursor }, note: 'free prose' }, () => '[redacted]'))
    .toEqual({ page: { nextCursor: cursor }, note: '[redacted]' });
});

test('next-page intent preserves the previous subject and binds its latest cursor', () => {
  const args = validateTool('query_data', { datasetId: 'work-salary', startDate: scope.startDate, endDate: scope.endDate, resolution: 'detail', limit: 20 }, '2026-11-12');
  const page = pageInfo(planQuery(args, 'owner', clock), 784, 20);
  const coverage = { results: [{ datasetId: 'work-salary', requestedScope: args.requestedScope, resolution: 'detail',
    filters: { direction: 'both', text: '' }, sort: 'dateDesc', page }] };
  const resumed = resumePageInput('下一页', { datasetId: 'work-salary' }, coverage);
  expect(resumed).toMatchObject({ startDate: scope.startDate, endDate: scope.endDate, cursor: page.nextCursor, resolution: 'detail' });
  expect(resumed).not.toHaveProperty('direction');
  expect(() => resumePageInput('下一页', { datasetId: 'fund-history' }, coverage)).toThrow('下一页');
  const previous = { ...buildTaskContext({ message: '查询2023-11-12至2026-11-12的工资明细', today: '2026-11-12' }), targetDatasetId: 'work-salary' };
  const restored = buildTaskContext({ message: '下一页', previous, today: '2026-11-12' });
  expect(restored).toMatchObject({ subject: 'work', targetDatasetId: 'work-salary', mode: 'query' });
});

function identityMeta(args, plan, rows = 20, matched = 80) {
  return { version: 1, queryId: args.queryId || 'q_0123456789abcdef01234567', datasetId: args.datasetId,
    requestedScope: args.requestedScope || { startDate: args.scope.startDate, endDate: args.scope.endDate },
    effectiveScope: { startDate: args.scope.startDate, endDate: args.scope.endDate },
    sort: args.sort || 'dateDesc', resolution: plan.resolution,
    ...(args.groupBy ? { groupBy: args.groupBy } : {}),
    filters: { direction: args.direction || 'both', text: args.filter || '', ...(args.cardTypes?.length ? { cardTypes: args.cardTypes } : {}) },
    matchedRowCount: matched, returnedRowCount: rows, sourceRecordCount: matched,
    rowsComplete: false, summaryComplete: true, rankingComplete: false, returnedDateRange: null,
    page: pageInfo(plan, matched, rows), asOf: clock.toISOString() };
}
const identityOptions = meta => ({ queryMeta: meta, conversationId: 'conversation-a', bindings: { connectionId: 'connection-a' }, now: clock });

test('signed v2 OFFSET generation proves a stable sequence across per-read query IDs and page-size changes', () => {
  const firstArgs = { ...input, queryId: 'q_' + 'a'.repeat(24) }, firstPlan = planQuery(firstArgs, 'owner', clock);
  const firstMeta = identityMeta(firstArgs, firstPlan), first = pageCompactionIdentity(firstArgs, 'owner', identityOptions(firstMeta));
  const secondArgs = { ...input, cursor: firstMeta.page.nextCursor, limit: 10, queryId: 'q_' + 'b'.repeat(24) };
  const secondPlan = planQuery(secondArgs, 'owner', clock), secondMeta = identityMeta(secondArgs, secondPlan, 10);
  const second = pageCompactionIdentity(secondArgs, 'owner', identityOptions(secondMeta));
  expect(first).not.toBeNull(); expect(second).not.toBeNull();
  expect(second.sequenceId).toBe(first.sequenceId);
  expect(secondPlan).toMatchObject({ cursorVersion: 2, offset: 20, generation: firstPlan.generation, issuedAt: firstPlan.issuedAt });
  expect(firstPlan.generation).toMatch(/^[a-f0-9]{32}$/);
  expect(verifyPageCompactionIdentity(first, firstMeta)).toBe(true);
  expect(verifyPageCompactionIdentity(JSON.parse(JSON.stringify(second)), secondMeta)).toBe(true);
  expect(verifyPageCompactionIdentity(second, { ...secondMeta, sort: 'amountDesc' })).toBe(false);
  expect(verifyPageCompactionIdentity({ ...second, signature: 'a'.repeat(64) }, secondMeta)).toBe(false);
  // Signed cursor format remains compatible with strict metadata redaction.
  expect(Object.keys(firstMeta.page)).toEqual(['offset', 'limit', 'hasMore', 'nextCursor']);
});

test('independent first reads at the same timestamp have distinct first-page provenance', () => {
  const a = planQuery(input, 'owner', clock), b = planQuery(input, 'owner', clock);
  const ma = identityMeta(input, a), mb = identityMeta(input, b);
  expect(a.binding).toBe(b.binding); expect(a.generation).not.toBe(b.generation);
  expect(pageCompactionIdentity(input, 'owner', identityOptions(ma)).sequenceId)
    .not.toBe(pageCompactionIdentity(input, 'owner', identityOptions(mb)).sequenceId);
});

test('full effective args bind selected card, unknown future selectors, group, card types and scope', () => {
  const args = { ...input, datasetId: 'card-transactions', cardId: 'resolved-card-a', cardTypes: ['credit', 'debit'],
    groupBy: 'card', domain: 'card', filterExplicit: true, selector: { categoryIds: ['category-a'] } };
  const cursor = pageInfo(planQuery(args, 'owner', clock), 80, 20).nextCursor;
  for (const changed of [{ cardId: 'resolved-card-b' }, { cardTypes: ['credit'] }, { groupBy: 'cardMonth' },
    { direction: 'expense' }, { filter: 'lunch' }, { sort: 'amountDesc' },
    { requestedScope: { ...args.requestedScope, startDate: '2023-12-01' } },
    { selector: { categoryIds: ['category-b'] } }, { newEffectiveFilter: 'new-value' }])
    expect(() => planQuery({ ...args, ...changed, cursor }, 'owner', clock)).toThrow('续查凭据');
  const reordered = { selector: { categoryIds: ['category-a'] }, ...args, cardTypes: ['debit', 'credit'], cursor, limit: 10 };
  expect(planQuery(reordered, 'owner', clock).offset).toBe(20);
  const meta = identityMeta(args, planQuery(args, 'owner', clock));
  expect(pageCompactionIdentity(args, 'owner', identityOptions(meta))).not.toBeNull();
  expect(pageCompactionIdentity({ ...args, cardId: 'resolved-card-b' }, 'owner', identityOptions(meta))).toBeNull();
  const unproven = { ...args }; delete unproven.cardId;
  const unprovenMeta = identityMeta(unproven, planQuery(unproven, 'owner', clock));
  expect(pageCompactionIdentity(unproven, 'owner', identityOptions(unprovenMeta))).toBeNull();
});

test('sidecar identities isolate owner, conversation and authorization bindings without disclosing them', () => {
  const plan = planQuery(input, 'owner', clock), meta = identityMeta(input, plan), options = identityOptions(meta);
  const original = pageCompactionIdentity(input, 'owner', options);
  expect(pageCompactionIdentity(input, 'another-owner', options)).toBeNull();
  expect(pageCompactionIdentity(input, 'owner', { ...options, conversationId: 'conversation-b' }).sequenceId).not.toBe(original.sequenceId);
  expect(pageCompactionIdentity(input, 'owner', { ...options, bindings: { connectionId: 'connection-b' } }).sequenceId).not.toBe(original.sequenceId);
  expect(pageCompactionIdentity(input, 'owner', { ...options, conversationId: null })).toBeNull();
  expect(JSON.stringify(original)).not.toContain('owner');
  expect(JSON.stringify(original)).not.toContain('conversation-a');
  expect(JSON.stringify(original)).not.toContain('connection-a');
});

test('old stateless signed v1 cursors remain resumable but cannot start or continue a folding sequence', () => {
  const signingKey = crypto.createHash('sha256').update(resolveSecret('SHARE_TOKEN_SECRET', { fallbackTo: 'JWT_SECRET' })).digest();
  const owner = crypto.createHmac('sha256', signingKey).update('owner').digest('hex');
  const binding = crypto.createHash('sha256').update(JSON.stringify({ datasetId: input.datasetId, scope: input.scope,
    requestedScope: input.requestedScope || null, resolution: 'detail', direction: input.direction || 'both',
    filter: input.filter || '', sort: input.sort || 'dateDesc', groupBy: input.groupBy || null, cardTypes: [] })).digest('hex');
  const payload = Buffer.from(JSON.stringify({ v: 1, owner, binding, offset: 20, expiresAt: clock.getTime() + CURSOR_TTL_MS })).toString('base64url');
  const cursor = 'lq1.' + payload + '.' + crypto.createHmac('sha256', signingKey).update('lq1.' + payload).digest('base64url');
  const args = { ...input, cursor }, plan = planQuery(args, 'owner', clock), meta = identityMeta(args, plan);
  expect(plan).toMatchObject({ cursorVersion: 1, offset: 20, generation: null });
  expect(pageCompactionIdentity(args, 'owner', identityOptions(meta))).toBeNull();
  expect(JSON.parse(Buffer.from(meta.page.nextCursor.split('.')[1], 'base64url').toString('utf8')).v).toBe(1);
  expect(planQuery({ ...input, cursor: meta.page.nextCursor }, 'owner', clock).offset).toBe(40);
  const { compactToBudget } = require('../../src/modules/ai/service/conversation/contextCompaction');
  const receipts = [];
  let oldCursor = cursor;
  for (let i = 0; i < 3; i += 1) {
    const oldArgs = { ...input, cursor: oldCursor }, oldPlan = planQuery(oldArgs, 'owner', clock), oldMeta = identityMeta(oldArgs, oldPlan, 20, 100);
    const dataset = { datasetId: input.datasetId, queryMeta: oldMeta, rows: Array.from({ length: 20 }, () => ({ remark: '旧回执'.repeat(200) })) };
    dataset.compactionIdentity = pageCompactionIdentity(oldArgs, 'owner', identityOptions(oldMeta));
    receipts.push({ role: 'tool', tool_call_id: `old-${i}`, content: JSON.stringify({ datasets: [dataset] }) });
    oldCursor = oldMeta.page.nextCursor;
  }
  expect(compactToBudget(receipts, 0)).toBe(receipts);
});

test('unknown page, totals, tampering, expired provenance and incorrect outgoing nextCursor fail closed', () => {
  const meta = identityMeta(input, planQuery(input, 'owner', clock)), options = identityOptions(meta);
  for (const patch of [{ page: undefined }, { page: { ...meta.page, offset: null } }, { matchedRowCount: null },
    { filters: undefined }, { page: { ...meta.page, nextCursor: 'lq1.not-a-real-cursor.signature' } }])
    expect(pageCompactionIdentity(input, 'owner', { ...options, queryMeta: { ...meta, ...patch } })).toBeNull();
  expect(pageCompactionIdentity(input, 'owner', { ...options, now: new Date(clock.getTime() + CURSOR_TTL_MS) })).toBeNull();
  const resumed = { ...input, cursor: meta.page.nextCursor }, nextMeta = identityMeta(resumed, planQuery(resumed, 'owner', clock));
  const otherMeta = identityMeta(input, planQuery(input, 'owner', clock));
  nextMeta.page.nextCursor = otherMeta.page.nextCursor;
  expect(pageCompactionIdentity(resumed, 'owner', { ...options, queryMeta: nextMeta })).toBeNull();
});

test('real finance preparation/read and capacity trimming remain compatible with first-to-next-page identity', async () => {
  const args = validateTool('query_data', { datasetId: 'finance-transactions', startDate: '2026-11-01', endDate: '2026-11-12',
    direction: 'expense', sort: 'dateDesc', resolution: 'detail', limit: 20 }, '2026-11-12');
  const matched = 80, messages = [], sqlCalls = [];
  const select = jest.fn(async (sql, params) => {
    sqlCalls.push([sql, params]);
    if (sql.includes('COUNT(*) AS count')) return [{ income: '0.00', expense: '800.00', count: matched,
      incomeCount: 0, expenseCount: matched, unpricedCount: 0 }];
    const count = params[params.length - (sql.includes(' OFFSET ?') ? 2 : 1)];
    const offset = sql.includes(' OFFSET ?') ? params.at(-1) : 0;
    return Array.from({ length: Math.min(count, matched - offset) }, (_, n) => ({ id: `raw-${offset + n}`, date: '2026-11-10',
      direction: 0, amount: '10.00', amountCNY: '10.00', currency: 'CNY', category: '餐饮', remark: '长明细'.repeat(80) }));
  });
  let cursor;
  for (let i = 0; i < 3; i += 1) {
    const current = { ...args, queryId: 'q_' + String(i + 1).padStart(24, '0'), message: i ? '下一页' : '查明细', ...(cursor ? { cursor } : {}) };
    const snapshot = await readFinanceDataset({ select, userId: 'owner', scope: args.scope,
      spec: prepareFinanceDatasetQuery(current), asOf: clock.toISOString(), financeValid: 'a.user_id=?',
      decimalString: value => value == null ? null : String(value) });
    const before = snapshot.datasets[0].rows.length;
    fitQueryWindow(snapshot, current, 'owner', 6000, clock);
    const dataset = snapshot.datasets[0];
    expect(dataset.rows.length).toBeLessThan(before);
    dataset.compactionIdentity = pageCompactionIdentity(current, 'owner', identityOptions(dataset.queryMeta));
    expect(dataset.compactionIdentity).not.toBeNull();
    messages.push({ role: 'tool', tool_call_id: `page-${i}`, content: JSON.stringify(snapshot) });
    cursor = dataset.queryMeta.page.nextCursor;
  }
  const identities = messages.map(message => JSON.parse(message.content).datasets[0].compactionIdentity.sequenceId);
  expect(new Set(identities).size).toBe(1);
  expect(JSON.parse(compactToolReceipts(messages)[1].content).datasets[0].compacted).toBe(true);
  expect(sqlCalls.filter(([sql]) => sql.includes(' OFFSET ?'))).toHaveLength(2);
});

test('cross-realm structuredClone and null-prototype JSON scopes retain cursor/identity compatibility', () => {
  const clonedInput = structuredClone(input);
  const initial = planQuery(clonedInput, 'owner', clock), meta = structuredClone(identityMeta(input, initial));
  expect(initial.binding).toBe(planQuery(input, 'owner', clock).binding);
  const identity = pageCompactionIdentity(clonedInput, 'owner', identityOptions(meta));
  expect(identity).not.toBeNull();
  expect(verifyPageCompactionIdentity(structuredClone(identity), meta)).toBe(true);
  const resumed = { ...input, scope: structuredClone(input.scope), cursor: meta.page.nextCursor, limit: 10 };
  expect(planQuery(resumed, 'owner', clock).offset).toBe(20);
  const nullPrototype = { ...input, scope: Object.assign(Object.create(null), input.scope) };
  expect(planQuery(nullPrototype, 'owner', clock).binding).toBe(initial.binding);
  // Reject non-JSON effective selectors, rather than excluding their binding.
  class Selector { constructor() { this.cardId = 'card-a'; } }
  for (const selector of [new Date(clock), new Selector(), { nested: new Date(clock) }])
    expect(() => planQuery({ ...input, selector }, 'owner', clock)).toThrow('续查凭据');
});

test('invalid page counts cannot issue a signed continuation or false final page', () => {
  const plan = planQuery(input, 'owner', clock);
  expect(() => pageInfo(plan, 10, 20)).toThrow('分页数量无效');
  expect(() => pageInfo({ ...plan, offset: null }, 80, 20)).toThrow('分页数量无效');
  expect(() => pageInfo({ ...plan, offset: null }, null, 20)).toThrow('分页数量无效');
  expect(() => planQuery(input, 'owner', new Date('invalid'))).toThrow('续查凭据');
});
