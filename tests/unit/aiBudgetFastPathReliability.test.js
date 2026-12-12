const { createBudgetSourceCatalog, prepareBudgetInput, hasBudgetAuxiliaryRequest } = require('../../src/modules/ai/service/business/budgetPrepareTools');
const { planBudgetRegex } = require('../../src/modules/ai/service/fastpath/zeroModel');
const base = '「出行预算」：用途「行」，100元人民币，周期月，日期2026-11-25，路径：上班，备注：只用于公交，请准备这笔交通预算草稿。';
function context(message) {
  const result = { userTurns: [message], userTurnIds: ['budget-turn'], userTurnDates: ['2026-11-25'],
    currentTurn: 0, requestId: 'budget-turn', userId: 'budget-owner', conversationId: 'budget-conversation',
    sentAt: Date.parse('2026-11-25T04:00:00Z'), businessPolicy: { enabled: true, domains: ['budget'], actions: ['budget.create'] } };
  result.catalog = createBudgetSourceCatalog(result); return result;
}
test('预算直通保留来源中已经解析的路径和备注，真实准备回执字段一致', () => {
  const input = context(base), plan = planBudgetRegex({ message: base, catalog: input.catalog, currentTurn: 0 });
  expect(plan.args).toMatchObject({ route: '上班', notes: '只用于公交' });
  expect(prepareBudgetInput(plan.args, input).receipt.fields).toMatchObject({ route: '上班', notes: '只用于公交' });
});
test.each(['请解释怎样降低通勤成本。', '请推荐通勤方式。', '天气怎么样？', 'Please explain commuting costs.',
  '写一首诗。', '我的预算合理吗？'])('完整预算加未覆盖的其它诉求不做零模型接管：%s', extra => {
  const message = base + extra, input = context(message);
  expect(input.catalog.sources).toHaveLength(1);
  expect(planBudgetRegex({ message, catalog: input.catalog, currentTurn: 0 })).toBeNull();
});
test('同一小句附带问题也不能被预算字段吞掉', () => {
  const message = base.replace('。', '，请解释怎样降低通勤成本。'), input = context(message);
  expect(planBudgetRegex({ message, catalog: input.catalog, currentTurn: 0 })).toBeNull();
});
test.each(['只用于公交顺便解释怎样省钱', '只用于公交，请解释怎样省钱', '只用于公交,请解释怎样省钱'])
  ('无明确边界的备注不得把附带任务当作数据结束整轮：%s', notes => {
    const message = base.replace('只用于公交', notes), input = context(message);
    expect(planBudgetRegex({ message, catalog: input.catalog, currentTurn: 0 })).toBeNull();
    expect(hasBudgetAuxiliaryRequest(message, input.catalog, 0)).toBe(true);
  });
test('备注中的问题字样是数据，已明确给出的预算仍可直通', () => {
  const message = base.replace('备注：只用于公交', '备注：「如何降低通勤成本？请分析」'), input = context(message);
  const plan = planBudgetRegex({ message, catalog: input.catalog, currentTurn: 0 });
  expect(plan.args.notes).toBe('如何降低通勤成本？请分析');
});
test('不含附带诉求的备注保留 ASCII 逗号', () => {
  const message = base.replace('只用于公交', '公交,不打车'), input = context(message);
  const plan = planBudgetRegex({ message, catalog: input.catalog, currentTurn: 0 });
  expect(prepareBudgetInput(plan.args, input).receipt.fields.notes).toBe('公交,不打车');
});
test.each(['继续那笔预算，给我一个省钱办法', '继续那笔预算，顺便查一下余额', '继续原草稿，查一下预算明细'])
  ('历史预算续接的未知剩余诉求必须保留：%s', message => {
    const catalog = createBudgetSourceCatalog({ userTurns: [base, message], userTurnIds: ['previous', 'current'],
      userTurnDates: ['2026-11-25', '2026-11-25'] });
    expect(hasBudgetAuxiliaryRequest(message, catalog, 1)).toBe(true);
  });
