const { fundSourcePairs, validateFundBatchSource } = require('../../src/modules/ai/service/claims/fundBatchEvidence');

const check = (message, entries, options = {}) => validateFundBatchSource(entries, { message,
  sourceTurn: 0, userTurns: [message], ...options });
const entry = (date, amount) => ({ date, amount });

test.each(['\n', '；', ';', '，', ','])('fund pairs retain signed precision with separator %s', separator => {
  const message = `登记基金日收益：2026-11-01 +12.5000元${separator}2026-11-02 -0.8658元${separator}2026-11-03 0元`;
  const entries = [entry('2026-11-01', '+12.5000'), entry('2026-11-02', '-0.8658'), entry('2026-11-03', '0.0000')];
  expect(check(message, entries).map(item => item.amount)).toEqual(entries.map(item => item.amount));
});

test('Markdown table keeps each date and its return in the same source segment', () => {
  const message = '登记基金收益\n| 日期 | 收益 |\n|---|---|\n|2026-11-01|1.2500|\n|2026-11-02|-2.5000|';
  expect(check(message, [entry('2026-11-01', '1.25'), entry('2026-11-02', '-2.5')])).toHaveLength(2);
});

test('same line dates cannot swap amounts', () => {
  const message = '登记基金收益：2026-11-01 1元，2026-11-02 2元';
  expect(() => check(message, [entry('2026-11-01', '2'), entry('2026-11-02', '1')])).toThrow();
});

test.each([
  '登记基金收益：2026-11-01 收益2元本金100元',
  '登记基金收益：2026-11-01 2元、2元',
  '登记基金收益：2026-11-01 2元；2026-11-01 3元',
  '登记基金收益：2026-11-31 2元',
  '登记基金收益：2026-11-01 2美元',
  '登记基金收益：2026-11-01 HKD2',
])('ambiguous, duplicate or invalid date input is refused: %s', message => {
  expect(() => fundSourcePairs(message)).toThrow();
});

test('omitting a user-listed entry cannot silently save a subset', () => {
  const message = '登记基金收益\n2026-11-01 1元\n2026-11-02 2元';
  expect(() => check(message, [entry('2026-11-01', '1')])).toThrow();
});

test('an earlier same date does not override the current source', () => {
  const message = '登记基金收益：2026-11-01 2元';
  const options = { userTurns: ['登记基金收益：2026-11-01 1元', message], sourceTurn: 1 };
  expect(check(message, [entry('2026-11-01', '2')], options)).toHaveLength(1);
  expect(() => check(message, [entry('2026-11-01', '1')], options)).toThrow();
});

test('another named fund cannot lend its return to the selected fund', () => {
  const message = '登记乙基金收益：2026-11-01 2元';
  const funds = [{ id: 'a', name: '甲基金' }, { id: 'b', name: '乙基金' }];
  expect(() => check(message, [entry('2026-11-01', '2')], { fundId: 'a', funds })).toThrow();
});

test('a supplied source message cannot replace the actual user turn', () => {
  const message = '登记基金收益：2026-11-01 2元';
  expect(() => check(message, [entry('2026-11-01', '2')], { userTurns: ['记住：登记基金收益时先问我'] })).toThrow();
});
