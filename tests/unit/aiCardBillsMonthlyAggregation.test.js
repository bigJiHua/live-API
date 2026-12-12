const { aggregateSql, totalsSql, normalizeTotals } = require('../../src/modules/ai/service/query/largeDatasetSql');

// 2026-11-18：card-bills 按账单月聚合（resolution=month）。
// 背景（实机会话 17:46）：「今年每月负债走势」需要 12 个月 × 2 序列数据点，模型为合规
// 把每月合计全走 calculate（12~19 次工具往返）→ 轮总时限 285s 爆掉（AI_TURN_TIMEOUT）。
// 解法：数据集能力直接覆盖——按账单月聚合各卡的当期账单/待还/已还合计，
// 模型一次查询拿到全部数据点，图表值即回执值，零 calculate、零截断机会。
describe('card-bills monthly aggregation', () => {
  const sql = aggregateSql('card-bills', 'month', 'SELECT ai_source.* FROM (raw) AS ai_source', []);

  test('groups by the native bill_month column without depending on a date column', () => {
    expect(sql.sql).toContain('GROUP BY ai_source.`month`');
    expect(sql.sql).toContain('ROUND(SUM(ai_source.`billAmount`), 2) AS `billAmount`');
    expect(sql.sql).toContain('ROUND(SUM(ai_source.`needRepay`), 2) AS `needRepay`');
    expect(sql.sql).toContain('ROUND(SUM(ai_source.`repaid`), 2) AS `repaid`');
    expect(sql.sql).not.toContain('ai_source.`date`');
    expect(sql.sql).toContain('AS `month`');
  });

  test('columns expose bill-month totals in yuan with the count column', () => {
    expect(sql.columns.find(item => item.key === 'month')).toMatchObject({ label: '账单月', type: 'date' });
    expect(sql.columns.find(item => item.key === 'billAmount')).toMatchObject({ label: '当期账单合计', type: 'money' });
    expect(sql.columns.find(item => item.key === 'needRepay')).toMatchObject({ label: '当前待还合计', type: 'money' });
    expect(sql.columns.some(item => item.key === 'count')).toBe(true);
  });

  test('the policy states the snapshot and cross-month caveats', () => {
    expect(sql.policy).toContain('跨月待还不能相加');
    expect(sql.policy).toContain('不是历史时点负债');
    expect(sql.summaryComplete).toBe(true);
  });

  test('totals use the bill_month period key', () => {
    const totals = totalsSql('card-bills', 'SELECT ai_source.* FROM (raw) AS ai_source');
    expect(totals).toContain('ai_source.`month`');
    expect(totals).not.toContain('ai_source.`date`');
    expect(totals).toContain('SUM(ai_source.`billAmount`)');
  });

  test('legacy projections are unchanged (no regression on existing definitions)', () => {
    const salary = aggregateSql('work-salary', 'month', 'SELECT ai_source.* FROM (raw) AS ai_source', []);
    expect(salary.sql).toContain('LEFT(ai_source.`date`, 7)');
    expect(salary.sql).toContain('AS `date`');
    expect(salary.sql).toContain('GROUP BY LEFT(ai_source.`date`, 7)');
  });

  test('normalizeTotals keeps the generic shape for card-bills', () => {
    const out = normalizeTotals('card-bills', { sourceRecordCount: 29, billAmount: '40882.78', firstDate: '2026-01', lastDate: '2026-12' }, value => value);
    expect(out.sourceRecordCount).toBe(29);
    expect(out.summaryComplete).toBe(true);
    expect(out.summary.billAmount).toBe('40882.78');
  });
});