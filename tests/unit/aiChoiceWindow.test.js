'use strict';
const { validateTool, selectSnapshot } = require('../../src/modules/ai/service/orchestration/v3Tools');
const { createPreviewStore } = require('../../src/modules/ai/service/query/analysisPreviews');
const { CHOICE_WINDOW_BYTES } = require('../../src/modules/ai/service/query/choiceContracts');
const scope = { domains: ['finance'], startDate: '2026-11-25', endDate: '2026-11-25' };
const asOf = '2026-11-25T04:00:00Z';
const byteLength = value => Buffer.byteLength(JSON.stringify(value));
const snapshot = (group, rows) => ({ scope, asOf, datasets: [], choices: { [group]: rows } });

function previewStore() {
  const records = new Map();
  const executor = { execute: jest.fn(async (sql, params) => {
    if (sql.startsWith('INSERT INTO ai_analysis_preview')) {
      const [id, user_id, digest, payload, created_at, expires_at] = params;
      records.set(id, { id, user_id, digest, payload, created_at, expires_at, approved_at: null });
    } else if (sql.startsWith('SELECT')) return [[records.get(params[0])].filter(Boolean)];
    else if (sql.startsWith('UPDATE ai_analysis_preview SET approved_at = ?')) records.get(params[1]).approved_at = params[0];
    return [{ affectedRows: 1 }];
  }) };
  return createPreviewStore({ executor, now: () => new Date(asOf) });
}

test('preview admits the published group contracts, while the next row is rejected', async () => {
  const store = previewStore();
  const categories = Array.from({ length: 501 }, (_, i) => ({ id: `category-${i}`, name: `分类${i}`, type: 'expense' }));
  const cards = Array.from({ length: 200 }, (_, i) => ({ id: `card-${i}`, name: `账户${i}` }));
  await expect(store.prepare('owner', { scope, message: '查看候选', snapshot: snapshot('categories', categories) }))
    .resolves.toHaveProperty('choices.categories.length', 501);
  await expect(store.prepare('owner', { scope, message: '查看候选', snapshot: snapshot('cards', cards) }))
    .resolves.toHaveProperty('choices.cards.length', 200);
  await expect(store.prepare('owner', { scope, message: '查看候选', snapshot: snapshot('categories', [...categories, { id: 'extra', name: '额外' }]) }))
    .rejects.toMatchObject({ code: 'AI_PREVIEW_INVALID' });
  await expect(store.prepare('owner', { scope, message: '查看候选', snapshot: snapshot('cards', [...cards, { id: 'extra', name: '额外' }]) }))
    .rejects.toMatchObject({ code: 'AI_PREVIEW_INVALID' });
});

test('all 501 categories remain reachable through byte-sized approved pages with accurate offsets', async () => {
  const store = previewStore();
  const categories = Array.from({ length: 501 }, (_, i) => ({ id: `category-${i}`, name: `分类${i}`, type: 'expense', remark: '日常分类说明' }));
  const raw = snapshot('categories', categories);
  const seen = [], pageSizes = [];
  let offset = 0;
  do {
    const args = validateTool('list_choices', { domain: 'finance', group: 'categories', offset }, '2026-11-25');
    const selected = selectSnapshot('list_choices', args, raw);
    const prepared = await store.prepare('owner', { scope, message: '查看全部分类', snapshot: selected });
    await store.approveAndGet('owner', prepared.previewId, true);
    const payload = await store.toProvider('owner', prepared.previewId);
    const coverage = payload.choiceCoverage.categories;
    expect(coverage.total).toBe(501);
    expect(coverage.returned).toBe(payload.choices.categories.length);
    expect(byteLength({ scope: payload.scope, datasets: payload.datasets, choices: payload.choices, asOf: payload.asOf,
      readContracts: [], choiceCoverage: payload.choiceCoverage })).toBeLessThan(16 * 1024);
    for (const row of payload.choices.categories) seen.push(await store.resolve('owner', prepared.previewId, row.ref, 'category'));
    pageSizes.push(coverage.returned);
    offset = coverage.nextOffset;
  } while (offset != null);
  expect(new Set(seen).size).toBe(501);
  expect(seen).toEqual(categories.map(row => row.id));
  expect(pageSizes.length).toBeGreaterThan(1);
});

test('a legal 200-card request is fitted before ref mapping and keeps identifying aliases and tails', async () => {
  const store = previewStore();
  const cards = Array.from({ length: 200 }, (_, i) => ({ id: `card-${i}`, name: `中国工商银行·信用卡·尾号${1000 + i}`,
    bankName: '中国工商银行', cardType: 'credit', type: 'credit', tail: String(1000 + i), alias: `日常消费卡${i}` }));
  const args = validateTool('list_choices', { domain: 'finance', group: 'cards', limit: 200 }, '2026-11-25');
  const selected = selectSnapshot('list_choices', args, snapshot('cards', cards));
  const prepared = await store.prepare('owner', { scope, message: '选择账户', snapshot: selected });
  await store.approveAndGet('owner', prepared.previewId, true);
  const payload = await store.toProvider('owner', prepared.previewId);
  expect(payload.choices.cards.length).toBeGreaterThan(0);
  expect(payload.choices.cards.length).toBeLessThan(200);
  expect(payload.choices.cards[0]).toMatchObject({ alias: '日常消费卡0', tail: '1000' });
  expect(payload.choiceCoverage.cards).toMatchObject({ total: 200, returned: payload.choices.cards.length, hasMore: true, byteLimited: true,
    nextOffset: payload.choices.cards.length });
  expect(byteLength({ ...payload, message: undefined })).toBeLessThanOrEqual(CHOICE_WINDOW_BYTES);
});

test('post-scrub ref projection adjusts coverage and removes refs for rows that were never published', async () => {
  const store = previewStore();
  const rows = Array.from({ length: 12 }, (_, i) => ({ id: `category-${i}`, name: 'owner'.repeat(100), type: 'expense' }));
  const args = validateTool('list_choices', { domain: 'finance', group: 'categories' }, '2026-11-25');
  const selected = selectSnapshot('list_choices', args, snapshot('categories', rows));
  const originalLength = selected.choices.categories.length;
  const prepared = await store.prepare('owner', { scope, message: '查看分类', snapshot: selected });
  await store.approveAndGet('owner', prepared.previewId, true);
  const payload = await store.toProvider('owner', prepared.previewId);
  const saved = await store.get('owner', prepared.previewId);
  expect(payload.choices.categories.length).toBeLessThan(originalLength);
  expect(payload.choiceCoverage.categories.nextOffset).toBe(payload.choices.categories.length);
  expect(Object.keys(saved.refMap)).toEqual(payload.choices.categories.map(row => row.ref));
  expect(byteLength({ ...payload, message: undefined })).toBeLessThanOrEqual(CHOICE_WINDOW_BYTES);
});

test('small dictionaries remain complete despite a model row limit', () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({ id: `c${i}`, name: `分类${i}`, type: 'expense' }));
  const args = validateTool('list_choices', { domain: 'finance', group: 'categories', limit: 1 }, '2026-11-25');
  const selected = selectSnapshot('list_choices', args, snapshot('categories', rows));
  expect(selected.choices.categories).toHaveLength(10);
  expect(selected.choiceCoverage.categories).toEqual({ total: 10, returned: 10, truncated: false });
});
