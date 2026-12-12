// 2026-11-23（负责人实机）：资金核验范围 = 「被使用的卡 + 与它共享额度池的卡」。
// 旧口径扫描用户**全部**信用卡：20 张里有 4 张外币卡（currency=USD），只要任何一张配置
// 不符合 CNY 口径，用户所有 CNY 信用卡消费都被 CREDIT_CONFIG_INVALID 挡死——
// 实机：建行正青春 1016 配置完好，仍被无关外币卡连坐。且项目口径本来就是
// 「不同币种不能直接相加」，把外币卡额度并进同一组核验本身就是错的。
jest.mock('../../src/common/config/db', () => ({ execute: jest.fn(() => { throw new Error('Public DB forbidden'); }) }));
const { preflightTransaction } = require('../../src/common/services/financialPreflight');

const NOW = new Date('2026-11-23T04:00:00Z');
const FIELDS = { amount: '17.35', direction: 0, currency: 'CNY', transDate: '2026-11-23',
  accountId: 'card-1016', categoryId: 'cat-1', payMethod: '银行卡' };
const USED = { id: 'card-1016', card_type: 'credit', currency: 'CNY', status: '正常', share_pool_id: null,
  credit_limit: '8000.00', temp_limit: '0.00', bill_day: 18, repay_day: 7, update_time: NOW };
const LEDGER = [{ id: 'a1', card_id: 'card-1016', currency: 'CNY', direction: 0, amount: '17.35',
  exchange_rate: null, trans_date: '2026-11-22', category_id: null, reversed_id: null }];

function executor(handlers) {
  return { execute: jest.fn(async (input, params) => {
    const sql = typeof input === 'string' ? input : input.sql;
    for (const [needle, rows] of handlers) if (sql.includes(needle)) return [typeof rows === 'function' ? rows(params) : rows];
    return [[]];
  }) };
}
const creditAggregate = async () => ({ cards: [{ cardId: 'card-1016', shared: false, avail: '7982.6500' }] });

test('外币信用卡不能连坐：用户其它信用卡是 USD 时，配置完好的 CNY 信用卡仍可核验通过', async () => {
  const seen = [];
  const db = executor([
    ['FROM card_base WHERE user_id = ? AND id = ?', () => [USED]],                       // cardSelect（被用的卡）
    ["AND (id = ?", () => { seen.push('members'); return [USED]; }], // 核验范围：只有被用的卡
    ['FROM account WHERE', LEDGER],
    ['FROM card_foreign_register', () => []],
    ['FROM card_repay', () => []],
  ]);
  const result = await preflightTransaction(db, 'owner', FIELDS, { now: NOW, creditAggregate });
  expect(result.status).toBe('pass');
  expect(result.reasonCodes).toEqual([]);
  // 范围断言：核验查询带「id = ?」锚定被用的卡，而不是全量信用卡清单
  expect(seen).toEqual(['members']);
  const memberSql = db.execute.mock.calls.find(([{ sql }]) => sql.includes('AND (id = ?'))[0].sql;
  expect(memberSql).toContain('AND (id = ?');
});

test('被使用的信用卡自己配置不完整 → 给出指向该卡的明确文案', async () => {
  const broken = { ...USED, bill_day: null };
  const db = executor([
    ['FROM card_base WHERE user_id = ? AND id = ?', () => [broken]],
    ['AND (id = ?', () => [broken]],
    ['FROM account WHERE', () => [LEDGER]],
    ['FROM card_foreign_register', () => []],
    ['FROM card_repay', () => []],
  ]);
  const result = await preflightTransaction(db, 'owner', FIELDS, { now: NOW, creditAggregate });
  expect(result.status).toBe('block');
  expect(result.reasonCodes).toContain('CREDIT_CONFIG_INVALID');
  expect(result.reasons.find(r => r.code === 'CREDIT_CONFIG_INVALID').message).toContain('这张信用卡');
});

test('共享额度池：池成员一起核验（池内占用会吃掉本卡可用额度）', async () => {
  const pooled = { ...USED, share_pool_id: 'pool-1' };
  const sibling = { ...USED, id: 'card-sibling', share_pool_id: 'pool-1' };
  const db = executor([
    ['FROM card_base WHERE user_id = ? AND id = ?', () => [pooled]],
    ['AND (id = ?', () => [pooled, sibling]],
    ['FROM card_credit_pool WHERE', () => [{ id: 'pool-1', currency: 'CNY', total_credit_limit: '8000.00', total_temp_limit: '0.00' }]],
    ['FROM account WHERE', LEDGER],
    ['FROM card_foreign_register', () => []],
    ['FROM card_repay', () => []],
  ]);
  const result = await preflightTransaction(db, 'owner', FIELDS, { now: NOW, creditAggregate: async () =>
    ({ cards: [{ cardId: 'card-1016', cards: [{ cardId: 'card-1016' }, { cardId: 'card-sibling' }],
      shared: true, poolId: 'pool-1', avail: '7965.3000' }] }) });
  expect(result.status).toBe('pass');
  const memberSql = db.execute.mock.calls.find(([{ sql }]) => sql.includes('AND (id = ? OR share_pool_id'))[0].sql;
  expect(memberSql).toContain('OR share_pool_id = ?');
});
