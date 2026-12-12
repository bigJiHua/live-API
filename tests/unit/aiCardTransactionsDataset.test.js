jest.mock('mysql2/promise', () => ({ createPool: jest.fn() }));
const mysql = require('mysql2/promise');
const { createBusinessReadRepository } = require('../../src/modules/ai/service/business/businessRead');
const { buildDatasetIntent } = require('../../src/modules/ai/service/query/queryDatasetIntent');
const { buildTaskContext } = require('../../src/modules/ai/service/conversation/taskContext');

const { FIELD_ALLOWLIST } = require('../../src/modules/ai/service/query/analysisPreviews');

// 2026-11-16（能力开放）：按卡逐笔流水明细。
// 背景：底层 account.card_id 一直存在，但读侧此前只有「按卡区间消费统计」（card-monthlyConsumption，
// 只给聚合）与「全账本明细且不带卡」（finance-transactions），于是「这张卡这个月每一笔」永远取不到
// （按卡名/尾号筛账本明细恒 0 行，实测已确认）。本次新增 card-transactions：
//   · 卡定位只认本轮卡片事实（卡别名或尾号），必须唯一命中，否则要求澄清；
//   · 口径与 finance-transactions 完全一致（消费口径：剔除转账、信用卡还款、已删除与冲正）；
//   · 方向沿用账本原值（0 支出 / 1 收入），不改写金额、不重排方向；
//   · 同范围同卡的逐笔已定价合计必须等于按卡区间消费统计（衔接）。
const now = () => new Date('2026-11-16T05:00:00Z');
const scope = { startDate: '2026-11-01', endDate: '2026-11-16' };
const CARDS = [
  { cardId: 'card-debit-6001', sourceSort: 3, name: '工资储蓄卡', type: '借记卡', status: '正常', bankName: '招商银行', tail: '6001' },
  { cardId: 'card-debit-6002', sourceSort: 4, name: '应急储蓄卡', type: '借记卡', status: '正常', bankName: '招商银行', tail: '6002' },
  { cardId: 'card-virtual', sourceSort: 1, name: '微信支付宝余额', type: '虚拟余额', status: '正常', bankName: null, tail: '0001' },
];
// 2026-11-16（用户拍板放开类别）：按卡流水类别全开 —— 普通消费、转账、信用卡还款与冲正全部提供。
const TX_6001 = [
  { date: '2026-11-15', direction: 0, amount: '100.00', currency: 'CNY', amountCNY: '100.00', category: '信用卡还款',
    payType: '还款', payMethod: '银行卡', remark: '信用卡还款至日常信用卡', cardName: '工资储蓄卡', cardType: '借记卡', tail: '6001' },
  { date: '2026-11-13', direction: 0, amount: '3.50', currency: 'CNY', amountCNY: '3.50', category: '餐饮',
    payType: '餐饮', payMethod: '银行卡', remark: '买菜', cardName: '工资储蓄卡', cardType: '借记卡', tail: '6001' },
  { date: '2026-11-12', direction: 1, amount: '8500.00', currency: 'CNY', amountCNY: '8500.00', category: '工资',
    payType: '工资', payMethod: '银行卡', remark: '工资', cardName: '工资储蓄卡', cardType: '借记卡', tail: '6001' },
  { date: '2026-11-10', direction: 0, amount: '400.00', currency: 'CNY', amountCNY: '400.00', category: '转账',
    payType: '转账', payMethod: '银行卡', remark: '现金备用', cardName: '工资储蓄卡', cardType: '借记卡', tail: '6001' },
  { date: '2026-11-03', direction: 0, amount: '3500.00', currency: 'CNY', amountCNY: '3500.00', category: '住房',
    payType: '住房', payMethod: '银行卡', remark: '住房月租', cardName: '工资储蓄卡', cardType: '借记卡', tail: '6001' },
];
let conn;
beforeEach(() => {
  jest.clearAllMocks();
  conn = { query: jest.fn().mockResolvedValue(), beginTransaction: jest.fn().mockResolvedValue(),
    execute: jest.fn().mockResolvedValue([[]]), rollback: jest.fn().mockResolvedValue(), release: jest.fn() };
  mysql.createPool.mockReturnValue({ getConnection: jest.fn().mockResolvedValue(conn), end: jest.fn().mockResolvedValue() });
});
function repo() { return createBusinessReadRepository({ dbConfig: { user: 'ai_readonly' }, now }); }

// 按 SQL 形状返回对应数据（读侧一条 SELECT 一组结果）。
function mockReads({ cards = CARDS, tx = TX_6001, totals = null } = {}) {
  // mysql2 的 execute 返回 [rows, fields]，读侧解构出 rows 后必须是数组。
  conn.execute.mockImplementation(async ({ sql }) => {
    if (sql.includes('AS sourceSort')) return [cards];
    if (sql.includes('AS cardName')) return [tx];
    if (sql.includes('AS income') && sql.includes('FROM account a')) {
      return [[totals || { income: '8500.00', expense: '4003.50', count: 5, incomeCount: 1, expenseCount: 4, unpricedCount: 0, consumptionExpense: '3503.50' }]];
    }
    return [[]];
  });
}
async function readCardTransactions(message, extra = {}) {
  const result = await repo().query('owner-1', { ...scope, scope, domains: ['card'], message, datasetId: 'card-transactions', ...extra });
  return result.datasets.find(dataset => dataset.datasetId === 'card-transactions');
}

test('按尾号取到那张卡的逐笔流水，方向与金额沿用账本原值', async () => {
  mockReads();
  const dataset = await readCardTransactions('列出招商银行借记卡尾号 6001 这个月的银行卡收支明细');
  expect(dataset).toBeTruthy();
  expect(dataset.rows).toHaveLength(5);
  expect(dataset.rows.map(row => row.direction)).toEqual([0, 0, 1, 0, 0]);
  expect(dataset.rows.find(row => row.direction === 1).amountCNY).toBe('8500.00');
  expect(dataset.rows.every(row => row.tail === '6001')).toBe(true);
  expect(dataset.summary.count).toBe(5);
  expect(dataset.summary.incomeCount).toBe(1);
  expect(dataset.summary.expenseCount).toBe(4);
  expect(dataset.queryMeta.matchedRowCount).toBe(5);
  expect(dataset.queryMeta.rowsComplete).toBe(true);
  // 内部卡片 id 不外发，只给别名/类型/尾号。
  expect(dataset.columns.map(column => column.key)).toEqual(
    ['date', 'direction', 'amount', 'currency', 'amountCNY', 'category', 'payType', 'payMethod', 'remark', 'cardName', 'cardType', 'tail']);
  for (const column of dataset.columns) expect(FIELD_ALLOWLIST.card).toContain(column.key);
});

test('按卡别名同样能定位到同一张卡', async () => {
  mockReads();
  const dataset = await readCardTransactions('工资储蓄卡这个月的收支明细');
  expect(dataset.rows).toHaveLength(5);
  expect(dataset.rows.every(row => row.cardName === '工资储蓄卡')).toBe(true);
});

test('指认不到卡或指认到多张卡时不返回数据，要求先澄清', async () => {
  mockReads();
  await expect(readCardTransactions('这个月的银行卡收支明细')).rejects.toMatchObject({ code: 'AI_TOOL_ARGUMENT_INVALID' });
  // 两张卡各自带尾号才算指认到两张：此时不猜，直接要求澄清。
  await expect(readCardTransactions('列出尾号 6001、尾号 6002 这两张卡这个月的流水'))
    .rejects.toMatchObject({ code: 'AI_TOOL_ARGUMENT_INVALID', message: expect.stringContaining('多张卡片') });
});

test('方向过滤只影响方向，不改金额也不改笔数口径', async () => {
  mockReads();
  const result = await repo().query('owner-1', { ...scope, scope, domains: ['card'],
    message: '尾号 6001 的支出明细', datasetId: 'card-transactions', direction: 'expense' });
  const dataset = result.datasets.find(item => item.datasetId === 'card-transactions');
  expect(dataset.queryMeta.filters.direction).toBe('expense');
  const sql = conn.execute.mock.calls.map(call => call[0].sql).find(text => text.includes('AS cardName'));
  expect(sql).toContain('a.direction = 0');
});

test('逐笔已定价合计与按卡区间消费统计一致（口径衔接）', async () => {
  mockReads();
  const dataset = await readCardTransactions('尾号 6001 这个月的收支明细');
  const expense = dataset.rows.filter(row => Number(row.direction) === 0)
    .reduce((sum, row) => sum + Number(row.amountCNY), 0);
  // 2026-11-16（用户拍板放开类别）：全类别支出含还款与转账，消费口径小计才等于按卡区间消费统计。
  expect(expense).toBeCloseTo(4003.50, 2);
  expect(dataset.summary.expense).toBe('4003.50');
  expect(dataset.summary.consumptionExpense).toBe('3503.50');
  expect(dataset.rows.some(row => row.payType === '还款')).toBe(true);
  expect(dataset.rows.some(row => row.payType === '转账')).toBe(true);
});

test('单卡逐笔明细的原话钉到 card-transactions，卡片消费统计仍是聚合', () => {
  const detail = buildTaskContext({ message: '列出招商银行借记卡尾号 6001 这个月的银行卡收支明细', today: '2026-11-16' });
  expect(detail).toMatchObject({ mode: 'query', subject: 'cards', metric: 'card-transactions', targetDatasetId: 'card-transactions' });
  const aggregate = buildTaskContext({ message: '列出招商银行借记卡尾号 6001 这个月的消费统计', today: '2026-11-16' });
  expect(aggregate).toMatchObject({ subject: 'cards', metric: 'card-consumption', targetDatasetId: 'card-monthlyConsumption' });
});

// 2026-11-18（用户原话「招商银行借记卡 6001 尾号，这个月的流水支出类别为 餐饮」）：
// ① 卡定位正则此前只认「尾号 6001」，数字在前的「6001 尾号」直接报「未能定位到具体卡片」；
// ② card-transactions 没有 filter，模型只能绕道全账本明细（不带卡、无法归属）。
test('「6001 尾号」（数字在前的语序）同样能定位到卡', async () => {
  mockReads();
  const dataset = await readCardTransactions('帮我筛选招商银行借记卡 6001 尾号，这个月的流水支出类别为 餐饮 的所有流水明细');
  expect(dataset.rows.length).toBeGreaterThan(0);
});

test('filter=餐饮 下推到 SQL（分类/备注/币种，口径与 finance-transactions 一致）', async () => {
  mockReads();
  await readCardTransactions('帮我筛选招商银行借记卡 6001 尾号，这个月的流水支出类别为 餐饮 的所有流水明细',
    { filter: '餐饮' });
  // 读侧 execute 首参是 {sql, timeout} 对象（mysql2 形态），断言要解构 .sql。
  const txCall = conn.execute.mock.calls.find(([query]) => String(query?.sql ?? query).includes('AS cardName'));
  expect(txCall).toBeTruthy();
  const [query, params] = txCall;
  const sqlText = String(query.sql);
  expect(sqlText).toContain("INSTR(LOWER(COALESCE(cat.name, '未分类')), LOWER(?)) > 0");
  expect(params).toContain('餐饮');
  expect(params[3]).toBe('card-debit-6001');
  const totalsCall = conn.execute.mock.calls.find(([q]) => String(q?.sql ?? q).includes('AS income') && String(q?.sql ?? q).includes('INSTR'));
  expect(totalsCall).toBeTruthy();
  expect(totalsCall[1]).toContain('餐饮');
});
// 2026-11-18（PLAN_AI_REGEX_OVERHAUL 批次二）：cardRef 显式引用——
// 服务端把候选柄反解成 cardId 后传入，读侧按 id 精确命中（零语序依赖）；
// 原话正则匹配降级为「模型未提供 ref 时」的兜底。
test('显式 cardId（服务端反解产物）优先定位，原话无尾号语序也能取数', async () => {
  mockReads();
  const dataset = await readCardTransactions('这个月的流水支出类别为 餐饮 的所有流水明细', { cardId: 'card-debit-6001', filter: '餐饮' });
  expect(dataset.rows.length).toBeGreaterThan(0);
  const txCall = conn.execute.mock.calls.find(([query]) => String(query?.sql ?? query).includes('AS cardName'));
  expect(txCall[1]).toContain('card-debit-6001');
});

test('显式 cardId 不在清单中时明确报错（fail-closed）', async () => {
  mockReads();
  await expect(readCardTransactions('这个月的流水明细', { cardId: 'card-gone' }))
    .rejects.toMatchObject({ code: 'AI_TOOL_ARGUMENT_INVALID', message: expect.stringContaining('候选柄对应的卡片不在清单中') });
});