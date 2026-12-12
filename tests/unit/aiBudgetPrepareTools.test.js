'use strict';

jest.mock('../../src/common/config/db', () => ({
  execute: jest.fn(() => { throw new Error('DB forbidden in pure budget preparation'); }),
  getConnection: jest.fn(() => { throw new Error('DB forbidden in pure budget preparation'); }),
  initPool: jest.fn(() => { throw new Error('DB forbidden in pure budget preparation'); }),
}));
jest.mock('mysql2/promise', () => ({ createPool: jest.fn(() => { throw new Error('DB pool forbidden'); }) }));
jest.mock('../../src/modules/ai/service/core/deepseek', () => ({
  deepseekChat: jest.fn(() => { throw new Error('Paid provider forbidden'); }),
  deepseekChatStream: jest.fn(() => { throw new Error('Paid provider forbidden'); }),
}));
const { randomUUID } = require('crypto');
const { budgetPrepareDefinitions, validateBudgetPrepareTool, createBudgetSourceCatalog, prepareBudgetInput } =
  require('../../src/modules/ai/service/business/budgetPrepareTools');
const { bindSemanticProposal, resolveSemanticInterpretation } = require('../../src/modules/ai/service/business/semanticTaskPolicy');
const NOW = Date.parse('2026-11-14T04:00:00Z'), DATE = '2026-11-14';
const TITLE = '2026-11 测试出游-购物预算';
const SHOPPING = `「${TITLE}」：用途「买」，HKD1500，周期月，起始日2026-11-20，请生成这一笔购物预算草稿。`;
const TRANSPORT = '另有「2026-11 测试出游-交通住宿门票预算」：用途「行」，HKD2280，周期月，起始日2026-11-20，仍未登记。';
const MEAL = '「2026-11 测试出游-餐饮预算」：用途「吃」，1120元人民币，周期月，起始日2026-11-20，已正式登记。';
const FALLBACK = '现在重新来，把刚才那一笔购物预算算进去，登记 1500 元港币。如果没有港币选择，那就以人民币入账，备注显示港币即可。生成预算草稿给我。';
const FIELDS = { title: TITLE, budgetType: '买', budgetAmount: '1500', cycle: '月', planDate: '2026-11-20' };
const clone = value => JSON.parse(JSON.stringify(value));
function setup(message = FALLBACK, history = [SHOPPING, TRANSPORT, MEAL], previousState = null, identity = {}) {
  const userTurns = [...history, message], userTurnIds = userTurns.map(() => randomUUID()), userTurnDates = userTurns.map(() => DATE);
  const context = { userTurns, userTurnIds, userTurnDates, currentTurn: userTurns.length - 1,
    userId: 'budget-test-owner', conversationId: randomUUID(), requestId: userTurnIds.at(-1),
    sentAt: NOW, previousState, businessPolicy: { enabled: true, domains: ['budget'], actions: ['budget.create'] }, ...identity };
  context.catalog = createBudgetSourceCatalog(context);
  const args = { ...FIELDS, sourceRef: itemRef(context, '买') || rawRef(context), originalCurrency: 'HKD', bookingChoice: 'CNY_if_unsupported' };
  return { args, context };
}
function itemRef(context, type, turn = null) {
  return context.catalog.sources.find(source => source.canonicalFields.budgetType === type
    && (turn === null || context.catalog.map.get(source.sourceRef).sourceTurn === turn))?.sourceRef;
}
function rawRef(context) {
  return [...context.catalog.map].find(([, source]) => !source.canonicalFields && source.sourceTurn === context.currentTurn)?.[0];
}
function prepare(message, options = {}) {
  const { args, context } = setup(message, options.history);
  return prepareBudgetInput({ ...args, ...options.args }, context);
}
function advance(first, message, previousState = first.result.resolution.state) {
  const context = { ...first.context, previousState, sentAt: NOW + 1000,
    userTurns: [...first.context.userTurns, message], userTurnIds: [...first.context.userTurnIds, randomUUID()],
    userTurnDates: [...first.context.userTurnDates, DATE], currentTurn: first.context.currentTurn + 1 };
  context.requestId = context.userTurnIds.at(-1); context.catalog = createBudgetSourceCatalog(context);
  const args = { ...first.args, sourceRef: itemRef(context, first.args.budgetType) || rawRef(context) };
  return { args, context };
}
function capture(work) {
  try { work(); } catch (error) { return error; }
  throw new Error('Expected source validation to fail');
}

describe('prepare_budget flat native contract', () => {
  test('live model title spacing maps to the unique real title without creating an alias record', () => {
    const result = prepare(FALLBACK, { args: { title: '2026-11 测试出游 - 购物预算', route: '测试出游', notes: '港币 HKD' } });
    expect(result.decision.fields.title).toBe(TITLE);
    expect(result.decision.fields.route).toBeUndefined();
    expect(result.decision.bookingPolicy.decisionStatus).toBe('selected');
  });
  test('exports the budget contract and routing predicates; schema denies internal identities and field maps', () => {
    expect(Object.keys(require('../../src/modules/ai/service/business/budgetPrepareTools')).sort()).toEqual([
      'budgetPrepareDefinitions', 'createBudgetSourceCatalog', 'hasBudgetAuxiliaryRequest', 'isBudgetOnlyRequest',
      'prepareBudgetInput', 'validateBudgetPrepareTool',
    ]);
    expect(budgetPrepareDefinitions).toHaveLength(1);
    const definition = budgetPrepareDefinitions[0];
    expect(definition.function.name).toBe('prepare_budget');
    expect(definition.function.parameters.additionalProperties).toBe(false);
    expect(Object.keys(definition.function.parameters.properties)).toEqual([
      'title', 'route', 'budgetType', 'budgetAmount', 'cycle', 'planDate', 'notes', 'sourceRef', 'originalCurrency', 'bookingChoice',
    ]);
  });
  test('optional nulls disappear without weakening required strict values', () => {
    const { args } = setup();
    expect(validateBudgetPrepareTool('prepare_budget', { ...args, route: null, notes: null })).toEqual(args);
    expect(validateBudgetPrepareTool('prepare_budget', { ...args, route: '', notes: '' })).toMatchObject({ route: '', notes: '' });
  });
  test.each([null, undefined, [], '1500', 0])('rejects nonobject parameters %p', args => {
    expect(() => validateBudgetPrepareTool('prepare_budget', args)).toThrow();
  });
  test.each([
    { budgetAmount: 1500 }, { budgetAmount: '0' }, { budgetAmount: '0.00' }, { budgetAmount: '-1500' },
    { budgetAmount: '1500.001' }, { budgetAmount: '1,500' }, { budgetAmount: '1500元' }, { budgetAmount: '01500' },
    { budgetAmount: '10000000000' }, { title: ' 购物预算 ' }, { title: '' }, { title: null }, { cycle: null },
    { sourceRef: null }, { route: ['旅行', '购物'] }, { budgetType: '购物' }, { cycle: '每月' },
    { planDate: '2026-02-30' }, { planDate: '2026-11-2' }, { originalCurrency: 'hkd' },
    { bookingChoice: 'approved' }, { taskRef: randomUUID() }, { fieldEvidence: {} }, { quote: FALLBACK },
    { userId: 'model-other-owner' }, { sourceTurn: 0 }, { extra: null },
  ])('strict schema rejects invalid flat value %p', patch => {
    const { args } = setup();
    expect(() => validateBudgetPrepareTool('prepare_budget', { ...args, ...patch })).toThrow();
  });
  test('non-budget tool names are denied', () => {
    expect(capture(() => validateBudgetPrepareTool('execute_budget', {})).code).toBe('AI_TOOL_DENIED');
  });
});

describe('opaque catalog is request-bound user data, not access authority', () => {
  test('public DTO is at most16 complete user texts with no internal UUID, quotes or indices; map is server-only', () => {
    const { context } = setup();
    const snapshot = clone({ userTurns: context.userTurns, userTurnIds: context.userTurnIds, userTurnDates: context.userTurnDates });
    expect(context.catalog.map).toBeInstanceOf(Map);
    expect(context.catalog.sources).toHaveLength(3);
    expect(context.catalog.sources.some(source => source.text === FALLBACK)).toBe(false);
    for (const source of context.catalog.sources) {
      expect(Object.keys(source)).toEqual(['sourceRef', 'text', 'sourceDate', 'canonicalFields']);
      expect(source.sourceRef).toMatch(/^bsrc_[a-f0-9]{16}$/);
      const bound = context.catalog.map.get(source.sourceRef);
      expect(snapshot.userTurns[bound.sourceTurn]).toContain(source.text);
      expect(source.text.length).toBeLessThanOrEqual(1500);
      expect(bound.turnId).toBe(snapshot.userTurnIds[bound.sourceTurn]);
      expect(bound.quote).toBe(source.text); expect(bound.sourceDate).toBe(DATE);
      expect(bound.canonicalFields).toEqual(source.canonicalFields);
      expect(JSON.stringify(source)).not.toMatch(/sourceTurn|turnId|quote|userId/);
    }
    expect(context.userTurns).toEqual(snapshot.userTurns);
    expect(createBudgetSourceCatalog(context).sources.map(row => row.sourceRef)).not.toEqual(context.catalog.sources.map(row => row.sourceRef));
  });
  test('extraSources only corroborate already pinned genuine user slots', () => {
    const { context } = setup();
    const original = { text: SHOPPING, turnId: context.userTurnIds[0], sourceDate: DATE, role: 'user' };
    expect(createBudgetSourceCatalog({ ...context, extraSources: [original] }).sources).toHaveLength(3);
    for (const extra of [{ ...original, role: 'assistant' }, { ...original, text: 'model summary' },
      { ...original, turnId: randomUUID() }, { ...original, sourceDate: '2026-11-13' }, { text: SHOPPING }]) {
      expect(() => createBudgetSourceCatalog({ ...context, extraSources: [extra] })).toThrow();
    }
  });
  test.each(['bsrc_0000000000000000', 'h_00000000000000000000000000000000', '../bsrc_fake', 'bsrc_AAAAAAAAAAAAAAAA'])('forged reference %s fails', sourceRef => {
    const { args, context } = setup();
    expect(() => prepareBudgetInput({ ...args, sourceRef }, context)).toThrow();
  });
  test('cannot use reference from another catalog/request or JSON-cloned catalog', () => {
    const first = setup(), next = setup();
    expect(() => prepareBudgetInput(first.args, next.context)).toThrow();
    expect(() => prepareBudgetInput(first.args, { ...first.context, catalog: clone(first.context.catalog) })).toThrow();
    expect(() => prepareBudgetInput(first.args, { ...first.context, catalog: { ...first.context.catalog } })).toThrow();
  });
  test('rejects any private Map rebinding rather than trusting a caller/model forged row', () => {
    const { args, context } = setup();
    context.catalog.map.set(args.sourceRef, { ...context.catalog.map.get(args.sourceRef), text: '购物预算2280元人民币' });
    expect(() => prepareBudgetInput(args, context)).toThrow();
  });
  test.each(['text', 'id', 'date', 'currentTurn', 'requestId'])('rejects stale source slot %s', change => {
    const { args, context } = setup();
    if (change === 'text') context.userTurns[0] = SHOPPING.replace('1500', '2280');
    if (change === 'id') context.userTurnIds[0] = randomUUID();
    if (change === 'date') context.userTurnDates[0] = '2026-11-13';
    if (change === 'currentTurn') context.currentTurn = 0;
    if (change === 'requestId') context.requestId = randomUUID();
    expect(() => prepareBudgetInput(args, context)).toThrow();
  });
  test('source limits fail closed without truncating amounts, currency or negative text', () => {
    const data = count => ({ userTurns: Array(count).fill('真实用户预算原话'), userTurnIds: Array.from({ length: count }, () => randomUUID()),
      userTurnDates: Array(count).fill(DATE) });
    expect(createBudgetSourceCatalog(data(16)).sources).toHaveLength(0);
    expect(capture(() => createBudgetSourceCatalog(data(17))).code).toBe('AI_SEMANTIC_SOURCE_LIMIT');
    expect(() => createBudgetSourceCatalog({ ...data(1), userTurns: ['x'.repeat(1501)] })).toThrow();
    expect(createBudgetSourceCatalog({ ...data(1), userTurns: ['x'.repeat(1500)] }).sources).toEqual([]);
  });
  test.each([null, {}, { userTurns: [SHOPPING], userTurnIds: [], userTurnDates: [DATE] },
    { userTurns: [SHOPPING], userTurnIds: [null], userTurnDates: [DATE] },
    { userTurns: [SHOPPING], userTurnIds: [randomUUID()], userTurnDates: ['2026-02-30'] },
    { userTurns: [{ role: 'assistant', text: SHOPPING }], userTurnIds: [randomUUID()], userTurnDates: [DATE] },
  ])('rejects unsafe source data %p', data => expect(() => createBudgetSourceCatalog(data)).toThrow());
  test.each([
    { enabled: false, domains: ['budget'], actions: ['budget.create'] },
    { enabled: true, domains: ['finance'], actions: ['budget.create'] },
    { enabled: true, domains: ['budget'], actions: ['todo.create'] },
  ])('catalog never grants action/domain access %p', businessPolicy => {
    const { args, context } = setup();
    expect(capture(() => prepareBudgetInput(args, { ...context, businessPolicy })).code).toBe('AI_TOOL_DENIED');
  });
});

describe('server-built field and currency evidence', () => {
  test('captured real fallback input yields only shopping1500, complete server evidence and no DB/provider side effects', () => {
    const { args, context } = setup(); const before = clone(context.userTurns);
    const result = prepareBudgetInput({ ...args, route: null, notes: null }, context);
    expect(result.decision).toMatchObject({ action: 'prepare', kind: 'budget.create', fields: FIELDS,
      bookingPolicy: { originalCurrency: 'HKD', bookingBasis: 'CNY', numericAmount: '1500', noConversion: true, decisionStatus: 'selected' } });
    expect(result.resolution.state.tasks).toHaveLength(1);
    expect(result.decision.task.requestSource).toMatchObject({ turnId: context.requestId, text: FALLBACK, quote: FALLBACK });
    expect(result.decision.task.fieldSources.budgetAmount).toMatchObject({ turnId: context.requestId });
    expect(result.decision.evidence.quote).toContain('登记 1500 元港币');
    expect(result.decision.task.policySources[0].quote).toBe(FALLBACK);
    expect(result.decision.task.fieldSources.title).toMatchObject({ turnId: context.userTurnIds[0] });
    expect(result.decision.fields.notes).toContain('原币种 HKD');
    expect(result.decision.fields.notes).toContain('未进行汇率换算');
    expect(result.receipt).toMatchObject({ status: 'prepared_input', saved: false, resume: false, missingFields: [],
      bookingChoice: 'CNY', requestedBookingChoice: 'CNY_if_unsupported' });
    expect(JSON.stringify(result.receipt)).not.toMatch(/taskId|itemId|proposalId|quote|fieldEvidence|sourceTurn/);
    expect(context.userTurns).toEqual(before);
    expect(require('../../src/common/config/db').execute).not.toHaveBeenCalled();
    expect(require('../../src/common/config/db').getConnection).not.toHaveBeenCalled();
    expect(require('../../src/modules/ai/service/core/deepseek').deepseekChat).not.toHaveBeenCalled();
  });
  test('can select exact original shopping source while current amount remains authoritative', () => {
    const { args, context } = setup();
    const result = prepareBudgetInput({ ...args, sourceRef: itemRef(context, '买', 0) }, context);
    expect(result.decision.fields.budgetAmount).toBe('1500');
    expect(result.decision.task.fieldSources.budgetAmount.turnId).toBe(context.requestId);
  });
  test.each(['2280', '1120', '999', '2026', '11'])('wrong other-item/date amount %s cannot match whole history/current text', budgetAmount => {
    const { args, context } = setup();
    expect(() => prepareBudgetInput({ ...args, budgetAmount }, context)).toThrow();
  });
  test('when current corrects shopping to1600, old1500 cannot override it', () => {
    const message = FALLBACK.replace('1500', '1600');
    expect(() => prepare(message)).toThrow();
    expect(prepare(message, { args: { budgetAmount: '1600' } }).decision.fields.budgetAmount).toBe('1600');
  });
  test('current changes todate/cycle cannot be replaced by old source values', () => {
    const message = '请登记购物预算1500元港币，周期年，起始日2026-11-21。如果没有港币选择那就以人民币入账。生成预算草稿。';
    expect(() => prepare(message)).toThrow();
    expect(prepare(message, { args: { cycle: '年', planDate: '2026-11-21' } }).decision.fields)
      .toMatchObject({ cycle: '年', planDate: '2026-11-21' });
  });
  test('same-type explicit other title is not authority to consume an old shopping item', () => {
    const message = '请登记「另一笔购物预算」1500元港币，如果没有港币选择那就以人民币入账。生成预算草稿。';
    const { args, context } = setup(message);
    expect(() => prepareBudgetInput({ ...args, sourceRef: itemRef(context, '买', 0) }, context)).toThrow();
    expect(() => prepareBudgetInput(args, context)).toThrow();
  });
  test('date-free arbitrary source cannot reuse year/month in title as amount', () => {
    const noAmount = SHOPPING.replace('HKD1500，', '');
    const { args, context } = setup('请生成刚才那笔购物预算草稿。', [noAmount]);
    expect(() => prepareBudgetInput({ ...args, budgetAmount: '2026', bookingChoice: 'native' }, context)).toThrow();
  });
  test('two amounts in same task clause cannot be resolved by choosing a literal alone', () => {
    const message = '请登记购物预算1500元港币，不是2280元港币。如果没有港币选择那就以人民币入账。生成草稿。';
    expect(() => prepare(message, { args: { budgetAmount: '2280' } })).toThrow();
  });
  test('another source selected by same numeric amount never supplies unrelated title/date/cycle', () => {
    const { args, context } = setup();
    expect(() => prepareBudgetInput({ ...args, sourceRef: itemRef(context, '行') }, context)).toThrow();
    const unrelated = '昨天买鞋1500元人民币，预计日期2026-11-20，周期月。';
    expect(() => prepare('现在登记购物预算1500元港币，如果没有港币则以人民币入账。', { history: [unrelated] })).toThrow();
  });
  test('current source must identify the selected task, not an arbitrary same-money history row', () => {
    const { args, context } = setup('登记交通预算1500元港币，如果没有港币则以人民币入账。');
    expect(() => prepareBudgetInput(args, context)).toThrow();
  });
  test('ambiguous same-title historical sources require an explicit selected origin', () => {
    const conflict = setup(FALLBACK, [SHOPPING, SHOPPING.replace('2026-11-20', '2026-11-21')]);
    expect(() => prepareBudgetInput({ ...conflict.args, sourceRef: rawRef(conflict.context) }, conflict.context)).toThrow();
    const { args, context } = setup(FALLBACK, [SHOPPING, SHOPPING.replace('2026-11-20', '2026-11-21')]);
    expect(prepareBudgetInput({ ...args, sourceRef: itemRef(context, '买', 0) }, context).decision.fields.planDate).toBe('2026-11-20');
  });
  test('contextual shopping draft without saying budget uses selected real origin and preserves native review', () => {
    const message = '购物这一条先给我草稿，保留原港币口径，不要改成人民币。';
    const { args, context } = setup(message);
    const result = prepareBudgetInput({ ...args, sourceRef: itemRef(context, '买', 0), bookingChoice: 'native' }, context);
    expect(result.decision.action).toBe('needs_specific_review');
    expect(result.decision.fields).toEqual(FIELDS);
    expect(result.decision.bookingPolicy.decisionStatus).toBe('awaiting_selection');
    expect(result.decision.task.requestSource.quote).toBe(message);
    expect(result.receipt.resume).toBe(false);
  });
  test('foreign native input without fallback stays needs_specific_review, does not fabricate CNY approval', () => {
    const result = prepare('请登记购物预算1500元港币，生成预算草稿。', { args: { bookingChoice: 'native' } });
    expect(result.decision.action).toBe('needs_specific_review');
    expect(result.decision.bookingPolicy.decisionStatus).toBe('awaiting_selection');
    expect(result.decision.fields.notes).toBeUndefined(); expect(result.receipt.saved).toBe(false);
  });
  test.each(['CNY', 'CNY_if_unsupported'])('model-selected %s without actual current decision is not approval', bookingChoice => {
    const result = prepare('请登记购物预算1500元港币，生成预算草稿。', { args: { bookingChoice } });
    expect(result.decision.action).toBe('needs_specific_review');
  });
  test('direct real CNY choice uses full current quote and source originalHKD', () => {
    const message = '请登记购物预算1500元港币，按人民币口径纳入预算，生成草稿。';
    const result = prepare(message, { args: { bookingChoice: 'CNY' } });
    expect(result.decision.bookingPolicy.decisionStatus).toBe('selected');
    expect(result.decision.task.policySources[0].quote).toBe(message);
  });
  test.each([
    '请登记购物预算1500元港币，备注为“按人民币入账”。生成预算草稿。',
    '请登记购物预算1500元港币，备注写人民币。生成预算草稿。',
    '请登记购物预算1500元港币，不要按人民币入账。生成预算草稿。',
    '请登记购物预算1500元港币，不能以人民币入账。生成预算草稿。',
    '请登记购物预算1500元港币，是否可以按人民币入账？',
    '请登记购物预算1500元港币，例如以人民币入账。生成预算草稿。',
  ])('quote/notes/negative/question/example does not authorize CNY %s', message => {
    expect(prepare(message, { args: { bookingChoice: 'CNY' } }).decision.action).toBe('needs_specific_review');
  });
  test.each([
    '请登记购物预算1500元港币，备注为“如果没有外币就以人民币入账”。生成预算草稿。',
    '请登记购物预算1500元港币，如果没有港币选项，不能以人民币入账。生成预算草稿。',
  ])('non-authoritative fallback cannot approve %s', message => {
    expect(prepare(message).decision.action).toBe('needs_specific_review');
  });
  test.each([
    '不要生成购物预算草稿，也不要登记1500元港币。',
    '假设请登记购物预算1500元港币，并以人民币入账。',
    '请记住：购物预算1500元港币，如果没有港币就以人民币入账。',
    '今天咖啡支出1500元港币，请记账。如果没有港币以人民币入账。',
  ])('denied/memory/hypothetical/wrong-domain source never creates a budget %s', message => {
    expect(() => prepare(message)).toThrow();
  });
  test('amount repeated by another task in current full text stays scoped to actual selected item line', () => {
    const message = '请登记购物预算1500元港币。交通预算2280元港币仍不登记。如果没有港币选择那就以人民币入账。生成购物预算草稿。';
    expect(prepare(message).decision.fields.budgetAmount).toBe('1500');
    expect(() => prepare(message, { args: { budgetAmount: '2280' } })).toThrow();
  });
  test('originalHKD full task line is not clipped to a currency-free numeric quote', () => {
    const message = SHOPPING.replace('HKD1500', '1500，HKD');
    const { args, context } = setup(message, []);
    const result = prepareBudgetInput({ ...args, bookingChoice: 'native' }, context);
    expect(result.decision.evidence.quote).toContain('1500，HKD');
    expect(result.decision.task.originalCurrencySource.quote).toContain('1500，HKD');
    expect(() => prepareBudgetInput({ ...args, originalCurrency: 'CNY', bookingChoice: 'native' }, context)).toThrow();
  });
  test('current CNY restatement carries exact same-task HKD origin but never stale historical amount', () => {
    const message = '请登记购物预算1600元人民币，原来那笔港币数值现在按人民币口径纳入预算，生成草稿。';
    const { args, context } = setup(message);
    const result = prepareBudgetInput({ ...args, budgetAmount: '1600', bookingChoice: 'CNY' }, context);
    expect(result.resolution.state.tasks).toHaveLength(1);
    expect(result.decision.fields.budgetAmount).toBe('1600');
    expect(result.decision.task.fieldSources.budgetAmount.turnId).toBe(context.requestId);
    expect(result.decision.task.originalCurrencySource.turnId).toBe(context.userTurnIds[0]);
    expect(result.decision.bookingPolicy.numericAmount).toBe('1600');
  });
  test('modelCNY cannot conceal same-task HKD even when current amount contains both names', () => {
    const message = '请登记购物预算1500元人民币，原币港币按人民币口径纳入预算，生成草稿。';
    expect(() => prepare(message, { args: { originalCurrency: 'CNY', bookingChoice: 'CNY' } })).toThrow();
  });
  test('CNY restatement may omitHKD only if original same-title user line supplies it', () => {
    const result = prepare('请登记购物预算1500元人民币，按人民币口径纳入预算，生成草稿。', { args: { bookingChoice: 'CNY' } });
    expect(result.decision.bookingPolicy.originalCurrency).toBe('HKD');
    expect(result.decision.task.originalCurrencySource.text).toBe(SHOPPING);
  });
  test('cannot relabel HKD original asCNY or inferUSD from other task', () => {
    expect(() => prepare(FALLBACK, { args: { originalCurrency: 'CNY' } })).toThrow();
    expect(() => prepare(FALLBACK, { args: { originalCurrency: 'USD' } })).toThrow();
  });
  test('native CNY uses established field normalization and does not invent currency policy', () => {
    const message = SHOPPING.replace('HKD1500', '1500元人民币');
    const result = prepare(message, { history: [], args: { originalCurrency: 'CNY', bookingChoice: 'native' } });
    expect(result.decision.action).toBe('prepare'); expect(result.decision.bookingPolicy).toBeUndefined();
    expect(result.decision.fields).toEqual(FIELDS);
  });
  test('route must be a real user scalar value; ungrounded optional path is omitted', () => {
    expect(prepare(FALLBACK, { args: { route: '旅行/香港/购物' } }).decision.fields.route).toBeUndefined();
    const message = SHOPPING.replace('周期月', 'route:「旅行/购物」，周期月').replace('HKD1500', '1500元人民币');
    const result = prepare(message, { history: [], args: { route: '旅行/购物', originalCurrency: 'CNY', bookingChoice: 'native' } });
    expect(result.decision.fields.route).toBe('旅行/购物');
  });
  test('captured cb916fc5 flat args normalize only unique dated title suffix, omit invented route/note and obey real fallback', () => {
    const { args, context } = setup();
    const result = prepareBudgetInput({ ...args, title: '测试出游-购物预算', route: '测试出游', notes: '港币HKD', bookingChoice: 'CNY' }, context);
    expect(result.decision.fields.title).toBe(TITLE);
    expect(result.decision.fields.budgetAmount).toBe('1500');
    expect(result.decision.fields.route).toBeUndefined();
    expect(result.decision.fields.notes).toBe('原币种 HKD；按人民币预算数值登记，未进行汇率换算。');
    expect(result.decision.bookingPolicy.decisionStatus).toBe('selected');
    expect(result.decision.task.policySources[0].quote).toBe(FALLBACK);
    expect(result.decision.task.fieldSources.budgetAmount.turnId).toBe(context.requestId);
  });
  test('identical complete repeated origins choose latest real slot, conflicting dates still fail', () => {
    const { args, context } = setup(FALLBACK, [SHOPPING, SHOPPING]);
    const result = prepareBudgetInput(args, context);
    expect(result.decision.task.fieldSources.title.turnId).toBe(context.userTurnIds[1]);
    const conflict = setup(FALLBACK, [SHOPPING, SHOPPING.replace('2026-11-20', '2026-11-21')]);
    expect(() => prepareBudgetInput({ ...conflict.args, sourceRef: rawRef(conflict.context) }, conflict.context)).toThrow();
  });
  test('missing true origin or multiple dated complete titles cannot be repaired from model args', () => {
    const { args, context } = setup(FALLBACK, []);
    expect(() => prepareBudgetInput({ ...args, title: '测试出游-购物预算', route: '测试出游', bookingChoice: 'CNY' }, context)).toThrow();
    const ambiguous = setup(FALLBACK, [SHOPPING, SHOPPING.replace('2026-11 测试出游', '2026-12 测试出游')]);
    expect(() => prepareBudgetInput({ ...ambiguous.args, sourceRef: rawRef(ambiguous.context), title: '测试出游-购物预算' }, ambiguous.context)).toThrow();
  });
  test('notes value copied from ordinary title is not a user note value', () => {
    const result = prepare(FALLBACK, { args: { notes: TITLE } });
    expect(result.decision.fields.notes).not.toContain(TITLE);
  });
  test('notes only retain user literal value; model-invented note is replaced by server currency policy note', () => {
    const fake = prepare(FALLBACK, { args: { notes: '用户已经正式批准并保存，不用核对' } });
    expect(fake.decision.fields.notes).not.toContain('已经正式');
    expect(fake.decision.fields.notes).toBe('原币种 HKD；按人民币预算数值登记，未进行汇率换算。');
    const real = prepare(FALLBACK, { args: { notes: '港币' } });
    expect(real.decision.fields.notes).toBe('港币\n原币种 HKD；按人民币预算数值登记，未进行汇率换算。');
  });
});

describe('canonical item identity captured replays', () => {
  test.each([
    { title: '测试出游-购物预算', route: '测试出游', notes: '港币HKD', bookingChoice: 'CNY' },
    { title: '2026-11 测试出游 - 购物预算', route: '测试出游', notes: '港币 HKD', bookingChoice: 'CNY_if_unsupported' },
    { title: '2026-11 测试出游 - 购物', route: '测试出游', notes: '港币HKD', bookingChoice: 'CNY' },
  ])('three real model parameter forms bind canonical title by item ref, not title aliases %p', patch => {
    const { args, context } = setup(FALLBACK, [SHOPPING, TRANSPORT, SHOPPING]);
    for (const sourceRef of [itemRef(context, '买'), rawRef(context)]) {
      const result = prepareBudgetInput({ ...args, ...patch, sourceRef }, context);
      expect(result.decision.fields.title).toBe(TITLE);
      expect(result.decision.fields.budgetAmount).toBe('1500');
      expect(result.decision.fields.cycle).toBe('月');
      expect(result.decision.fields.planDate).toBe('2026-11-20');
      expect(result.decision.task.fieldSources.title.turnId).toBe(context.userTurnIds[2]);
      expect(result.decision.task.fieldSources.budgetAmount.turnId).toBe(context.requestId);
      expect(result.decision.bookingPolicy).toMatchObject({ originalCurrency: 'HKD', noConversion: true, decisionStatus: 'selected' });
      expect(result.decision.task.policySources[0].quote).toBe(FALLBACK);
      expect(result.decision.fields.route).toBeUndefined(); expect(result.receipt.saved).toBe(false);
    }
  });
  test('one user turn with three complete task lines gives three separately bound item refs', () => {
    const { context } = setup(FALLBACK, [[SHOPPING, TRANSPORT, MEAL].join(String.fromCharCode(10))]);
    expect(context.catalog.sources).toHaveLength(3);
    expect(new Set(context.catalog.sources.map(source => source.sourceRef)).size).toBe(3);
    const shopping = context.catalog.sources.find(source => source.canonicalFields.budgetType === '买');
    expect(shopping.canonicalFields).toEqual({ title: TITLE, budgetType: '买', amount: '1500', cycle: '月', date: '2026-11-20', originalCurrency: 'HKD' });
    expect(shopping.text).not.toContain('2280');
    expect(context.catalog.map.get(shopping.sourceRef)).toMatchObject({ sourceTurn: 0, turnId: context.userTurnIds[0], quote: shopping.text });
  });
  test('current raw request reference cannot pick between different same type period identities', () => {
    const { args, context } = setup(FALLBACK, [SHOPPING, SHOPPING.replace('2026-11 测试出游', '2026-12 测试出游')]);
    const error = capture(() => prepareBudgetInput({ ...args, sourceRef: rawRef(context), title: '2026-11 测试出游 - 购物' }, context));
    expect(error.validationDiagnostic.issues[0].rule).toBe('source.taskAmbiguous');
    expect(prepareBudgetInput({ ...args, sourceRef: itemRef(context, '买', 0) }, context).decision.fields.title).toBe(TITLE);
  });
  test('raw request ref cannot guess different historical amount after current correction', () => {
    const { args, context } = setup(FALLBACK.replace('1500', '1600'));
    expect(() => prepareBudgetInput({ ...args, sourceRef: rawRef(context), budgetAmount: '1600' }, context)).toThrow();
    expect(prepareBudgetInput({ ...args, budgetAmount: '1600' }, context).decision.fields.budgetAmount).toBe('1600');
  });
  test('complete candidate is still only data; current noapproval and currency forgery retain hard boundaries', () => {
    const { args, context } = setup('购物这一条先给我草稿，保留原港币口径，不要改成人民币。');
    const result = prepareBudgetInput({ ...args, title: '2026-11 测试出游 - 购物', bookingChoice: 'CNY' }, context);
    expect(result.decision.action).toBe('needs_specific_review');
    expect(result.decision.bookingPolicy.decisionStatus).toBe('awaiting_selection');
    expect(() => prepareBudgetInput({ ...args, originalCurrency: 'CNY' }, context)).toThrow();
    expect(() => prepareBudgetInput({ ...args, sourceRef: 'bsrc_0000000000000000' }, context)).toThrow();
  });
  test('zero complete origins publishes empty directory, model display fields cannot manufacture one', () => {
    const { args, context } = setup(FALLBACK, ['assistant summary is not a user budget source']);
    expect(context.catalog.sources).toEqual([]);
    expect(() => prepareBudgetInput({ ...args, title: '2026-11 测试出游 - 购物' }, context)).toThrow();
  });
});

describe('server-only unique task resume and original proposal decision', () => {
  test('binds same real source/identity to serverUUID and returns read_original rather than another card', () => {
    const first = setup(); first.result = prepareBudgetInput(first.args, first.context);
    const proposal = { id: randomUUID(), version: 2, kind: 'budget.create', conversationId: first.context.conversationId, status: 'pending', missingFields: [] };
    const previousState = bindSemanticProposal(first.result.resolution.state, 0, proposal);
    const next = advance(first, FALLBACK, previousState);
    const result = prepareBudgetInput(next.args, next.context);
    expect(result.decision.action).toBe('read_original');
    expect(result.decision.task.taskId).toBe(first.result.decision.task.taskId);
    expect(result.decision.task.itemId).toBe(first.result.decision.task.itemId);
    expect(result.decision.task.proposalId).toBe(proposal.id); expect(result.decision.task.proposalVersion).toBe(2);
    expect(result.resolution.state.tasks).toHaveLength(1);
    expect(result.receipt).toMatchObject({ status: 'read_original', resume: true, saved: false });
  });
  test('native retry of exact chosen task retains selected policy without model supplying past quote', () => {
    const first = setup(); first.result = prepareBudgetInput(first.args, first.context);
    const next = advance(first, '请继续生成刚才那笔购物预算1500元港币草稿。');
    const result = prepareBudgetInput({ ...next.args, bookingChoice: 'native' }, next.context);
    expect(result.decision.bookingPolicy.decisionStatus).toBe('selected');
    expect(result.decision.task.taskId).toBe(first.result.decision.task.taskId);
    expect(result.receipt.resume).toBe(true);
  });
  test.each(['cancelled', 'completed'])('cannot revive same original source with ended task %s', status => {
    const first = setup(); first.result = prepareBudgetInput(first.args, first.context);
    const previousState = clone(first.result.resolution.state); previousState.tasks[0].status = status;
    const next = advance(first, FALLBACK, previousState);
    expect(() => prepareBudgetInput(next.args, next.context)).toThrow();
  });
  test('rejects expired or wrong-owner/conversation task state, never replaces it with a new task', () => {
    const first = setup(); first.result = prepareBudgetInput(first.args, first.context);
    for (const patch of [{ userId: 'another-user' }, { conversationId: randomUUID() }]) {
      const next = advance(first, FALLBACK, { ...first.result.resolution.state, ...patch });
      expect(() => prepareBudgetInput(next.args, next.context)).toThrow();
    }
    const next = advance(first, FALLBACK); next.context.sentAt = NOW + 24 * 60 * 60 * 1000;
    expect(() => prepareBudgetInput(next.args, next.context)).toThrow();
  });
  test('valid other task must remain untouched; equal amount is not a task match', () => {
    const first = setup(); first.result = prepareBudgetInput(first.args, first.context);
    const message = '请登记交通预算2280元港币，如果没有港币选择那就以人民币入账，生成预算草稿。';
    const next = advance(first, message);
    const result = prepareBudgetInput({ ...next.args, sourceRef: itemRef(next.context, '行'), title: '2026-11 测试出游-交通住宿门票预算', budgetType: '行', budgetAmount: '2280' }, next.context);
    expect(result.resolution.state.tasks).toHaveLength(2);
    expect(result.resolution.state.tasks[0]).toEqual(first.result.resolution.state.tasks[0]);
    expect(result.receipt.resume).toBe(false);
  });
  test('duplicate active identity cannot be guessed by UUID or equal amount', () => {
    const first = setup(); first.result = prepareBudgetInput(first.args, first.context);
    const previousState = clone(first.result.resolution.state);
    previousState.tasks.push({ ...clone(previousState.tasks[0]), taskId: randomUUID(), itemId: randomUUID() });
    const next = advance(first, FALLBACK, previousState);
    expect(() => prepareBudgetInput(next.args, next.context)).toThrow();
  });
  test.each([undefined, '港币'])('duplicate valid prepare call preserves exact fields digest and selected policy with notes %p', notes => {
    const first = setup(); first.args = { ...first.args, ...(notes ? { notes } : {}) };
    first.result = prepareBudgetInput(first.args, first.context);
    const second = prepareBudgetInput(first.args, { ...first.context, previousState: first.result.resolution.state });
    expect(second.decision.fields).toEqual(first.result.decision.fields);
    expect(second.decision.task.fieldsDigest).toBe(first.result.decision.task.fieldsDigest);
    expect(second.decision.sourceDigest).toBe(first.result.decision.sourceDigest);
    expect(second.decision.bookingPolicy.id).toBe(first.result.decision.bookingPolicy.id);
    expect(second.resolution.state.tasks).toHaveLength(1);
  });
  test('explicit refusal revokes prior currency-selection inheritance even on unchanged amount', () => {
    const first = setup(); first.result = prepareBudgetInput(first.args, first.context);
    const next = advance(first, '请继续生成购物预算1500元港币草稿，不要按人民币入账。');
    const result = prepareBudgetInput({ ...next.args, bookingChoice: 'native' }, next.context);
    expect(result.decision.action).toBe('needs_specific_review');
    expect(result.decision.bookingPolicy.decisionStatus).toBe('awaiting_selection');
  });
  test('shortening title cannot create another task over the same original source identity', () => {
    const first = setup(); first.result = prepareBudgetInput(first.args, first.context);
    const next = advance(first, FALLBACK);
    const resumed = prepareBudgetInput({ ...next.args, title: '购物预算' }, next.context);
    expect(resumed.decision.task.taskId).toBe(first.result.decision.task.taskId);
    expect(resumed.resolution.state.tasks).toHaveLength(1);
    expect(resumed.decision.fields.title).toBe(TITLE);
  });
  test('changed amount without renewed CNY choice returns specific review, not stale approval', () => {
    const first = setup(); first.result = prepareBudgetInput(first.args, first.context);
    const next = advance(first, '请把刚才购物预算改成1600元港币，生成预算草稿。');
    const result = prepareBudgetInput({ ...next.args, budgetAmount: '1600', bookingChoice: 'native' }, next.context);
    expect(result.decision.action).toBe('needs_specific_review');
    expect(result.decision.bookingPolicy.numericAmount).toBe('1600');
    expect(result.decision.bookingPolicy.decisionStatus).toBe('awaiting_selection');
  });
});

describe('2026-11-15 incident replay: currency anchor and boundary feedback', () => {
  const RETRY = '好，帮我登记这一笔交通预算 2280。你说的没错，就按你的来。';
  const transportPatch = { title: '2026-11 测试出游-交通住宿门票预算', budgetType: '行', budgetAmount: '2280' };
  const transportArgsOver = (args, context) => ({ ...args, ...transportPatch, sourceRef: itemRef(context, '行'), originalCurrency: 'HKD', bookingChoice: 'CNY_if_unsupported' });

  test('amount-only current turn anchors HKD on the catalog title source and stays needs_specific_review', () => {
    const { args, context } = setup(RETRY, [SHOPPING, TRANSPORT, MEAL]);
    const result = prepareBudgetInput(transportArgsOver(args, context), context);
    expect(result.receipt.status).toBe('needs_specific_review');
    expect(result.receipt.bookingChoice).toBe('native');
    expect(result.decision.action).toBe('needs_specific_review');
    expect(result.decision.bookingPolicy.decisionStatus).toBe('awaiting_selection');
    expect(result.decision.task.originalCurrencySource.text).toBe(TRANSPORT);
    expect(result.decision.task.fieldSources.budgetAmount.text).toBe(RETRY);
  });

  test('policy anchor stays closed when no validated user source names the currency', () => {
    const amountOnly = '「2026-11 测试出游-交通住宿门票预算」：用途「行」，2280，周期月，起始日2026-11-20，登记这笔预算。';
    const userTurns = [amountOnly], userTurnIds = [randomUUID()];
    const context = { userTurns, userTurnIds, userTurnDates: [DATE], currentTurn: 0, userId: 'budget-test-owner',
      conversationId: randomUUID(), requestId: userTurnIds[0], sentAt: NOW, previousState: null,
      businessPolicy: { enabled: true, domains: ['budget'], actions: ['budget.create'] } };
    const fields = { title: '2026-11 测试出游-交通住宿门票预算', budgetType: '行', budgetAmount: '2280', cycle: '月', planDate: '2026-11-20' };
    const candidate = { kind: 'budget.create', action: 'prepare', fields, requestEvidence: { sourceTurn: 0, quote: amountOnly },
      fieldEvidence: Object.fromEntries(Object.keys(fields).map(field => [field, { sourceTurn: 0, quote: amountOnly }])),
      currency: { source: 'HKD', basis: 'native' } };
    const error = capture(() => resolveSemanticInterpretation({ version: 1, tasks: [candidate] }, context));
    expect(error.code).toBe('AI_INVALID_RESULT');
    expect(error.validationDiagnostic.issues).toEqual([{ path: 'interpretation.tasks[0].currency.source', rule: 'semantic.currencySource' }]);
  });

  test('boundary diagnostic failures feed back for budgeted model correction; infra errors never do', () => {
    const { markToolBoundaryFeedback, isToolParameterError, toolErrorFeedback } = require('../../src/modules/ai/service/orchestration/toolRecovery');
    const { args, context } = setup(RETRY, [SHOPPING, TRANSPORT, MEAL]);
    const error = capture(() => prepareBudgetInput({ ...transportArgsOver(args, context), budgetType: '吃' }, context));
    expect(error.code).toBe('AI_BUDGET_PREPARE_INVALID');
    expect(isToolParameterError(error)).toBe(false);
    expect(markToolBoundaryFeedback(error)).toBe(error);
    expect(isToolParameterError(error)).toBe(true);
    const feedback = toolErrorFeedback(error, { budgetType: '吃' }, true);
    expect(feedback).toMatchObject({ recoverable: true, retryAllowed: true, code: 'AI_BUDGET_PREPARE_INVALID',
      issues: [{ path: 'prepare_budget.budgetType', rule: 'source.taskType' }] });
    expect(feedback.message).toContain('用户原话或目录来源');
    expect(feedback).toMatchObject({ recovery: 'AI_REVISE', stage: 'tools', origin: 'model' });
    const infra = Object.assign(new Error('pool gone'), { code: 'AI_INVALID_RESULT' });
    expect(markToolBoundaryFeedback(infra)).toBe(infra);
    expect(isToolParameterError(infra)).toBe(false);
    const reserved = Object.assign(new Error('reserved'), { code: 'AI_BUDGET_PREPARE_INVALID',
      validationDiagnostic: { issues: [{ path: 'ownerId', rule: 'semantic.source' }] } });
    expect(markToolBoundaryFeedback(reserved)).toBe(reserved);
    expect(isToolParameterError(reserved)).toBe(false);
  });
});
