process.env.AI_V4_CAPTURE_IN_CHAT = '0';
jest.mock('../../src/common/config/db', () => ({ execute: jest.fn(() => { throw new Error('Real DB forbidden'); }),
  getConnection: jest.fn(() => { throw new Error('Real DB forbidden'); }) }));
jest.mock('../../src/modules/ai/service/core/deepseek', () => ({ deepseekChat: jest.fn(() => { throw new Error('Paid provider forbidden'); }) }));

const { fixture, final, calls } = require('../fixtures/aiV3MemoryFixture');
const { isRejectedAccountSelection, accountSelectionUtterances, filterCandidateRows } = require('../../src/modules/ai/service/business/candidateSelection');
const { validateInterpretation } = require('../../src/modules/ai/service/orchestration/v3Schema');

const date = '2026-11-08';
const card = { id: 'fixture-0001', name: '示例银行·借记卡·尾号0001', alias: '真库测试卡',
  bankName: '示例银行', type: 'debit', cardType: 'debit', tail: '0001' };
const correction = `${date} 晚餐支出 21.37 元，不对，实际是 26.49 元，用真库测试卡尾号0001，餐饮，银行卡支付。`;
const accountTool = { domain: 'finance', group: 'cards', filter: '真库测试卡' };

function setup({ cards = [card], filtered = true, complete = true, blankRemark = false } = {}) {
  const f = fixture([calls('list_choices', { domain: 'finance', group: 'categories', direction: 'expense', filter: '餐饮' }),
    calls('list_choices', filtered ? accountTool : { domain: 'finance', group: 'cards', limit: 1 }), (_, messages) => {
      const tools = messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content));
      const input = JSON.parse(messages.find(message => message.role === 'user' && message.content.startsWith('TASK_INPUT:\n')).content.slice(12));
      const sourceTurn = input.currentTurn;
      const fields = { direction: 0, amount: '26.49', currency: 'CNY', transDate: date, accountRef: tools[1].choices.cards[0].ref,
        categoryRef: tools[0].choices.categories[0].ref, payMethod: '银行卡', remark: blankRemark ? '' : '晚餐' };
      const quotes = { direction: '支出', amount: '26.49 元', currency: '元', transDate: date,
        accountRef: '尾号0001', categoryRef: '餐饮', payMethod: '银行卡支付', remark: fields.remark };
      const fieldEvidence = Object.fromEntries(Object.entries(quotes).map(([field, quote]) => [field, { sourceTurn, quote }]));
      return final({ answer: blankRemark ? '请核对草稿；草稿还未写入正式账本。' : '请核对草稿。', interpretation: { version: 1, tasks: [{ kind: 'transaction.create', action: 'prepare',
        fields, fieldEvidence, requestEvidence: { sourceTurn, quote: input.userTurns[sourceTurn] } }] } });
    }]);
  f.repository.query.mockImplementation(async (_, scope) => {
    const narrow = scope.group === 'cards' && scope.filter;
    return { ...f.raw, scope, datasets: !complete && scope.group === 'cards' && !narrow ? [{ datasetId: 'card-cards', truncated: true }] : [],
      choices: { ...f.raw.choices, cards: scope.group === 'cards' ? (narrow ? filterCandidateRows('cards', cards, scope) : cards) : [] } };
  });
  return f;
}

test.each(['实际是 26.49 元', '实际是 1,200.49 元', '实际是 1，200.49 元', '实际是 26.49', '实际是 26', '实际是 26．49 元'])
  ('a corrected amount is not a competing account tail: %s', amountPhrase => {
    const sources = [`晚餐支出21.37元，不对，${amountPhrase}，用真库测试卡尾号0001`];
    expect(accountSelectionUtterances(sources, [card])).toEqual(['用真库测试卡尾号0001']);
    expect(isRejectedAccountSelection(card, sources, [card])).toBe(false);
  });

test('a bare number in its own account reply still replaces a previous tail', () => {
  expect(accountSelectionUtterances(['尾号7476', '账号更正， 是 0001。'], [card])).toEqual(['是 0001']);
  expect(isRejectedAccountSelection(card, ['尾号7476', '是 0001。'], [card])).toBe(false);
});

test('a real semantic account ref survives the corrected decimal and creates just one pending draft', async () => {
  const f = setup();
  const result = await f.send(correction);
  expect(result.draft).toMatchObject({ amount: '26.49', accountId: card.id, status: 'pending' });
  expect(f.legacy.persistTransactionBatch).toHaveBeenCalledTimes(1);
});

test('an optional empty remark does not exhaust the mixed turn or discard its explanation', async () => {
  const f = setup({ blankRemark: true });
  const result = await f.send(`${date} 晚餐支出 26.49 元，用真库测试卡尾号0001，餐饮，银行卡支付。再解释一下草稿和正式入账的区别。`);
  expect(result.draft).toMatchObject({ amount: '26.49', accountId: card.id, remark: '', status: 'pending' });
  expect(result.answer).toContain('草稿还未写入正式账本');
  expect(f.audits.some(entry => entry.phase === 'output-recovery')).toBe(false);
});

test.each([['晚餐', { sourceTurn: 0, quote: '' }], ['', { sourceTurn: 16, quote: '' }], ['', { sourceTurn: 0, quote: '', approved: true }]])
  ('an empty quote is not accepted for a real remark or an invalid evidence shape: %j %j', (remark, evidence) => {
    expect(() => validateInterpretation({ version: 1, tasks: [{ kind: 'transaction.create', action: 'prepare',
      fields: { remark }, requestEvidence: { sourceTurn: 0, quote: correction }, fieldEvidence: { remark: evidence } }] })).toThrow();
  });

test.each([true, false])('a filtered or paged selection cannot hide a second matching tail (%s)', async filtered => {
  const f = setup({ filtered, cards: [card, { ...card, id: 'another-0001', name: '另一家银行·借记卡·尾号0001',
    bankName: '另一家银行', alias: '另一张卡' }] });
  const result = await f.send(`${date} 晚餐支出 26.49 元，用尾号0001，餐饮，银行卡支付。`);
  expect(result.pendingTask.items[0].missingFields).toContain('账户');
  expect(f.legacy.prepareTransactionProposal).not.toHaveBeenCalled();
  expect(f.repository.query).toHaveBeenCalledTimes(filtered ? 3 : 2);
  if (filtered) expect(f.repository.query.mock.lastCall[1]).toEqual({ domains: ['finance'], startDate: date, endDate: date,
    group: 'cards', candidateOnly: true });
});

test('an incomplete owner-side read cannot prove the identity of the selected card', async () => {
  const f = setup({ complete: false });
  const result = await f.send(correction);
  expect(result.pendingTask.items[0].missingFields).toContain('账户');
  expect(f.legacy.prepareTransactionProposal).not.toHaveBeenCalled();
});
