const { buildTaskContext } = require('../../src/modules/ai/service/conversation/taskContext');
const { isQueryRequestText } = require('../../src/modules/ai/service/query/queryContext');

// 2026-11-18（PLAN_AI_REGEX_OVERHAUL 批次一）：意图语料回归集。
// 每一条都来自一次真实实机失败或一次已验收的契约修正。此后任何词表/正则改动，
// 必须先过本文件全部断言——这是「改 A 不能破 B」的机制化护栏（此前 C18 被抢
// 正是因为没有这层网）。新增踩坑原话时：一行原话 + 一份期望钉定，禁止只修实现不收录语料。

const TODAY = '2026-11-18';
const cases = [
  // ---- 负债口径（2026-11-18 13:59 会话 a2ecfbca）----
  { text: '给我看看我目前的负债；以及负债统计图 负债占比饼图',
    expect: { mode: 'query', subject: 'cards', metric: 'card-bills', targetDatasetId: 'card-bills' } },
  { text: '我的负债',
    expect: { mode: 'query', subject: 'cards', metric: 'card-bills', targetDatasetId: 'card-bills' } },
  { text: '负债占比饼图',
    expect: { mode: 'query', subject: 'cards', metric: 'card-bills', targetDatasetId: 'card-bills' } },
  { text: '目前负债多少',
    expect: { mode: 'query', subject: 'cards', metric: 'card-bills', targetDatasetId: 'card-bills' } },
  { text: '列出负债明细',
    expect: { metric: 'card-bills' } },
  // ---- 资产语境的「负债」不被 cards 抢走（C18 既有契约）----
  { text: '以账户类型和已保存非信用正资产值给组成饼图并加信用负债作为另一列。',
    expect: { subject: 'asset' } },
  // ---- 单卡逐笔明细（2026-11-16 能力开放 + 2026-11-18 语序修复）----
  { text: '列出招商银行借记卡尾号 6001 这个月的银行卡收支明细',
    expect: { subject: 'cards', metric: 'card-transactions', targetDatasetId: 'card-transactions' } },
  { text: '帮我筛选招商银行借记卡 6001 尾号，这个月的流水支出类别为 餐饮 的所有流水明细',
    expect: { subject: 'cards', metric: 'card-transactions', targetDatasetId: 'card-transactions' } },
  // ---- 卡片消费统计仍是聚合，明细/账单互不越界 ----
  { text: '列出招商银行借记卡尾号 6001 这个月的消费统计',
    expect: { subject: 'cards', metric: 'card-consumption', targetDatasetId: 'card-monthlyConsumption' } },
  { text: '我的信用卡账单待还情况',
    expect: { subject: 'cards', metric: 'card-bills', targetDatasetId: 'card-bills' } },
  // ---- 「列出」是明确的读取意图（2026-11-16 词表补洞）----
  { text: '列出这个月的收支汇总', expectQuery: true },
  // ---- 记账原话不被图表词带偏成查询 ----
  { text: '记一笔支出', expect: { mode: 'record' } },
];

for (const { text, expect: expected = {}, expectQuery } of cases) {
  test(`语料: ${text.slice(0, 26)}${text.length > 26 ? '…' : ''}`, () => {
    if (expectQuery !== undefined) expect(isQueryRequestText(text)).toBe(expectQuery);
    const ctx = buildTaskContext({ message: text, today: TODAY });
    expect(ctx).toMatchObject(expected);
  });
}

// ---- 2026-11-18（批次四）：组合问题的补充查放行 ----
// 钉定拒绝保留「口径纠偏」（模型收到 allowedValues 即改读正确数据集），但
// 「本轮已读钉定目标」之后的跨域补充查必须放行：负债 = 账单待还 + 分期未还 + 资产组成。
const { targetDatasetIssue } = require('../../src/modules/ai/service/query/queryDatasetIntent');
const debtTask = { mode: 'query', subject: 'cards', targetDatasetId: 'card-bills' };

test('钉定目标未读时，跨域首查仍被拒（防乱查下限不变）', () => {
  expect(targetDatasetIssue({ datasetId: 'installment-plans' }, debtTask, { message: '我的负债', readDatasetIds: [] }))
    .toEqual({ path: 'datasetId', rule: 'dataset.intent.required', allowedValues: ['card-bills'] });
});

test('已读钉定目标后，单意图钉定的跨域补充查放行（负债组合场景）', () => {
  expect(targetDatasetIssue({ datasetId: 'installment-plans' }, debtTask,
    { message: '我的负债', readDatasetIds: ['card-bills'], allowSupplemental: true })).toBeNull();
  expect(targetDatasetIssue({ datasetId: 'asset-composition' }, debtTask,
    { message: '我的负债', readDatasetIds: ['card-bills'], allowSupplemental: true })).toBeNull();
});

test('多 goals 场景不放行补充查（四查询月度图的证据齐后多余读取仍拦）', () => {
  expect(targetDatasetIssue({ datasetId: 'finance-transactions' }, debtTask,
    { message: '我的负债', readDatasetIds: ['card-bills'], allowSupplemental: false }))
    .toEqual({ path: 'datasetId', rule: 'dataset.intent.required', allowedValues: ['card-bills'] });
});

test('同域口径纠偏拒绝保持（模型收到 allowedValues 即改读）', () => {
  expect(targetDatasetIssue({ datasetId: 'card-transactions' }, debtTask,
    { message: '我的负债', readDatasetIds: [] })).toBeTruthy();
});