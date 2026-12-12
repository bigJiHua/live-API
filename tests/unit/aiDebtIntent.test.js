const { buildTaskContext } = require('../../src/modules/ai/service/conversation/taskContext');
const { isQueryRequestText } = require('../../src/modules/ai/service/query/queryContext');

// 2026-11-18（会话 a2ecfbca，13:59）：用户问「目前的负债；负债统计图；负债占比饼图」，
// 系统报「未能定位到具体卡片，请先用卡片清单确认卡别名或尾号」（AI_TOOL_ARGUMENT_INVALID）。
// 根因：「负债」不在任何 subject 词表 → 落到 finance/summary，模型只能猜，误调了
// 要求指定卡片的 card-transactions；同时「占比/饼图」在 cards 域会先被钉到 card-count（卡片数量）。
// 负债的正确口径：账单待还(card-bills) + 分期未还(installment-plans) + 资产快照信用负债(asset-composition)。
const CASES = ['给我看看我目前的负债；以及负债统计图 负债占比饼图', '我的负债', '负债占比饼图', '目前负债多少'];

test('debt questions are recognized as query requests', () => {
  for (const text of CASES) expect(isQueryRequestText(text)).toBe(true);
});

test('debt is pinned to the card-bills dataset, never to card-count or single-card transactions', () => {
  for (const text of CASES) {
    const ctx = buildTaskContext({ message: text, today: '2026-11-18' });
    // 主体特判在 buildTaskContext 内（以最终 taskContext 为准，避免扩 SUBJECT_PATTERNS 抢走 C18）。
    expect(ctx).toMatchObject({ mode: 'query', subject: 'cards', metric: 'card-bills', targetDatasetId: 'card-bills' });
  }
});

test('a debt-related detail request still avoids single-card transactions', () => {
  const ctx = buildTaskContext({ message: '列出负债明细', today: '2026-11-18' });
  expect(ctx.metric).not.toBe('card-transactions');
});

test('a plain single-card detail request still routes to card-transactions', () => {
  const ctx = buildTaskContext({ message: '列出招商银行借记卡尾号 6001 这个月的银行卡收支明细', today: '2026-11-18' });
  expect(ctx).toMatchObject({ subject: 'cards', metric: 'card-transactions', targetDatasetId: 'card-transactions' });
});