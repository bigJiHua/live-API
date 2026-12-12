const { compactToolReceipts, compactToBudget, compactedBytes } = require('../../src/modules/ai/service/conversation/contextCompaction');
const { planQuery, pageInfo, pageCompactionIdentity } = require('../../src/modules/ai/service/query/largeQuery');

const now = new Date('2026-11-19T04:00:00Z');
const owner = 'synthetic-s2-owner', conversationId = 'synthetic-s2-conversation';
const base = { datasetId: 'finance-transactions', scope: { domains: ['finance'], startDate: '2026-11-01', endDate: '2026-11-19' },
  requestedScope: { startDate: '2026-11-01', endDate: '2026-11-19' }, direction: 'both', filter: '', sort: 'dateDesc',
  resolution: 'detail', limit: 20 };
const parse = message => JSON.parse(message.content);
function sequence(input = base, sizes = [20, 20, 20, 3], { identity = true } = {}) {
  const matched = sizes.reduce((sum, count) => sum + count, 0), messages = [];
  let cursor;
  for (let index = 0; index < sizes.length; index += 1) {
    const args = { ...input, ...(cursor ? { cursor } : {}), queryId: 'q_' + String(index + 1).padStart(24, '0') };
    const plan = planQuery(args, owner, now), page = pageInfo(plan, matched, sizes[index]);
    const meta = { version: 1, queryId: args.queryId, datasetId: args.datasetId, requestedScope: args.requestedScope,
      effectiveScope: { startDate: args.scope.startDate, endDate: args.scope.endDate }, filters: { direction: args.direction, text: args.filter,
        ...(args.cardTypes?.length ? { cardTypes: args.cardTypes } : {}) }, sort: args.sort, resolution: plan.resolution,
      ...(args.groupBy ? { groupBy: args.groupBy } : {}), matchedRowCount: matched, returnedRowCount: sizes[index], sourceRecordCount: matched,
      rowsComplete: false, summaryComplete: true, rankingComplete: index === 0 && args.sort === 'amountDesc',
      returnedDateRange: { startDate: '2026-11-17', endDate: '2026-11-18' }, asOf: now.toISOString(), page };
    const dataset = { datasetId: args.datasetId, domain: args.scope.domains[0], title: '明细查询',
      columns: [{ key: 'date', type: 'date', label: '日期' }, { key: 'amountCNY', type: 'money', label: '金额' }],
      rows: Array.from({ length: sizes[index] }, (_, n) => ({ id: `raw-${plan.offset + n}`, date: '2026-11-18',
        amountCNY: '12.30', remark: '真实明细备注'.repeat(30), ...(args.cardId ? { cardId: args.cardId } : {}) })),
      queryMeta: meta, summary: { income: '10.00', expense: '100.00', count: matched, currency: 'CNY' },
      policy: '金额由完整范围SQL统计，分页不可相加当作全范围合计', asOf: meta.asOf, isEstimated: false,
      totalCount: matched, truncated: true, receiptExtension: { kept: true } };
    if (identity) {
      dataset.compactionIdentity = pageCompactionIdentity(args, owner, { queryMeta: meta, conversationId,
        bindings: { connectionId: 'synthetic-connection' }, now });
      expect(dataset.compactionIdentity).not.toBeNull();
    }
    // Real V3 receipts often have no status field, and contain effective args,
    // adjustments, policies, choices, read contracts and query notice metadata.
    messages.push({ role: 'tool', tool_call_id: `t-${plan.offset}`, name: 'query_data', providerExtension: { kept: 'original' },
      content: JSON.stringify({ scope: args.scope, datasets: [dataset], choices: { cards: [], categories: [] }, asOf: meta.asOf,
        records: sizes[index], readContracts: [{ datasetId: args.datasetId, revision: 1 }],
        effectiveArgs: { datasetId: args.datasetId, sort: args.sort, filter: args.filter, cursorApplied: index > 0 },
        argumentAdjustments: [{ path: 'limit', reason: 'defaulted', effective: 20 }], queryNotice: { scopeSource: 'explicit' },
        originalEnvelopeExtension: { preserved: true } }) });
    cursor = page.nextCursor;
  }
  return messages;
}
function patchMessage(message, patch) {
  const payload = parse(message); patch(payload, payload.datasets[0]);
  return { ...message, content: JSON.stringify(payload) };
}

test('valid signed sequence folds only middle rows, retaining the complete real receipt and message envelope', () => {
  const messages = sequence(), snapshot = JSON.stringify(messages), out = compactToolReceipts(messages);
  expect(out).toHaveLength(messages.length);
  expect(out[0]).toBe(messages[0]); expect(out[3]).toBe(messages[3]);
  const original = parse(messages[1]), middle = parse(out[1]), dataset = middle.datasets[0];
  expect(middle).toEqual({ ...original, datasets: [{ ...original.datasets[0], rows: undefined,
    compacted: true, compaction: expect.objectContaining({ rowsOmitted: true, rowsAvailability: 'omitted', omittedRowCount: 20 }) }] });
  expect(dataset).not.toHaveProperty('rows');
  expect(dataset.queryMeta).toEqual(original.datasets[0].queryMeta);
  expect(dataset.summary).toEqual(original.datasets[0].summary);
  expect(dataset.compaction.note).toContain('并非空数据');
  expect(dataset.compaction.note).toContain('计算');
  expect({ ...out[1], content: '' }).toEqual({ ...messages[1], content: '' });
  expect(JSON.stringify(messages)).toBe(snapshot);
  expect(compactToolReceipts(out)).toBe(out);
});

test('folding does not synthesize status=ok or erase original successful status metadata', () => {
  const absent = sequence(); expect(parse(compactToolReceipts(absent)[1])).not.toHaveProperty('status');
  const success = absent.map(message => patchMessage(message, payload => { payload.status = 'ok'; payload.execution = { status: 'original' }; }));
  expect(parse(compactToolReceipts(success)[1])).toMatchObject({ status: 'ok', execution: { status: 'original' } });
});

test('three initial sort/card/group/filter reads never become a pagination sequence', () => {
  const cases = [
    [base, { ...base, sort: 'amountDesc' }, { ...base, direction: 'expense' }],
    ['card-a', 'card-b', 'card-c'].map(cardId => ({ ...base, datasetId: 'card-transactions', scope: { ...base.scope, domains: ['card'] }, cardId })),
    ['吃饭', '交通', '水电'].map(filter => ({ ...base, filter })),
    ['card', 'cardMonth', 'category'].map(groupBy => ({ ...base, groupBy })),
    [base, base, base],
  ];
  for (const args of cases) {
    const messages = args.map(input => sequence(input)[0]);
    expect(compactToolReceipts(messages)).toBe(messages);
    expect(compactToBudget(messages, 0)).toBe(messages);
  }
});

test('independent equal initial reads are isolated even when their valid pages are interleaved', () => {
  const a = sequence(), b = sequence();
  const messages = a.flatMap((page, i) => [page, b[i]]), out = compactToolReceipts(messages);
  expect(parse(a[0]).datasets[0].compactionIdentity.sequenceId).not.toBe(parse(b[0]).datasets[0].compactionIdentity.sequenceId);
  expect(out[0]).toBe(a[0]); expect(out[1]).toBe(b[0]);
  expect(out[6]).toBe(a[3]); expect(out[7]).toBe(b[3]);
  expect(parse(out[2]).datasets[0].compacted).toBe(true);
  expect(parse(out[3]).datasets[0].compacted).toBe(true);
});

test.each([
  ['no identity', dataset => { delete dataset.compactionIdentity; }],
  ['fake sequenceId', dataset => { dataset.compactionIdentity.sequenceId = 'lqs2_' + 'a'.repeat(64); }],
  ['missing page', dataset => { delete dataset.queryMeta.page; }],
  ['null offset', dataset => { dataset.queryMeta.page.offset = null; }],
  ['missing offset', dataset => { delete dataset.queryMeta.page.offset; }],
  ['negative offset', dataset => { dataset.queryMeta.page.offset = -1; }],
  ['fractional offset', dataset => { dataset.queryMeta.page.offset = 20.5; }],
  ['changed filters', dataset => { dataset.queryMeta.filters.text = 'new-filter'; }],
  ['unknown filters', dataset => { delete dataset.queryMeta.filters; }],
  ['unknown total', dataset => { dataset.queryMeta.matchedRowCount = null; }],
  ['partial summary', dataset => { dataset.queryMeta.summaryComplete = false; }],
  ['row count mismatch', dataset => { dataset.rows.pop(); }],
  ['error dataset', dataset => { dataset.error = { code: 'AI_READ_FAILED' }; }],
  ['partial dataset', dataset => { dataset.partial = true; }],
])('%s receipts cannot fold even under a zero budget', (_, patch) => {
  const messages = sequence().map(message => patchMessage(message, (payload, dataset) => patch(dataset)));
  expect(compactToolReceipts(messages)).toBe(messages);
  expect(compactToBudget(messages, 0)).toBe(messages);
});

test.each(['error', 'partial', 'multiple'])('one %s envelope poisons its entire proven sequence rather than silently skipping a page', kind => {
  const messages = sequence();
  messages[1] = patchMessage(messages[1], payload => {
    if (kind === 'error') { payload.status = 'error'; payload.error = { code: 'AI_READ_FAILED' }; }
    if (kind === 'partial') payload.partial = true;
    if (kind === 'multiple') payload.datasets.push({ datasetId: 'other', rows: [{ amount: '1.00' }] });
  });
  expect(compactToolReceipts(messages)).toBe(messages);
  expect(compactToBudget(messages, 0)).toBe(messages);
});

test('a duplicate offset (even a distinct tool_call_id) prevents every fold for that sequence', () => {
  const pages = sequence(), duplicate = { ...pages[1], tool_call_id: 'duplicate-read' };
  const messages = [...pages, duplicate];
  expect(compactToolReceipts(messages)).toBe(messages);
  expect(compactToBudget(messages, 0)).toBe(messages);
});

test('missing first page or gaps do not prove a complete observed sequence', () => {
  const pages = sequence();
  for (const messages of [pages.slice(1), [pages[0], pages[2], pages[3]], pages.slice(0, 2)]) {
    expect(compactToolReceipts(messages)).toBe(messages);
    expect(compactToBudget(messages, 0)).toBe(messages);
  }
});

test('nonpaged and old metadata receipts never blanket fold under budget pressure', () => {
  const messages = sequence(base, [20, 20, 20], { identity: false }).map(message => patchMessage(message, (payload, dataset) => {
    delete dataset.queryMeta.page;
  }));
  expect(compactToBudget(messages, 0)).toBe(messages);
});

test('page size changes and actual aggregate grouping/resolution support signed folding without sequence collisions', () => {
  for (const input of [base, { ...base, datasetId: 'card-monthlyConsumption', scope: { ...base.scope, domains: ['card'] },
    cardId: null, direction: 'expense', cardTypes: ['credit', 'debit'], groupBy: 'cardMonth', resolution: 'month' }]) {
    const messages = sequence(input, [20, 10, 7, 3]);
    const out = compactToolReceipts(messages);
    expect(parse(out[1]).datasets[0].compacted).toBe(true);
    expect(parse(out[1]).datasets[0].queryMeta.resolution).toBe(input.resolution);
    expect(parse(out[1]).datasets[0].queryMeta.groupBy).toBe(input.groupBy);
    expect(parse(out[2]).datasets[0].compaction.omittedRowCount).toBe(7);
  }
});

test('byte accounting includes role/IDs, reasoning and assistant tool arguments instead of content only', () => {
  const messages = [{ role: 'assistant', content: '', reasoning_content: '推理'.repeat(1000),
    tool_calls: [{ id: 'call-long', function: { name: 'query_data', arguments: '参数'.repeat(1000) } }] }];
  expect(compactedBytes(messages)).toBe(Buffer.byteLength(JSON.stringify(messages)));
  expect(compactedBytes(messages)).toBeGreaterThan(10000);
  expect(compactToBudget(messages, 1)).toBe(messages);
});

test('full adapted body callback can trigger further safe folding when message bytes alone fit', () => {
  const messages = sequence(), middle = compactToolReceipts(messages), target = compactedBytes(middle) + 10;
  expect(compactToBudget(messages, target)).toEqual(middle);
  const computeBody = candidate => ({ model: 'unchanged', tools: [{ definitions: 'fixed-tool-prefix'.repeat(2000) }],
    thinking: { type: 'enabled' }, messages: candidate });
  const measure = jest.fn(candidate => Buffer.byteLength(JSON.stringify(computeBody(candidate))));
  const out = compactToBudget(messages, target, { measure });
  expect(parse(out[0]).datasets[0].compacted).toBe(true);
  expect(out[out.length - 1]).toBe(messages[messages.length - 1]);
  expect(measure).toHaveBeenCalled();
  expect(compactedBytes(out, { computeBody })).toBe(compactedBytes(out, measure));
  expect(compactedBytes(out, { measure })).toBeGreaterThan(target); // fixed body may exceed the soft target
  expect(compactToBudget(out, target, { measure })).toBe(out);
});

test('the original envelope is retained when an actual-body adapter makes row omission larger', () => {
  const messages = sequence();
  const measure = candidate => candidate.some(message => parse(message).datasets[0].compacted) ? 1000000 : 50000;
  expect(compactToBudget(messages, 0, { measure })).toBe(messages);
});

test('invalid full-body measurements fail explicitly rather than silently passing the budget', () => {
  for (const measured of [NaN, Infinity, -1, '10', Promise.resolve(10)])
    expect(() => compactedBytes([], { measure: () => measured })).toThrow(TypeError);
});
