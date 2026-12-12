// PLAN_AI_V3_FASTPATH_EXTENSION_20261125 §3/§5：确定性快路径判定与降级。
// 本文件只测纯函数与注册表，不起服务、不连库、不调模型；服务级可达性由
// aiV4ChatCapture.test.js 的既有夹具覆盖（capture 路径行为不变）。
const { matchCapture } = require('../../src/modules/ai/service/fastpath/capture');
// 外币判定单一来源（2026-11-25 第三轮审计 P1-3 迁到 service/business/currencyWords.js）。
const { FOREIGN_CURRENCY, CURRENCY_SYMBOL, mentionsForeignCurrency } =
  require('../../src/modules/ai/service/business/currencyWords');
const { createFastPathRegistry, pathEnabled } = require('../../src/modules/ai/service/fastpath/registry');

// 本文件会临时改写快路径开关（验证默认全开/显式 0 关闭）；结束后恢复 tests/setup.js 的
// 「测试环境默认关闭新增快路径」，避免同一 worker 内污染后续回归集（它们要测模型路径）。
afterAll(() => {
  delete process.env.AI_FASTPATH_ALL;
  process.env.AI_FASTPATH_SUPPLEMENT = '0';
  process.env.AI_FASTPATH_QUERY_GROUNDED = '0';
  process.env.AI_FASTPATH_MEMORY_FINALIZE = '0';
  process.env.AI_FASTPATH_BUDGET_REGEX = '0';
  process.env.AI_FASTPATH_REISSUE = '0';
  process.env.AI_FASTPATH_RECORD_SWITCH = '0';
  process.env.AI_FASTPATH_QUERY_ZERO_MODE = 'off';
  delete process.env.AI_FASTPATH_QUERY_ZERO_DATASETS;
});

const SPECIAL = /转账|还款|退款|冲正|分期|购汇|结汇|提现|初始化|余额调整|证券买卖|\b(?:transfer|repayment|refund|reversal|installment|withdrawal)\b/i;
const hasAmount = message => /\d+(?:\.\d{1,2})?/.test(message);

// 2026-11-22 实机验收过的正常记账轮基线；每个用例只改一项，验证该项确实是必要条件。
function ok(overrides = {}) {
  return {
    enabled: true,
    task: { mode: 'record' },
    intent: { memoryRequest: false, topicReset: false },
    message: '买菜花了 38.5',
    pending: null,
    continuation: null,
    openMode: true,
    relaxedMode: false,
    capabilityOnly: false,
    mode: 'operate',
    specialAccounting: SPECIAL,
    hasAmount,
    ...overrides,
  };
}

describe('FP-1 capture 判定', () => {
  test('operate 模式的干净记账陈述 → 接管', () => {
    expect(matchCapture(ok())).toEqual({ id: 'capture' });
  });

  test('business（无 mode）同样接管', () => {
    expect(matchCapture(ok({ openMode: false, mode: undefined }))).toEqual({ id: 'capture' });
  });

  test('开关关闭 → 不接管', () => {
    expect(matchCapture(ok({ enabled: false }))).toBeNull();
  });

  test('非 record（查询/闲聊/待补/取消）→ 不接管', () => {
    for (const mode of ['query', 'chat', 'pending-supplement', 'pending-cancel', undefined]) {
      expect(matchCapture(ok({ task: { mode } }))).toBeNull();
    }
  });

  test('有未完成待补批次 / 预算续接 → 不接管（续接走各自通道）', () => {
    expect(matchCapture(ok({ pending: { status: 'awaiting_input' } }))).toBeNull();
    expect(matchCapture(ok({ continuation: { taskId: 't' } }))).toBeNull();
  });

  test('主任务为记账但已绑定查询目标 → 不接管整轮', () => {
    expect(matchCapture(ok({ queryGoals: [{}] }))).toBeNull();
  });

  test('预算意图优先 → 不接管', () => {
    expect(matchCapture(ok({ message: '购物预算 1500 这个月' }))).toBeNull();
  });

  test('特殊账务 → 不接管（V3 会明确拒绝，不能包装成普通支出）', () => {
    for (const message of ['转账 500 到储蓄卡', '信用卡还款 2000', '退款 88 元', '分期 1200', '购汇 100 美元', '提现 300']) {
      expect(matchCapture(ok({ message }))).toBeNull();
    }
  });

  test('chat / analysis（relaxedMode）与能力问答 → 不接管', () => {
    expect(matchCapture(ok({ relaxedMode: true, mode: 'analysis' }))).toBeNull();
    expect(matchCapture(ok({ relaxedMode: true, mode: 'chat' }))).toBeNull();
    expect(matchCapture(ok({ capabilityOnly: true }))).toBeNull();
  });

  test('open 模式下非 operate → 不接管', () => {
    expect(matchCapture(ok({ openMode: true, mode: 'analysis' }))).toBeNull();
  });

  test('记忆操作 / 显式换题 → 不接管', () => {
    expect(matchCapture(ok({ intent: { memoryRequest: true } }))).toBeNull();
    expect(matchCapture(ok({ intent: { topicReset: true } }))).toBeNull();
  });

  test('无金额候选（模糊指令）→ 不接管，交 V3 澄清卡', () => {
    expect(matchCapture(ok({ message: '帮我记一下 4 号那笔钱', hasAmount: () => false }))).toBeNull();
  });
});

describe('FP-1 外币排除（2026-11-25 审计补丁 D4）', () => {
  test('外币原话一律不接管，落回 V3 外币策略', () => {
    const messages = [
      '在香港花了 100 港币',
      '买咖啡 5 美元',
      '打车 20 HKD',
      '花了 50 欧元',
      '午饭 1200 日元',
      '付了 £30',
      'cost 12 USD',
    ];
    for (const message of messages) expect(matchCapture(ok({ message }))).toBeNull();
  });

  test('人民币/元/块/￥ 不受影响，仍接管', () => {
    const messages = ['买菜花了 38.5', '付了 38 元', '打车 20 块', '午饭 ￥25', '工资到账 8000'];
    for (const message of messages) expect(matchCapture(ok({ message }))).toEqual({ id: 'capture' });
  });

  test('外币正则本身：命中明确外币，不命中人民币符号', () => {
    expect(FOREIGN_CURRENCY.test('100 港币')).toBe(true);
    expect(FOREIGN_CURRENCY.test('100 HKD')).toBe(true);
    expect(FOREIGN_CURRENCY.test('38 元')).toBe(false);
    // N5 补词：泰铢/瑞士法郎等此前不在词表，会静默按 CNY 入账
    expect(FOREIGN_CURRENCY.test('在泰国花了 500 泰铢')).toBe(true);
    expect(FOREIGN_CURRENCY.test('代购花了 300 瑞士法郎')).toBe(true);
    expect(FOREIGN_CURRENCY.test('记得带伞')).toBe(false);
    expect(FOREIGN_CURRENCY.test('￥38')).toBe(false);
    // 第三轮审计 P1-3：币种**符号**单独归「含义不明」（落库侧 needs_input，不是不支持），
    // 但聊天入口仍必须排除（不然会被按人民币记账）。
    expect(FOREIGN_CURRENCY.test('$20')).toBe(false);
    expect(CURRENCY_SYMBOL.test('$20')).toBe(true);
    expect(mentionsForeignCurrency('$20')).toBe(true);
  });
});

describe('FP-3 查询免生成扩展', () => {
  const { completeGroundedSimple, GROUNDED_SIMPLE_DATASETS, GROUNDED_SECOND_BATCH } = require('../../src/modules/ai/service/fastpath/queryGrounded');
  const ds = (datasetId, meta = {}, extra = {}) => ({ datasetId, title: datasetId, queryMeta: { queryId: 'q1', ...meta }, ...extra });

  test('第一批恰好 4 个既有模板数据集；第二批是通用条数句数据集', () => {
    const second = new Set(GROUNDED_SECOND_BATCH);
    expect(GROUNDED_SIMPLE_DATASETS.filter(id => !second.has(id)).sort()).toEqual(
      ['card-monthlyConsumption', 'finance-daily', 'finance-monthly', 'finance-transactions'].sort());
    expect(GROUNDED_SECOND_BATCH.sort()).toEqual(['asset-composition', 'budget-plans', 'card-bills', 'card-cards',
      'card-pools', 'card-repayments', 'card-transactions', 'finance-categories', 'installment-plans', 'todo-events', 'work-salary']);
  });

  test('finance-monthly + summaryComplete → 免生成', () => {
    expect(completeGroundedSimple({ datasets: [ds('finance-monthly', { summaryComplete: true })], message: '上个月支出多少' }))
      .toMatchObject({ datasetId: 'finance-monthly' });
  });

  test('旗标不完整 / 非白名单 / 多数据集 → 不免生成（交模型）', () => {
    expect(completeGroundedSimple({ datasets: [ds('finance-monthly', { summaryComplete: false })], message: 'x' })).toBeNull();
    expect(completeGroundedSimple({ datasets: [ds('finance-categories', { summaryComplete: true })], message: 'x' })).toBeNull();
    expect(completeGroundedSimple({ datasets: [ds('finance-monthly', { summaryComplete: true }), ds('finance-daily', { summaryComplete: true })], message: 'x' })).toBeNull();
  });

  test('卡月度消费要求行与汇总同时完整', () => {
    expect(completeGroundedSimple({ datasets: [ds('card-monthlyConsumption', { rowsComplete: true, summaryComplete: false })], message: 'x' })).toBeNull();
    expect(completeGroundedSimple({ datasets: [ds('card-monthlyConsumption', { rowsComplete: true, summaryComplete: true })], message: 'x' })).toMatchObject({ datasetId: 'card-monthlyConsumption' });
  });

  test('收支明细只接管极值排名（rankingComplete）；日汇总看 summaryComplete', () => {
    expect(completeGroundedSimple({ datasets: [ds('finance-transactions', { summaryComplete: true, rankingComplete: false })], message: 'x' })).toBeNull();
    expect(completeGroundedSimple({ datasets: [ds('finance-transactions', { rankingComplete: true })], message: '最大的一笔' })).toMatchObject({ datasetId: 'finance-transactions' });
    expect(completeGroundedSimple({ datasets: [ds('finance-daily', { summaryComplete: true })], message: '这个月每天花多少' })).toMatchObject({ datasetId: 'finance-daily' });
  });

  test('文本筛选必须出现在原话里（同既有 completeMonthly 口径）', () => {
    const withText = meta => [ds('finance-monthly', { summaryComplete: true, filters: { text: '餐饮' } }, meta)];
    expect(completeGroundedSimple({ datasets: withText(), message: '餐饮花了多少' })).toMatchObject({ datasetId: 'finance-monthly' });
    expect(completeGroundedSimple({ datasets: withText(), message: '上个月支出多少' })).toBeNull();
  });
});

describe('FP-2 待补补充轮（0 模型）', () => {
  const { matchSupplement, resolveSupplement, buildSupplementTask, composeSupplementAnswer } = require('../../src/modules/ai/service/fastpath/supplement');
  const { sanitizePendingTransactionContext } = require('../../src/modules/ai/service/business/pendingTransactions');
  const crypto = require('crypto');
  const uuid = () => crypto.randomUUID();
  const today = '2026-11-25';
  const conversationId = uuid();
  const turnId = uuid();
  const cards = [
    { ref: 'card-icbc', id: 'card-icbc', name: '中国工商银行·信用卡·尾号6036', bankName: '中国工商银行', cardType: 'credit', cardTypeName: '信用卡', tail: '6036', alias: '超惠真金' },
    { ref: 'card-cmb', id: 'card-cmb', name: '中国招商银行·借记卡·尾号6001', bankName: '中国招商银行', cardType: 'debit', cardTypeName: '借记卡', tail: '6001', alias: '' },
  ];
  const categories = [
    { ref: 'cat-shop', id: 'cat-shop', name: '购物', type: 'expense', remark: '' },
    { ref: 'cat-food', id: 'cat-food', name: '餐饮', type: 'expense', remark: '' },
  ];
  const choices = { cards, categories };
  const basePending = (fields = {}) => ({
    version: 1, status: 'awaiting_input', conversationId, turnId,
    createdAt: Date.now() - 60_000, expiresAt: Date.now() + 3_600_000, taskId: turnId, revision: 1,
    sources: [{ text: '买菜花了 38.5', sourceDate: '2026-11-24', turnId, order: 0 }],
    items: [{
      fields: { amount: '38.5', direction: 0, currency: 'CNY', transDate: null, remark: '', payMethod: null, ...fields },
      evidence: { sourceTurn: 0, quote: '买菜花了 38.5' },
      missingFields: ['账户', '日期'],
    }],
  });
  const sanitized = (value = basePending()) => sanitizePendingTransactionContext(value, { conversationId, now: Date.now() });

  test('判定：只在待补批次 + 补充轮接管；查询/更正/外币/预算/特殊账务一律不接管', () => {
    const okCtx = { enabled: true, pending: sanitized(), task: { mode: 'pending-supplement' }, message: '用工商信用卡6036付的',
      continuation: null, relaxedMode: false, capabilityOnly: false, intent: {}, specialAccounting: undefined };
    expect(matchSupplement(okCtx)).toEqual({ id: 'supplement', kind: 'fill' });
    // 取消由 taskContext 判成 pending-cancel（「算了不记了」在真实链路里就是这个 mode）。
    expect(matchSupplement({ ...okCtx, task: { mode: 'pending-cancel' }, message: '算了不记了' }))
      .toEqual({ id: 'supplement', kind: 'cancel' });
    expect(matchSupplement({ ...okCtx, message: '这个月花了多少' })).toBeNull();
    expect(matchSupplement({ ...okCtx, message: '不是工商，是招行' })).toBeNull();
    expect(matchSupplement({ ...okCtx, message: '用港币付的' })).toBeNull();
    expect(matchSupplement({ ...okCtx, message: '这个预算 1500' })).toBeNull();
    expect(matchSupplement({ ...okCtx, task: { mode: 'record' } })).toBeNull();
    expect(matchSupplement({ ...okCtx, relaxedMode: true })).toBeNull();
    expect(matchSupplement({ ...okCtx, pending: null })).toBeNull();
  });

  test('账户补充不接管（待补上下文不保存可执行 ID，避免"卡上说补了、实际丢值"）', () => {
    const pending = sanitized();
    // 只有账户可补 → 一笔都没填上 → null（交 V3 语义链）
    expect(resolveSupplement({ pending, message: '用工商信用卡6036付的', choices, today })).toBeNull();
  });

  test('回填：同一句里的日期照常填，账户仍缺（不 complete）', () => {
    const pending = sanitized();
    const resolved = resolveSupplement({ pending, message: '用工商信用卡6036付的，昨天', choices, today });
    expect(resolved.filled).toEqual(['日期']);
    expect(resolved.fields.transDate).toBe('2026-11-24');
    expect(resolved.missingFields).toEqual(['账户']);
    expect(resolved.complete).toBe(false);
    expect(composeSupplementAnswer({ resolved, pending })).toContain('还缺：账户');
  });

  test('回填：只缺金额时按原话唯一金额补齐', () => {
    const value = basePending();
    value.items[0].fields.amount = null;
    value.items[0].fields.transDate = '2026-11-24';
    value.items[0].missingFields = ['金额'];
    const pending = sanitizePendingTransactionContext(value, { conversationId, now: Date.now() });
    const resolved = resolveSupplement({ pending, message: '是 42 块', choices, today });
    expect(resolved?.fields.amount).toBe('42');
    expect(resolved?.missingFields).toEqual([]);
  });

  test('回填：方向只认明确方向词（「付/花」不猜）；支付方式唯一才填', () => {
    const value = basePending();
    value.items[0].fields.direction = null;
    value.items[0].fields.transDate = '2026-11-24';
    value.items[0].missingFields = ['方向', '支付方式'];
    const pending = sanitizePendingTransactionContext(value, { conversationId, now: Date.now() });
    const pay = resolveSupplement({ pending, message: '用微信付的', choices, today });
    expect(pay?.fields.payMethod).toBe('微信');
    expect(pay?.missingFields).toEqual(['方向']);
    // "付的" 不是方向声明 → 不猜方向
    expect(pay?.fields.direction).toBeNull();
  });

  test('回填：不覆盖已有值（已有金额/方向不因本轮文字改变）', () => {
    const pending = sanitized();
    const resolved = resolveSupplement({ pending, message: '昨天', choices, today });
    expect(resolved.fields.amount).toBe('38.5');
    expect(resolved.fields.direction).toBe(0);
  });

  test('选中笔次的日期补充覆盖完整原话才可直通，保留其余诉求', () => {
    const pending = { items: [
      { fields: { amount: '17.86', transDate: '2026-11-21' }, missingFields: ['账户'] },
      { fields: { amount: '17.86', transDate: null }, missingFields: ['日期', '账户'] },
    ] };
    const input = { pending, today: '2026-11-21', exactDateOnly: true, pendingItemIndex: 1 };
    expect(resolveSupplement({ ...input, message: ' 昨天。 ' })).toMatchObject({ itemIndex: 1,
      fields: { amount: '17.86', transDate: '2026-11-20' }, filled: ['日期'], missingFields: ['账户'] });
    expect(resolveSupplement({ ...input, message: '昨天。再解释为什么用昨天的日期。' })).toBeNull();
    expect(resolveSupplement({ ...input, message: '昨天？' })).toBeNull();
    expect(resolveSupplement({ ...input, message: '昨天', pendingItemIndex: null })).toBeNull();
    expect(resolveSupplement({ ...input, message: '昨天', pendingItemIndex: 0 })).toBeNull();
  });

  test('回填：多笔必须先指认到某一笔，否则不接管（不按方向/金额猜）', () => {
    const secondTurn = uuid();
    const two = (() => {
      const value = basePending();
      value.sources = [
        { text: '买菜花了 38.5', sourceDate: '2026-11-24', turnId, order: 0 },
        { text: '打车花了 12', sourceDate: '2026-11-24', turnId: secondTurn, order: 1 },
      ];
      value.items = [
        { fields: { amount: '38.5', direction: 0, currency: 'CNY', transDate: null, remark: '', payMethod: null },
          evidence: { sourceTurn: 0, quote: '买菜花了 38.5' }, missingFields: ['日期'] },
        { fields: { amount: '12', direction: 0, currency: 'CNY', transDate: null, remark: '', payMethod: null },
          evidence: { sourceTurn: 1, quote: '打车花了 12' }, missingFields: ['日期'] },
      ];
      return sanitizePendingTransactionContext(value, { conversationId, now: Date.now() });
    })();
    expect(two).toBeTruthy();
    // 无指认 → 选不出笔 → null
    expect(resolveSupplement({ pending: two, message: '昨天', choices, today })).toBeNull();
    // 明确「第2笔」→ 命中第二笔
    expect(resolveSupplement({ pending: two, message: '第2笔是昨天', choices, today })?.itemIndex).toBe(1);
  });

  test('合并：pin 补充来源 + 重建 sources + 日期证据指向补充轮；账户仍缺 → awaiting_input', () => {
    const pending = sanitized();
    const message = '昨天，用工商信用卡6036付的';
    const userTurns = ['买菜花了 38.5', message];
    const userTurnDates = ['2026-11-24', '2026-11-25'];
    const userTurnIds = [turnId, uuid()];
    const resolved = resolveSupplement({ pending, message, choices, today });
    expect(resolved.filled).toEqual(['日期']);
    const next = buildSupplementTask({ pending, resolved, userTurns, userTurnDates, userTurnIds,
      message, sourceDate: today, turnId: userTurnIds[1], conversationId, now: Date.now() });
    expect(next).not.toBeNull();
    expect(next.status).toBe('awaiting_input');
    expect(next.items[0].fields.transDate).toBe('2026-11-24');
    expect(next.items[0].missingFields).toEqual(['账户']);
    // 日期证据必须指向补充轮且逐字可核
    expect(next.sources[next.items[0].evidence.dateSourceTurn].text).toBe(message);
    expect(next.sources[next.items[0].evidence.sourceTurn].text).toBe('买菜花了 38.5');
  });

  test('合并：非法合并（来源超限/证据不一致）→ null，不抛错', () => {
    expect(buildSupplementTask({ pending: sanitized(), resolved: null })).toBeNull();
    expect(buildSupplementTask({ pending: null, resolved: { itemIndex: 0, fields: {}, filled: ['日期'], missingFields: [] } })).toBeNull();
  });

});

describe('快路径开关单点（fastpath/flags）', () => {
  const { fastPathFlags } = require('../../src/modules/ai/service/fastpath/flags');

  test('默认全开；AI_FASTPATH_ALL=0 一键全关（含零模型模式与记账 V4）', () => {
    // tests/setup.js 已显式写成 0/off；「默认开」的语义是"不写=开"，所以这里先删掉再断言。
    delete process.env.AI_FASTPATH_ALL;
    delete process.env.AI_V4_CAPTURE_IN_CHAT;
    delete process.env.AI_FASTPATH_SUPPLEMENT;
    delete process.env.AI_FASTPATH_QUERY_GROUNDED;
    delete process.env.AI_FASTPATH_MEMORY_FINALIZE;
    delete process.env.AI_FASTPATH_BUDGET_REGEX;
    delete process.env.AI_FASTPATH_QUERY_ZERO_MODE;
    const on = fastPathFlags();
    expect(on).toMatchObject({ all: true, capture: true, supplement: true, queryGrounded: true,
      memoryFinalize: true, budgetRegex: true, queryZeroMode: 'on' });
    process.env.AI_FASTPATH_ALL = '0';
    const off = fastPathFlags();
    expect(off.all).toBe(false);
    expect(off.capture).toBe(false);
    expect(off.supplement).toBe(false);
    expect(off.queryZeroMode).toBe('off');
    delete process.env.AI_FASTPATH_ALL;
  });

  test('显式 0 关单条；开关快照在环境不变时完全一致（单点治理）', () => {
    process.env.AI_FASTPATH_QUERY_GROUNDED = '0';
    expect(fastPathFlags().queryGrounded).toBe(false);
    expect(fastPathFlags().queryGrounded).toBe(false);
    process.env.AI_FASTPATH_QUERY_GROUNDED = 'shadow';
    // 不是布尔开关：写 shadow 不会把 queryGrounded 关掉（falsey 集合只认 0/false/off/no）
    expect(fastPathFlags().queryGrounded).toBe(true);
    delete process.env.AI_FASTPATH_QUERY_GROUNDED;
    const a = fastPathFlags(); const b = fastPathFlags();
    expect(a).toEqual(b);
  });
});

describe('FP-4 零模型查询（计划 + 影子比对）', () => {
  const { planQueryZero, queryZeroMode, queryZeroDatasets, makeToolCall, diffQueryArgs } = require('../../src/modules/ai/service/fastpath/zeroModel');
  const scope = { startDate: '2026-10-01', endDate: '2026-10-31' };

  test('白名单数据集 + 参数齐全 → 生成 query_data 计划；开关模式决定是否接管', () => {
    const planned = planQueryZero({ task: { mode: 'query', targetDatasetId: 'finance-monthly', metric: 'summary', scope },
      activeQuery: {}, bindings: [], message: '上个月支出多少' });
    expect(planned).toEqual({ datasetId: 'finance-monthly', explicit: true,
      args: { datasetId: 'finance-monthly', startDate: '2026-10-01', endDate: '2026-10-31' } });
    // 影子期允许用主体+指标的唯一默认数据集做比对假设（explicit=false，不接管）
    const fallback = planQueryZero({ task: { mode: 'query', targetDatasetId: null, subject: 'finance', metric: 'summary', scope },
      activeQuery: {}, bindings: [], message: '上个月支出多少', allowFallback: true });
    expect(fallback).toMatchObject({ datasetId: 'finance-monthly', explicit: false });
    expect(planQueryZero({ task: { mode: 'query', targetDatasetId: null, subject: 'finance', metric: 'summary', scope },
      activeQuery: {}, bindings: [], message: '上个月支出多少' })).toBeNull();

    // 默认接管（2026-11-25 拍板）；显式 off/shadow 才改变行为
    delete process.env.AI_FASTPATH_QUERY_ZERO_MODE;
    expect(queryZeroMode()).toBe('on');
    process.env.AI_FASTPATH_QUERY_ZERO_MODE = 'shadow';
    expect(queryZeroMode()).toBe('shadow');
    process.env.AI_FASTPATH_QUERY_ZERO_MODE = 'off';
    expect(queryZeroMode()).toBe('off');
    process.env.AI_FASTPATH_QUERY_ZERO_MODE = 'on';
    expect(queryZeroMode()).toBe('on');
    // 默认白名单 = 全部规则数据集；显式列表只认已知项
    delete process.env.AI_FASTPATH_QUERY_ZERO_DATASETS;
    expect([...queryZeroDatasets()].sort()).toEqual(['card-monthlyConsumption', 'finance-daily', 'finance-monthly', 'finance-transactions']);
    process.env.AI_FASTPATH_QUERY_ZERO_DATASETS = 'finance-monthly,card-monthlyConsumption,unknown-dataset';
    expect([...queryZeroDatasets()]).toEqual(['finance-monthly', 'card-monthlyConsumption']);
    // 配置笔误（全非法）回落默认，不静默关闭
    process.env.AI_FASTPATH_QUERY_ZERO_DATASETS = 'not-a-dataset';
    expect([...queryZeroDatasets()].length).toBe(4);
    process.env.AI_FASTPATH_ALL = '0';
    expect(queryZeroMode()).toBe('off');
    delete process.env.AI_FASTPATH_ALL;
    delete process.env.AI_FASTPATH_QUERY_ZERO_MODE;
    delete process.env.AI_FASTPATH_QUERY_ZERO_DATASETS;
  });

  test.each(['只要一句结论', '顺便写一首诗', '我还要一段英文', '只看尾号0001', '只展示前3行'])('未被执行参数覆盖的查询后缀不能接管：%s', suffix => {
    expect(planQueryZero({ task: { mode: 'query', targetDatasetId: 'finance-monthly', metric: 'summary', scope },
      message: `上个月月度收支汇总，${suffix}。` })).toBeNull();
  });

  test('负例：有筛选/多主体/解释类/非白名单/极值数据集 metric 不匹配 → 不接管', () => {
    const base = { task: { mode: 'query', targetDatasetId: 'finance-monthly', metric: 'summary', scope }, bindings: [], message: '上个月支出多少' };
    expect(planQueryZero({ ...base, activeQuery: { filter: '餐饮' } })).toBeNull();
    expect(planQueryZero({ ...base, bindings: [{}] })).toBeNull();
    expect(planQueryZero({ ...base, message: '为什么上个月花这么多' })).toBeNull();
    expect(planQueryZero({ ...base, task: { ...base.task, targetDatasetId: 'card-bills' } })).toBeNull();
    expect(planQueryZero({ ...base, task: { ...base.task, targetDatasetId: 'finance-transactions', metric: 'transactions' } })).toBeNull();
    expect(planQueryZero({ ...base, task: { ...base.task, mode: 'chat' } })).toBeNull();
    expect(planQueryZero({ ...base, task: { ...base.task, comparisonScopes: [scope] } })).toBeNull();
  });

  test('影子比对：只比取数口径；模型多给 filter 单独标记不算不一致', () => {
    const planned = { datasetId: 'finance-monthly', args: { datasetId: 'finance-monthly', startDate: '2026-10-01', endDate: '2026-10-31' } };
    expect(diffQueryArgs({ ...planned.args }, planned.args).same).toBe(true);
    const narrowed = diffQueryArgs({ ...planned.args, filter: '餐饮' }, planned.args);
    expect(narrowed.same).toBe(false);
    expect(narrowed.keys.filter.modelOnly).toBe(true);
    const wrong = diffQueryArgs({ ...planned.args, startDate: '2026-09-01' }, planned.args);
    expect(wrong.same).toBe(false);
    expect(wrong.keys.startDate).toEqual({ model: '2026-09-01', planned: '2026-10-01' });
  });

  test('工具调用外形与模型同构（query_data / prepare_budget）', () => {
    const query = makeToolCall('query', { datasetId: 'finance-monthly', startDate: '2026-10-01', endDate: '2026-10-31' }, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
    expect(query.type).toBe('function');
    expect(query.function.name).toBe('query_data');
    expect(query.id).toMatch(/^fpq_[0-9a-f]{12}$/);
    expect(JSON.parse(query.function.arguments).datasetId).toBe('finance-monthly');
    const budget = makeToolCall('budget', { sourceRef: 'bsrc_aaaaaaaaaaaaaaaa' }, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
    expect(budget.function.name).toBe('prepare_budget');
    expect(budget.id).toMatch(/^fpb_[0-9a-f]{12}$/);
  });
});

describe('FP-6 单笔预算正则直通', () => {
  const { planBudgetRegex } = require('../../src/modules/ai/service/fastpath/zeroModel');
  const { createBudgetSourceCatalog } = require('../../src/modules/ai/service/business/budgetPrepareTools');
  const text = '「吃饭预算」：用途「吃」，1500.00元人民币，周期月，日期2026-11-20，请生成这笔预算草稿。';
  const catalog = (sourceTurn = 1, extra = '') => createBudgetSourceCatalog({
    userTurns: sourceTurn === 1 ? ['前一轮闲聊', text + extra] : [text, '前一轮的预算不要重建'],
    userTurnIds: ['turn-one', 'turn-two'], userTurnDates: ['2026-11-20', '2026-11-20'],
  });

  test('本轮唯一完整预算 → 生成 prepare_budget 计划（8 键齐全）', () => {
    const plan = planBudgetRegex({ message: text, catalog: catalog(1), currentTurn: 1 });
    expect(plan.sourceRef).toMatch(/^bsrc_[a-f0-9]{16}$/);
    expect(plan.args).toEqual({ title: '吃饭预算', budgetType: '吃', budgetAmount: '1500', cycle: '月',
      planDate: '2026-11-20', sourceRef: plan.sourceRef, originalCurrency: 'CNY', bookingChoice: 'native' });
  });

  test('多笔/非本轮/非预算/外币口径 → 各自处置', () => {
    const two = catalog(1, '「购物预算」：用途「买」，100元人民币，周期月，日期2026-11-20。');
    expect(planBudgetRegex({ message: '吃饭和购物两个预算', catalog: two, currentTurn: 1 })).toBeNull();
    expect(planBudgetRegex({ message: '吃饭预算 1500', catalog: catalog(0), currentTurn: 1 })).toBeNull();
    expect(planBudgetRegex({ message: '上个月支出多少', catalog: catalog(1), currentTurn: 1 })).toBeNull();
    // 未被结构化字段覆盖的币种条件交给模型，不靠完整预算字段吞掉剩余诉求。
    const extra = text + '港币不支持就按人民币登记。';
    const ambiguous = catalog(1, '港币不支持就按人民币登记。');
    expect(planBudgetRegex({ message: extra, catalog: ambiguous, currentTurn: 1 })).toBeNull();
  });
});

describe('FP-3 第二批（通用条数句）', () => {
  const { completeGroundedSimple, groundedSecondBatchAnswer, isSecondBatch } = require('../../src/modules/ai/service/fastpath/queryGrounded');

  test('第二批按 matchedRowCount 接管；缺计数不接管', () => {
    const dataset = { datasetId: 'card-bills', title: '信用卡账单', queryMeta: { matchedRowCount: 3, returnedRowCount: 3,
      effectiveScope: { startDate: '2026-11-01', endDate: '2026-11-30' } } };
    expect(isSecondBatch('card-bills')).toBe(true);
    expect(completeGroundedSimple({ datasets: [dataset], message: '我的账单' })).toBe(dataset);
    expect(completeGroundedSimple({ datasets: [{ ...dataset, queryMeta: {} }], message: '我的账单' })).toBeNull();
    expect(completeGroundedSimple({ datasets: [dataset, dataset], message: '我的账单' })).toBeNull();
  });

  test('通用正文只陈述条数与范围，不编造金额', () => {
    const text = groundedSecondBatchAnswer({ datasetId: 'card-bills', title: '信用卡账单',
      queryMeta: { matchedRowCount: 5, returnedRowCount: 3, effectiveScope: { startDate: '2026-11-01', endDate: '2026-11-30' } } });
    expect(text).toContain('2026-11-01 至 2026-11-30');
    expect(text).toContain('共 5 条记录');
    expect(text).toContain('本次展示 3 条');
    expect(text).not.toMatch(/元/);
    expect(groundedSecondBatchAnswer({ datasetId: 'x', title: '结果', queryMeta: { matchedRowCount: 0, returnedRowCount: 0 } }))
      .toContain('没有匹配记录');
  });
});

describe('FP-5 记忆工具即终态', () => {
  const { memoryFinalizeAnswer, isMemoryOnlyRequest, memoryOnlyResidue } =
    require('../../src/modules/ai/service/fastpath/finalize');
  const { createTurnGoals } = require('../../src/modules/ai/service/conversation/turnGoals');

  test('「只有记忆诉求」判据：同句夹带其它提问时**不接管**（不吞掉提问）', () => {
    // 第三轮审计 P1-2：剥离字符类漏「，」时整句被吃掉 → 误判为只有记忆诉求。
    expect(isMemoryOnlyRequest('记住我住北京，顺便说说北京天气')).toBe(false);
    expect(memoryOnlyResidue('记住我住北京，顺便说说北京天气')).toContain('北京天气');
    expect(isMemoryOnlyRequest('记住：FASTPATH 验收标记 A1')).toBe(true);
    expect(isMemoryOnlyRequest('记住我女儿生日是 3 月 5 号')).toBe(true);
    expect(isMemoryOnlyRequest('删掉刚才那条记忆')).toBe(true);
    expect(isMemoryOnlyRequest('记一下')).toBe(true);
  });

  test('话术只陈述回执里真实发生的变更', () => {
    expect(memoryFinalizeAnswer([{ saved: true, path: 'a.md', revision: 'x' }])).toContain('已保存长期记忆：a.md');
    expect(memoryFinalizeAnswer([{ deleted: true, path: 'b.md', revision: 'x' }])).toContain('已删除长期记忆：b.md');
    const partial = memoryFinalizeAnswer([{ partialDeleted: true, saved: true, changed: true, path: 'c.md' }]);
    expect(partial).toContain('已删除原记忆并保存新内容：c.md');
    expect(partial).not.toContain('已保存长期记忆');
  });

  test('回执形状不满足（失败/无路径/changed=false）→ 空串，调用方不短路', () => {
    expect(memoryFinalizeAnswer([])).toBe('');
    expect(memoryFinalizeAnswer([{ saved: true }])).toBe('');
    expect(memoryFinalizeAnswer([{ saved: true, path: 'a.md', changed: false }])).toBe('');
    expect(memoryFinalizeAnswer([{ status: 'error', path: 'a.md' }])).toBe('');
  });

  test('turnGoals：仅记忆写/删且已完成才允许终态；读类/混轮/未完成都不允许', () => {
    const goals = createTurnGoals({ memoryOperation: 'write', actions: [], message: '记住我女儿生日是 3 月 5 号' });
    expect(goals.canFinalizeMemory()).toBe(false); // 尚未完成
    goals.markMemory('memory_write', { saved: true, path: 'a.md' });
    expect(goals.canFinalizeMemory()).toBe(true);

    const read = createTurnGoals({ memoryOperation: 'read', actions: [], message: '读取我的记忆' });
    read.markMemory('memory_read', { status: 'succeeded' });
    expect(read.canFinalizeMemory()).toBe(false);

    const mixed = createTurnGoals({ queryGoals: [{}], memoryOperation: 'write', actions: [], message: '记住这个，顺便查一下上个月支出' });
    mixed.markMemory('memory_write', { saved: true, path: 'a.md' });
    mixed.setQueriesComplete(false);
    expect(mixed.canFinalizeMemory()).toBe(false);
  });

  test('turnGoals：写入失败（error）不算完成', () => {
    const goals = createTurnGoals({ memoryOperation: 'write', actions: [], message: '记住这个' });
    goals.markMemory('memory_write', { status: 'error' }, 'error');
    expect(goals.canFinalizeMemory()).toBe(false);
  });
});

describe('FastPath 注册表', () => {
  const base = () => ({ ...ok(), record: jest.fn(), runners: {} });
  const originalAll = process.env.AI_FASTPATH_ALL;
  const originalCapture = process.env.AI_V4_CAPTURE_IN_CHAT;
  afterEach(() => {
    process.env.AI_FASTPATH_ALL = originalAll;
    process.env.AI_V4_CAPTURE_IN_CHAT = originalCapture;
    if (originalAll === undefined) delete process.env.AI_FASTPATH_ALL;
    if (originalCapture === undefined) delete process.env.AI_V4_CAPTURE_IN_CHAT;
  });

  test('命中且 runner 返回结果 → 返回 { id, result }', async () => {
    const ctx = base();
    ctx.runners.capture = jest.fn(async () => ({ captureCard: { captureId: 'c1' } }));
    const hit = await createFastPathRegistry().tryRun(ctx);
    expect(hit).toEqual({ id: 'capture', hit: { id: 'capture' }, result: { captureCard: { captureId: 'c1' } } });
    expect(ctx.record).not.toHaveBeenCalled();
  });

  test('runner 返回 null（歧义）→ 不接管且不写审计噪音', async () => {
    const ctx = base();
    ctx.runners.capture = jest.fn(async () => null);
    expect(await createFastPathRegistry().tryRun(ctx)).toBeNull();
    expect(ctx.record).not.toHaveBeenCalled();
  });

  test('runner 抛错 → 记 error 审计后回落（fail-open，不比现状差）', async () => {
    const ctx = base();
    ctx.auditPhase = 'v4-capture';
    ctx.runners.capture = jest.fn(async () => { throw Object.assign(new Error('parse failed'), { code: 'AI_V4_CAPTURE_EMPTY' }); });
    expect(await createFastPathRegistry().tryRun(ctx)).toBeNull();
    expect(ctx.record).toHaveBeenCalledWith(expect.objectContaining({ phase: 'v4-capture', toolName: 'capture',
      status: 'error', errorCode: 'AI_V4_CAPTURE_EMPTY' }));
  });

  test('判定函数抛错 → 视为不命中，不影响后续路径', async () => {
    const ctx = base();
    Object.defineProperty(ctx, 'task', { get() { throw new Error('boom'); } });
    expect(await createFastPathRegistry().tryRun(ctx)).toBeNull();
  });

  test('安全开关：默认全开，显式 0 才关；ALL=0 一键全关', async () => {
    delete process.env.AI_FASTPATH_ALL;
    delete process.env.AI_V4_CAPTURE_IN_CHAT;
    delete process.env.AI_FASTPATH_SUPPLEMENT;
    // 不写即启用（2026-11-25 拍板全开）
    expect(pathEnabled('capture')).toBe(true);
    expect(pathEnabled('supplement')).toBe(true);
    process.env.AI_FASTPATH_SUPPLEMENT = '0';
    expect(pathEnabled('supplement')).toBe(false);
    delete process.env.AI_FASTPATH_SUPPLEMENT;
    expect(pathEnabled('supplement')).toBe(true);
    // 一键全关优先于单条开关
    process.env.AI_FASTPATH_ALL = '0';
    process.env.AI_FASTPATH_SUPPLEMENT = '1';
    expect(pathEnabled('capture')).toBe(false);
    expect(pathEnabled('supplement')).toBe(false);
    // 一键全关时即使 runner 存在也不接管
    const ctx = base();
    ctx.runners.capture = jest.fn(async () => ({ captureCard: {} }));
    expect(await createFastPathRegistry().tryRun(ctx)).toBeNull();
  });

  test('FP-7 排在 FP-1 之前：带金额的「重新发起」先试过期草稿；FP-7 选不出时 FP-1 照常接管', async () => {
    process.env.AI_FASTPATH_REISSUE = '1';
    try {
      const ctx = { ...base(), message: '把过期那笔 5 块的重新发起', task: { mode: 'record' }, queryGoals: [], intent: {} };
      ctx.runners.reissue = jest.fn(async () => ({ captureCard: { transactions: [] } }));
      ctx.runners.capture = jest.fn(async () => ({ captureCard: { transactions: [] } }));
      expect(await createFastPathRegistry().tryRun(ctx)).toMatchObject({ id: 'reissue' });
      expect(ctx.runners.capture).not.toHaveBeenCalled();
      ctx.runners.reissue = jest.fn(async () => null);
      expect(await createFastPathRegistry().tryRun(ctx)).toMatchObject({ id: 'capture' });
    } finally { process.env.AI_FASTPATH_REISSUE = '0'; }
  });

  test('FP-7 / FP-8 开关：不写即启用，显式 0 关闭，ALL=0 一并关闭', () => {
    delete process.env.AI_FASTPATH_ALL;
    delete process.env.AI_FASTPATH_REISSUE;
    delete process.env.AI_FASTPATH_RECORD_SWITCH;
    expect(pathEnabled('reissue')).toBe(true);
    expect(pathEnabled('recordSwitch')).toBe(true);
    process.env.AI_FASTPATH_REISSUE = '0';
    process.env.AI_FASTPATH_RECORD_SWITCH = 'off';
    expect(pathEnabled('reissue')).toBe(false);
    expect(pathEnabled('recordSwitch')).toBe(false);
    delete process.env.AI_FASTPATH_REISSUE;
    delete process.env.AI_FASTPATH_RECORD_SWITCH;
    process.env.AI_FASTPATH_ALL = '0';
    expect(pathEnabled('reissue')).toBe(false);
    expect(pathEnabled('recordSwitch')).toBe(false);
  });
});

// ===== FP-7 过期草稿重新发起 / FP-8 分析模式记账指令（PLAN_AI_EXPIRED_DRAFT_REISSUE_20261212）=====
// 本文件只测纯函数；服务级流程（出卡 / 抛授权 / 回落）见 aiV4ChatCapture.test.js。
describe('FP-7 过期草稿重新发起（判定 + 选笔 + 组卡）', () => {
  const { matchReissue, pickExpiredDraft, buildReissueCard, reissueAnswer, reissueCaptureId } =
    require('../../src/modules/ai/service/fastpath/reissue');
  const base = (overrides = {}) => ({ enabled: true, task: { mode: 'chat' }, intent: {}, message: '把过期那笔重新发起',
    pending: null, continuation: null, capabilityOnly: false, queryGoals: [], specialAccounting: SPECIAL, ...overrides });

  test('实机原话（会话 5cf64a0b 三次没有金额的补录请求）→ 接管', () => {
    for (const message of ['豆浆忘记算了 重新算一下', '我是说豆浆忘记算入账本了 重新发起一个草稿 把豆浆存进去',
      '1个过期的不能重新补录了吗？', '这张卡过期了，帮我补上', '那张卡过期了，重新提交一下'])
      expect(matchReissue(base({ message }))).toEqual({ id: 'reissue' });
  });

  test('不是补录的说法不接管：算术 / 查账 / 否定 /「补」的其它词义 / 预算 / 特殊账务 / 外币', () => {
    for (const message of ['重新算一下 3.8+6+5', '把这个月的花销重新算一下', '这个月补录的有几笔', '过期的草稿怎么处理',
      '不用补录了', '那笔别重新发', '补贴补上了吗', '工资补发了500', '购物预算 1500 补录一下', '转账 500 补录一下', '补录一下港币 100'])
      expect(matchReissue(base({ message }))).toBeNull();
  });

  test('上下文不合适时不接管：待补批次 / 续接 / 能力问答 / 查询目标 / 查询任务 / 记忆 / 换题 / 开关关闭', () => {
    expect(matchReissue(base({ pending: { status: 'awaiting_input' } }))).toBeNull();
    expect(matchReissue(base({ continuation: { version: 1 } }))).toBeNull();
    expect(matchReissue(base({ capabilityOnly: true }))).toBeNull();
    expect(matchReissue(base({ queryGoals: [{}] }))).toBeNull();
    expect(matchReissue(base({ task: { mode: 'query' } }))).toBeNull();
    expect(matchReissue(base({ intent: { memoryRequest: true } }))).toBeNull();
    expect(matchReissue(base({ intent: { topicReset: true } }))).toBeNull();
    expect(matchReissue(base({ enabled: false }))).toBeNull();
    expect(matchReissue(base({ message: '   ' }))).toBeNull();
  });

  describe('选笔：唯一才接管', () => {
    const choices = { cards: [{ id: 'card-6042', ref: 'card-6042', alias: '主刷卡', tail: '6042' },
      { id: 'card-9999', ref: 'card-9999', alias: '备用卡', tail: '9999' }],
      categories: [{ id: 'cat-food', ref: 'cat-food', name: '餐饮' }, { id: 'cat-shop', ref: 'cat-shop', name: '购物' }] };
    const draft = (id, overrides = {}) => ({ id, amount: '5', remark: '', categoryId: 'cat-food', accountId: 'card-6042', ...overrides });
    const soya = draft('soya'), book = draft('book', { amount: '45', remark: '买书', categoryId: 'cat-shop', accountId: 'card-9999' });

    test('没有过期草稿 → null', () => {
      expect(pickExpiredDraft({ drafts: [], message: '重新发起', choices })).toBeNull();
      expect(pickExpiredDraft({ drafts: undefined, message: '重新发起', choices })).toBeNull();
    });
    test('只有一笔：不提金额 → 就是它；提了金额必须一致（说了别的金额 = 新记账，交 FP-1）', () => {
      expect(pickExpiredDraft({ drafts: [soya], message: '把过期那笔重新发起', choices })).toBe(soya);
      expect(pickExpiredDraft({ drafts: [soya], message: '把过期那笔 5 块的重新发起', choices, amounts: [{ amount: '5' }] })).toBe(soya);
      expect(pickExpiredDraft({ drafts: [soya], message: '补录一下昨天买菜 30 元', choices, amounts: [{ amount: '30' }] })).toBeNull();
    });
    test('多笔：按金额收窄到唯一 → 接管；金额对不上任何一笔 → null', () => {
      expect(pickExpiredDraft({ drafts: [soya, book], message: '45 那笔重新发起', choices, amounts: [{ amount: '45' }] })).toBe(book);
      expect(pickExpiredDraft({ drafts: [soya, book], message: '88 那笔重新发起', choices, amounts: [{ amount: '88' }] })).toBeNull();
    });
    test('多笔：按原话点到的 备注 / 分类名 / 账户别名 / 尾号 收窄到唯一 → 接管；分不出 → null（不猜）', () => {
      expect(pickExpiredDraft({ drafts: [soya, book], message: '买书那笔补上', choices })).toBe(book);
      expect(pickExpiredDraft({ drafts: [soya, book], message: '购物那笔补上', choices })).toBe(book);
      expect(pickExpiredDraft({ drafts: [soya, book], message: '备用卡那笔补上', choices })).toBe(book);
      expect(pickExpiredDraft({ drafts: [soya, book], message: '尾号6042那笔补上', choices })).toBe(soya);
      expect(pickExpiredDraft({ drafts: [soya, book], message: '把过期那笔重新发起', choices })).toBeNull();
      expect(pickExpiredDraft({ drafts: [soya, draft('coffee')], message: '餐饮那笔补上', choices })).toBeNull();
    });
  });

  describe('组卡：与 FP-1 的 captureCard 同一结构', () => {
    const choices = { cards: [{ id: 'card-6042', ref: 'card-6042', name: '中国工商银行·借记卡·尾号6042', tail: '6042' }],
      categories: [{ id: 'cat-food', ref: 'cat-food', name: '餐饮' }] };
    const expired = { id: 'draft-1', direction: 0, amount: '5', currency: 'CNY', transDate: '2026-12-12',
      categoryId: 'cat-food', accountId: 'card-6042', payMethod: '银行卡', remark: '豆浆' };
    const build = (draft = expired, captureId = '11111111-2222-4333-8444-555555555555') => buildReissueCard({ draft, choices,
      conversationId: 'conv-1', requestId: 'req-1', captureId, clock: () => new Date('2026-12-12T06:00:00Z') });

    test('原字段原样带出，可确认', () => {
      const card = build();
      expect(Object.keys(card)).toEqual(['version', 'captureId', 'conversationId', 'turnId', 'status', 'createdAt', 'transactions', 'choices']);
      expect(card).toMatchObject({ version: 1, captureId: '11111111-2222-4333-8444-555555555555', conversationId: 'conv-1',
        turnId: 'req-1', status: 'open', createdAt: '2026-12-12T06:00:00.000Z', choices });
      expect(card.transactions).toEqual([{ fields: { amount: '5', direction: 0, transDate: '2026-12-12', categoryRef: 'cat-food',
        accountRef: 'card-6042', payMethod: '银行卡', remark: '豆浆', categoryHint: '餐饮', accountHint: '中国工商银行·借记卡·尾号6042',
        categoryName: '餐饮', accountName: '中国工商银行·借记卡·尾号6042' }, missing: [], errors: [], complete: true }]);
      expect(reissueAnswer(card)).toBe('已重新发起这笔过期的草稿，请在下方卡片核对后确认入账。\n1. 支出 5 元，日期 2026-12-12，中国工商银行·借记卡·尾号6042');
    });
    test('账户/分类已被删除或停用 → 留空让用户重选（不猜）', () => {
      const card = build({ ...expired, accountId: 'card-gone', categoryId: null });
      expect(card.transactions[0].fields).toMatchObject({ accountRef: null, accountName: null, categoryRef: null, categoryName: null });
      expect(card.transactions[0].missing).toEqual(['分类', '账户']);
      expect(card.transactions[0].complete).toBe(false);
      expect(reissueAnswer(card)).toContain('还缺：分类、账户');
    });
    test('captureId 由草稿 id 确定性派生：同一草稿同一张卡，不同草稿不同卡，UUID v4 形态', () => {
      const again = reissueCaptureId('draft-1');
      expect(again).toBe(reissueCaptureId('draft-1'));
      expect(again).not.toBe(reissueCaptureId('draft-2'));
      expect(again).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    });
    test('缺草稿或 captureId → 不组卡', () => {
      expect(build(null)).toBeNull();
      expect(build(expired, null)).toBeNull();
    });
  });
});

describe('FP-8 分析/闲聊模式下的明确记账指令', () => {
  const { matchRecordSwitch, RECORD_DIRECTIVE } = require('../../src/modules/ai/service/fastpath/recordSwitch');
  const base = (overrides = {}) => ({ ...ok(), message: '帮我记一下：豆浆 5 元', relaxedMode: true, mode: 'analysis', ...overrides });

  test('分析 / 闲聊模式 + 明确记账指令 → 接管', () => {
    for (const message of ['帮我记一下：豆浆 5 元，工商银行信用卡付的', '记一笔：午饭 30', '豆浆 5 元帮我入账', '补录一下昨天买菜 30 元'])
      expect(matchRecordSwitch(base({ message }))).toEqual({ id: 'recordSwitch' });
    expect(matchRecordSwitch(base({ mode: 'chat' }))).toEqual({ id: 'recordSwitch' });
  });
  test('没有明确指令的陈述句不接管（FP-1「分析模式不接管」的既有契约不变）', () => {
    for (const message of ['今天买菜花了 3.8 吃午饭花了6块 买了杯豆浆 5块钱；用的工商银行信用卡付的',
      '买菜花了 3.8；喝茶花了 38；买水果 2.5 记下去；都是用的工商银行信用卡 6036付的'])
      expect(matchRecordSwitch(base({ message }))).toBeNull();
  });
  test('FP-1 的其余门槛逐项仍然必要', () => {
    expect(matchRecordSwitch(base({ message: '帮我记一下今天买菜' }))).toBeNull();            // 没有金额
    expect(matchRecordSwitch(base({ queryGoals: [{}] }))).toBeNull();
    expect(matchRecordSwitch(base({ pending: { status: 'awaiting_input' } }))).toBeNull();
    expect(matchRecordSwitch(base({ continuation: { version: 1 } }))).toBeNull();
    expect(matchRecordSwitch(base({ message: '帮我记一下购物预算 1500' }))).toBeNull();
    expect(matchRecordSwitch(base({ message: '帮我记一下转账 500' }))).toBeNull();
    expect(matchRecordSwitch(base({ intent: { memoryRequest: true } }))).toBeNull();
    expect(matchRecordSwitch(base({ intent: { topicReset: true } }))).toBeNull();
    expect(matchRecordSwitch(base({ message: '帮我记一下港币 100' }))).toBeNull();
    expect(matchRecordSwitch(base({ capabilityOnly: true }))).toBeNull();
    expect(matchRecordSwitch(base({ enabled: false }))).toBeNull();
  });
  test('操作 / 业务模式不由 FP-8 接管（FP-1 直接出卡）', () => {
    expect(matchRecordSwitch(base({ relaxedMode: false }))).toBeNull();
    expect(matchRecordSwitch(base({ openMode: false, relaxedMode: false, mode: undefined }))).toBeNull();
  });
  test('指令词表收得窄：不带金额的追问、工具性说法不算', () => {
    expect(RECORD_DIRECTIVE.test('记下去')).toBe(false);
    expect(RECORD_DIRECTIVE.test('记一笔')).toBe(true);
  });
});
