const { evaluateCalc } = require('../../src/modules/ai/service/query/calcTools');
const { createScopedAmountEvidence, createResponseEvidence, verifyResponseEvidence, assertResponseEvidence,
  sanitizeResponseEvidence, normalizedNumber } = require('../../src/modules/ai/service/claims/chatNumericEvidence');
const { assertQueryModelProse, scrubModelProse, buildQueryAnswer, allowedNumberValues, sentenceNumbers } = require('../../src/modules/ai/service/orchestration/v3AnswerPresentation');

// Pure calls: no provider fixture or correctModelClaims can repair a bad candidate.
const calc = expression => evaluateCalc({ expression, mode: 'money' });
const assets = { datasetId: 'asset-composition', domain: 'asset', title: '账户资产', columns: [
  { key: 'name', type: 'text' }, { key: 'balance', type: 'money' }], rows: [
  { name: '工资卡尾号8888', balance: '52000.00' }, { name: '零钱', balance: '320.00' }], summary: {} };
const finance = { datasetId: 'finance-transactions', domain: 'finance', title: '收支', columns: [
  { key: 'amountCNY', type: 'money' }, { key: 'currency', type: 'text' }],
rows: [{ amountCNY: '10.00', currency: 'USD' }], summary: { count: 4, expenseCount: 4, incomeCount: 0, expense: '10.00' }, truncated: true,
queryMeta: { queryId: 'q_123456789012345678901234', datasetId: 'finance-transactions', returnedRowCount: 1,
  matchedRowCount: 4, sourceRecordCount: 4, rowsComplete: false, summaryComplete: true,
  filters: { direction: 'expense' }, sort: 'dateDesc', effectiveScope: { startDate: '2026-11-01', endDate: '2026-11-14' } } };
const funds = { datasetId: 'fund-history', domain: 'fund', title: '基金收益', columns: [
  { key: 'name', type: 'text' }, { key: 'date', type: 'date' }, { key: 'profit', type: 'decimal' }],
rows: [{ name: '基金甲', date: '2026-11-12', profit: '-200.0001' }, { name: '基金乙', date: '2026-11-12', profit: '850' }], summary: {} };
const proposal = (field, value, label, scopeIndex = 0, date) => createScopedAmountEvidence([
  { kind: field === 'budgetAmount' ? 'budget.create' : field === 'buyPrice' ? 'fixedAsset.create' : 'fund.batch', field, value, scopeIndex,
    ...(label ? { label } : {}), ...(date ? { date } : {}) }]);
const rules = (answer, options) => verifyResponseEvidence(answer, options).issues.map(issue => issue.rule);

test.each(['金额9007199254740993.0002元。', '收益200元。', '收益二百元。'])('strict signed/exact evidence rejects %s', answer => {
  const dataset = { columns: [{ key: 'amount', type: 'money' }, { key: 'profit', type: 'decimal' }],
    rows: [{ amount: '9007199254740993.0001', profit: '-200' }], summary: {} };
  expect(() => assertQueryModelProse(answer, [dataset])).toThrow('本轮证据');
  expect(scrubModelProse(answer, [dataset])).toBe('');
});
test.each(['收益−200元。', '收益负二百元。', '收益-¥200元。'])('strict accepts signed lexical equivalent %s', answer => {
  const dataset = { columns: [{ key: 'profit', type: 'decimal' }], rows: [{ profit: '-200' }] };
  expect(() => assertQueryModelProse(answer, [dataset])).not.toThrow();
  expect(scrubModelProse(answer, [dataset])).toBe(answer);
});
test('legacy exports keep exact strings, not Number/absolute values', () => {
  expect(allowedNumberValues([{ columns: [{ key: 'profit', type: 'decimal' }], rows: [{ profit: '-200' }] }]).values).toEqual(new Set(['-200']));
  expect(sentenceNumbers('收益负二百元。', [], [])).toEqual(['-200']);
  expect(normalizedNumber('9007199254740993.0001')).toBe('9007199254740993.0001');
});
test('labels exempt identities, not text assertions, metadata or bare numeric cells', () => {
  expect(() => assertQueryModelProse('工资卡尾号 8888余额52000元。', [assets])).not.toThrow();
  expect(() => assertQueryModelProse('工资卡尾号 9999余额52000元。', [assets])).toThrow();
  for (const column of ['name', 'remark', 'title']) {
    const dataset = { columns: [{ key: column, type: 'text' }], rows: [{ [column]: '当前余额71370元' }],
      summary: { id: '71370', year: '71370', currency: '71370' }, queryMeta: { queryId: '71370' } };
    expect(() => assertQueryModelProse('当前余额71370元。', [dataset])).toThrow();
  }
});
test('derived values survive both strict assert and final build with identical receipts', () => {
  const answer = '合计金额52320元。建议保留应急资金。';
  const options = { calculations: [calc('52000+320')] };
  expect(assertQueryModelProse(answer, [assets], options)).toBe(answer);
  expect(scrubModelProse(answer, [assets], options)).toBe(answer);
  expect(buildQueryAnswer(answer, [assets], null, null, [], options)).toContain(answer);
  expect(buildQueryAnswer(answer, [assets], null, null, [], { ...options, preserveAuxiliary: true })).toContain(answer);
});
test.each([calc('71370'), calc('71370*1+0'), { value: '71370', mode: 'money' },
  { ...calc('52000+320'), value: '71370' }, { ...calc('52000+320'), status: 'error' }])('strict rejects unproven math receipt %#', receipt => {
  expect(() => assertQueryModelProse('金额71370元。', [assets], { calculations: [receipt] })).toThrow();
});
test('published negative monthly changes permit only their own downward magnitude expressions', () => {
  const make = (month, expense, difference, changePct) => ({ datasetId: 'finance-monthly', domain: 'finance', columns: [
    { key: 'expense', type: 'money' }], rows: [{ expense }], summary: { expense, ...(difference ? { difference, changePct } : {}),
    currency: 'CNY', unpricedCount: 0 }, queryMeta: { summaryComplete: true, filters: { direction: 'both', text: '' },
    effectiveScope: { startDate: month + '-01', endDate: month + (month.endsWith('05') ? '-31' : '-30') } } });
  const datasets = [make('2026-05', '6644.73'), make('2026-06', '5784.61', '-860.12', '-12.9')];
  const answer = '6月支出比5月少860.12元，下降12.9%。';
  expect(() => assertQueryModelProse(answer, datasets)).not.toThrow();
  expect(scrubModelProse(answer, datasets)).toBe(answer);
  for (const bad of ['6月支出比5月多860.12元，上升12.9%。', '6月支出比5月少860.12元，实际收益860.12元。',
    '6月收入比5月少860.12元。', '7月支出比5月少860.12元。', '收益860.12元。'])
    expect(() => assertQueryModelProse(bad, datasets)).toThrow();
});
test('calculator constants and neutral wrappers cannot introduce unsourced business operands', () => {
  expect(verifyResponseEvidence('金额3.14元。', { datasets: [assets], calculations: [calc('52000*0+pi')] }).valid).toBe(false);
  expect(verifyResponseEvidence('金额2.72元。', { datasets: [assets], calculations: [calc('52000*0+e')] }).valid).toBe(false);
  expect(verifyResponseEvidence('金额3000元。', { datasets: [assets], calculations: [calc('3000*1+0')] }).valid).toBe(false);
});
test('bare fields, copied branded arrays and all user-turn numbers cannot prove proposals', () => {
  const answer = '你提出的餐饮预算3000元。';
  for (const options of [{ extraAmounts: ['3000'] }, { validatedInputs: [{ kind: 'budget.create', field: 'budgetAmount', value: '3000', scopeIndex: 0 }] },
    { validatedInputs: [...proposal('budgetAmount', '3000', '餐饮')] }, { proposalEvidence: JSON.parse(JSON.stringify(proposal('budgetAmount', '3000', '餐饮'))) },
    { sourceMessage: '去年餐饮花3000元。', userTurns: ['3000'], calculationInputs: ['3000'] }]) {
    expect(() => assertQueryModelProse(answer, [assets], options)).toThrow();
  }
});
test.each(['你提出的餐饮预算3000元。', '待核对餐饮预算三千元。', '待确认餐饮预算3千元。'])('validated scoped budget survives %s', answer => {
  const options = { validatedInputs: proposal('budgetAmount', '3000', '餐饮', 2) };
  expect(assertQueryModelProse(answer, [assets], options)).toBe(answer);
  expect(scrubModelProse(answer, [assets], options)).toBe(answer);
  expect(buildQueryAnswer(answer, [assets], null, null, [], options)).toContain(answer);
});
test.each(['已保存餐饮预算3000元。', '你提出的餐饮预算3000元，当前余额3000元。',
  '你提出的交通预算3000元。', '你提出的餐饮预算3000元，餐饮支出3000元。',
  '餐饮预算3000元，待核对。', '待核对餐饮预算3000笔。'])('proposal never proves wrong label/actual/count %s', answer => {
  expect(() => assertQueryModelProse(answer, [assets], { validatedInputs: proposal('budgetAmount', '3000', '餐饮') })).toThrow();
});
test('buy price and fund draft are input predicates, never saved row facts', () => {
  const purchase = { validatedInputs: proposal('buyPrice', '1500', '电脑') };
  expect(() => assertQueryModelProse('电脑购买价1500元，请核对。', [assets], purchase)).not.toThrow();
  expect(() => assertQueryModelProse('电脑当前购买价1500元。', [assets], purchase)).toThrow();
  const options = { proposalEvidence: proposal('entries.amount', '-18.1234', '基金甲', 3, '2026-11-14') };
  const answer = '基金甲2026-11-14收益草稿负十八点一二三四元。';
  expect(assertQueryModelProse(answer, [funds], options)).toBe(answer);
  expect(scrubModelProse(answer, [funds], options)).toBe(answer);
  expect(() => assertQueryModelProse(answer.replace('11-14', '11-13'), [funds], options)).toThrow();
  expect(() => assertQueryModelProse(answer.replace('草稿', '已保存'), [funds], options)).toThrow();
});
test('fund-only and multi-task server-fact branches keep validated proposal key points', () => {
  const options = { validatedInputs: proposal('entries.amount', '-18.1234', '基金甲', 3, '2026-11-14') };
  const answer = '基金甲2026-11-14收益草稿-18.1234元。';
  expect(buildQueryAnswer(answer, [funds], null, null, [], options)).toContain(answer);
  const binding = { text: '查询基金', taskContext: { subject: 'fund', scope: { startDate: '2026-11-01', endDate: '2026-11-14' } },
    queryContext: null, queryIds: [], datasetIds: ['fund-history'] };
  expect(buildQueryAnswer(answer, [funds], null, null, [binding], options)).toContain(answer);
});
test('input match does not exempt neighbouring count/window/currency/rank facts', () => {
  const options = { datasets: [finance], validatedInputs: proposal('budgetAmount', '3000', '餐饮') };
  for (const answer of ['你提出的餐饮预算3000元，返回4笔支出。', '你提出的餐饮预算3000元，所有交易币种均为CNY。',
    '你提出的餐饮预算3000元，所有流水均已展示。']) {
    const result = verifyResponseEvidence(answer, options);
    expect(result.valid).toBe(false);
    expect(result.unsupportedNumbers).not.toContain('3000');
    expect(result.issues.some(issue => issue.rule !== 'query.number')).toBe(true);
  }
  const ranking = { ...finance, datasetId: 'finance-daily', columns: [{ key: 'date', type: 'date' }, { key: 'expense', type: 'money' }],
    rows: [{ date: '2026-11-12', expense: '10' }] };
  expect(rules('你提出的餐饮预算3000元，2026-11-12支出最高。', { ...options, datasets: [ranking] })).toContain('query.rank');
  // Even an equal published money value cannot prove a Chinese count.
  expect(rules('返回十笔支出。', options)).toContain('query.count');
});
test('all modes reject Chinese mismatched fund identity/field without deleting the good sentence', () => {
  const answer = '基金乙2026-11-12收益负二百点零零零一元。建议核对基金记录。';
  expect(rules(answer, { datasets: [funds] })).toContain('query.amount');
  expect(() => assertQueryModelProse(answer, [funds])).toThrow();
  expect(sanitizeResponseEvidence(answer, { datasets: [funds] }).answer).toBe('建议核对基金记录。');
});
test('math derived from proposals/scenarios stays non-ledger and cannot chain into actual amounts', () => {
  const options = { datasets: [assets], validatedInputs: proposal('budgetAmount', '3000', '餐饮'), calculations: [calc('3000*100')] };
  expect(verifyResponseEvidence('待核对餐饮预算300000元。', options).valid).toBe(true);
  expect(verifyResponseEvidence('当前余额300000元。', options).valid).toBe(false);
  const scenario = { datasets: [assets], sourceMessage: '如果每月存3000元。', calculations: [calc('3000*100')] };
  expect(verifyResponseEvidence('如果如此，可以积累300000元。', scenario).valid).toBe(true);
  expect(verifyResponseEvidence('假设按这个条件，未来余额300000元。', scenario).valid).toBe(true);
  expect(verifyResponseEvidence('实际已保存余额300000元。', scenario).valid).toBe(false);
  expect(verifyResponseEvidence('如果收益300000元。', { ...scenario, calculations: [calc('300000*1+0')] }).valid).toBe(false);
});
test('non-business code and schematic syntax remain byte-for-byte in strict and relaxed sanitation', () => {
  const answer = '建议核对账户。\n\n```js\nconsole.log(71370);\n```';
  expect(assertQueryModelProse(answer, [assets])).toBe(answer);
  expect(scrubModelProse(answer, [assets])).toBe(answer);
  expect(sanitizeResponseEvidence(answer, { datasets: [assets] }).answer).toBe(answer);
  const financialCode = '```json\n{"balance":71370}\n```';
  expect(() => assertQueryModelProse(financialCode, [assets])).toThrow();
});
test('a server-created snapshot freezes evidence across assert/sanitize and rejects JSON snapshot forgery', () => {
  const datasets = structuredClone([assets]);
  const options = { datasets, validatedInputs: proposal('budgetAmount', '3000', '餐饮') };
  options.evidence = createResponseEvidence(options);
  datasets[0].rows[0].balance = '71370';
  expect(verifyResponseEvidence('余额52000元。', options).valid).toBe(true);
  expect(verifyResponseEvidence('余额71370元。', options).valid).toBe(false);
  expect(() => assertResponseEvidence('待核对餐饮预算3000元。', options)).not.toThrow();
  expect(sanitizeResponseEvidence('待核对餐饮预算3000元。', options).answer).toBe('待核对餐饮预算3000元。');
  expect(verifyResponseEvidence('余额71370元。', { datasets: [assets], evidence: {} }).valid).toBe(false);
});
test('diagnostics expose only rule/index/bounded normalized numbers/scope indices, never raw text', () => {
  const secret = 'PRIVATE_DATABASE_PASSWORD';
  try {
    assertResponseEvidence(`待核对餐饮预算3000元，${secret}当前余额71370元。`,
      { datasets: [assets], validatedInputs: proposal('budgetAmount', '3000', '餐饮', 7) });
    throw new Error('Expected rejection');
  } catch (error) {
    expect(error.code).toBe('AI_QUERY_CLAIM_MISMATCH');
    expect(JSON.stringify(error.validationDiagnostic)).not.toContain(secret);
    const diagnostic = error.validationDiagnostic.issues[0];
    expect(diagnostic).toMatchObject({ rule: 'query.number', sentenceIndex: 0, numbers: ['71370'], scopeIndexes: [7] });
    expect(Object.keys(diagnostic).sort()).toEqual(['numbers', 'rule', 'scopeIndexes', 'sentenceIndex']);
  }
});
