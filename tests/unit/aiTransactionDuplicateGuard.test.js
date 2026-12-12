const { duplicateTransaction } = require('../../src/modules/ai/service/business/transactionDuplicateGuard');

const utterance = '今天早餐花了 3 块 5，午餐花了 13 块 8，晚餐买了鱼花了 23 块，买了蔬菜 2 块 8 毛 2，去超市买了一包汤达人 3 块 8。以上消费全都是用余额支付的。';

function draft(amount, direction, transDate, status = 'pending') {
  return { status, sourceText: utterance,
    identity: { amount, direction, transDate } };
}

function proposed(amount, direction, transDate) {
  return { kind: 'transaction.create', fields: { amount, direction, transDate, currency: 'CNY' } };
}

test('同一笔交易仍然被识别为重复', () => {
  const drafts = [draft('3.50', 0, '2026-11-15'), draft('13.80', 0, '2026-11-15')];
  const result = duplicateTransaction(drafts, { sourceText: utterance, proposed: proposed('3.50', 0, '2026-11-15') });
  expect(result.duplicate).toBe(true);
  expect(result.prior.status).toBe('pending');
});

test('同一句原话里的其它笔不是重复，可以继续分批准备', () => {
  const drafts = [draft('3.50', 0, '2026-11-15'), draft('13.80', 0, '2026-11-15'), draft('23.00', 0, '2026-11-15')];
  const result = duplicateTransaction(drafts, { sourceText: utterance, proposed: proposed('2.82', 0, '2026-11-15') });
  expect(result.duplicate).toBe(false);
  expect(result.prior).not.toBeNull();
  const next = duplicateTransaction(drafts, { sourceText: utterance, proposed: proposed('3.80', 0, '2026-11-15') });
  expect(next.duplicate).toBe(false);
});

test('方向或日期不同不算同一笔重复', () => {
  const drafts = [draft('3.50', 0, '2026-11-15')];
  expect(duplicateTransaction(drafts, { sourceText: utterance, proposed: proposed('3.50', 1, '2026-11-15') }).duplicate).toBe(false);
  expect(duplicateTransaction(drafts, { sourceText: utterance, proposed: proposed('3.50', 0, '2026-11-14') }).duplicate).toBe(false);
});

test('读不到交易身份的老草稿保持保守口径，按重复处理', () => {
  const legacy = [{ status: 'committed', sourceText: utterance }];
  expect(duplicateTransaction(legacy, { sourceText: utterance, proposed: proposed('2.82', 0, '2026-11-15') }).duplicate).toBe(true);
});

test('已放弃或过期的草稿不构成重复', () => {
  const drafts = [draft('3.50', 0, '2026-11-15', 'discarded')];
  const result = duplicateTransaction(drafts, { sourceText: utterance, proposed: proposed('3.50', 0, '2026-11-15') });
  expect(result.prior).toBeNull();
  expect(result.duplicate).toBe(false);
});

test('不同原话的草稿不参与本轮判定', () => {
  const drafts = [{ status: 'pending', sourceText: '午餐花了 13 块 8',
    identity: { amount: '13.80', direction: 0, transDate: '2026-11-15' } }];
  const result = duplicateTransaction(drafts, { sourceText: utterance, proposed: proposed('13.80', 0, '2026-11-15') });
  expect(result.duplicate).toBe(false);
});