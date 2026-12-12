const { explicitPeriod, buildQueryContext } = require('../../src/modules/ai/service/query/queryContext');

const today = '2026-11-15';

test('一个明确起始日加上「到今天」上界是一段范围', () => {
  expect(explicitPeriod('11 月 1 号到今天每天的收支情况。以折线图的方式呈现给我，你没搞错吧？要折线图。', today))
    .toEqual({ startDate: '2026-11-01', endDate: '2026-11-15' });
  expect(explicitPeriod('2026-11-01到今天的收支', today)).toEqual({ startDate: '2026-11-01', endDate: '2026-11-15' });
  expect(explicitPeriod('11月1号至今的收支', today)).toEqual({ startDate: '2026-11-01', endDate: '2026-11-15' });
  expect(explicitPeriod('11月1号到今天为止的收支', today)).toEqual({ startDate: '2026-11-01', endDate: '2026-11-15' });
});

test('「这个月截至今日」保持本月到今天，不塌成今天这一天', () => {
  expect(explicitPeriod('那你以柱状图形式，左边为支出，右边为收入的数据格式，展现出这个月截至今日的所有每日的收支情况。', today))
    .toEqual({ startDate: '2026-11-01', endDate: '2026-11-15' });
  expect(explicitPeriod('最近3天到今天的每日收支', today)).toEqual({ startDate: '2026-11-13', endDate: '2026-11-15' });
  // 中文日数不构成明确范围（与既有「最近三天」一致），但不能再塌成今天这一天。
  expect(explicitPeriod('最近三天到今天的每日收支', today)).toBeNull();
  expect(explicitPeriod('本月到今天的收支', today)).toEqual({ startDate: '2026-11-01', endDate: '2026-11-15' });
});

test('单日与既有范围语义不受影响', () => {
  expect(explicitPeriod('今天的流水', today)).toEqual({ startDate: '2026-11-15', endDate: '2026-11-15' });
  expect(explicitPeriod('本月收支', today)).toEqual({ startDate: '2026-11-01', endDate: '2026-11-15' });
  expect(explicitPeriod('上个月收支', today)).toEqual({ startDate: '2026-10-01', endDate: '2026-10-31' });
  expect(explicitPeriod('11月1日至9日', today)).toEqual({ startDate: '2026-11-01', endDate: '2026-11-09' });
  expect(explicitPeriod('最近三个月', today)).toEqual({ startDate: '2026-09-01', endDate: '2026-11-15' });
  expect(explicitPeriod('昨天支出', today)).toEqual({ startDate: '2026-11-14', endDate: '2026-11-14' });
});

test('起始日在今天之后的「到今天」请求按无效日历处理', () => {
  expect(() => explicitPeriod('11月20号到今天的收支', today)).toThrow(expect.objectContaining({ code: 'AI_SCOPE_INVALID' }));
});

test('查询上下文使用修正后的范围并保留收支总览口径', () => {
  const context = buildQueryContext({ message: '11 月 1 号到今天每天的收支情况。以折线图的方式呈现给我。', today });
  expect(context.activeQuery).toMatchObject({ startDate: '2026-11-01', endDate: '2026-11-15', metric: 'summary', direction: null });
});