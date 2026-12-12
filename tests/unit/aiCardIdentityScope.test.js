'use strict';
jest.mock('mysql2/promise', () => ({ createPool: jest.fn(() => { throw new Error('Live DB forbidden'); }) }));
const { toCardIdentityRows, matchByIdentity } = require('../../src/modules/ai/service/business/cardIdentity');
const { createBusinessReadRepository } = require('../../src/modules/ai/service/business/businessRead');

const rows = toCardIdentityRows([
  { id: 'icbc-1', card_type: 'credit', last4_no: '6036', bankName: '中国工商银行', alias: '甲卡' },
  { id: 'icbc-2', card_type: 'credit', last4_no: '8888', bankName: '中国工商银行', alias: '乙卡' },
  { id: 'cmb-1', card_type: 'credit', last4_no: '9999', bankName: '中国招商银行', alias: '丙卡' },
]);

test('bank and type select an account only when the intersection is unique', () => {
  expect(matchByIdentity('工商银行信用卡', rows)).toBeNull();
  expect(matchByIdentity('工商银行信用卡', [...rows].reverse())).toBeNull();
  expect(matchByIdentity('招行信用卡', rows)?.id).toBe('cmb-1');
  expect(matchByIdentity('招行信用卡', [...rows, rows[2]])?.id).toBe('cmb-1');
});

test('duplicate tails require unique bank/type evidence and reject conflicting evidence', () => {
  const duplicate = toCardIdentityRows([
    { id: 'icbc-credit', card_type: 'credit', last4_no: '6036', bankName: '中国工商银行' },
    { id: 'icbc-debit', card_type: 'debit', last4_no: '6036', bankName: '中国工商银行' },
    { id: 'cmb-credit', card_type: 'credit', last4_no: '6036', bankName: '中国招商银行' },
  ]);
  expect(matchByIdentity('尾号6036', duplicate)).toBeNull();
  expect(matchByIdentity('工商银行尾号6036', duplicate)).toBeNull();
  expect(matchByIdentity('工商银行信用卡尾号6036', duplicate)?.id).toBe('icbc-credit');
  expect(matchByIdentity('招商银行信用卡6036', duplicate)?.id).toBe('cmb-credit');
  expect(matchByIdentity('招商银行信用卡6036', rows)).toBeNull();
  expect(matchByIdentity('工商银行借记卡6036', rows)).toBeNull();
  expect(matchByIdentity('工商银行信用卡尾号6036', [...duplicate, { ...duplicate[0], id: 'second-credit' }])).toBeNull();
});

test('dates, amounts and long-number fragments do not override an explicit card identity', () => {
  expect(matchByIdentity('2026-11-25 工商信用卡尾号6036，消费6036元', rows)?.id).toBe('icbc-1');
  expect(matchByIdentity('2026-11-25 招行信用卡，消费1000元', rows)?.id).toBe('cmb-1');
  expect(matchByIdentity('2026年招行信用卡消费汇总', rows)?.id).toBe('cmb-1');
  expect(matchByIdentity('尾号16036', rows)).toBeNull();
});

function repository(candidates) {
  const statements = [];
  const amount = { 'icbc-1': 10, 'icbc-2': 20, 'cmb-1': 100 };
  const executor = {
    query: jest.fn(async () => {}), beginTransaction: jest.fn(async () => {}), rollback: jest.fn(async () => {}),
    execute: jest.fn(async ({ sql }, params) => {
      statements.push({ sql, params });
      if (sql.includes('SELECT c.id, c.card_type AS cardType')) return [candidates];
      if (sql.includes('SELECT c.id AS cardId')) return [candidates.map(row => ({ ...row, cardId: row.id }))];
      if (sql.includes('FROM account a JOIN card_base c') && sql.includes('a.direction = 0')) {
        const ids = params.filter(value => Object.hasOwn(amount, value));
        const selected = candidates.filter(row => !ids.length || ids.includes(row.id));
        if (sql.includes('AS matchedRowCount')) return [[{ expense: selected.reduce((sum, row) => sum + amount[row.id], 0).toFixed(2),
          count: selected.length, unpricedCount: 0, matchedRowCount: selected.length }]];
        return [selected.map(row => ({ cardId: row.id, month: '2026-11', name: row.name, cardType: 'credit', currency: 'CNY',
          amountCNY: amount[row.id].toFixed(2), count: 1, unpricedCount: 0, sourceCurrencies: 'CNY', bankName: row.bankName, tail: row.tail }))];
      }
      return [[]];
    }),
  };
  return { repo: createBusinessReadRepository({ executor, now: () => new Date('2026-11-25T04:00:00Z') }), statements };
}
const input = { domains: ['card'], datasetId: 'card-monthlyConsumption', startDate: '2026-11-01', endDate: '2026-11-25', cardTypes: ['credit'] };

test.each([[rows], [[...rows].reverse()]])('bank consumption sums the requested card set regardless of candidate order', async candidates => {
  const { repo, statements } = repository(candidates);
  const result = await repo.query('owner', { ...input, message: '这个月工商银行信用卡消费多少' });
  const dataset = result.datasets.find(item => item.datasetId === input.datasetId);
  expect(dataset.summary.expense).toBe('30.00');
  expect(dataset.rows.map(row => row.cardId).sort()).toEqual(['icbc-1', 'icbc-2']);
  const facts = statements.find(item => item.sql.includes('AS matchedRowCount'));
  expect(facts.sql).toContain('AND a.card_id IN (?,?)');
  expect(facts.params).toEqual(expect.arrayContaining(['icbc-1', 'icbc-2']));
  expect(facts.params).not.toContain('cmb-1');
});

test('single tail limits one card and conflicting tail/bank never falls back to another account', async () => {
  const { repo } = repository(rows);
  const result = await repo.query('owner', { ...input, message: '工商银行信用卡尾号6036这个月消费多少' });
  expect(result.datasets.find(item => item.datasetId === input.datasetId).summary.expense).toBe('10.00');
  await expect(repo.query('owner', { ...input, message: '招商银行信用卡尾号6036这个月消费多少' }))
    .rejects.toMatchObject({ code: 'AI_TOOL_ARGUMENT_INVALID' });
});

test('transaction details still require one uniquely identified card', async () => {
  const { repo } = repository(rows);
  await expect(repo.query('owner', { ...input, datasetId: 'card-transactions', message: '工商银行信用卡这个月逐笔流水' }))
    .rejects.toMatchObject({ code: 'AI_TOOL_ARGUMENT_INVALID' });
});
