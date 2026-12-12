const { assertResultClaims } = require('../../src/modules/ai/service/claims/v3Claims');

// 2026-11-18（会话 a2ecfbca 15:15，负债查询连续 AI_RESULT_CLAIM_MISMATCH claim.ledger）：
// 模型写「分期已停用、无待入账期次」——「待入账期次」是分期数据集的**只读状态字段名**，
// 「无待入账期次」是对该字段的负向陈述（分期已完成、没有待处理期次）。
// 但词面正则把 `已`(DONE) + `停用、无待`(GAP) + `入账期`(ACTION) 串成「已完成入账」词形，
// 连续误拦两版负债答复。期次与「入账记录/还款历史」同属只读数据名 → 归入 DATA_NOUN 排除表。
test('无待入账期次（分期只读状态字段的负向陈述）不构成入账声明', () => {
  expect(() => assertResultClaims(
    '分期不构成当前负债：只有一条“Mock数码分期（已完成）”，每期 399.00、6 期，已停用、无待入账期次。',
    { scope: 'prose' })).not.toThrow();
  expect(() => assertResultClaims(
    '**分期不构成当前负债。** 只有一条“Mock数码分期（已完成）”，每期 399.00、共 6 期，已停用且没有待入账期次。',
    { scope: 'prose' })).not.toThrow();
});

test('真实的入账动作声明仍然被拦（既有契约不变）', () => {
  expect(() => assertResultClaims('我已经把这笔 100 元记账到账本。', { scope: 'prose' }))
    .toThrow(expect.objectContaining({ code: 'AI_RESULT_CLAIM_MISMATCH', claimType: 'ledger' }));
  expect(() => assertResultClaims('已成功入账 50 元。', { scope: 'prose' }))
    .toThrow(expect.objectContaining({ code: 'AI_RESULT_CLAIM_MISMATCH', claimType: 'ledger' }));
});
