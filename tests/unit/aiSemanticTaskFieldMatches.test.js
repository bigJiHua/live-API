// 2026-11-15 fieldMatches 对齐修复（PLAN_AI_FIELDMATCH_DIRECTION_ALIGNMENT_20261115）：
// direction/currency/日期/payMethod 四分支 + identity 守卫 + sourceEvidence 路径精准化 +
// directionSourceHints + previousFailures 白名单 issues 链。修复前这些验收条件把
// transaction prepare 通道判成结构性不可通过（数字枚举/ISO 日期/CNY 码被当字面文本匹配）。
const { randomUUID } = require('crypto');
const { resolveSemanticInterpretation, directionSourceHints, DIRECTION_WORDS } = require('../../src/modules/ai/service/business/semanticTaskPolicy');
const { validateInterpretation } = require('../../src/modules/ai/service/orchestration/v3Schema');
const { AiError } = require('../../src/modules/ai/service/core/errors');
const { checkModelOutput, modelValidationExhaustedIssues } = require('../../src/modules/ai/service/orchestration/modelRecovery');
const { sanitizeValidationIssues } = require('../../src/modules/ai/service/core/providerDetail');
const { buildHistoryContext } = require('../../src/modules/ai/service/conversation/historyContext');

const TODAY = '2026-11-15';
const TURN = '你不用思考那么多，你现在帮我登记额外支出 2.68 元和平台奖金收入 364.82 元就行了。';
const context = (previousState = null, turn = TURN, turnDate = TODAY) => ({
  userId: 'u', conversationId: 'c', requestId: randomUUID(),
  userTurns: [turn], userTurnIds: [randomUUID()], userTurnDates: [turnDate],
  currentTurn: 0, sentAt: Date.now(), previousState,
  businessPolicy: { actions: ['transaction.create', 'budget.create'] },
});
const ev = (quote = TURN, sourceTurn = 0) => ({ sourceTurn, quote });
const evq = (turn, quote = turn) => ({ sourceTurn: 0, quote });
const ctxWith = actions => (turn, previousState = null) => ({ ...context(previousState, turn), businessPolicy: { actions } });
const task = (extra = {}) => ({ kind: 'transaction.create', action: 'prepare',
  fields: { direction: 0, amount: '2.68', currency: 'CNY', transDate: TODAY,
    categoryRef: 'r_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', accountRef: 'r_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', payMethod: '余额', remark: '' },
  requestEvidence: ev(), fieldEvidence: {
    direction: ev('额外支出'), amount: ev('额外支出 2.68 元'), currency: ev(), transDate: ev(),
    categoryRef: ev(), accountRef: ev(), payMethod: ev(), remark: ev() }, ...extra });
const invalid = fn => expect(fn).toThrow(expect.objectContaining({ code: 'AI_INVALID_RESULT' }));

describe('fieldMatches direction branch accepts direction words, rejects bare digits as evidence', () => {
  test('expense task passes with the user direction word, income task passes with its own word', () => {
    const resolution = resolveSemanticInterpretation({ version: 1, tasks: [
      task({ fields: { direction: 0, amount: '2.68', currency: 'CNY', transDate: TODAY, categoryRef: 'r_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', accountRef: 'r_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', payMethod: '余额', remark: '' } }),
      task({ fields: { direction: 1, amount: '364.82', currency: 'CNY', transDate: TODAY, categoryRef: 'r_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', accountRef: 'r_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', payMethod: '余额', remark: '' }, fieldEvidence: {
        direction: ev('平台奖金收入'), amount: ev('平台奖金收入 364.82 元'), currency: ev(), transDate: ev(), categoryRef: ev(), accountRef: ev(), payMethod: ev(), remark: ev() } }),
    ] }, context());
    expect(resolution.decisions).toHaveLength(2);
    expect(resolution.decisions.map(item => item.fields.direction)).toEqual([0, 1]);
  });

  test('direction evidence containing only the opposite direction word is rejected', () => {
    const onlyIncomeWords = task({ fieldEvidence: { ...task().fieldEvidence, direction: ev('平台奖金收入 364.82') } });
    invalid(() => resolveSemanticInterpretation({ version: 1, tasks: [onlyIncomeWords] }, context()));
  });

  test('DIRECTION_WORDS is the shared narrow table (frozen, both directions)', () => {
    expect(Object.isFrozen(DIRECTION_WORDS)).toBe(true);
    expect(DIRECTION_WORDS[0]).toContain('支出');
    expect(DIRECTION_WORDS[1]).toContain('收入');
  });
});

describe('fieldMatches currency branch anchors on user currency words with anti-wash', () => {
  test('CNY is supported by 元 even without a CNY literal', () => {
    const resolution = resolveSemanticInterpretation({ version: 1, tasks: [task()] }, context());
    expect(resolution.decisions[0].fields.currency).toBe('CNY');
  });
  test('CNY is rejected when the quote names a foreign currency', () => {
    const turn = '按港币算 2.68 港币登记';
    invalid(() => resolveSemanticInterpretation({ version: 1, tasks: [task()] }, context(null, turn)));
  });
  test('non-CNY codes still require their own verbatim word', () => {
    invalid(() => resolveSemanticInterpretation({ version: 1, tasks: [task({ fields: { ...task().fields, currency: 'HKD' } })] }, context()));
    const turn = '今天支出 2.68 港币';
    const resolution = resolveSemanticInterpretation({ version: 1, tasks: [task({ fields: { ...task().fields, currency: 'HKD' } })] }, context(null, turn));
    expect(resolution.decisions[0].fields.currency).toBe('HKD');
  });
});

describe('fieldMatches date branch anchors ISO literals or server-aligned relative words', () => {
  test('ISO literal in the quote still passes', () => {
    const turn = `支出 2.68 元，日期 ${TODAY}`;
    const resolution = resolveSemanticInterpretation({ version: 1, tasks: [task()] }, context(null, turn));
    expect(resolution.decisions[0].fields.transDate).toBe(TODAY);
  });
  test('今天/现在 relative words align to the server-known turn date', () => {
    for (const turn of ['今天登记支出 2.68 元', '现在帮我登记支出 2.68 元']) {
      const resolution = resolveSemanticInterpretation({ version: 1, tasks: [task()] }, context(null, turn));
      expect(resolution.decisions[0].fields.transDate).toBe(TODAY);
    }
  });
  test('昨天 aligns to the previous day, 明天 to the next', () => {
    const yesterday = '2026-11-14', tomorrow = '2026-11-16';
    const yesterdayTask = task({ fields: { ...task().fields, transDate: yesterday } });
    expect(resolveSemanticInterpretation({ version: 1, tasks: [yesterdayTask] }, context(null, '昨天花了 2.68 元')).decisions[0].fields.transDate).toBe(yesterday);
    const tomorrowTask = task({ fields: { ...task().fields, transDate: tomorrow } });
    expect(resolveSemanticInterpretation({ version: 1, tasks: [tomorrowTask] }, context(null, '明天要支出的 2.68 元先记上')).decisions[0].fields.transDate).toBe(tomorrow);
  });
  test('relative words pointing elsewhere fail closed (no date fabrication from bare text)', () => {
    invalid(() => resolveSemanticInterpretation({ version: 1, tasks: [task()] }, context(null, '登记支出 2.68 元', '2026-11-10')));
    invalid(() => resolveSemanticInterpretation({ version: 1, tasks: [task({ fields: { ...task().fields, transDate: '2026-11-17' } })] }, context()));
  });
});

describe('payMethod is a projection of accountRef, not user-text evidence', () => {
  test('passes with accountRef present even when the turn never names the payment channel', () => {
    const resolution = resolveSemanticInterpretation({ version: 1, tasks: [task()] }, context());
    expect(resolution.decisions[0].fields.payMethod).toBe('余额');
  });
  test('without accountRef the value still needs verbatim support', () => {
    const fields = { ...task().fields }; delete fields.accountRef;
    const evidence = { ...task().fieldEvidence }; delete evidence.accountRef;
    invalid(() => resolveSemanticInterpretation({ version: 1, tasks: [task({ fields, fieldEvidence: evidence })] }, context()));
  });
});

describe('identity guard no longer fires on identity-less kinds (undefined === undefined)', () => {
  test('two same-kind transaction tasks in one interpretation both survive', () => {
    const resolution = resolveSemanticInterpretation({ version: 1, tasks: [
      task(), task({ fields: { ...task().fields, direction: 1, amount: '364.82' }, fieldEvidence: {
        ...task().fieldEvidence, direction: ev('平台奖金收入'), amount: ev('平台奖金收入 364.82 元') } }),
    ] }, context());
    expect(resolution.decisions).toHaveLength(2);
  });
  test('named budget tasks with the same title are still rejected (guard intent preserved)', () => {
    const turn = '为购物建立预算 1500 元';
    const budget = () => ({ kind: 'budget.create', action: 'prepare', fields: { title: '购物', budgetAmount: '1500' },
      requestEvidence: ev(turn), fieldEvidence: { title: ev(turn), budgetAmount: ev(turn) } });
    const state = resolveSemanticInterpretation({ version: 1, tasks: [budget()] }, context(null, turn));
    invalid(() => resolveSemanticInterpretation({ version: 1, tasks: [budget()] }, { ...context(null, turn), previousState: state.state, currentTurn: 0 }));
  });
});

describe('sourceEvidence failures carry the exact field path', () => {
  test('missing field evidence reports the field, not the bare interpretation root', () => {
    const broken = task();
    delete broken.fieldEvidence.currency;
    try {
      resolveSemanticInterpretation({ version: 1, tasks: [broken] }, context());
      throw new Error('should have thrown');
    } catch (error) {
      expect(error.code).toBe('AI_INVALID_RESULT');
      expect(error.validationDiagnostic.issues[0].path).toBe('interpretation.tasks[0].fieldEvidence.currency');
      expect(error.validationDiagnostic.issues[0].rule).toBe('semantic.evidenceRequired');
    }
  });
});

describe('directionSourceHints points at verbatim fragments without granting anything', () => {
  test('returns both directions found in the turn with quotes', () => {
    const hints = directionSourceHints(TURN);
    expect(hints.directionSources).toEqual(expect.arrayContaining([
      expect.objectContaining({ direction: 0, word: '支出' }),
      expect.objectContaining({ direction: 1, word: '收入' }),
    ]));
    for (const source of hints.directionSources) expect(TURN.includes(source.quote)).toBe(true);
  });
  test('null for text without direction words or empty input', () => {
    expect(directionSourceHints('今天天气不错')).toBeNull();
    expect(directionSourceHints('')).toBeNull();
    expect(directionSourceHints(undefined)).toBeNull();
  });
  // 2026-11-21（7f79d795 复现）：续接轮（「选信用卡」）无方向词，direction 证据在金额来源轮
  //（「…购物吧」含「购物」）。F3 反馈 hints 扫描范围已扩到 transaction-intent 同款窗口
  //（v3Service：当前轮 + 最近 4 轮，每方向取最近命中轮并附 sourceTurn），裁定规则零变化——
  // 词表本身就能命中这类记账原话，此用例钉住词表与片段输出形态。
  test('hits the verbatim direction word in an imperative booking sentence from a prior turn', () => {
    const hints = directionSourceHints('那就把两只小鸭 6 块钱，工商银行借记卡分类选择购物吧');
    expect(hints.directionSources).toEqual(expect.arrayContaining([
      expect.objectContaining({ direction: 0, word: '购物' }),
    ]));
    for (const source of hints.directionSources) {
      expect('那就把两只小鸭 6 块钱，工商银行借记卡分类选择购物吧'.includes(source.quote)).toBe(true);
      expect(source.quote.length).toBeLessThanOrEqual(80);
    }
  });
});


describe('numeric fields validate by value semantics (audit repair)', () => {

  test('remindDays accepts 三天 (chinese numeral + unit) and rejects quantity-less text', () => {
    const make = () => ({ kind: 'todo.create', action: 'prepare', fields: { content: '买菜', needRemind: true, remindDays: 3 },
      requestEvidence: evq('三天后提醒我买菜'), fieldEvidence: { content: evq('三天后提醒我买菜'), needRemind: evq('三天后提醒我买菜'), remindDays: evq('三天后提醒我买菜') } });
    const pass = resolveSemanticInterpretation({ version: 1, tasks: [make()] }, ctxWith(['todo.create'])('三天后提醒我买菜'));
    expect(pass.decisions[0].fields.remindDays).toBe(3);
    const turn = '提醒我买的东西别忘';
    const bad = { kind: 'todo.create', action: 'prepare', fields: { content: '买菜', needRemind: true, remindDays: 3 },
      requestEvidence: evq(turn), fieldEvidence: { content: evq(turn), needRemind: evq(turn), remindDays: evq(turn) } };
    invalid(() => resolveSemanticInterpretation({ version: 1, tasks: [bad] }, ctxWith(['todo.create'])(turn)));
  });

  test('priority accepts rank words (1=高/重要/紧急) without digit luck', () => {
    const turn = '这件事很重要，记得提醒我买菜';
    const task = { kind: 'todo.create', action: 'prepare', fields: { content: '买菜', needRemind: true, priority: 1 },
      requestEvidence: evq(turn), fieldEvidence: { content: evq(turn), needRemind: evq(turn), priority: evq(turn) } };
    const pass = resolveSemanticInterpretation({ version: 1, tasks: [task] }, ctxWith(['todo.create'])(turn));
    expect(pass.decisions[0].fields.priority).toBe(1);
    const bare = '记得提醒我买菜';
    const bad = { ...task, requestEvidence: evq(bare), fieldEvidence: { content: evq(bare), needRemind: evq(bare), priority: evq(bare) } };
    invalid(() => resolveSemanticInterpretation({ version: 1, tasks: [bad] }, ctxWith(['todo.create'])(bare)));
  });

  test('useYears and residualRate accept chinese quantities incl. 百分之 prefix', () => {
    const turn = '买台机器花了3000元，可以用五年，折旧率百分之十';
    const task = { kind: 'fixedAsset.create', action: 'prepare', fields: { info: '机器', buyPrice: '3000', useYears: 5, residualRate: 10 },
      requestEvidence: evq(turn), fieldEvidence: { info: evq(turn), buyPrice: evq(turn), useYears: evq(turn), residualRate: evq(turn) } };
    const pass = resolveSemanticInterpretation({ version: 1, tasks: [task] }, ctxWith(['fixedAsset.create'])(turn));
    expect(pass.decisions[0].fields.useYears).toBe(5);
    expect(pass.decisions[0].fields.residualRate).toBe(10);
  });
});

describe('currency bare-digit support (S4b aligned, anti-wash preserved)', () => {
  test('CNY passes on amount-bearing clause without any currency word (cross-turn bare digits)', () => {
    const turn = '登记额外支出 2.68 和平台奖金 364.82';
    const t = () => ({ kind: 'transaction.create', action: 'prepare', fields: { direction: 0, amount: '2.68', currency: 'CNY', transDate: '2026-11-15',
      categoryRef: 'r_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', accountRef: 'r_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', payMethod: '余额', remark: '' },
      requestEvidence: evq(turn), fieldEvidence: { direction: evq(turn, '额外支出'), amount: evq(turn, '额外支出 2.68'),
        currency: evq(turn, '额外支出 2.68'), transDate: evq(turn, '额外支出 2.68'), categoryRef: evq(turn),
        accountRef: evq(turn), payMethod: evq(turn) } });
    const pass = resolveSemanticInterpretation({ version: 1, tasks: [t()] }, ctxWith(['transaction.create'])(turn));
    expect(pass.decisions[0].fields.currency).toBe('CNY');
    expect(pass.decisions[0].fields.transDate).toBe('2026-11-15');
  });
  test('foreign currency word still blocks CNY even with bare digits', () => {
    const turn = '按港币算，支出 2.68 港币';
    const t = { kind: 'transaction.create', action: 'prepare', fields: { direction: 0, amount: '2.68', currency: 'CNY', transDate: '2026-11-15',
      categoryRef: 'r_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', accountRef: 'r_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', payMethod: '余额', remark: '' },
      requestEvidence: evq(turn), fieldEvidence: { direction: evq(turn, '支出'), amount: evq(turn, '支出 2.68 港币'),
        currency: evq(turn, '支出 2.68 港币'), transDate: evq(turn, '支出 2.68 港币'), categoryRef: evq(turn),
        accountRef: evq(turn), payMethod: evq(turn) } };
    invalid(() => resolveSemanticInterpretation({ version: 1, tasks: [t] }, ctxWith(['transaction.create'])(turn)));
  });
});

describe('missing field evidence reports evidenceRequired with the exact field', () => {
  test('omitted currency evidence gets semantic.evidenceRequired, empty remark without evidence skips', () => {
    const turn = '登记额外支出 2.68 和平台奖金 364.82';
    const t = () => ({ kind: 'transaction.create', action: 'prepare', fields: { direction: 0, amount: '2.68', currency: 'CNY', transDate: '2026-11-15',
      categoryRef: 'r_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', accountRef: 'r_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', payMethod: '余额', remark: '' },
      requestEvidence: evq(turn), fieldEvidence: { direction: evq(turn, '额外支出'), amount: evq(turn, '额外支出 2.68'),
        categoryRef: evq(turn), accountRef: evq(turn), payMethod: evq(turn) } });
    const broken = t();
    try {
      resolveSemanticInterpretation({ version: 1, tasks: [broken] }, ctxWith(['transaction.create'])(turn));
      throw new Error('should have thrown');
    } catch (error) {
      expect(error.code).toBe('AI_INVALID_RESULT');
      expect(error.validationDiagnostic.issues[0].path).toBe('interpretation.tasks[0].fieldEvidence.currency');
      expect(error.validationDiagnostic.issues[0].rule).toBe('semantic.evidenceRequired');
    }
  });
});

describe('direction is enum-bounded at the schema layer (no out-of-range smuggling)', () => {
  test('direction=5 is rejected by the interpretation schema regardless of quote text', () => {
    const value = { version: 1, tasks: [{ kind: 'transaction.create', action: 'prepare',
      fields: { direction: 5, amount: '15.00' }, requestEvidence: { sourceTurn: 0, quote: '支出 15 元' },
      fieldEvidence: { direction: { sourceTurn: 0, quote: '支出 15 元' }, amount: { sourceTurn: 0, quote: '支出 15 元' } } }] };
    invalid(() => validateInterpretation(value));
  });
});

describe('exhausted validation issues survive into next-turn context', () => {
  test('modelValidationExhaustedIssues returns capped whitelisted path/rule/message', () => {
    const error = new AiError('语义任务缺少对应用户来源', 400, 'AI_INVALID_RESULT');
    Object.defineProperty(error, 'validationDiagnostic', { value: { issues: [
      { path: 'interpretation.tasks[0].fieldEvidence.direction', rule: 'semantic.fieldSource', actualType: 'number' }] } });
    expect(() => checkModelOutput('semantic-plan', () => { throw error; })).toThrow(AiError);
    const issues = modelValidationExhaustedIssues(error);
    expect(issues).toEqual([{ path: 'interpretation.tasks[0].fieldEvidence.direction',
      rule: 'semantic.fieldSource', message: '字段必须与该任务的真实原话对应，不编造或挪用金额、日期或备注。' }]);
  });
  test('sanitizeValidationIssues caps count/length and drops junk', () => {
    const junk = [{ path: 'a'.repeat(300), rule: 'semantic.fieldSource', message: 'm'.repeat(500) }, null, 'x', 42, {}];
    const issues = sanitizeValidationIssues(junk);
    expect(issues).toHaveLength(2);
    expect(issues[0].path).toHaveLength(120);
    expect(issues[0].message).toHaveLength(200);
    expect(issues[1]).toEqual({ path: '$', rule: 'output.invalid' });
    expect(sanitizeValidationIssues('nonsense')).toEqual([]);
  });
  test('buildHistoryContext carries failure issues into previousFailures', () => {
    const issues = [{ path: 'interpretation.tasks[0].fieldEvidence.direction', rule: 'semantic.fieldSource', message: '字段必须与该任务的真实原话对应' }];
    const history = [
      { role: 'user', content: '登记额外支出 2.68', turnId: 't1' },
      { role: 'assistant', content: '本次请求未完成', turnId: 't1', failure: { requestId: 'r1', code: 'AI_VALIDATION_EXHAUSTED', status: 'failed', issues } },
    ];
    const result = buildHistoryContext({ history, userTurns: ['登记额外支出 2.68', '再试一次'], userTurnDates: [TODAY, TODAY],
      userTurnIds: ['t1', 't2'], scrub: text => text });
    expect(result.previousFailures[0]).toEqual({ userText: '登记额外支出 2.68', errorCode: 'AI_VALIDATION_EXHAUSTED', issues });
  });
});
