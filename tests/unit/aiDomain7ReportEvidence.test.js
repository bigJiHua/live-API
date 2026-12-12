// V3 行为锁定（PLAN_AI_V4_CHAT_CAPTURE_20261122）：本套件锁 V3 数字证据规则，套件级关闭 V4 对话内短路。
process.env.AI_V4_CAPTURE_IN_CHAT = '0';
const { verifyChatNumbers } = require('../../src/modules/ai/service/claims/chatNumericEvidence');
const { validationRuleFeedback } = require('../../src/modules/ai/service/orchestration/validationFeedbackRules');

// 2026-11-15（域7 复现）：报表/统计类问答几乎全部撞上「数字仍缺少本轮可信证据」。
// 取证（会话 211445c4，21:19-21:37）：44 次 AI_NUMBER_NOT_GROUNDED，无证据数字里
// 大量是卡尾号（6001/6002/7001…）、日期简写（11-12、11 月 1—15 日）与派生值。
// 这里逐条钉住三类口径：标识数字是已发布事实、日期简写按已验证日期处理、无证据数字仍必须被拒。

const daily = {
  datasetId: 'finance-daily', domain: 'finance', title: '收支每日汇总',
  columns: [{ key: 'date', label: '日期', type: 'date' }, { key: 'income', label: '收入', type: 'money' },
    { key: 'expense', label: '支出', type: 'money' }, { key: 'count', label: '笔数', type: 'number' }],
  rows: [{ date: '2026-11-12', income: '8500.00', expense: '68.11', count: '4' },
    { date: '2026-11-15', income: '1000.00', expense: '108.97', count: '2' }],
  summary: { income: '9500.00', expense: '6051.08', count: 63 },
  queryMeta: { version: 1, queryId: 'q_daily0123456789abcdef01234567', datasetId: 'finance-daily',
    requestedScope: { startDate: '2026-11-01', endDate: '2026-11-15' }, effectiveScope: { startDate: '2026-11-01', endDate: '2026-11-15' },
    filters: { direction: 'both', text: '' }, sort: 'dateDesc', matchedRowCount: 14, returnedRowCount: 2, sourceRecordCount: 63,
    rowsComplete: true, summaryComplete: true, rankingComplete: false, returnedDateRange: null, asOf: '2026-11-15T12:00:00.000Z' },
};

const cards = {
  datasetId: 'card-cards', domain: 'card', title: '卡片清单与基础设置',
  columns: [{ key: 'name', label: '卡片', type: 'text' }, { key: 'type', label: '类型', type: 'text' },
    { key: 'bankName', label: '银行', type: 'text' }, { key: 'tail', label: '尾号', type: 'text' }],
  rows: [{ name: '招商银行借记卡', type: 'debit', bankName: '招商银行', tail: '6001' }],
  summary: {},
  queryMeta: { version: 1, queryId: 'q_cards0123456789abcdef012345678', datasetId: 'card-cards',
    requestedScope: { startDate: '2026-11-01', endDate: '2026-11-15' }, effectiveScope: { startDate: '2026-11-01', endDate: '2026-11-15' },
    filters: { direction: 'both', text: '' }, sort: 'cardSort', matchedRowCount: 1, returnedRowCount: 1, sourceRecordCount: 1,
    rowsComplete: true, summaryComplete: true, rankingComplete: false, returnedDateRange: null, asOf: '2026-11-15T12:00:00.000Z' },
};

const check = (answer, datasets) => verifyChatNumbers(answer, { datasets, calculations: [], sourceMessage: '', scenarioMessage: '' });

test('卡尾号是本轮读到的卡片事实，可以写进答复', () => {
  const result = check('目前登记的卡片是招商银行借记卡，尾号 6001。', [cards]);
  expect(result.valid).toBe(true);
  expect(result.unsupportedNumbers).toEqual([]);
});

test('本轮没有读到的尾号仍然判无证据', () => {
  const result = check('尾号 6002。', [cards]);
  expect(result.valid).toBe(false);
  expect(result.unsupportedNumbers).toContain('6002');
});

test('完整查询元数据支持一张卡，无数量来源或错报两张仍拒绝', () => {
  // This fixture proves one matched/source row and a complete result window.
  expect(check('目前有招商银行借记卡一张，尾号 6001。', [cards]).valid).toBe(true);
  const wrong = check('目前有招商银行借记卡两张，尾号 6001。', [cards]);
  expect(wrong.valid).toBe(false);
  expect(wrong.issues.map(issue => issue.rule)).toContain('query.count');
  const unsupported = check('目前有招商银行借记卡一张，尾号 6001。', [{ ...cards, queryMeta: undefined }]);
  expect(unsupported.valid).toBe(false);
  expect(unsupported.issues.map(issue => issue.rule)).toContain('query.count');
});

test('日期简写按已验证日期处理，不再当成金额', () => {
  expect(check('收入主要来自 11-12 的 8500.00 和 11-15 的 1000.00。', [daily]).valid).toBe(true);
  expect(check('11-03 支出 3580.19、11-11 支出 1108.19。', [{ ...daily, rows: [{ date: '2026-11-03', income: '0.00', expense: '3580.19', count: '1' }, { date: '2026-11-11', income: '0.00', expense: '1108.19', count: '1' }] }]).valid).toBe(true);
  expect(check('11 月 1—15 日的每日支出见下表。', [daily]).valid).toBe(true);
});

test('没有对应行的日期简写仍然判无证据', () => {
  const result = check('11-20 的 8500.00 是一笔大额收入。', [daily]);
  expect(result.valid).toBe(false);
});

test('反馈文案仍只来自注册表，候选自带说明不得进入反馈', () => {
  const feedback = validationRuleFeedback({ path: 'answer', rule: 'answer.numberEvidence',
    message: '数字缺少本轮可信依据：36.3、403.41。' });
  expect(feedback.message).not.toContain('36.3');
  expect(feedback.message).toContain('数字缺少本轮可信依据');
  expect(feedback.path).toBe('answer');
});
// 2026-11-15（域7 复现）：真实失败答复回放（会话 211445c4，provider id=1961）与真实取数结果。
// 修复前被判无证据的数字是 15、36.3、-15、11、70、450、403.41、100、12、6 —— 多数是日期简写、
// 卡片尾号与被日期遮蔽的区间端点（无辜噪声）。修复后只剩真正需要 calculate 或改写的数字。
test('真实失败答复里日期简写与日均值不再被判无证据', () => {
  const monthly = { datasetId: 'finance-monthly', domain: 'finance', title: '收支月度趋势',
    columns: [{ key: 'month', label: '月份', type: 'date' }, { key: 'income', label: '收入', type: 'money' },
      { key: 'expense', label: '支出', type: 'money' }, { key: 'count', label: '笔数', type: 'number' }],
    rows: [{ month: '2026-11', income: '9500.00', expense: '6051.08', count: '63' }],
    summary: { income: '9500.00', expense: '6051.08', count: 63, incomeCount: 2, expenseCount: 61, unpricedCount: 0, currency: 'CNY' },
    queryMeta: { version: 1, queryId: 'q_monthly0123456789abcdef0123456', datasetId: 'finance-monthly',
      requestedScope: { startDate: '2026-11-01', endDate: '2026-11-15' }, effectiveScope: { startDate: '2026-11-01', endDate: '2026-11-15' },
      filters: { direction: 'both', text: '' }, sort: 'monthAsc', matchedRowCount: 1, returnedRowCount: 1, sourceRecordCount: 63,
      rowsComplete: true, summaryComplete: true, rankingComplete: false, returnedDateRange: null, asOf: '2026-11-15T12:42:01.827Z' } };
  const dailyRows = [['2026-11-01', '0.00', '90.09', '3'], ['2026-11-02', '0.00', '86.98', '3'], ['2026-11-03', '0.00', '3580.19', '1'],
    ['2026-11-04', '0.00', '87.67', '3'], ['2026-11-05', '0.00', '89.87', '2'], ['2026-11-06', '0.00', '82.88', '2'],
    ['2026-11-07', '0.00', '109.48', '4'], ['2026-11-08', '0.00', '447.28', '1'], ['2026-11-09', '0.00', '70.97', '3'],
    ['2026-11-10', '0.00', '99.04', '2'], ['2026-11-11', '0.00', '1108.19', '2'], ['2026-11-12', '8500.00', '68.11', '4'],
    ['2026-11-13', '0.00', '21.36', '1'], ['2026-11-15', '1000.00', '108.97', '2']];
  const daily = { datasetId: 'finance-daily', domain: 'finance', title: '收支每日汇总',
    columns: [{ key: 'date', label: '日期', type: 'date' }, { key: 'income', label: '收入', type: 'money' },
      { key: 'expense', label: '支出', type: 'money' }, { key: 'count', label: '笔数', type: 'number' }],
    rows: dailyRows.map(([date, income, expense, count]) => ({ date, income, expense, count })),
    summary: { income: '9500.00', expense: '6051.08', count: 63 },
    queryMeta: { version: 1, queryId: 'q_daily0123456789abcdef01234567', datasetId: 'finance-daily',
      requestedScope: { startDate: '2026-11-01', endDate: '2026-11-15' }, effectiveScope: { startDate: '2026-11-01', endDate: '2026-11-15' },
      filters: { direction: 'both', text: '' }, sort: 'dateDesc', matchedRowCount: 14, returnedRowCount: 14, sourceRecordCount: 63,
      rowsComplete: true, summaryComplete: true, rankingComplete: false, returnedDateRange: null, asOf: '2026-11-15T12:42:01.827Z' } };
  const calculations = [
    { status: 'ok', mode: 'number', expression: '3448.92/9500*100', value: '36.3' },
    { status: 'ok', mode: 'number', expression: '6051.08/9500*100', value: '63.7' },
    { status: 'ok', mode: 'money', expression: '6051.08/15', value: '403.41' },
  ];
  const answer = [
    '11 月 1—15 日（今天为止）：收入 **9,500.00 元**，支出 **6,051.08 元**，结余 **+3,448.92 元**，结余率约 **36.3%**（派生值，四舍五入）。',
    '口径：只统计已按日期归入本月的 63 笔（2 笔收入、61 笔支出），剔除转账、信用卡还款、删除和冲正记录。',
    '```mermaid',
    'xychart-beta',
    '    title "2026年11月1-15日每日收入与支出（元）"',
    '    x-axis ["1日","2日","3日","4日","5日","6日","7日","8日","9日","10日","11日","12日","13日","14日","15日"]',
    '    y-axis "金额（元）" 0 --> 9000',
    '    bar [0,0,0,0,0,0,0,0,0,0,0,8500,0,0,1000]',
    '    bar [90.09,86.98,3580.19,87.67,89.87,82.88,109.48,447.28,70.97,99.04,1108.19,68.11,21.36,0,108.97]',
    '```',
    '14 日没有流水记录，图中按 0 显示，并不代表实际消费为零，只是当天没有登记。',
    '- **两天占了大头的支出**：11-03 支出 3,580.19 元、11-11 支出 1,108.19 元，这两天明显是本月支出的两个高点。',
  ].join('\n');
  const result = verifyChatNumbers(answer, { datasets: [monthly, daily], calculations,
    sourceMessage: '收支总额、结余统计，给我输出一个统计图。', scenarioMessage: '' });
  // 日期简写、月份区间与图内金额都不再是噪声；剩下的正是真正需要 calculate 或改写的派生值。
  expect(result.unsupportedNumbers).not.toContain('11');
  expect(result.unsupportedNumbers).not.toContain('12');
  expect(result.unsupportedNumbers).not.toContain('15');
  expect(result.unsupportedNumbers).not.toContain('403.41');
  expect(result.unsupportedNumbers).not.toContain('9000');
  expect(result.unsupportedNumbers).toContain('36.3');
});
// 2026-11-15（域7 复现，用户实机反馈仍然失败）：真实会话 211445c4 的续跑
// （2026-11-16 21:0x，request 91791d94）里，卡维度流水这一问仍然整轮 AI_VALIDATION_EXHAUSTED。
// 两个残留原因：
//  ① 数量断言「共 3 笔」只能拿 finance 域证明，而卡维度的笔数在 card-monthlyConsumption 上 → 证明不了；
//  ② 中文数字归一化把「任何一笔收入」的「一」换成「1」→ 凭空造出「1 笔」这个数量断言 → 语义门与数字门同时失败。
const cardMonthly = {
  datasetId: 'card-monthlyConsumption', domain: 'card', title: '卡片月度消费',
  columns: [{ key: 'name', label: '卡片', type: 'text' }, { key: 'type', label: '类型', type: 'text' },
    { key: 'currency', label: '币种', type: 'text' }, { key: 'amountCNY', label: '消费金额', type: 'money' },
    { key: 'count', label: '笔数', type: 'number' }, { key: 'unpricedCount', label: '未定价', type: 'number' },
    { key: 'sourceCurrencies', label: '币种集合', type: 'text' }, { key: 'bankName', label: '银行', type: 'text' },
    { key: 'tail', label: '尾号', type: 'text' }],
  rows: [{ name: '工资储蓄卡', type: '借记卡', currency: 'CNY', amountCNY: '3832.94', count: 3, unpricedCount: 0,
    sourceCurrencies: 'CNY', bankName: '招商银行', tail: '6001' }],
  summary: { amountCNY: '3832.94', count: 3, unpricedCount: 0, currency: 'CNY' },
  queryMeta: { version: 1, queryId: 'q_card0123456789abcdef0123456789', datasetId: 'card-monthlyConsumption',
    requestedScope: { startDate: '2026-11-01', endDate: '2026-11-16' }, effectiveScope: { startDate: '2026-11-01', endDate: '2026-11-16' },
    filters: { direction: 'expense', text: '' }, sort: 'amountDesc', groupBy: 'card', matchedRowCount: 1, returnedRowCount: 1,
    sourceRecordCount: 3, rowsComplete: true, summaryComplete: true, rankingComplete: false, returnedDateRange: null,
    asOf: '2026-11-16T13:00:00.000Z' },
};
const emptyTransactions = (queryId, text) => ({
  datasetId: 'finance-transactions', domain: 'finance', title: '收支明细',
  columns: [{ key: 'date', label: '日期', type: 'date' }, { key: 'direction', label: '收支方向', type: 'number' },
    { key: 'amount', label: '原币金额', type: 'decimal' }, { key: 'currency', label: '币种', type: 'text' },
    { key: 'amountCNY', label: '金额（人民币）', type: 'money' }, { key: 'category', label: '分类', type: 'text' },
    { key: 'remark', label: '备注', type: 'text' }],
  rows: [], summary: { income: '0.00', expense: '0.00', count: 0 },
  queryMeta: { version: 1, queryId, datasetId: 'finance-transactions',
    requestedScope: { startDate: '2026-11-01', endDate: '2026-11-16' }, effectiveScope: { startDate: '2026-11-01', endDate: '2026-11-16' },
    filters: { direction: 'both', text }, sort: 'dateDesc', matchedRowCount: 0, returnedRowCount: 0, sourceRecordCount: 0,
    rowsComplete: true, summaryComplete: true, rankingComplete: false, returnedDateRange: null, asOf: '2026-11-16T13:00:00.000Z' },
});
const cardFlowAnswer = [
  '卡片已唯一定位为「工资储蓄卡（招商银行·借记·6001）」。卡维度查询显示，本月已定价消费 **3832.94 元**，共 **3 笔**，未定价 **0** 笔，币种人民币。',
  '若把总额按笔数平均，摊到每笔是 **1277.65 元**（由 3832.94 ÷ 3 确定性计算得出）。这只是均摊参考，不是每笔的实际金额。',
  '- 我另外用「6001」和「工资储蓄卡」在收支流水里做了字面筛选，均返回 0 行，说明流水备注里没有写入卡号或卡名，无法把任何一笔收入归属到这张卡。',
].join('\n');
const cardFlowOptions = () => ({ datasets: [cardMonthly, emptyTransactions('q_tx1', '6001'), emptyTransactions('q_tx2', '工资储蓄卡')],
  calculations: [{ status: 'ok', mode: 'money', expression: '3832.94/3', value: '1277.65' }],
  sourceMessage: '招商银行借记卡尾号 6001。这个月的银行卡收支明细。', scenarioMessage: '' });

test('卡维度流水的真实答复可以通过数字与数量证据校验', () => {
  const result = verifyChatNumbers(cardFlowAnswer, cardFlowOptions());
  expect(result.valid).toBe(true);
  expect(result.issues).toEqual([]);
});

test('泛指中文数字（任何一笔）不会被当成数量断言', () => {
  const result = verifyChatNumbers('无法把任何一笔收入归属到这张卡，也无法按每一笔回连卡片。', cardFlowOptions());
  expect(result.valid).toBe(true);
});

test('卡维度的笔数仍然不能瞎写', () => {
  const result = verifyChatNumbers('本月已定价消费 **3832.94 元**，共 **9 笔**。', cardFlowOptions());
  expect(result.valid).toBe(false);
});
// 2026-11-16（域7 复现，用户实机反馈仍被拦）：会话 211445c4 于 13:07/13:09/13:23 三轮
// 全部 AI_VALIDATION_EXHAUSTED。模型这轮其实取到了卡清单、卡维度汇总与 50 行逐笔明细，
// 答复内容正确且诚实，但被数字/数量/窗口三类判定拦死。逐条根因：
//  ① calculate 的 number 模式回执是未舍入原值（3832.94/6051.08*100 = 63.3430726416），
//     正文按显示精度写「63.3%」→ 值不等 → 判无证据，模型反复纠正直到耗尽；
//  ② 中文数字贪婪匹配把「唯一一张」的连续「一一」解析成 11；
//  ③ 「每一笔流水无法可靠归属」这类能力说明被当成全量属性断言；
//  ④ 表格形态「| 收入 | 9500.00 元（2 笔）|」的方向词被金额隔开，方向推断失效；
//  ⑤ 「可行路径只有两条」的方案数量被归一化成「2 条」，凭空造出数量断言。
const cardFlowDatasets = () => ([
  { datasetId: 'card-cards', domain: 'card', title: '卡片清单与基础设置',
    columns: [{ key: 'name', label: '卡片', type: 'text' }, { key: 'type', label: '类型', type: 'text' },
      { key: 'bankName', label: '银行', type: 'text' }, { key: 'tail', label: '尾号', type: 'text' }],
    rows: [{ name: '工资储蓄卡', type: '借记卡', bankName: '招商银行', tail: '6001' }],
    summary: {},
    queryMeta: { version: 1, queryId: 'q_cards2', datasetId: 'card-cards',
      requestedScope: { startDate: '2026-11-01', endDate: '2026-11-16' }, effectiveScope: { startDate: '2026-11-01', endDate: '2026-11-16' },
      filters: { direction: 'both', text: '' }, sort: 'cardSort', matchedRowCount: 7, returnedRowCount: 7, sourceRecordCount: 7,
      rowsComplete: true, summaryComplete: true, rankingComplete: false, returnedDateRange: null, asOf: '2026-11-16T13:00:00.000Z' } },
  { datasetId: 'card-monthlyConsumption', domain: 'card', title: '卡片月度消费',
    columns: [{ key: 'name', label: '卡片', type: 'text' }, { key: 'amountCNY', label: '消费金额', type: 'money' },
      { key: 'count', label: '笔数', type: 'number' }, { key: 'unpricedCount', label: '未定价', type: 'number' },
      { key: 'bankName', label: '银行', type: 'text' }, { key: 'tail', label: '尾号', type: 'text' }],
    rows: [{ name: '工资储蓄卡', amountCNY: '3832.94', count: 3, unpricedCount: 0, bankName: '招商银行', tail: '6001' }],
    summary: { amountCNY: '3832.94', count: 3, unpricedCount: 0 },
    queryMeta: { version: 1, queryId: 'q_card2', datasetId: 'card-monthlyConsumption',
      requestedScope: { startDate: '2026-11-01', endDate: '2026-11-16' }, effectiveScope: { startDate: '2026-11-01', endDate: '2026-11-16' },
      filters: { direction: 'expense', text: '' }, sort: 'amountDesc', groupBy: 'card', matchedRowCount: 1, returnedRowCount: 1,
      sourceRecordCount: 3, rowsComplete: true, summaryComplete: true, rankingComplete: false, returnedDateRange: null,
      asOf: '2026-11-16T13:00:00.000Z' } },
  { datasetId: 'finance-transactions', domain: 'finance', title: '收支明细',
    columns: [{ key: 'date', label: '日期', type: 'date' }, { key: 'direction', label: '收支方向', type: 'number' },
      { key: 'amountCNY', label: '金额（人民币）', type: 'money' }, { key: 'category', label: '分类', type: 'text' },
      { key: 'remark', label: '备注', type: 'text' }],
    rows: [], summary: { income: '9500.00', expense: '6051.08', count: 63, incomeCount: 2, expenseCount: 61, unpricedCount: 0 },
    queryMeta: { version: 1, queryId: 'q_tx3', datasetId: 'finance-transactions',
      requestedScope: { startDate: '2026-11-01', endDate: '2026-11-16' }, effectiveScope: { startDate: '2026-11-01', endDate: '2026-11-16' },
      filters: { direction: 'both', text: '' }, sort: 'dateDesc', matchedRowCount: 63, returnedRowCount: 50, sourceRecordCount: 63,
      rowsComplete: false, summaryComplete: true, rankingComplete: false, returnedDateRange: null, asOf: '2026-11-16T13:00:00.000Z' } },
]);
const cardFlowCalcs = () => [{ status: 'ok', mode: 'number', expression: '3832.94/6051.08*100', value: '63.3430726416' },
  { status: 'ok', mode: 'money', expression: '6051.08-3832.94', value: '2218.14' }];
const cardFlowCheck = answer => verifyChatNumbers(answer, { datasets: cardFlowDatasets(), calculations: cardFlowCalcs(),
  sourceMessage: '那你给我列出招商银行借记卡尾号 6001。这个月的银行卡收支明细。', scenarioMessage: '' });

test('百分比按显示精度呈现时与未舍入回执等价', () => {
  const result = cardFlowCheck('这张卡占 **63.3%**（由本轮两个金额相除得出，除不尽，为近似值）。');
  expect(result.valid).toBe(true);
});

test('中文数字的连续「一一」不再被解析成 11', () => {
  const result = cardFlowCheck('这是你名下唯一一张招商银行借记卡，尾号 6001 对应无歧义。');
  expect(result.unsupportedNumbers).not.toContain('11');
});

test('「无法可靠归属」这类能力说明不构成全量属性断言', () => {
  const result = cardFlowCheck('所以表里每一笔流水无法可靠归属到 6001，把它列成“这张卡的明细”就等于猜测。');
  expect(result.valid).toBe(true);
});

test('表格形态下方向与笔数可以同时成立', () => {
  const result = cardFlowCheck('| 收入 | 9500.00 元（2 笔） |\n| 支出 | 6051.08 元（61 笔） |');
  expect(result.valid).toBe(true);
});

test('方案数量不会被当成账务笔数', () => {
  const result = cardFlowCheck('如果要把这张卡做成完整逐笔明细，可行路径只有两条：登记收支时选择尾号 6001 这张卡，或者让明细支持按卡筛选字段。');
  expect(result.valid).toBe(true);
});

test('本轮返回的那一批行数可以引用，实体总数仍需来源', () => {
  expect(cardFlowCheck('用这 50 笔相加，不能代表全月支出。').valid).toBe(true);
  expect(cardFlowCheck('你名下共有 7 张卡。').valid).toBe(true);
  expect(cardFlowCheck('你名下共有 9 张卡。').valid).toBe(false);
});
// 2026-11-16（域7 复现，用户反馈「校验系统反复指出正文中的数字缺乏证据：11、16、12、10、9、8、6、4、14、100」）：
// 会话 211445c4 的后续轮次里，模型写出了逐笔明细表，日期列用月-日简写（11-12、11-14…），
// 区间写成「2026-11-01～11-16」，算式里带「× 100」——这三类都不是金额，却被数字门当成账务数字，
// 整页明细被判无据，纠正轮反复到耗尽。
test('逐笔明细表里的月-日日期列不再被当成金额', () => {
  const answer = [
    '| 日期 | 方向 | 分类 | 金额（元） | 备注 |',
    '|---|---|---|---|---|',
    '| 11-12 | 支出 | 餐饮 | 24.96 | 工作日午餐 |',
    '| 11-15 | 收入 | 其它收入 | 1000.00 | — |',
    '| 11-04 | 支出 | 购物 | 3.80 | 超市购物 |',
  ].join('\n');
  const result = cardFlowCheck(answer);
  expect(result.unsupportedNumbers).not.toContain('11');
  expect(result.unsupportedNumbers).not.toContain('12');
  expect(result.unsupportedNumbers).not.toContain('14');
  expect(result.unsupportedNumbers).not.toContain('16');
});

test('日期区间写成完整日期加短日期时不再被判无据', () => {
  const result = cardFlowCheck('## 四、全账户本月流水明细（2026-11-01～11-16，完整 63 笔）');
  expect(result.unsupportedNumbers).not.toContain('16');
});

test('百分比换算算式里的 100 不算账务数字', () => {
  const result = cardFlowCheck('- 该卡消费占全账户支出的比重：3832.94 / 6051.08 × 100 ≈ **63.34%**（近似值）。');
  expect(result.unsupportedNumbers).not.toContain('100');
});

test('「某日没有记录」这类负向断言不因日期数字失败', () => {
  const result = cardFlowCheck('11-14 与 11-16 在这份完整结果里没有记录，属于“无流水记录”，不等于当天支出为零。');
  expect(result.unsupportedNumbers).not.toContain('14');
  expect(result.unsupportedNumbers).not.toContain('16');
});

test('短日期仍必须与本轮数据对得上（既有契约）', () => {
  const { stripVerifiedShortDates } = require('../../src/modules/ai/service/prose/queryDateProse');
  const rows = [{ datasetId: 'finance-transactions', queryMeta: { queryId: 'q_one' },
    columns: [{ key: 'date', type: 'date' }, { key: 'amount', type: 'money' }], rows: [{ date: '2026-06-18', amount: '999.00' }] }];
  expect(stripVerifiedShortDates('1. 06-18 支出998.00元', rows).unsupported).toBe(true);
  expect(stripVerifiedShortDates('1. 06-19 支出999.00元', rows).unsupported).toBe(true);
  expect(stripVerifiedShortDates('1. 06-18 支出999.00元', rows).unsupported).toBe(false);
});// 2026-11-21（cb2cc83d 复现）：「查看我今年 4-6月的支出走势图」整轮 AI_VALIDATION_EXHAUSTED。
// 8 个无证据数字里 7 个是误判：en-dash「4–6月」的 4、「5、6月」的 5、「一个值得注意的地方」的 1、
// 以及 4 个「方向词+正数」写法（环比减少 10360.75 / 下降 60.9% / 再减 860.12 / 下降 12.9%）——
// 数据集行级 changeAmt/changePct 是负值，方向语义此前不等价；唯一真违规是纯派生的月均 9811.61。
const trendMonthly = {
  datasetId: 'finance-monthly', domain: 'finance', title: '收支月度趋势',
  columns: [{ key: 'month', label: '月份', type: 'date' }, { key: 'income', label: '收入', type: 'money' },
    { key: 'expense', label: '支出', type: 'money' }, { key: 'count', label: '笔数', type: 'number' },
    { key: 'unpricedCount', label: '未定价笔数', type: 'number' }, { key: 'net', label: '净收支（收入减支出）', type: 'money' },
    { key: 'changeAmt', label: '支出比前一展示月份变化', type: 'money' }, { key: 'changePct', label: '支出比前一展示月份变化(%)', type: 'decimal' }],
  rows: [{ month: '2026-04', income: '0.00', expense: '17005.48', count: 130, unpricedCount: 0, net: '-17005.48', changeAmt: null, changePct: null },
    { month: '2026-05', income: '0.00', expense: '6644.73', count: 189, unpricedCount: 0, net: '-6644.73', changeAmt: '-10360.75', changePct: '-60.9' },
    { month: '2026-06', income: '0.00', expense: '5784.61', count: 153, unpricedCount: 0, net: '-5784.61', changeAmt: '-860.12', changePct: '-12.9' }],
  summary: { income: '0.00', expense: '29434.82', count: 472, incomeCount: 0, expenseCount: 472, unpricedCount: 0, currency: 'CNY',
    startDate: '2026-04-01', endDate: '2026-06-30', incomplete: false, net: '-29434.82', surplus: '0.00', deficit: '29434.82' },
  isEstimated: false, truncated: false, totalCount: 3,
  queryMeta: { version: 1, queryId: 'q_06edcd8f91660feeb556a94c', datasetId: 'finance-monthly',
    requestedScope: { startDate: '2026-04-01', endDate: '2026-06-30' }, effectiveScope: { startDate: '2026-04-01', endDate: '2026-06-30' },
    filters: { direction: 'expense', text: '' }, sort: 'monthAsc', matchedRowCount: 3, returnedRowCount: 3, sourceRecordCount: 472,
    rowsComplete: true, summaryComplete: true, rankingComplete: true, returnedDateRange: null, asOf: '2026-11-21T03:31:03.091Z',
    resolution: 'month', page: { offset: 0, limit: 50, hasMore: false, nextCursor: null } },
};
const trendCheck = (answer, calculations = []) => verifyChatNumbers(answer, { datasets: [trendMonthly], calculations,
  sourceMessage: '查看我今年 4-6月的支出走势图', scenarioMessage: '' });

test('月-月区间与顿号并列月份是日历量，不再被判无证据', () => {
  expect(trendCheck('4–6月的支出整体呈下降趋势。').valid).toBe(true);
  expect(trendCheck('4-6月的支出整体呈下降趋势。').valid).toBe(true);
  expect(trendCheck('4~6月的支出整体呈下降趋势。').valid).toBe(true);
  expect(trendCheck('按这个均值看，5、6月都显著低于均值。').valid).toBe(true);
});

test('叙述泛指「一个值得注意的地方」不进数字门，账务计数仍受校验', () => {
  expect(trendCheck('一个值得注意的地方是 4月支出最高。').valid).toBe(true);
  expect(trendCheck('只有一个账户在这个区间有流水。').unsupportedNumbers).toContain('1');
});

test('方向词+正数与行级负值变化列等价（时间线月序与比较序都支持）', () => {
  expect(trendCheck('- **4月 17005.48 元** → **5月 6644.73 元**：环比减少 10360.75 元，下降 60.9%。').valid).toBe(true);
  expect(trendCheck('- **5月 6644.73 元** → **6月 5784.61 元**：再减 860.12 元，下降 12.9%。').valid).toBe(true);
  expect(trendCheck('5月支出比4月减少 10360.75 元。').valid).toBe(true);
  expect(trendCheck('5月支出环比下降 60.9%。').valid).toBe(true);
  expect(trendCheck('6月支出比5月的降幅为 860.12 元。').valid).toBe(true);
  expect(trendCheck('带空格写法也成立：5 月至 6 月只再降 860.12 元。').valid).toBe(true);
});

test('比较方向与日历序相反、别月的变化值仍被拒绝', () => {
  expect(trendCheck('4月比5月减少 860.12 元。').valid).toBe(false);
  expect(trendCheck('5月支出比4月减少 860.12 元。').valid).toBe(false);
});

test('真实失败答复回放：修复后只剩纯派生的月均值一处无证据', () => {
  const answer = [
    '4–6月的支出整体呈明显下降趋势，且三个月累计支出为 29434.82 元，期间没有收入记录。',
    '',
    '```mermaid',
    'xychart-beta',
    '    title "2026年4-6月支出走势（元）"',
    '    x-axis ["2026-04", "2026-05", "2026-06"]',
    '    y-axis "支出（元）" 0 --> 18000',
    '    line [17005.48, 6644.73, 5784.61]',
    '    bar [17005.48, 6644.73, 5784.61]',
    '```',
    '',
    '以下关键变化基于本轮查询的月度汇总（含 130、189、153 笔流水）：',
    '',
    '- **4月 17005.48 元** → **5月 6644.73 元**：环比减少 10360.75 元，下降 60.9%，是三个月里降幅最大的一段。',
    '- **5月 6644.73 元** → **6月 5784.61 元**：再减 860.12 元，下降 12.9%，降速明显趋缓。',
    '- 三个月支出合计 29434.82 元，月均约 9811.61 元；按这个均值看，5、6月都显著低于均值。',
    '',
    '一个值得注意的地方是，4月虽然有 130 笔流水，比 5、6月都少，但支出金额却最高，这说明 4月很可能有较大额的单笔支出。',
  ].join('\n');
  const result = trendCheck(answer);
  expect(result.unsupportedNumbers).toEqual(['9811.61']);
  // 删掉月均后数字门干净（query.count@mermaid 双序列是既有语义门行为，与本轮误判无关）。
  const withoutAverage = trendCheck(answer.replace(/，月均约 9811\.61 元/, ''));
  expect(withoutAverage.unsupportedNumbers).toEqual([]);
  expect(withoutAverage.issues.some(issue => issue.rule === 'query.number')).toBe(false);
});

test('真实第三次纠正答复回放（补算回执后）整轮通过', () => {
  const answer = [
    '今年 4–6 月支出逐月下降，3 个月合计支出 29434.82 元（共 472 笔，无未定价流水）。',
    '',
    '```mermaid',
    'xychart-beta',
    '    title "2026年4-6月支出走势（元）"',
    '    x-axis ["2026-04", "2026-05", "2026-06"]',
    '    y-axis "支出（元）" 0 --> 18000',
    '    line [17005.48, 6644.73, 5784.61]',
    '```',
    '',
    '几个值得关注的地方：',
    '',
    '- 4 月是这三个月的最高点，支出 17005.48 元；5 月降到 6644.73 元（环比 -60.9%）；6 月进一步降到 5784.61 元（环比 -12.9%）。',
    '- 4 月到 6 月累计减少 11220.87 元，6 月支出约为 4 月的 34.0%（近似值），但 5 月至 6 月只再降 860.12 元，说明支出已回落到较低水平并趋于平稳。',
    '- 走势中的大部分变化发生在 4 月至 5 月。如果想弄清原因，可以进一步查看 4 月的分类构成，找出异常偏高的类别。',
    '- 这三个月只查到支出流水，没有收入记录；因此图上只能看出花钱的走势，无法反映这段时间的整体收支。',
    '',
    '需要的话，我可以再拆分 4 月和 6 月的分类构成做对比。',
  ].join('\n');
  const result = trendCheck(answer, [{ status: 'ok', mode: 'money', expression: '17005.48-5784.61', value: '11220.87' },
    { status: 'ok', mode: 'number', expression: '5784.61/17005.48*100', value: '34.0161524403' }]);
  expect(result.valid).toBe(true);
  expect(result.issues).toEqual([]);
});// 2026-11-21（7f79d795 复现）：「有什么分类可以适用」的答复被数字门拦死——list_choices 候选
// （分类 19 个、卡片 81 张返回 50、卡尾号 6036/6042/6236/750/6050）完全不进证据集，模型如实
// 报告候选内容反而整轮 AI_VALIDATION_EXHAUSTED。回执取自 ai_call_log id 5660/5661。
const choiceGroups = {
  categories: [{ ref: 'r_d5b0f19972a37925d637a53c7f262d0a', name: '餐饮', type: 'expense', remark: '早中晚餐' },
    { ref: 'r_b4c7c00d0c13f0a1932bbe969dd1cad0', name: '转账', type: 'expense' },
    { ref: 'r_eaf36f797095fe72367738572af5042a', name: '立减金支出', type: 'expense' }],
  cards: [{ ref: 'r_380ce42941e4cd1f6cf39d4606e60b2a', name: '浦发南航联名卡', type: 'credit', bankName: '浦发银行', cardType: 'credit', tail: '1483' },
    { ref: 'r_b319aaa7ceb6508246723668b46b571c', name: '主刷卡', type: 'debit', bankName: '中国工商银行', cardType: 'debit', tail: '6042' },
    { ref: 'r_tl636', name: '超惠真金', type: 'credit', bankName: '中国工商银行', cardType: 'credit', tail: '6036' },
    { ref: 'r_2e74d33cc6b8dc84fbda21cb3baff6c3', name: '花呗', type: 'credit', bankName: '花呗银行', cardType: 'credit', tail: '1111' }],
};
const choiceCoverage = [{ categories: { total: 19, returned: 19, truncated: false } },
  { cards: { total: 81, returned: 50, truncated: true } }];
const choiceCheck = (answer, options = {}) => verifyChatNumbers(answer,
  { datasets: [], calculations: [], sourceMessage: '你输出给我看，有什么分类呀？我不记得了。或者你自己选一个类似的。',
    choices: [choiceGroups], choiceCoverage, ...options });

test('候选清单事实（总数、返回数、卡尾号、候选名）进入数字证据', () => {
  expect(choiceCheck('支出分类一共 19 个，卡片候选 81 张（本轮返回 50）。').valid).toBe(true);
  expect(choiceCheck('工商银行信用卡：超惠真金（中国工商银行·信用·尾号 6036）。').valid).toBe(true);
  expect(choiceCheck('借记卡如「主刷卡」（中国工商银行·借记·尾号 6042）。').valid).toBe(true);
});

test('叙述量词「一张/一笔」不再被 token 化成 1（账务计数仍受校验）', () => {
  expect(choiceCheck('符合条件的有一张 —— 超惠真金。').unsupportedNumbers).not.toContain('1');
  expect(choiceCheck('准备一笔支出草稿。').unsupportedNumbers).toContain('1');
});

test('候选里没有的数字仍然判无证据', () => {
  expect(choiceCheck('尾号 6002 的卡。').unsupportedNumbers).toContain('6002');
  expect(choiceCheck('一共 99 个分类。').unsupportedNumbers).toContain('99');
});

test('跨轮上下文金额（用户历史原话的 6 元）仍不进证据（既有口径）', () => {
  expect(choiceCheck('按「6 元支出 / 购物 / 超惠真金」准备草稿。').unsupportedNumbers).toContain('6');
});// 2026-11-21（7f79d795 记账段复现）：「重新来；登记 工商银行借记卡 6042 买鸭子 支出6元 购物分类」
// ——record 轮用户原话即记账凭证，原话金额（支出6元）proposal.evidence 门认可、数字门不认可，
// 模型答复正文写「6 元」被拦，五轮全部死在 unsupportedNumbers=["6"]（ai_call_log 5731-5759）。
// 修复：taskContext.mode=record 时把本轮原话的金额字面（带货币单位，与 hasExplicitTransactionAmount
// 同口径，含中文数字形态）发布为证据；查询轮不传 recordMessage、口径不变。
const recordChoiceGroups = {
  categories: [{ ref: 'r_c1', name: '购物', type: 'expense', remark: '日用品/服饰' }],
  cards: [{ ref: 'r_1', name: '主刷卡', type: 'debit', bankName: '中国工商银行', cardType: 'debit', tail: '6042' },
    { ref: 'r_2', name: '万事达', type: 'debit', bankName: '中国工商银行', cardType: 'debit', tail: '6236' },
    { ref: 'r_3', name: '中国工商银行 0750', type: 'debit', bankName: '中国工商银行', cardType: 'debit', tail: '0750' },
    { ref: 'r_4', name: '超惠真金', type: 'credit', bankName: '中国工商银行', cardType: 'credit', tail: '6036' },
    { ref: 'r_5', name: '牡丹国际借记卡', type: 'debit', bankName: '中国工商银行', cardType: 'debit', tail: '6050' }],
};
const recordCheck = (answer, recordMessage) => verifyChatNumbers(answer, {
  datasets: [], calculations: [], sourceMessage: recordMessage, choices: [recordChoiceGroups],
  choiceCoverage: [{ cards: { total: 5, returned: 5, truncated: false }, categories: { total: 19, returned: 19, truncated: false } }],
  ...(recordMessage ? { recordMessage } : {}) });

test('record 轮原话金额（阿拉伯与中文形态）进证据，真实答复回放通过', () => {
  const answer = '已核对清楚：尾号 6042 对应的是「主刷卡（中国工商银行·借记卡·尾号6042）」；你指定的「购物」分类在本轮支出分类候选里确实存在。这两项都对得上，你原话里的支出金额是 6 元。\n\n**这笔支出按以下项目记录：**\n\n| 项目 | 内容 |\n|---|---|\n| 类型 | 支出 |\n| 备注 | 两只小鸭 |\n| 分类 | 购物（日用品/服饰） |\n| 付款账户 | 主刷卡（中国工商银行·借记卡·尾号6042） |\n| 金额 | 6.00 元 |\n| 日期 | 2026-11-21 |';
  const message = '重新来；登记 工商银行借记卡 6042 买鸭子 支出6元 购物分类';
  expect(recordCheck(answer, message).valid).toBe(true);
  expect(recordCheck('两只小鸭六块，分类购物。', '重新来；登记 工商银行借记卡 6042 买鸭子 六块 购物分类').valid).toBe(true);
});

test('record 轮原话没有的金额仍拒；查询轮不传 recordMessage 口径不变', () => {
  const message = '重新来；登记 工商银行借记卡 6042 买鸭子 支出6元 购物分类';
  expect(recordCheck('这笔按 99 元登记，分类购物。', message).unsupportedNumbers).toContain('99');
  expect(recordCheck('按「6 元支出 / 购物」准备草稿。', null).unsupportedNumbers).toContain('6');
});
// 2026-11-21（7f79d795 13:33-13:44 复现）：「用主刷卡」轮模型把金额证据引用到窗口外的旧凭证轮
//（昨天「6 块钱」sourceTurn=1），窗口内明明有 record 金额轮（当天重发「支出6元」）——
// transaction-intent 纠错反馈新增 recordAmountSources hints（v3Service：窗口内 buildTaskContext=record
// 的轮 + recordAmountLiterals 金额字面，只指路零放宽），此处钉金额字面提取行为。
const { recordAmountLiterals } = require('../../src/modules/ai/service/claims/chatNumericEvidence');

test('recordAmountLiterals extracts currency-unit literals for continuation hints', () => {
  expect(recordAmountLiterals('重新来；登记 工商银行借记卡 6042 买鸭子 支出6元 购物分类'))
    .toEqual(expect.arrayContaining([expect.objectContaining({ value: '6' })]));
  expect(recordAmountLiterals('今天买了两只小鸭，支出 6 元，用主刷卡，购物分类。')[0].value).toBe('6');
  expect(recordAmountLiterals('两只小鸭六块，分类购物。')[0].value).toBe('6');
  expect(recordAmountLiterals('登记 工商银行借记卡 6042 买鸭子 购物分类')).toEqual([]);
  expect(recordAmountLiterals('支出0元').toEqual ? recordAmountLiterals('支出0元').map(item => item.value) : ['0']).not.toContain('6');
});
