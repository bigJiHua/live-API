// Pure evidence functions only: no app, provider, API routes or database access.
jest.mock('../../src/common/config/db', () => ({ execute: jest.fn(() => { throw new Error('Database forbidden'); }),
  getConnection: jest.fn(() => { throw new Error('Database forbidden'); }) }));
jest.mock('mysql2/promise', () => ({ createPool: jest.fn(() => { throw new Error('Database forbidden'); }) }));
jest.mock('../../src/modules/ai/service/core/deepseek', () => ({ deepseekChat: jest.fn(() => { throw new Error('Provider forbidden'); }) }));
const { moneyLiterals, recoverMissingAmountEvidence, validateAmountEvidence } = require('../../src/modules/ai/service/claims/v3Evidence');
const source = '需要的 今晚买菜花了 30 块 8 毛 2 然后买鸭肉花了 20 块 4 毛 然后去了趟超市 买了点生活物品 花了 123 块 6 都是用的农业银行卡付的';
const turns = ['晚上好啊', '这个月是几月份', source];
const proposal = (amount, extra = {}) => ({ kind: 'transaction.create', fields: { amount, currency: 'CNY',
  direction: 0, transDate: '2026-11-08', accountRef: null, categoryRef: 'r_synthetic', payMethod: '银行卡' }, ...extra });

test('the reported three oral amounts retain the omitted cent and no component literals', () => {
  expect([...moneyLiterals(source)]).toEqual(['30.82', '20.4', '123.6']);
});
test.each([
  ['30 块 8 毛 2', '30.82'], ['三十块八毛二', '30.82'], ['30块8角2然后买菜', '30.82'],
  ['30块8毛2分', '30.82'], ['30块8毛', '30.8'], ['123 块 6', '123.6'], ['三十元八角二分', '30.82'],
])('oral cents use one monetary literal: %s', (text, amount) => {
  expect([...moneyLiterals(text)]).toEqual([amount]);
});
test('an unrelated quantity after 毛 cannot become an omitted cent', () => {
  expect([...moneyLiterals('30块8毛2个苹果')]).toEqual(['30.8']);
  expect(moneyLiterals('30块8毛20元')).not.toContain('30.82');
});
test.each(['30块8毛 2 个苹果', '30块8毛 2个苹果', '30块8毛2 个苹果', '30块8毛 2 瓶水', '30块8毛 2 公斤苹果'])
('a quantity after whitespace cannot become an omitted cent: %s', text => {
  expect(moneyLiterals(text)).toContain('30.8');
  expect(moneyLiterals(text)).not.toContain('30.82');
});
test.each(['30块8毛 2 元', '30块8毛 2元', '30块8毛2 元', '30块8毛 2 块钱'])
('another currency amount after whitespace is preserved: %s', text => {
  expect([...moneyLiterals(text)]).toEqual(['30.8', '2']);
});
test('a quantity following the yuan shorthand cannot become an omitted tenths digit', () => {
  expect([...moneyLiterals('30块 8 个苹果')]).toEqual(['30']);
});
test.each(['30.82', '20.40', '123.60'])('missing evidence recovers %s solely from raw user source index 2', amount => {
  const input = proposal(amount), recovered = recoverMissingAmountEvidence(input, turns);
  expect(recovered.evidence).toEqual({ sourceTurn: 2, quote: source });
  expect(recovered.fields).toBe(input.fields);
  expect(input).not.toHaveProperty('evidence');
  expect(() => validateAmountEvidence(recovered, amount, turns)).not.toThrow();
  expect(recovered.fields.accountRef).toBeNull();
});
test('null evidence is an omitted envelope, not a source selected by the model', () => {
  expect(recoverMissingAmountEvidence(proposal('30.82', { evidence: null }), turns).evidence).toEqual({ sourceTurn: 2, quote: source });
});

test('evidence recovery supports the expanded sixteen-source context without accepting a seventeenth source', () => {
  const expanded = [...Array(15).fill('今天心情挺好'), source];
  const recovered = recoverMissingAmountEvidence(proposal('30.82'), expanded);
  expect(recovered.evidence).toEqual({ sourceTurn: 15, quote: source });
  expect(() => validateAmountEvidence(recovered, '30.82', expanded)).not.toThrow();
  const beyond = proposal('30.82');
  expect(recoverMissingAmountEvidence(beyond, ['你好', ...expanded])).toBe(beyond);
});
test('an existing wrong quote or wrong sourceTurn remains rejected', () => {
  for (const evidence of [{ sourceTurn: 0, quote: '30 块 8 毛 2' }, { sourceTurn: 2, quote: '买菜30.82元' }, {}]) {
    const input = proposal('30.82', { evidence });
    expect(recoverMissingAmountEvidence(input, turns)).toBe(input);
    expect(() => validateAmountEvidence(input, '30.82', turns)).toThrow();
  }
});
test.each([
  ['same amount twice in one utterance', ['买菜30元，买鸭肉30元']],
  ['same amount in different turns', ['昨晚买菜30元', '今晚买鸭肉30元']],
  ['same normalized amount twice', ['买菜30元，买鸭肉三十块']],
])('ambiguous %s never gains evidence', (_, userTurns) => {
  const input = proposal('30.00');
  expect(recoverMissingAmountEvidence(input, userTurns)).toBe(input);
  expect(() => validateAmountEvidence(input, input.fields.amount, userTurns)).toThrow();
});
test('the first explicit quote can still disambiguate equal amounts without recovery', () => {
  const input = proposal('30.00', { evidence: { sourceTurn: 1, quote: '买鸭肉30元' } });
  const userTurns = ['买菜30元', '买鸭肉30元'];
  expect(recoverMissingAmountEvidence(input, userTurns)).toBe(input);
  expect(() => validateAmountEvidence(input, input.fields.amount, userTurns)).not.toThrow();
});
test.each([8.5, '30.820', '30.82元', '0.00', '-30.82', '30,82', '99999999999.00'])('invalid amount %s is not coerced or recovered', amount => {
  const input = proposal(amount);
  expect(recoverMissingAmountEvidence(input, turns)).toBe(input);
});
test('non-transaction actions and foreign currency are not repaired', () => {
  for (const input of [{ kind: 'budget.create', fields: { budgetAmount: '30.82' } },
    { ...proposal('30.82'), fields: { amount: '30.82', currency: 'USD' } }]) {
    expect(recoverMissingAmountEvidence(input, turns)).toBe(input);
  }
});
test('only the supplied user turns are sources, never a model answer or tool dataset', () => {
  const input = proposal('7150.00');
  expect(recoverMissingAmountEvidence(input, ['6月份支出最多的是哪一天？'])).toBe(input);
  expect(recoverMissingAmountEvidence(input, [{ role: 'assistant', content: '支出7150元' },
    { rows: [{ expense: '7150.00' }] }])).toBe(input);
});
test.each(['查上个月30.82元那笔', '昨晚买菜花了30.82元吗？', '统计30.82元的消费'])('query source %s cannot gain a recording citation', raw => {
  const input = proposal('30.82');
  expect(recoverMissingAmountEvidence(input, [raw])).toBe(input);
});
test('an explicit recording request can accompany a question', () => {
  const raw = '帮我记一笔，今晚买菜30.82元，可以吗？';
  expect(recoverMissingAmountEvidence(proposal('30.82'), [raw]).evidence).toEqual({ sourceTurn: 0, quote: raw });
});
test('unrecoverable missing evidence names the model omission without saying the user omitted money', () => {
  const input = proposal('30.82');
  try { validateAmountEvidence(input, input.fields.amount, ['买菜30元']); throw new Error('Expected rejection'); }
  catch (error) {
    expect(error.code).toBe('AI_AMOUNT_NOT_EXPLICIT');
    expect(error.message).toBe('模型草稿未给出可核对的原话引用，本轮未生成草稿；请重发这笔交易。');
  }
});
test('provided but inconsistent monetary evidence retains its existing rejection', () => {
  const input = proposal('30.82', { evidence: { sourceTurn: 0, quote: '买菜30元' } });
  expect(() => validateAmountEvidence(input, input.fields.amount, ['买菜30元'])).toThrow('模型金额与引用原话不一致，已停止生成草稿');
});
test.each([
  ['2026年11月8日，银行卡尾号3082', '3082.00', []],
  ['生活3082卡付款', '3082.00', [{ name: '生活3082卡' }]],
  ['买了30个鸡蛋', '30.00', []],
])('calendar, account and quantity numerals cannot recover money: %s', (text, amount, entities) => {
  const input = proposal(amount);
  expect(recoverMissingAmountEvidence(input, [text], entities)).toBe(input);
});
test('full-width literal recovery retains the exact original quote', () => {
  const raw = '今天买菜花了３０．８２元';
  const recovered = recoverMissingAmountEvidence(proposal('30.82'), [raw]);
  expect(recovered.evidence).toEqual({ sourceTurn: 0, quote: raw });
  expect(() => validateAmountEvidence(recovered, '30.82', [raw])).not.toThrow();
});


// ---- 追加178：repairTransactionAmountEvidence（转写责任反转，Plan_AI_EVIDENCE_TRANSCRIPTION_INVERSION A1）----
const { repairTransactionAmountEvidence } = require('../../src/modules/ai/service/claims/v3Evidence');
const repairSource = '买了烧鸭36.8元，买水2块，去超市买东西花了14.8元';

test('a verbatim quote carrying the amount keeps the exact original proposal reference', () => {
  const input = proposal('36.80', { evidence: { sourceTurn: 0, quote: '买了烧鸭36.8元' } });
  expect(repairTransactionAmountEvidence(input, [repairSource])).toBe(input);
});
test.each([
  ['买烧鸭花了 36.8', '36.80'], ['买水花了 2 块', '2.00'], ['去超市买东西花了 14.8', '14.80'],
])('paraphrased quote evidence is rebuilt from the pointed turn itself: %s', (paraphrase, amount) => {
  const input = proposal(amount, { evidence: { sourceTurn: 0, quote: paraphrase } });
  const output = repairTransactionAmountEvidence(input, [repairSource]);
  expect(output).not.toBe(input);
  expect(output.evidence).toEqual({ sourceTurn: 0, quote: repairSource });
  expect(output.fields).toBe(input.fields);
  expect(() => validateAmountEvidence(output, amount, [repairSource])).not.toThrow();
});
test('a substring quote naming the wrong clause is widened, and duplicate amounts in one turn do not block repair', () => {
  const duplicateSource = '买水2块和买笔2块都是余额付的';
  const input = proposal('2.00', { evidence: { sourceTurn: 0, quote: '买水花了 2 块' } });
  const output = repairTransactionAmountEvidence(input, [duplicateSource]);
  expect(output.evidence.quote).toBe(duplicateSource);
  expect(() => validateAmountEvidence(output, '2.00', [duplicateSource])).not.toThrow();
});
test('repair preserves auxiliary evidence keys the model provided', () => {
  const input = proposal('36.80', { evidence: { sourceTurn: 1, quote: '烧鸭那笔花了 36块8',
    transactionSourceTurn: 0, transactionQuote: '买了烧鸭36.8元' } });
  const output = repairTransactionAmountEvidence(input, ['买了烧鸭36.8元', '烧鸭那笔是36块8，微信付的']);
  expect(output.evidence).toEqual({ sourceTurn: 1, quote: '烧鸭那笔是36块8，微信付的',
    transactionSourceTurn: 0, transactionQuote: '买了烧鸭36.8元' });
});
test('a source turn without the amount literal is never rescued across turns', () => {
  const input = proposal('36.80', { evidence: { sourceTurn: 0, quote: '买烧鸭花了 36.8' } });
  const output = repairTransactionAmountEvidence(input, ['今天天气不错']);
  expect(output).toBe(input);
  expect(() => validateAmountEvidence(output, '36.80', ['今天天气不错'])).toThrow('草稿金额缺少用户原话依据，请明确金额后再试');
});
test('missing evidence stays the recovery path, not the repair path', () => {
  const input = proposal('36.80', { evidence: null });
  expect(repairTransactionAmountEvidence(input, [repairSource])).toBe(input);
});
test.each([
  ['budget.create', 'budgetAmount', '1500'],
  ['fixedAsset.create', 'buyPrice', '36.80'],
])('non-transaction kinds keep their own amount gates: %s', (kind, field, amount) => {
  const input = { kind, fields: { [field]: amount, currency: 'CNY' }, evidence: { sourceTurn: 0, quote: '买烧鸭花了 36.8' } };
  expect(repairTransactionAmountEvidence(input, [repairSource])).toBe(input);
});
test('non-CNY and unformatted amounts are outside the repair contract', () => {
  const foreign = proposal('36.80', { fields: { amount: '36.80', currency: 'HKD', direction: 0, transDate: '2026-11-08', accountRef: null, categoryRef: 'r_synthetic', payMethod: '银行卡' }, evidence: { sourceTurn: 0, quote: '转述' } });
  expect(repairTransactionAmountEvidence(foreign, [repairSource])).toBe(foreign);
  const fourDigits = proposal('0.8658', { evidence: { sourceTurn: 0, quote: '转述' } });
  expect(repairTransactionAmountEvidence(fourDigits, ['净值0.8658'])).toBe(fourDigits);
  const zero = proposal('0.00', { evidence: { sourceTurn: 0, quote: '转述' } });
  expect(repairTransactionAmountEvidence(zero, [repairSource])).toBe(zero);
});
test('an out-of-range source turn is left for the existing validation rejection', () => {
  const input = proposal('36.80', { evidence: { sourceTurn: 9, quote: '买烧鸭花了 36.8' } });
  expect(repairTransactionAmountEvidence(input, [repairSource])).toBe(input);
});
test('oversized turn texts stay outside repair, matching the recovery discipline', () => {
  const long = `${repairSource}${'很好'.repeat(800)}`;
  const input = proposal('36.80', { evidence: { sourceTurn: 0, quote: '买烧鸭花了 36.8' } });
  expect(repairTransactionAmountEvidence(input, [long])).toBe(input);
});
test('seventeen carried sources keep the sixteen-source protocol bound', () => {
  const input = proposal('36.80', { evidence: { sourceTurn: 16, quote: '买烧鸭花了 36.8' } });
  expect(repairTransactionAmountEvidence(input, [...Array(16).fill('占位'), repairSource])).toBe(input);
});

// ---- 追加179（S1）：repairTransactionDateEvidence ----
const { repairTransactionDateEvidence, repairScopedAmountEvidence, validateDateEvidence } = require('../../src/modules/ai/service/claims/v3Evidence');
const dateTurn = '昨天买菜30元，今天又买了水果15元，都用余额';

test('paraphrased dateQuote is rebuilt from the pointed date turn itself', () => {
  const input = proposal('30.00', { evidence: { sourceTurn: 0, quote: '买了菜', dateSourceTurn: 0, dateQuote: '昨天 买了菜' } });
  const output = repairTransactionDateEvidence(input, [dateTurn]);
  expect(output.evidence).toEqual({ sourceTurn: 0, quote: '买了菜', dateSourceTurn: 0, dateQuote: dateTurn });
  expect(() => validateDateEvidence('2026-11-14', output.evidence.dateQuote, '2026-11-15')).not.toThrow();
});
test('a verbatim dateQuote keeps the exact original reference', () => {
  const input = proposal('30.00', { evidence: { sourceTurn: 0, quote: '买了菜', dateSourceTurn: 0, dateQuote: '昨天买菜30元' } });
  expect(repairTransactionDateEvidence(input, [dateTurn])).toBe(input);
});
test.each([
  ['absent date pair stays untouched', { sourceTurn: 0, quote: '买了菜' }],
  ['null dateQuote keeps the pairing rejection to the gate', { sourceTurn: 0, quote: '买了菜', dateSourceTurn: 0, dateQuote: null }],
])('%s', (name, evidence) => {
  const input = proposal('30.00', { evidence });
  expect(repairTransactionDateEvidence(input, [dateTurn])).toBe(input);
});
test('oversized or missing date turns stay outside repair', () => {
  const input = proposal('30.00', { evidence: { sourceTurn: 0, quote: '买了菜', dateSourceTurn: 0, dateQuote: '转述' } });
  expect(repairTransactionDateEvidence(input, [`${dateTurn}${'很好'.repeat(800)}`])).toBe(input);
  expect(repairTransactionDateEvidence(input, [])).toBe(input);
});

// ---- 追加179（S2）：repairScopedAmountEvidence ----
const budget = (amount, evidence, extra = {}) => ({ kind: 'budget.create', fields: { title: '购物预算', budgetAmount: amount }, evidence, ...extra });
const budgetMessage = '帮我建一个购物预算1500元，月周期，从2026-11-20开始';

test('paraphrased scoped budget evidence is rebuilt from the current business message', () => {
  const input = budget('1500', { sourceTurn: 0, quote: '建预算 一千五' });
  const output = repairScopedAmountEvidence(input, budgetMessage);
  expect(output.evidence).toEqual({ sourceTurn: 0, quote: budgetMessage });
  expect(() => validateAmountEvidence(output, '1500', [budgetMessage])).not.toThrow();
});
test('verbatim scoped evidence keeps the exact original reference', () => {
  const input = budget('1500', { sourceTurn: 0, quote: '购物预算1500元' });
  expect(repairScopedAmountEvidence(input, budgetMessage)).toBe(input);
});
test('an amount absent from the business message is never invented', () => {
  const input = budget('2500', { sourceTurn: 0, quote: '建预算' });
  expect(repairScopedAmountEvidence(input, budgetMessage)).toBe(input);
});
test.each([
  ['todo.create carries no scoped amount field', { kind: 'todo.create', fields: { content: 'x' }, evidence: { sourceTurn: 0, quote: 'x' } }],
  ['missing evidence envelope stays the recovery path', { kind: 'budget.create', fields: { budgetAmount: '1500' }, evidence: null }],
])('%s', (name, input) => {
  expect(repairScopedAmountEvidence(input, budgetMessage)).toBe(input);
});
