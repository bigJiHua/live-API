// PLAN_AI_V4_CHAT_CAPTURE_20261122：V3 对话内记账链路改造为 V4 确定性管道。
// 断言目标：业务模式新建交易陈述轮短路模型证据循环（一次 provider 调用出 captureCard）；
// V4 语义提取失败 fail-open 降级回 V3 原模型循环；开关关闭/非记账轮不短路。
jest.mock('../../src/common/config/db', () => ({ execute: jest.fn(() => { throw new Error('Public DB forbidden'); }), getConnection: jest.fn(() => { throw new Error('Public DB forbidden'); }) }));
jest.mock('../../src/modules/ai/service/core/deepseek', () => ({ deepseekChat: jest.fn(() => { throw new Error('Real provider forbidden'); }) }));
const publicDb = require('../../src/common/config/db');
const { deepseekChat } = require('../../src/modules/ai/service/core/deepseek');
const crypto = require('crypto');
const { createV3Service } = require('../../src/modules/ai/service/orchestration/v3Service');
const { analyzeTransactionAmounts: analyzeRemarkAmounts } = require('../../src/modules/ai/v4/extract');

test('明确引用的备注跟随各自金额，不把备注内的数字计作第三笔', () => {
  const result = analyzeRemarkAmounts('现金支出：午餐 0.11 元，备注「界面实测午餐，订单300元」；咖啡 0.11 元，备注“界面实测咖啡”。', { captureRemarks: true });
  expect(result.amounts.map(item => item.amount)).toEqual(['0.11', '0.11']);
  expect(result.remarks).toEqual(['界面实测午餐，订单300元', '界面实测咖啡']);
});

test.each(['午餐 10 元和咖啡 20 元，备注「不明确是哪一笔」', '午餐 10 元，备注「甲」，备注「乙」'])
  ('备注不能唯一归属时不猜：%s', message => {
    expect(analyzeRemarkAmounts(message, { captureRemarks: true }).remarks.every(remark => remark === '')).toBe(true);
  });
const { createPreviewStore } = require('../../src/modules/ai/service/query/analysisPreviews');
const { AiError } = require('../../src/modules/ai/service/core/errors');
const id = () => crypto.randomUUID();
const now = () => new Date('2026-11-21T10:30:00Z');
const final = output => ({ role: 'assistant', content: JSON.stringify({ answer: '请核对', proposal: null, ...output }) });
const call = (name, args, suffix = '') => ({ id: 'call_' + id() + suffix, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const calls = (...toolCalls) => ({ role: 'assistant', content: null, tool_calls: toolCalls });
const toolRefs = providerCall => {
  const messages = providerCall[1] || [];
  const toolMsgs = messages.filter(m => m && m.role === 'tool');
  const parsedList = toolMsgs.map(toolMsg => {
    const rawContent = typeof toolMsg.content === 'string' ? toolMsg.content : JSON.stringify(toolMsg.content);
    try { return JSON.parse(rawContent); } catch (error) { return {}; }
  });
  return { cards: parsedList.flatMap(parsed => parsed.choices?.cards || []),
    categories: parsedList.flatMap(parsed => parsed.choices?.categories || []) };
};
// V4 parse 的响应形态：deepseekChatStream 聚合结果 message.content + 顶层 usage（与 V3 providerUsage 同口径）。
const v4Parse = (items, usage) => ({ message: { content: JSON.stringify(items) }, ...(usage ? { usage } : {}) });

function fixture(options = {}) {
  const scripted = [];
  let round = 0;
  let activeBudget = null;
  const history = [], audits = [], appended = [], savedReceipts = [];
  // 可替换候选卡（真实机用户 81 张卡、含尾号 6036 的信用卡；默认用两张示例卡）。
  const candidateCards = options.cards || [
    { id: 'card-6042', alias: '主刷卡', card_type: 'debit', last4_no: '6042', bankRef: 'bank-icbc', bankName: '中国工商银行' },
    { id: 'card-9999', alias: '备用卡', card_type: 'credit', last4_no: '9999', bankRef: 'bank-cmb', bankName: '中国招商银行' }];
  const conversationId = id();
  // 可替换分类 / 银行候选（2026-12-12 识别准确度用例需要带备注、带卡组织的真实形态）。
  const categories = options.categories || [
    { id: 'cat-shop', name: '购物', type: 'expense', remark: '' },
    { id: 'cat-food', name: '餐饮', type: 'expense', remark: '' },
    { id: 'cat-salary', name: '工资', type: 'income', remark: '' }];
  const banks = options.banks || [{ id: 'bank-icbc', name: '中国工商银行', type: 'bank' },
    { id: 'bank-cmb', name: '中国招商银行', type: 'bank' }];
  const conn = { beginTransaction: jest.fn(async () => {}), commit: jest.fn(async () => {}), rollback: jest.fn(async () => {}), release: jest.fn(), execute: jest.fn(async () => [{ affectedRows: 1 }]) };
  const previewsById = new Map();
  const executor = { getConnection: jest.fn(async () => conn), execute: jest.fn(async (sql, params) => {
    // V4 chatCapture 候选直查（choices.js）：card_base / bus_category。
    if (sql.includes('FROM card_base')) return [[...candidateCards]];
    if (sql.includes('FROM bus_category')) {
      // 银行分类是独立的一组（type='bank'），分类清单不受行数窗口限制。
      if (sql.includes("type = 'bank'")) return [[...banks]];
      return [[...categories]];
    }
    if (sql.startsWith('UPDATE ai_analysis_preview SET payload = \'expired\'')) return [{ affectedRows: 0 }];
    if (sql.startsWith('INSERT INTO ai_analysis_preview')) {
      const [pid, user_id, digest, payload, created_at, expires_at] = params;
      previewsById.set(pid, { id: pid, user_id, digest, payload, created_at, expires_at, approved_at: null }); return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('SELECT id, user_id, digest')) { const row = previewsById.get(params[0]); return [[...(row && row.user_id === params[1] ? [row] : [])]]; }
    if (sql.startsWith('UPDATE ai_analysis_preview SET approved_at')) { const row = previewsById.get(params[1]); if (row) row.approved_at = params[0]; return [{ affectedRows: 1 }]; }
    if (sql.startsWith('UPDATE ai_analysis_preview SET request_id')) { const row = previewsById.get(params[1]); if (!row || row.request_id) return [{ affectedRows: 0 }]; row.request_id = params[0]; return [{ affectedRows: 1 }]; }
    return [{ affectedRows: 1 }];
  }) };
  const state = { config: { mode: 'deepseek', dataSource: 'user-readonly', baseUrl: 'https://api.example.com', model: 'replay-model', apiKey: 'fixture', dailyProviderLimit: 100,
    maxProviderCalls: options.maxProviderCalls }, connectionId: id(),
    businessPolicy: { enabled: true, domains: ['finance', 'card'], actions: ['transaction.create'] },
    conversationStore: { open: jest.fn(async () => ({ id: conversationId, history, latestDraftId: null })), session: jest.fn(async () => ({ id: conversationId })),
      append: jest.fn(async (_, __, payload) => {
        appended.push(payload);
        if (payload.message) history.push({ role: 'user', content: payload.message, turnId: payload.requestId, sourceDate: '2026-11-21' });
        history.push({ role: 'assistant', content: payload.answer, turnId: payload.requestId });
      }),
      appendFailure: jest.fn(async (_, __, payload) => history.push({ role: 'user', content: payload.message, turnId: payload.requestId, sourceDate: '2026-11-21' },
        { role: 'assistant', content: payload.notice, turnId: payload.requestId, failure: { requestId: payload.requestId, code: payload.errorCode } })) },
    requestGuard: { run: jest.fn(async (_, request, work) => {
      const budget = { requestId: request.requestId, calls: 0, check: jest.fn(), tool: jest.fn(),
        invoke: async fn => { if (++budget.calls > request.maxProviderCalls) throw new AiError('预算', 502, 'AI_PROVIDER_CALL_LIMIT'); return fn(); } };
      activeBudget = budget;
      return work(budget);
    }),
    // 忠实模拟真实 UPDATE 的 provider_calls=? 条件：回执里的 providerCalls 必须等于闸门真实计数。
    // 2026-11-22 实机 16:53：V4 语义提取绕过了闸门（库里 provider_calls=0，回执写 1）→
    // 匹配 0 行 → AI_RECEIPT_UNAVAILABLE 整笔回滚 → captureCard 从未送达用户。
    saveV3Recovery: jest.fn(async (_, __, ___, value) => {
      const counted = activeBudget ? activeBudget.calls : 0;
      savedReceipts.push(value);
      if (!value || value.request?.providerCalls !== counted) {
        throw new AiError('AI 草稿回执未保存，本次创建已回滚', 409, 'AI_RECEIPT_UNAVAILABLE');
      }
    }) } };
  const raw = { scope: { domains: ['finance'], startDate: '2026-11-01', endDate: '2026-11-21' }, asOf: now().toISOString(),
    choices: { cards: [{ id: 'internal-card-6042', name: '主刷卡', type: 'debit', bankName: '中国工商银行', tail: '6042' },
      { id: 'internal-card-9999', name: '备用卡', type: 'credit', bankName: '中国招商银行', tail: '9999' }],
      categories: [{ id: 'internal-cat-shop', name: '购物', type: 'expense' }, { id: 'internal-cat-food', name: '餐饮', type: 'expense' }],
      todos: [], funds: [], fixedAssets: [], moods: [] }, datasets: [] };
  const repository = { query: jest.fn(async (_, scope) => ({ ...raw, scope })) };
  const grants = { requireCoverage: jest.fn(options.requireCoverage || (async () => {})) };
  const proposals = { create: jest.fn(async (_, input, connection) => ({ id: id(), ...input, status: 'pending', version: 1, connection })), get: jest.fn() };
  const provider = jest.fn(async (...args) => {
    const next = scripted[round] ?? scripted[scripted.length - 1];
    round += 1;
    if (!next) throw new Error('Unexpected provider call');
    if (typeof next === 'function') return next(...args);
    return structuredClone(next);
  });
  const legacy = { getRuntime: () => state, prepareTransactionProposal: jest.fn(async (_, fields, metadata) => ({ preparedDraft: { ...fields, ...metadata } })),
    persistTransactionBatch: jest.fn(async (_, items, options) => {
      const artifacts = items.map(item => ({ draft: { id: id(), ...item.preparedDraft, status: 'pending', version: 1 } }));
      const built = options.buildResult(artifacts); await options.assertAuthorization(conn);
      await state.conversationStore.append('owner', conversationId, built.appendPayload, conn);
      await state.requestGuard.saveV3Recovery(conn, 'owner', options.budget.requestId, built.result); return built.result;
    }) };
  const service = createV3Service({ legacyService: legacy, businessService: {}, executor,
    repository, previews: createPreviewStore({ executor, now: () => now().getTime() }), proposals, provider, grants,
    callLog: { record: entry => audits.push(entry) }, now });
  const send = (message, responses, options = {}) => {
    scripted.length = 0; scripted.push(...responses, responses.at(-1)); round = 0;
    return service.chat('owner', { requestId: id(), message, conversationId, consent: true,
      ...(options.mode ? { mode: options.mode } : {}) });
  };
  return { service, send, state, raw, provider, legacy, audits, appended, history, conversationId, savedReceipts,
    budget: () => activeBudget };
}

const captureUsage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };

test('原会话双笔备注分别进入 V4 回执和恢复数据', async () => {
  const f = fixture();
  const message = '记两笔今天（2026年11月27日）的现金支出：午餐 0.11 元，备注「界面实测午餐」；咖啡 0.22 元，备注「界面实测咖啡」。请分成两笔记账。';
  const result = await f.send(message, [v4Parse([{ amount: '0.33', direction: 0, transDate: null,
    categoryHint: null, accountHint: null, payMethod: '现金' }], captureUsage)], { mode: 'operate' });
  const expected = [['0.11', '界面实测午餐'], ['0.22', '界面实测咖啡']];
  expect(result.captureCard.transactions.map(({ fields }) => [fields.amount, fields.remark])).toEqual(expected);
  expect(f.savedReceipts.at(-1).captureCard.transactions.map(({ fields }) => [fields.amount, fields.remark])).toEqual(expected);
});

test('V4 短路①：记账原话字段齐 → 一次 provider 调用出 captureCard，不跑 V3 门循环', async () => {
  const f = fixture();
  const result = await f.send('今天买了个鸭子 38.62 元，用工商银行借记卡 6042，分类购物。', [
    v4Parse([{ amount: '38.62', direction: 0, transDate: '2026-11-21', categoryHint: '购物', accountHint: '6042', payMethod: '银行卡' }], captureUsage)]);
  expect(f.provider).toHaveBeenCalledTimes(1);
  expect(result.captureCard).toBeTruthy();
  expect(result.captureCard.version).toBe(1);
  expect(result.captureCard.status).toBe('open');
  expect(result.captureCard.conversationId).toBe(f.conversationId);
  expect(result.captureCard.transactions).toHaveLength(1);
  expect(result.captureCard.transactions[0].complete).toBe(true);
  expect(result.captureCard.transactions[0].missing).toEqual([]);
  expect(result.captureCard.transactions[0].fields).toMatchObject({ amount: '38.62', direction: 0,
    transDate: '2026-11-21', categoryRef: 'cat-shop', accountRef: 'card-6042', payMethod: '银行卡' });
  expect(result.captureCard.choices.cards[0]).toMatchObject({ ref: 'card-6042', name: '中国工商银行·借记卡·尾号6042',
    bankRef: 'bank-icbc', bankName: '中国工商银行', cardType: 'debit', cardTypeName: '借记卡', tail: '6042', alias: '主刷卡' });
  expect(result.captureCard.choices.categories[0]).toMatchObject({ ref: 'cat-shop', name: '购物' });
  // 银行是分类项：单独成组给出（ref=分类ID，name=银行名，两者分开）
  expect(result.captureCard.choices.banks[0]).toMatchObject({ ref: 'bank-icbc', name: '中国工商银行', type: 'bank' });
  expect(result.captureCard.choices.cardTypes.map(row => row.name)).toEqual(['借记卡', '信用卡']);
  expect(result.answer).toContain('请在下方卡片核对后确认入账');
  // 2026-12-12：提示词带用户分类表（闭集选择）→ 版本号随之升级（v4-capture-v4）。
  expect(result.promptVersion).toBe('v4-capture-v4');
  expect(result.request.providerCalls).toBe(1);
  expect(result.request.usage.total_tokens).toBe(120);
  expect(f.audits.filter(entry => entry.phase === 'provider')).toEqual([
    expect.objectContaining({ toolName: 'v4-capture', status: 'ok', usage: expect.objectContaining({ total_tokens: 120 }) })]);
  expect(result.draft).toBeUndefined();
  expect(result.datasets).toEqual([]);
  expect(f.legacy.prepareTransactionProposal).not.toHaveBeenCalled();
  expect(f.audits.some(entry => entry.phase === 'v4-capture' && entry.status === 'ok')).toBe(true);
  // 卡片本体随 meta.business.captureCard 落库（历史恢复经 mapMessageRow 整体透传）。
  expect(f.appended[0].business.captureCard.captureId).toBe(result.captureCard.captureId);
  expect(f.appended[0].business.captureCard.transactions[0].fields.accountRef).toBe('card-6042');
  expect(f.appended[0].message).toBe('今天买了个鸭子 38.62 元，用工商银行借记卡 6042，分类购物。');
  expect(f.appended[0].answer).toContain('请在下方卡片核对后确认入账');
});

test('V4 短路②：缺日期/账户 → missing 明确，answer 带「还缺」指引', async () => {
  const f = fixture();
  const result = await f.send('买了个鸭子 38.62 元。', [
    v4Parse([{ amount: '38.62', direction: 0, transDate: null, categoryHint: '购物', accountHint: null, payMethod: null }], captureUsage)]);
  // 2026-11-25 第三轮审计 P1：支付方式**必填**（与 financialWorkflow / 前端卡片一致），
  // 模型没给支付方式时也要进 missing（此前卡片显示「✓ 可确认」、confirm 必 409）。
  expect(result.captureCard.transactions[0].missing).toEqual(['日期', '账户', '支付方式']);
  expect(result.captureCard.transactions[0].complete).toBe(false);
  expect(result.answer).toContain('还缺：日期、账户、支付方式');
  expect(f.provider).toHaveBeenCalledTimes(1);
});

test('V4 日期①（2026-11-25 确定性提取）：原话「昨天」→ 服务器填日期并纠正模型乱填', async () => {
  const f = fixture();
  const result = await f.send('昨天买了个鸭子 38.62 元，用工商银行借记卡 6042，分类购物。', [
    v4Parse([{ amount: '38.62', direction: 0, transDate: '2026-11-01', categoryHint: '购物', accountHint: '6042', payMethod: '银行卡' }], captureUsage)]);
  expect(result.captureCard.transactions[0].fields.transDate).toBe('2026-11-20');
  expect(result.captureCard.transactions[0].complete).toBe(true);
});

test('V4 日期②：只写「4 号」没有月份 → 不猜，日期进 missing（ask_user 口径保持）', async () => {
  const f = fixture();
  const result = await f.send('4号买菜花了38元。', [
    v4Parse([{ amount: '38', direction: 0, transDate: '2026-11-04', categoryHint: '购物', accountHint: null, payMethod: null }], captureUsage)]);
  expect(result.captureCard.transactions[0].fields.transDate).toBeNull();
  expect(result.captureCard.transactions[0].missing).toContain('日期');
});

test('V4 金额①：中文数字与「块/毛」省略单位 → 服务器按原话取金额', async () => {
  const f = fixture();
  const result = await f.send('买菜花了三十八元，用工商银行借记卡 6042。', [
    v4Parse([{ amount: '3.8', direction: 0, transDate: null, categoryHint: '购物', accountHint: '6042', payMethod: '银行卡' }], captureUsage)]);
  expect(result.captureCard.transactions[0].fields.amount).toBe('38');
});

test('V4 金额②：模型一笔都没认出来，服务器仍按原话金额出卡（不再直接降级 V3）', async () => {
  const f = fixture();
  const result = await f.send('买菜花了38元。', [v4Parse([], captureUsage)]);
  expect(result.captureCard.transactions).toHaveLength(1);
  expect(result.captureCard.transactions[0].fields).toMatchObject({ amount: '38', direction: 0 });
  expect(result.captureCard.transactions[0].missing).toContain('账户');
  expect(f.provider).toHaveBeenCalledTimes(1);
});

describe('V4 金额可靠性：正确模型、空模型与错误合并都保留明确的真实笔数', () => {
  const scenarios = [
    { message: '买菜20，打车30，买衣服50', expected: ['20', '30', '50'] },
    { message: '买冰箱6036元，买菜38元，用工商信用卡6036付的', expected: ['6036', '38'] },
    { message: '昨天买电脑花了1,200元', expected: ['1200'] },
    { message: '买菜20，打车20，买衣服40', expected: ['20', '20', '40'] },
    { message: '买菜20，打车30，合计50', expected: ['20', '30'] },
  ];
  for (const scenario of scenarios) {
    test.each(['correct', 'empty', 'merged'])('%s：' + scenario.message, async model => {
      const f = fixture({ cards: [{ id: 'card-6036', alias: '主刷卡', card_type: 'credit', last4_no: '6036',
        bankRef: 'bank-icbc', bankName: '中国工商银行' }] });
      const modelAmounts = model === 'correct' ? scenario.expected : model === 'empty' ? [] : ['999'];
      const result = await f.send(scenario.message, [v4Parse(modelAmounts.map(amount => ({ amount, direction: 1,
        transDate: null, categoryHint: null, accountHint: '工商信用卡6036', payMethod: '银行卡' })), captureUsage)]);
      expect(result.captureCard.transactions.map(txn => txn.fields.amount)).toEqual(scenario.expected);
      expect(result.captureCard.transactions.every(txn => txn.fields.direction === 0)).toBe(true);
      expect(f.provider).toHaveBeenCalledTimes(1);
      expect(f.legacy.prepareTransactionProposal).not.toHaveBeenCalled();
      if (scenario.message.includes('昨天')) expect(result.captureCard.transactions[0].fields.transDate).toBe('2026-11-20');
    });
  }
  test('明确汇总与明细不一致时保留明细并提示核对，不虚构第三笔', async () => {
    const f = fixture();
    const result = await f.send('买菜20，打车30，一共60', [v4Parse([], captureUsage)]);
    expect(result.captureCard.transactions.map(txn => txn.fields.amount)).toEqual(['20', '30']);
    expect(result.answer).toContain('逐笔金额合计为 50 元');
    expect(result.answer).toContain('原话汇总 60 元');
    expect(f.provider).toHaveBeenCalledTimes(1);
  });
  test('模型把汇总放在首笔时，保留明细各自分类与支付方式而不向前错贴', async () => {
    const f = fixture();
    const result = await f.send('一共50，购物20元微信，餐饮30元现金', [v4Parse([
      { amount: '50', direction: 0, categoryHint: null, payMethod: null },
      { amount: '20', direction: 0, categoryHint: '购物', payMethod: '微信' },
      { amount: '30', direction: 0, categoryHint: '餐饮', payMethod: '现金' },
    ], captureUsage)]);
    expect(result.captureCard.transactions.map(txn => [txn.fields.amount, txn.fields.categoryRef, txn.fields.payMethod]))
      .toEqual([['20', 'cat-shop', '微信'], ['30', 'cat-food', '现金']]);
  });
  test('畸形数字分隔不会被服务器强制接管成1元和20元两笔', async () => {
    const { createChatCaptureBridge } = require('../../src/modules/ai/v4/chatCapture');
    const provider = jest.fn(async () => v4Parse([{ amount: '120', direction: 0 }], captureUsage));
    const bridge = createChatCaptureBridge({ provider, executor: { execute: async () => [[]] }, now });
    await expect(bridge.tryCapture({ userId: 'owner', message: '买电脑花了1,20元', config: {} }))
      .rejects.toMatchObject({ code: 'AI_V4_AMOUNT_AMBIGUOUS' });
  });
});

test('V4 分类①：模型没给 hint，原话里只有唯一分类名 → 服务器命中该分类', async () => {
  const f = fixture();
  const result = await f.send('昨天购物花了38元，用工商银行借记卡 6042。', [
    v4Parse([{ amount: '38', direction: 0, transDate: null, categoryHint: null, accountHint: '6042', payMethod: '银行卡' }], captureUsage)]);
  expect(result.captureCard.transactions[0].fields).toMatchObject({ categoryRef: 'cat-shop', categoryName: '购物' });
});

test('V4 短路③：多笔原话 → captureCard.transactions 多笔', async () => {
  const f = fixture();
  const result = await f.send('今天买菜 30 元微信，中午吃饭 15 元现金。', [
    v4Parse([{ amount: '30', direction: 0, transDate: '2026-11-21', categoryHint: null, accountHint: null, payMethod: '微信' },
      { amount: '15', direction: 0, transDate: '2026-11-21', categoryHint: null, accountHint: null, payMethod: '现金' }], captureUsage)]);
  expect(result.captureCard.transactions).toHaveLength(2);
  expect(result.captureCard.transactions[0].fields.payMethod).toBe('微信');
  expect(result.captureCard.transactions[1].fields.payMethod).toBe('现金');
  expect(result.answer).toContain('已识别 2 笔收支');
});

test('V4 短路③b（实机 258cc419 轮修复）：省略单位的多笔原话接管出卡', async () => {
  const f = fixture();
  const result = await f.send('买菜花了 3.8；喝茶花了 38；买水果 2.5 记下去；都是用的工商银行信用卡 6036付的', [
    v4Parse([{ amount: '3.8', direction: 0, transDate: null, categoryHint: '买菜', accountHint: '工商银行 6036', payMethod: '银行卡' },
      { amount: '38', direction: 0, transDate: null, categoryHint: '喝茶', accountHint: '工商银行 6036', payMethod: '银行卡' },
      { amount: '2.5', direction: 0, transDate: null, categoryHint: null, accountHint: '工商银行 6036', payMethod: '银行卡' }], captureUsage)]);
  expect(result.captureCard).toBeTruthy();
  expect(result.captureCard.transactions).toHaveLength(3);
  expect(result.captureCard.transactions.map(txn => txn.fields.amount)).toEqual(['3.8', '38', '2.5']);
  // fixture 候选尾号 6042/9999 不含 6036 → 账户不命中进 missing 由用户补
  expect(result.captureCard.transactions[0].fields.accountRef).toBeNull();
  expect(result.captureCard.transactions[0].missing).toContain('日期');
  expect(result.answer).toContain('还缺');
  expect(f.provider).toHaveBeenCalledTimes(1);
});

test('V4 短路③d：hint 命中的分类与本笔方向矛盾 → 不预填，分类进 missing 由用户按方向选', async () => {
  const f = fixture();
  const result = await f.send('今天发了工资，买了个鸭子 38.62 元。', [
    v4Parse([{ amount: '38.62', direction: 0, transDate: '2026-11-22', categoryHint: '工资', accountHint: null, payMethod: null }], captureUsage)]);
  // 唯一的「工资」分类是 income，但本笔 direction=0 支出 → 方向矛盾不预填
  expect(result.captureCard.transactions[0].fields.categoryRef).toBeNull();
  expect(result.captureCard.transactions[0].fields.categoryName).toBeNull();
  expect(result.captureCard.transactions[0].missing).toContain('分类');
  expect(f.provider).toHaveBeenCalledTimes(1);
});

test('V4 短路③c：日期数字不是金额候选——「帮我记一下 4 号那笔钱」不短路（ask_user 保底保持）', async () => {
  const f = fixture();
  await f.send('帮我记一下 4 号那笔钱。', [final({ answer: '「4 号」指的是哪个月的 4 号？', ask_user: {
    question: '「4 号」指的是哪个月的 4 号？', allowFreeText: true,
    options: [{ id: 'A', label: '本月（2026-11-04）', detail: '' }, { id: 'B', label: '上月（2026-10-04）', detail: '' }] } })]);
  expect(f.provider.mock.calls.length).toBeGreaterThan(1);
  expect(f.audits.some(entry => entry.phase === 'v4-capture')).toBe(false);
  expect(f.audits.at(-1)?.phase).toBe('ask-issue');
});

test('V4 短路④：模型输出不是 JSON → 服务器按原话金额出卡，不降级 V3（parseFallback 留审计）', async () => {
  const f = fixture();
  const v4Bad = { message: { content: '抱歉，我无法按该格式输出。' } };
  const result = await f.send('2026-11-21 买了只鸭子 38.62 元，工商银行借记卡6042，分类购物', [v4Bad]);
  expect(result.captureCard).toBeTruthy();
  expect(result.captureCard.transactions[0].fields).toMatchObject({ amount: '38.62', direction: 0, transDate: '2026-11-21' });
  expect(result.captureCard.transactions[0].missing).toContain('分类');
  expect(f.provider).toHaveBeenCalledTimes(1);
  expect(f.audits.some(entry => entry.phase === 'v4-capture' && entry.status === 'ok'
    && entry.response?.parseFallback === true)).toBe(true);
});

test('V4 短路④b：供应商/网络错误仍 fail-open 降级 V3，原模型循环出草稿', async () => {
  const f = fixture();
  const result = await f.send('2026-11-21 买了只鸭子 38.62 元，工商银行借记卡6042，分类购物', [
    () => { throw new Error('provider down'); },
    calls(call('list_choices', { domain: 'finance', group: 'categories', direction: 'expense' }),
      call('list_choices', { domain: 'finance', group: 'cards' })),
    (...providerCall) => { const refs = toolRefs(providerCall); const shop = refs.categories.find(row => row.name === '购物');
      const card = refs.cards.find(row => row.tail === '6042');
      return final({ answer: '草稿好了：2026-11-21 超市 38.62 元。请核对确认，确认前不会入账。',
        proposal: { kind: 'transaction.create', fields: { direction: 0, amount: '38.62', currency: 'CNY', transDate: '2026-11-21',
          categoryRef: shop.ref, accountRef: card.ref, payMethod: '银行卡', remark: '买鸭子' }, evidence: null } }); }]);
  expect(result.captureCard).toBeUndefined();
  expect(result.draft).toBeTruthy();
  expect(f.audits.some(entry => entry.phase === 'v4-capture' && entry.status === 'error')).toBe(true);
  expect(f.provider.mock.calls.length).toBeGreaterThanOrEqual(2);
});

test.each([
  ['记账附带解释', '2026-11-21 买了只鸭子 38.62 元，工商银行借记卡6042，分类购物。再解释一下草稿和正式入账的区别。',
    '草稿留待核对，只有你明确提交才会写入账本。'],
  ['同轮更正金额', '2026-11-21 买了只鸭子花了18.62元，不对，实际是38.62元，用工商银行借记卡6042，分类购物。',
    '按更正后的金额核对这一笔。'],
])('V4 提取声明需要继续编排时不抢占整轮：%s', async (_, message, answer) => {
  const f = fixture({ maxProviderCalls: 3 });
  const result = await f.send(message, [
    { message: { content: JSON.stringify({ route: 'conversation' }) }, usage: captureUsage },
    calls(call('list_choices', { domain: 'finance', group: 'categories', direction: 'expense' }),
      call('list_choices', { domain: 'finance', group: 'cards' })),
    (...providerCall) => {
      expect(providerCall[2]).toEqual([]);
      expect(providerCall[3].json).toBe(true);
      const refs = toolRefs(providerCall);
      return final({ answer, proposal: { kind: 'transaction.create', fields: { direction: 0, amount: '38.62',
        currency: 'CNY', transDate: '2026-11-21', categoryRef: refs.categories.find(row => row.name === '购物').ref,
        accountRef: refs.cards.find(row => row.tail === '6042').ref, payMethod: '银行卡', remark: '买鸭子' }, evidence: null } });
    },
  ]);
  expect(result.captureCard).toBeUndefined();
  if (result.pendingTask) {
    expect(result.pendingTask.items.map(item => item.fields.amount)).toEqual(['38.62']);
    expect(f.legacy.prepareTransactionProposal).not.toHaveBeenCalled();
  } else {
    expect(f.legacy.prepareTransactionProposal).toHaveBeenCalledTimes(1);
    expect(f.legacy.prepareTransactionProposal.mock.calls[0][1].amount).toBe('38.62');
  }
  if (message.includes('解释')) expect(result.answer).toContain(answer);
  expect(f.provider.mock.calls[0][1][0].content).toContain('{"route":"conversation"}');
  expect(f.savedReceipts).toHaveLength(1);
  expect(result.request.providerCalls).toBe(f.provider.mock.calls.length);
  expect(result.request.usage.total_tokens).toBe(120);
  const providerAudits = f.audits.filter(entry => entry.phase === 'provider');
  expect(providerAudits).toHaveLength(result.request.providerCalls);
  expect(providerAudits.filter(entry => entry.toolName === 'v4-capture')).toHaveLength(1);
  expect(result.request.usage.unreported_calls).toBe(result.request.providerCalls - 1);
});

test('对话原话超出提取限长时，不按截断后的前半段生成卡片', async () => {
  const { createV4Parser } = require('../../src/modules/ai/v4/parse');
  const provider = jest.fn();
  const parse = createV4Parser({ provider, conversationScope: true });
  await expect(parse(`买菜花了38元，${'背景说明'.repeat(400)}。再给我一个归类建议。`, {}))
    .resolves.toMatchObject({ items: [], continueConversation: true });
  expect(provider).not.toHaveBeenCalled();
});

test('V4 短路⑤：开关关闭（AI_V4_CAPTURE_IN_CHAT=0）→ 不短路，直接走 V3', async () => {
  process.env.AI_V4_CAPTURE_IN_CHAT = '0';
  try {
    const f = fixture();
    const result = await f.send('2026-11-21 买了只鸭子 38.62 元，工商银行借记卡6042，分类购物', [
      calls(call('list_choices', { domain: 'finance', group: 'categories', direction: 'expense' }),
        call('list_choices', { domain: 'finance', group: 'cards' })),
      (...providerCall) => { const refs = toolRefs(providerCall); const shop = refs.categories.find(row => row.name === '购物');
        const card = refs.cards.find(row => row.tail === '6042');
        return final({ answer: '草稿好了：2026-11-21 超市 38.62 元。请核对确认，确认前不会入账。',
          proposal: { kind: 'transaction.create', fields: { direction: 0, amount: '38.62', currency: 'CNY', transDate: '2026-11-21',
            categoryRef: shop.ref, accountRef: card.ref, payMethod: '银行卡', remark: '买鸭子' }, evidence: null } }); }]);
    expect(result.captureCard).toBeUndefined();
    expect(result.draft).toBeTruthy();
    expect(f.audits.some(entry => entry.phase === 'v4-capture')).toBe(false);
  } finally { delete process.env.AI_V4_CAPTURE_IN_CHAT; }
});

test('V4 短路⑥（实机 258cc419 复盘修复）：operate 模式记账原话 → 短路接管出卡（此前被 !openMode 拦死）', async () => {
  const f = fixture();
  const result = await f.send('买菜花了 3.8；喝茶花了 38；买水果 2.5 记下去；都是用的工商银行信用卡 6036付的', [
    v4Parse([{ amount: '3.8', direction: 0, transDate: null, categoryHint: '买菜', accountHint: '工商银行 6036', payMethod: '银行卡' },
      { amount: '38', direction: 0, transDate: null, categoryHint: '喝茶', accountHint: '工商银行 6036', payMethod: '银行卡' },
      { amount: '2.5', direction: 0, transDate: null, categoryHint: null, accountHint: '工商银行 6036', payMethod: '银行卡' }], captureUsage)],
    { mode: 'operate' });
  expect(result.captureCard).toBeTruthy();
  expect(result.captureCard.transactions).toHaveLength(3);
  expect(result.captureCard.transactions.map(txn => txn.fields.amount)).toEqual(['3.8', '38', '2.5']);
  // 缺日期与账户时由用户在卡片上补（不追打模型）
  expect(result.captureCard.transactions[0].missing).toContain('日期');
  expect(result.captureCard.transactions[0].missing).toContain('账户');
  expect(result.answer).toContain('已识别 3 笔收支');
  expect(result.answer).toContain('请在下方卡片补齐后确认入账');
  expect(f.provider).toHaveBeenCalledTimes(1);
  // 短路用的是 V4 语义提取提示词（不是 V3 六层门循环）
  expect(String(f.provider.mock.calls[0][1][0].content)).toContain('提取记账字段');
  expect(f.audits.some(entry => entry.phase === 'v4-capture' && entry.status === 'ok')).toBe(true);
  expect(f.appended[0].business.captureCard.captureId).toBe(result.captureCard.captureId);
});

test('V4 短路⑦：analysis（分析/闲聊）模式 → 不接管，仍走 V3 原链', async () => {
  const f = fixture();
  let failed = null;
  const result = await f.send('买菜花了 3.8；喝茶花了 38；买水果 2.5 记下去；都是用的工商银行信用卡 6036付的', [
    { message: { content: '记账前需要先完成一次数据授权。' } }], { mode: 'analysis' })
    .catch(error => { failed = error; return null; });
  // 不接管：既没有 v4-capture 审计，也没有走 V4 语义提取提示词
  expect(f.audits.some(entry => entry.phase === 'v4-capture')).toBe(false);
  expect(String(f.provider.mock.calls[0]?.[1]?.[0]?.content || '')).not.toContain('提取记账字段');
  expect(result?.captureCard).toBeUndefined();
  // analysis 模式的答复形态由 V3 校验（可能因本轮缺授权失败），两种结果都不得出现 captureCard
  expect(failed === null || failed.code !== 'AI_V4_CAPTURE_EMPTY').toBe(true);
});

test('V4 候选⑧：卡片候选查询不再 LIMIT 50 截断（实机 81 张卡，尾号 6036 被截掉），口径对齐 V3', async () => {
  const { listChoiceRows } = require('../../src/modules/ai/v4/choices');
  const seen = [];
  const executor = { execute: jest.fn(async sql => { seen.push(sql); return [[]]; }) };
  await listChoiceRows(executor, 'owner');
  const cardSql = seen.find(sql => sql.includes('FROM card_base'));
  const categorySql = seen.find(sql => sql.includes('FROM bus_category'));
  expect(cardSql).toBeTruthy();
  expect(cardSql).not.toMatch(/LIMIT\s+50\b/);
  expect(cardSql).toMatch(/ORDER BY c\.sort, c\.id/i);
  expect(cardSql).toMatch(/status = '正常'/);
  expect(categorySql).toBeTruthy();
  expect(categorySql).not.toMatch(/LIMIT\s+50\b/);
  expect(categorySql).toMatch(/ORDER BY sort, id/i);
});

test('V4 候选⑨：尾号按 4 位精确命中（候选含 1~3 位尾号时不误配）；说不出的尾号不猜', () => {
  const { matchAccount } = require('../../src/modules/ai/v4/validate');
  const cards = [{ ref: 'short', name: '短尾卡', tail: '563', bankName: '中国工商银行', cardType: 'credit' },
    { ref: 'full', name: '超惠真金', tail: '6036', bankName: '中国工商银行', cardType: 'credit' }];
  expect(matchAccount('工商银行信用卡 6036', cards)?.ref).toBe('full');
  expect(matchAccount('工商银行信用卡 563', cards)?.ref).toBe('short');
  // 说出的尾号必须对上，对不上就不猜（不按银行退而求其次）
  expect(matchAccount('工商银行信用卡 9999', cards)).toBeNull();
  // 识别主键是银行/类型/尾号，别名只是最后兜底
  expect(matchAccount('用超惠真金付的', [{ ref: 'x', alias: '超惠真金', tail: '6042', bankName: '' }])?.ref).toBe('x');
});

test('V4 候选⑩：语义提取提示词保留「多笔各算一笔」与「句尾账户适用于每笔」规则', () => {
  const { PARSE_PROMPT } = require('../../src/modules/ai/v4/parse');
  expect(PARSE_PROMPT).toContain('每个金额各算一笔');
  expect(PARSE_PROMPT).toContain('适用于前面每一笔');
});

test('V4 回执⑪：语义提取这次调用必须经过预算闸门，否则回执落不下、卡片送不到用户', async () => {
  const f = fixture();
  const result = await f.send('买菜花了 3.8；喝茶花了 38；买水果 2.5 记下去；都是用的工商银行信用卡 6036付的', [
    v4Parse([{ amount: '3.8', direction: 0, transDate: null, categoryHint: '买菜', accountHint: '工商银行信用卡 6036', payMethod: '银行卡' },
      { amount: '38', direction: 0, transDate: null, categoryHint: '喝茶', accountHint: '工商银行信用卡 6036', payMethod: '银行卡' },
      { amount: '2.5', direction: 0, transDate: null, categoryHint: null, accountHint: '工商银行信用卡 6036', payMethod: '银行卡' }], captureUsage)],
    { mode: 'operate' });
  // 卡片必须真的落到对话里（不是被回执失败吞掉后降级回 V3）
  expect(result.captureCard).toBeTruthy();
  expect(result.captureCard.transactions).toHaveLength(3);
  // provider 调用被闸门计数：库里 provider_calls 与回执里的 providerCalls 必须一致
  expect(f.budget().calls).toBe(1);
  expect(f.savedReceipts).toHaveLength(1);
  expect(f.savedReceipts[0].request.providerCalls).toBe(1);
});

test('V4 解析⑫：模型把数组包在对象里时也能取出多笔（实机 16:53 曾并成 1 笔）', async () => {
  const { createV4Parser } = require('../../src/modules/ai/v4/parse');
  const provider = jest.fn(async () => ({ message: { content: JSON.stringify({
    items: [{ amount: '3.8', direction: 0, categoryHint: '买菜', accountHint: '工商银行信用卡 6036' },
      { amount: '38', direction: 0, categoryHint: '喝茶', accountHint: '工商银行信用卡 6036' },
      { amount: '2.5', direction: 0, accountHint: '工商银行信用卡 6036' }] }) } }));
  const parse = createV4Parser({ provider });
  const { items } = await parse('买菜花了 3.8；喝茶 38 买个小鸡 2.5', {});
  expect(items).toHaveLength(3);
  expect(items.map(item => item.amount)).toEqual(['3.8', '38', '2.5']);
});

test('V4 解析⑫b（2026-11-23 审计）：提示词里的「今天」按 Asia/Shanghai 计算（UTC 16:30 = 北京次日）', async () => {
  const { createV4Parser } = require('../../src/modules/ai/v4/parse');
  let seen = null;
  const parse = createV4Parser({
    provider: async (config, messages) => { seen = messages; return { message: { content: '[]' } }; },
    now: () => new Date('2026-11-22T16:30:00Z'),
  });
  await parse('买菜 3.8', {});
  expect(seen[0].content).toContain('2026-11-23');
  expect(seen[0].content).not.toContain('2026-11-22');
});

test('V4 切分⑬（实机 8aa5bbb5 复盘）：模型并成 1 笔且方向判成收入 → 服务器按原话切 3 笔、方向锚定为支出、账户自动命中', async () => {
  const f = fixture({ cards: [
    { id: 'card-6036', alias: '超惠真金', card_type: 'credit', last4_no: '6036', bankRef: 'bank-icbc', bankName: '中国工商银行' },
    { id: 'card-6042', alias: '主刷卡', card_type: 'debit', last4_no: '6042', bankRef: 'bank-icbc', bankName: '中国工商银行' }] });
  // 弱模型真实表现：3 笔并成 1 笔，方向还判成收入(1)
  const result = await f.send('买菜花了 3.8；喝茶花了 38；买水果 2.5 记下去；都是用的工商银行信用卡 6036付的', [
    v4Parse([{ amount: '3.8', direction: 1, transDate: null, categoryHint: '买菜', accountHint: '工商银行信用卡 6036', payMethod: '银行卡' }], captureUsage)],
    { mode: 'operate' });
  expect(result.captureCard.transactions).toHaveLength(3);
  expect(result.captureCard.transactions.map(txn => txn.fields.amount)).toEqual(['3.8', '38', '2.5']);
  // 方向按原话「花了/买」锚定为支出
  expect(result.captureCard.transactions.map(txn => txn.fields.direction)).toEqual([0, 0, 0]);
  // 尾号 6036 自动命中，且不被账户描述里的数字干扰
  expect(result.captureCard.transactions.map(txn => txn.fields.accountRef)).toEqual(['card-6036', 'card-6036', 'card-6036']);
  expect(result.captureCard.transactions[0].fields.accountName).toBe('中国工商银行·信用卡·尾号6036');
  // 分类：模型只给了首笔的提示；fixture 候选里没有「买菜」这个分类 → 命不中就留给用户选（不猜）
  expect(result.captureCard.transactions[0].fields.categoryRef).toBeNull();
  expect(result.captureCard.transactions[0].missing).toContain('分类');
  // 2026-12-12：第二笔原话「喝茶花了 38」按口头说法兜底归到餐饮（同名分类在候选里才生效）；
  // 「买菜」不在候选里、也没有哪个分类的关键词对得上，仍然留空。
  expect(result.captureCard.transactions[1].fields.categoryRef).toBe('cat-food');
  expect(result.captureCard.transactions[2].fields.categoryRef).toBeNull();
  expect(result.captureCard.transactions[2].missing).toContain('分类');
  expect(result.answer).toContain('已识别 3 笔收支');
});

test('V4 切分⑭：合计数不算一笔、日期数字与卡尾号不算金额', () => {
  const { extractTransactionAmounts } = require('../../src/modules/ai/v4/split');
  // 一共 44.3 是 3.8+38+2.5 的合计，不是一笔
  expect(extractTransactionAmounts('买菜花了3.8，喝茶花了38，买小鸡2.5，一共44.3', { tails: ['6036'] })
    .map(entry => entry.amount)).toEqual(['3.8', '38', '2.5']);
  // 11月22号 与 尾号6036 都不是金额
  expect(extractTransactionAmounts('11月22号买菜花了3.8，用工商银行信用卡6036付的', { tails: ['6036'] })
    .map(entry => entry.amount)).toEqual(['3.8']);
  // 余额/额度语境里的数字不是一笔收支
  expect(extractTransactionAmounts('余额还有1000，今天花了38', { tails: [] })
    .map(entry => entry.amount)).toEqual(['38']);
});

test('V4 切分⑮（2026-11-23 审计）：四位金额不被当卡号、ISO 日期/时间不算金额、方向按字符索引锚定', () => {
  const { extractTransactionAmounts, anchorDirections } = require('../../src/modules/ai/v4/split');
  // 3500 是合法四位金额（旧口径「裸四位=卡号」会把它丢掉，笔数退回模型）
  expect(extractTransactionAmounts('交房租 3500，买菜 3.8', { tails: [] })
    .map(entry => entry.amount)).toEqual(['3500', '3.8']);
  // ISO 日期与时间里的数字不是金额
  expect(extractTransactionAmounts('2026-11-22 10:30 买菜花了 38.62 元', { tails: [] })
    .map(entry => entry.amount)).toEqual(['38.62']);
  // 金额 8 不能再命中「3.8」所在小句（旧实现 clauses.find(includes) → 把收入锚成支出）
  const message = '买菜花了3.8；收到红包8';
  const amounts = extractTransactionAmounts(message, { tails: [] });
  expect(amounts.map(entry => entry.amount)).toEqual(['3.8', '8']);
  expect(anchorDirections(amounts.map(entry => ({ amount: entry.amount, direction: null })), message, amounts)
    .map(item => item.direction)).toEqual([0, 1]);
});

test('V4 短路⑯（2026-11-23 审计）：特殊账务（分期/退款/还款）不接管，留给 V3 既有策略拒绝', async () => {
  const f = fixture();
  let failed = null;
  const result = await f.send('分期买了个手机 3000 元', [final({ answer: '分期属于专项账务，请到分期入口处理。' })], { mode: 'operate' })
    .catch(error => { failed = error; return null; });
  expect(f.audits.some(entry => entry.phase === 'v4-capture')).toBe(false);
  expect(String(f.provider.mock.calls[0]?.[1]?.[0]?.content || '')).not.toContain('提取记账字段');
  expect(result?.captureCard).toBeUndefined();
  // V3 可能因专项账务直接拒绝；两种结果都不得生成普通收支卡
  expect(failed === null || failed.code === 'AI_ACTION_NOT_ALLOWED').toBe(true);
});

// ---------------------------------------------------------------------------
// V4 识别准确度（2026-12-12，PLAN_AI_V4_IDENTITY_ACCURACY_20261212）。
// 取证：真实账本 80 张卡（19 个「银行+卡类型」多卡组）、25 个分类；线上 capture 审计里
// 「买菜3.8 吃午饭6块 买了杯豆浆5块」三笔全部被预填成买菜并确认入账。
// ---------------------------------------------------------------------------
describe('V4 识别准确度（2026-12-12）', () => {
  const captureWith = async (options, message, items) => {
    const f = fixture(options);
    const result = await f.send(message, [v4Parse(items, captureUsage)]);
    return { f, fields: result.captureCard.transactions.map(txn => txn.fields),
      missing: result.captureCard.transactions.map(txn => txn.missing) };
  };
  const item = overrides => ({ amount: '38', direction: 0, transDate: null, categoryHint: null, accountHint: null, payMethod: null, ...overrides });
  // 取自真实账本的形态：工行 4 张借记卡，靠别名 / 卡组织区分。
  const icbcDebit = [
    { id: 'card-6042', alias: '主刷卡', card_type: 'debit', last4_no: '6042', bankRef: 'bank-icbc', bankName: '中国工商银行', card_org: '银联' },
    { id: 'card-6236', alias: '万事达', card_type: 'debit', last4_no: '6236', bankRef: 'bank-icbc', bankName: '中国工商银行', card_org: '万事达' },
    { id: 'card-0750', alias: '', card_type: 'debit', last4_no: '0750', bankRef: 'bank-icbc', bankName: '中国工商银行', card_org: '银联' },
    { id: 'card-6050', alias: '牡丹国际借记卡', card_type: 'debit', last4_no: '6050', bankRef: 'bank-icbc', bankName: '中国工商银行', card_org: '万事达' }];

  test('实机 2026-12-12：不打标点的三笔，午饭/豆浆不再被预填成买菜', async () => {
    const { fields } = await captureWith({
      cards: [{ id: 'card-6036', alias: '超惠真金', card_type: 'credit', last4_no: '6036', bankRef: 'bank-icbc', bankName: '中国工商银行', card_org: '银联' }],
      categories: [{ id: 'cat-grocery', name: '买菜', type: 'expense', remark: '' },
        { id: 'cat-food', name: '餐饮', type: 'expense', remark: '早中晚餐' }] },
    '今天买菜花了 3.8 吃午饭花了6块 买了杯豆浆 5块钱；用的工商银行信用卡付的',
    [{ amount: '3.8', direction: 0, categoryHint: '买菜', accountHint: '工商银行信用卡', payMethod: '银行卡' },
      { amount: '6', direction: 0, categoryHint: '午饭', accountHint: '工商银行信用卡', payMethod: '银行卡' },
      { amount: '5', direction: 0, categoryHint: '豆浆', accountHint: '工商银行信用卡', payMethod: '银行卡' }]);
    const account = '中国工商银行·信用卡·尾号6036';
    expect(fields.map(({ categoryName, accountName, transDate }) => [categoryName, accountName, transDate]))
      .toEqual([['买菜', account, '2026-11-21'], ['餐饮', account, '2026-11-21'], ['餐饮', account, '2026-11-21']]);
  });

  test('账户：银行 + 别名一起说能命中（此前命中银行即返回，别名根本不参与）', async () => {
    const byHint = async accountHint => (await captureWith({ cards: icbcDebit }, '昨天买菜花了38元。', [item({ accountHint })])).fields[0];
    expect((await byHint('工行主刷卡')).accountRef).toBe('card-6042');
    expect((await byHint('工商银行借记卡 牡丹国际借记卡')).accountRef).toBe('card-6050');
    // 别名优先于卡组织：两张万事达，别名「万事达」指其中一张
    expect((await byHint('工行万事达')).accountRef).toBe('card-6236');
    // 对不出唯一一张就不猜：两张银联 / 没有运通卡 / 四张借记卡
    expect((await byHint('工行银联借记卡')).accountRef).toBeNull();
    expect((await byHint('工行运通借记卡')).accountRef).toBeNull();
    expect((await byHint('工行借记卡')).accountRef).toBeNull();
    // 账户已定而模型没给支付方式 → 按账户类型推出
    expect((await byHint('工行主刷卡')).payMethod).toBe('银行卡');
  });

  test('支付方式 ↔ 账户：「现金支出」直接带出唯一的现金账户（2026-11-27 实机卡片缺账户）', async () => {
    const { fields, missing } = await captureWith({
      cards: [{ id: 'xxxx', alias: '现金', card_type: 'virtual_cash', last4_no: '0000', bankRef: 'bank-cash', bankName: '现金' },
        { id: 'card-6042', alias: '主刷卡', card_type: 'debit', last4_no: '6042', bankRef: 'bank-icbc', bankName: '中国工商银行' }],
      banks: [{ id: 'bank-cash', name: '现金', type: 'bank' }, { id: 'bank-icbc', name: '中国工商银行', type: 'bank' }] },
    '记两笔今天的现金支出：午餐 0.11 元，咖啡 0.22 元。',
    [{ amount: '0.11', direction: 0, payMethod: '现金' }, { amount: '0.22', direction: 0, payMethod: '现金' }]);
    expect(fields.map(({ accountRef, payMethod, categoryName }) => [accountRef, payMethod, categoryName]))
      .toEqual([['xxxx', '现金', '餐饮'], ['xxxx', '现金', '餐饮']]);
    expect(missing).toEqual([[], []]);
  });

  test('支付方式 ↔ 账户：模型编的按账户类型纠正，原话真说了的矛盾留给用户改', async () => {
    const silent = await captureWith({ cards: icbcDebit }, '昨天买菜花了38元，用尾号6042付的。', [item({ accountHint: '尾号6042' })]);
    expect(silent.fields[0]).toMatchObject({ accountRef: 'card-6042', payMethod: '银行卡' });
    // 原话没说「现金」→ 模型自己编的；借记卡账户不能记现金 → 纠正为银行卡
    const invented = await captureWith({ cards: icbcDebit }, '昨天买菜花了38元，用尾号6042付的。', [item({ accountHint: '尾号6042', payMethod: '现金' })]);
    expect(invented.fields[0]).toMatchObject({ accountRef: 'card-6042', payMethod: '银行卡' });
    // 原话确实说了现金、账户却指到借记卡 → 不带着矛盾出一张「可确认」的卡（confirm 必被拦）
    const spoken = await captureWith({ cards: icbcDebit }, '昨天用现金买菜花了38元，记到尾号6042。', [item({ accountHint: '6042', payMethod: '现金' })]);
    expect(spoken.fields[0].accountRef).toBe('card-6042');
    expect(spoken.fields[0].payMethod).toBeNull();
    expect(spoken.missing[0]).toContain('支付方式');
  });

  test('收入笔不预填信用卡账户（信用卡不能登记普通收入）', async () => {
    const { fields, missing } = await captureWith({}, '昨天收到红包8000，记到招行信用卡。',
      [item({ amount: '8000', direction: 1, categoryHint: '工资', accountHint: '招行信用卡', payMethod: '银行卡' })]);
    expect(fields[0]).toMatchObject({ direction: 1, categoryName: '工资', accountRef: null, payMethod: '银行卡' });
    expect(missing[0]).toContain('账户');
  });

  test('「万事达」里的「万」不是量级：账户命中且金额不再被清空（2026-12-12 端到端探针）', async () => {
    const { fields, missing } = await captureWith({ cards: icbcDebit }, '昨天工行万事达借记卡花了 88。',
      [item({ amount: '88', accountHint: '工行万事达' })]);
    expect(fields[0]).toMatchObject({ amount: '88', accountRef: 'card-6236', payMethod: '银行卡' });
    expect(missing[0]).not.toContain('金额');
  });

  test('分类线索里去掉银行名：「交通银行手续费」不再因为含「交通」被归到交通', async () => {
    const options = { categories: [{ id: 'cat-transport', name: '交通', type: 'expense', remark: '' },
      { id: 'cat-fee', name: '年费', type: 'expense', remark: '' }],
      banks: [{ id: 'bank-bocom', name: '中国交通银行', type: 'bank' }] };
    const mixed = await captureWith(options, '昨天付了38元年费。', [item({ categoryHint: '交通银行手续费' })]);
    // 银行名去掉后 hint 只剩「手续费」对不上任何分类 → 退回本笔原话里的「年费」
    expect(mixed.fields[0].categoryRef).toBe('cat-fee');
    const plain = await captureWith(options, '昨天付了38元过路费。', [item({ categoryHint: '交通' })]);
    // hint 本身就是分类名时保持原样
    expect(plain.fields[0].categoryRef).toBe('cat-transport');
  });

  test('语义提取提示词带用户分类表：模型从用户的分类名里选，不再自造「午饭/咖啡」', async () => {
    const { f } = await captureWith({ categories: [{ id: 'cat-food', name: '餐饮', type: 'expense', remark: '早中晚餐' },
      { id: 'cat-salary', name: '工资', type: 'income', remark: '' }] },
    '昨天买了个鸭子 38.62 元。', [item({ categoryHint: '餐饮' })]);
    const system = String(f.provider.mock.calls[0][1][0].content);
    expect(system).toContain('categoryHint 必须原样选用其中的分类名');
    expect(system).toContain('支出分类：餐饮（早中晚餐）');
    expect(system).toContain('收入分类：工资');
    // 固定规则 → 分类表 → 日期：规则段在前可吃前缀缓存
    expect(system.indexOf('每个金额各算一笔')).toBeLessThan(system.indexOf('支出分类：'));
    expect(system.indexOf('支出分类：')).toBeLessThan(system.indexOf('今天的日期是'));
    // 账户说法照抄，地名不是账户（库里常有「北京银行」「上海银行」这类以地名命名的银行）
    expect(system).toContain('地名、商家、分类词不是账户');
  });

  test('分类表过多时不塞进提示词；支付方式允许值与 PAY_METHODS 同源（含「余额」）', async () => {
    const { categoryDictionary, createV4Parser } = require('../../src/modules/ai/v4/parse');
    expect(categoryDictionary({ categories: Array.from({ length: 201 }, (_, index) => ({ name: `分类${index}`, type: 'expense' })) })).toBe('');
    expect(categoryDictionary({ categories: [] })).toBe('');
    expect(categoryDictionary(undefined)).toBe('');
    const provider = jest.fn(async () => ({ message: { content: JSON.stringify([{ amount: '10', payMethod: '余额' }, { amount: '20', payMethod: '数字货币' }]) } }));
    const { items } = await createV4Parser({ provider })('买菜10元，水果20元', {});
    expect(items.map(entry => entry.payMethod)).toEqual(['余额', null]);
  });
});

test('V4 方向⑰（2026-12-12）：按词形认收支动词，「交行/支付宝/下午3点/花呗」不再误锚成支出', () => {
  const { directionOfClause } = require('../../src/modules/ai/v4/split');
  for (const [clause, direction] of [['交行发工资了8000', 1], ['花呗红包收了5块', 1], ['收了500', 1], ['支付宝收到红包50', 1],
    ['下午3点到账5000', 1], ['工资发了8000', 1], ['基金收益500', 1], ['工资卡刷了300', null], ['订单金额38', null], ['地点在市中心', null]])
    expect([clause, directionOfClause(clause)]).toEqual([clause, direction]);
  for (const clause of ['交房租2000', '交话费100', '交了200', '订了机票', '点了个外卖', '点了杯咖啡', '支付宝付款38', '刷花呗买了杯奶茶'])
    expect([clause, directionOfClause(clause)]).toEqual([clause, 0]);
});

test('V4 方向⑱：同一小句里一收一支，各按各的那一段锚定', () => {
  const { extractTransactionAmounts, anchorDirections } = require('../../src/modules/ai/v4/split');
  const message = '买菜花了20 收到红包5';
  const amounts = extractTransactionAmounts(message);
  expect(amounts.map(entry => entry.segment)).toEqual(['买菜花了20', ' 收到红包5']);
  expect(anchorDirections(amounts.map(entry => ({ amount: entry.amount, direction: null })), message, amounts)
    .map(entry => entry.direction)).toEqual([0, 1]);
});

// ===== FP-7 过期草稿重新发起 / FP-8 分析模式记账指令（PLAN_AI_EXPIRED_DRAFT_REISSUE_20261212）=====
// 实机场景（会话 5cf64a0b）：记账卡确认出的 3 份草稿有 1 份没点入账、15 分钟后过期，用户回来说
// 「重新发起一个草稿 把豆浆存进去」——旧链路在分析模式下只能回文字，还谎称已在下方卡片。
describe('过期草稿重新发起与分析模式记账指令（2026-12-12）', () => {
  const expiredDraft = (overrides = {}) => ({ id: 'draft-expired-1', direction: 0, amount: '5', currency: 'CNY',
    transDate: '2026-12-12', categoryId: 'cat-food', accountId: 'card-6042', payMethod: '银行卡', remark: '',
    status: 'pending', version: 1, missingFields: [], trace: [], source: 'user-readonly', originalText: '',
    conversationId: 'conv-1', committedRecordId: null, committedAt: null, expiresAt: Date.now() - 1000, ...overrides });
  const silent = [{ message: { content: '模型不应被调用' } }];
  const withExpired = (f, drafts) => {
    f.legacy.listExpiredDrafts = jest.fn(async () => drafts);
    f.legacy.loadCaptureCard = jest.fn(async () => null);
  };
  beforeEach(() => { process.env.AI_FASTPATH_REISSUE = '1'; process.env.AI_FASTPATH_RECORD_SWITCH = '1'; });
  afterEach(() => { process.env.AI_FASTPATH_REISSUE = '0'; process.env.AI_FASTPATH_RECORD_SWITCH = '0'; });

  test('FP-7① 操作模式：过期草稿原字段 → 新记账卡，0 次模型调用，回执带 0 模型标记', async () => {
    const f = fixture();
    withExpired(f, [expiredDraft()]);
    const result = await f.send('把过期那笔重新发起', silent, { mode: 'operate' });
    expect(f.provider).not.toHaveBeenCalled();
    expect(result.captureCard.transactions).toHaveLength(1);
    expect(result.captureCard.transactions[0].fields).toMatchObject({ amount: '5', direction: 0, transDate: '2026-12-12',
      accountRef: 'card-6042', categoryRef: 'cat-food', payMethod: '银行卡', accountName: '中国工商银行·借记卡·尾号6042' });
    expect(result.captureCard.transactions[0].complete).toBe(true);
    expect(result.captureCard).toMatchObject({ version: 1, status: 'open', conversationId: f.conversationId });
    expect(result.answer).toContain('已重新发起这笔过期的草稿');
    // 0 模型轮：providerCalls=0 必须带 zeroModel 标记，否则 v3RecoveryValid 拒收、整笔回滚。
    expect(result.request).toMatchObject({ providerCalls: 0, toolCalls: 0, zeroModel: true });
    expect(result.request.usage.total_tokens).toBe(0);
    // 任务上下文与 FP-1 记账轮同形（record / 待用户在卡片上处理）
    expect(f.appended[0].taskContext).toMatchObject({ mode: 'record', status: 'awaiting_input' });
    expect(f.appended[0].business.captureCard.captureId).toBe(result.captureCard.captureId);
    expect(f.audits).toEqual(expect.arrayContaining([
      expect.objectContaining({ phase: 'v4-capture', toolName: 'capture-reissue', status: 'ok' })]));
    expect(f.audits.some(entry => entry.phase === 'provider')).toBe(false);
  });

  test('FP-7② 业务模式（不带 mode）同样出卡', async () => {
    const f = fixture();
    withExpired(f, [expiredDraft()]);
    const result = await f.send('豆浆忘记算了 重新算一下', silent);
    expect(f.provider).not.toHaveBeenCalled();
    expect(result.captureCard.transactions[0].fields.amount).toBe('5');
  });

  test('FP-7③ 分析模式：不直接出卡，抛带 authorizationRequest(operate) 的 AI_GRANT_REQUIRED —— 由前端弹授权框后重试', async () => {
    const f = fixture();
    withExpired(f, [expiredDraft()]);
    const failed = await f.send('重新发起一个草稿 把豆浆存进去', silent, { mode: 'analysis' }).catch(error => error);
    expect(failed).toBeInstanceOf(AiError);
    expect(failed.code).toBe('AI_GRANT_REQUIRED');
    expect(failed.message).toContain('操作模式');
    expect(failed.authorizationRequest).toMatchObject({ access: 'operate', conversationId: f.conversationId,
      reason: '重新发起过期的记账草稿' });
    expect(f.provider).not.toHaveBeenCalled();
    expect(f.appended).toHaveLength(0);
  });

  test('FP-7④ 分析模式下没有对应的过期草稿 → 不弹授权框，照常走模型对话', async () => {
    const f = fixture();
    withExpired(f, []);
    const result = await f.send('把过期那笔重新发起', [{ message: { content: '没有找到过期的草稿。' } }], { mode: 'analysis' })
      .catch(error => error);
    // 选不出笔 → 不应走到「要操作授权」那一步；答复形态由 V3 校验，但不得出卡、不得要操作授权
    expect(result?.code).not.toBe('AI_GRANT_REQUIRED');
    expect(result?.captureCard).toBeUndefined();
    expect(f.provider).toHaveBeenCalled();
  });

  test('FP-7⑤ 同一张过期草稿反复发起 → 同一张卡；已发过就原样再给一次', async () => {
    const f = fixture();
    withExpired(f, [expiredDraft()]);
    const first = await f.send('把过期那笔重新发起', silent, { mode: 'operate' });
    const second = await f.send('再发一次', silent, { mode: 'operate' });
    expect(second.captureCard.captureId).toBe(first.captureCard.captureId);
    // 之后的「重新发起」直接取回已发的那张卡（同一 captureId → 确认端回执重放保护，不会重复出草稿）
    f.legacy.loadCaptureCard = jest.fn(async () => first.captureCard);
    const third = await f.send('过期那笔重新提交', silent, { mode: 'operate' });
    expect(third.captureCard).toBe(first.captureCard);
    expect(f.provider).not.toHaveBeenCalled();
  });

  test('FP-7⑥ 多笔过期草稿分不出是哪一笔 → 不接管（不猜）', async () => {
    const f = fixture();
    withExpired(f, [expiredDraft(), expiredDraft({ id: 'draft-expired-2' })]);
    const result = await f.send('把过期那笔重新发起', [{ message: { content: '有两笔过期的草稿，请说明是哪一笔。' } }], { mode: 'analysis' })
      .catch(error => error);
    // 分析模式下选不出笔 → 不应走到「要操作授权」那一步
    expect(result?.code).not.toBe('AI_GRANT_REQUIRED');
    expect(result?.captureCard).toBeUndefined();
    expect(f.provider).toHaveBeenCalled();
  });

  test('FP-7⑦ 原话带金额且与过期草稿不一致 → 视为新记账，交 FP-1', async () => {
    const f = fixture();
    withExpired(f, [expiredDraft()]);
    const result = await f.send('补录一下昨天买菜 30 元', [v4Parse([{ amount: '30', direction: 0, transDate: '2026-11-20',
      categoryHint: '购物', accountHint: null, payMethod: null }], captureUsage)], { mode: 'operate' });
    expect(f.provider).toHaveBeenCalledTimes(1);
    expect(result.captureCard.transactions[0].fields.amount).toBe('30');
    expect(f.audits.some(entry => entry.toolName === 'capture-reissue')).toBe(false);
  });

  test('FP-7⑧ 开关关闭（AI_FASTPATH_REISSUE=0）→ 行为回到改动前', async () => {
    process.env.AI_FASTPATH_REISSUE = '0';
    const f = fixture();
    withExpired(f, [expiredDraft()]);
    const result = await f.send('把过期那笔重新发起', [{ message: { content: '这一轮由模型回答。' } }], { mode: 'analysis' })
      .catch(error => error);
    expect(result?.captureCard).toBeUndefined();
    expect(f.legacy.listExpiredDrafts).not.toHaveBeenCalled();
  });

  test('FP-8① 分析模式 + 明确记账指令 → 确定性请求切换操作模式，不再依赖模型调用 request_authorization', async () => {
    const f = fixture();
    const failed = await f.send('帮我记一下：豆浆 5 元，工商银行信用卡付的', silent, { mode: 'analysis' }).catch(error => error);
    expect(failed).toBeInstanceOf(AiError);
    expect(failed.code).toBe('AI_GRANT_REQUIRED');
    expect(failed.authorizationRequest).toMatchObject({ access: 'operate', conversationId: f.conversationId,
      reason: '把这句记账准备成待核对的卡片' });
    expect(f.provider).not.toHaveBeenCalled();
  });

  test('FP-8② 分析模式下没有明确指令的陈述句 → 行为不变，仍交模型对话（不弹授权框）', async () => {
    const f = fixture();
    const result = await f.send('今天买菜花了 3.8 吃午饭花了6块', [{ message: { content: '记账前需要先完成一次数据授权。' } }],
      { mode: 'analysis' }).catch(error => error);
    expect(f.provider).toHaveBeenCalled();
    expect(result?.captureCard).toBeUndefined();
    expect(result?.code).not.toBe('AI_GRANT_REQUIRED');
  });

  test('FP-8③ 操作模式下的明确记账指令不由 FP-8 处理 —— FP-1 直接出卡', async () => {
    const f = fixture();
    const result = await f.send('帮我记一下：豆浆 5 元，工商银行信用卡付的', [v4Parse([{ amount: '5', direction: 0,
      transDate: '2026-11-21', categoryHint: '餐饮', accountHint: '6042', payMethod: '银行卡' }], captureUsage)], { mode: 'operate' });
    expect(f.provider).toHaveBeenCalledTimes(1);
    expect(result.captureCard.transactions[0].fields).toMatchObject({ amount: '5', accountRef: 'card-6042' });
  });

  test('FP-8④ 开关关闭（AI_FASTPATH_RECORD_SWITCH=0）→ 行为回到改动前', async () => {
    process.env.AI_FASTPATH_RECORD_SWITCH = '0';
    const f = fixture();
    await f.send('帮我记一下：豆浆 5 元，工商银行信用卡付的', [{ message: { content: '由模型回答。' } }], { mode: 'analysis' })
      .catch(() => null);
    expect(f.provider).toHaveBeenCalled();
  });

  // 与真实 requireCoverage 同形：缺授权时抛 AI_GRANT_REQUIRED，授权请求的级别取网关传入的 access。
  const denied = async (userId, domains, currentHost, control) => {
    throw Object.assign(new AiError('需要你的授权后才能使用这项能力', 403, 'AI_GRANT_REQUIRED'),
      { authorizationRequest: { version: 1, access: control?.access || 'read' } });
  };

  test('越权防线① FP-7：会话未授权时在读草稿之前就被网关挡下 → 不读过期草稿、不出卡', async () => {
    const f = fixture({ requireCoverage: denied });
    withExpired(f, [expiredDraft()]);
    await f.send('把过期那笔重新发起', silent, { mode: 'operate' }).catch(() => null);
    expect(f.legacy.listExpiredDrafts).not.toHaveBeenCalled();
    expect(f.appended).toHaveLength(0);
    expect(f.provider).not.toHaveBeenCalled();
  });

  test('越权防线② FP-8：会话没有任何授权 → 同样抛 AI_GRANT_REQUIRED，且授权请求指向操作级', async () => {
    const f = fixture({ requireCoverage: denied });
    const failed = await f.send('帮我记一下：豆浆 5 元，工商银行信用卡付的', silent, { mode: 'analysis' }).catch(error => error);
    expect(failed).toBeInstanceOf(AiError);
    expect(failed.code).toBe('AI_GRANT_REQUIRED');
    expect(failed.authorizationRequest).toMatchObject({ access: 'operate' });
    expect(f.provider).not.toHaveBeenCalled();
  });

  test('越权防线③ FP-7：过期草稿只按「本人 + 本会话 + 未入账 + 已过期」取，过期线用服务器时钟；缺用户或会话不发查询', async () => {
    const { createDraftStore } = require('../../src/modules/ai/service/business/drafts');
    const clock = Date.parse('2026-12-12T06:30:00Z');
    const executor = { execute: jest.fn(async () => [[{ id: 'draft-expired-1', direction: 0, amount: '5', currency: 'CNY',
      trans_date: '2026-12-12', category_id: 'cat-food', account_id: 'card-6042', pay_method: '银行卡', remark: '',
      status: 'pending', version: 1, missing_fields: [], trace_snapshot: [], source: 'user-readonly', original_text: '',
      conversation_id: 'conv-1', committed_record_id: null, committed_at: null, expires_at: clock - 1000 }]]) };
    const store = createDraftStore({ executor, now: () => clock });
    const drafts = await store.listExpired('owner', 'conv-1');
    const [sql, params] = executor.execute.mock.calls[0];
    expect(sql).toMatch(/WHERE user_id = \? AND conversation_id = \? AND status IN \('pending','reviewed'\) AND expires_at <= \?/);
    expect(params).toEqual(['owner', 'conv-1', clock]);
    expect(drafts).toEqual([expect.objectContaining({ id: 'draft-expired-1', amount: '5', transDate: '2026-12-12',
      accountId: 'card-6042', categoryId: 'cat-food', payMethod: '银行卡', status: 'pending' })]);
    expect(await store.listExpired('', 'conv-1')).toEqual([]);
    expect(await store.listExpired('owner', '')).toEqual([]);
    expect(executor.execute).toHaveBeenCalledTimes(1);
  });
});

afterAll(() => {
  expect(deepseekChat).not.toHaveBeenCalled();
  expect(publicDb.execute).not.toHaveBeenCalled();
});
