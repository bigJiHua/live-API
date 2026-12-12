// 澄清反问（PLAN_AI_CLARIFY_20261121）：ask_user 输出通道、卡片派生状态与 resolve 闭环。
// 离线全编排：公开 DB/provider fail closed，澄清卡状态由 fixture store 直接给出。
jest.mock('../../src/common/config/db', () => ({ execute: jest.fn(() => { throw new Error('Public DB forbidden'); }), getConnection: jest.fn(() => { throw new Error('Public DB forbidden'); }) }));
jest.mock('../../src/modules/ai/service/core/deepseek', () => ({ deepseekChat: jest.fn(() => { throw new Error('Real provider forbidden'); }) }));
const publicDb = require('../../src/common/config/db');
const { deepseekChat } = require('../../src/modules/ai/service/core/deepseek');
const crypto = require('crypto');
const { createV3Service } = require('../../src/modules/ai/service/orchestration/v3Service');
const { validateOutput, OUTPUT_JSON_SCHEMA } = require('../../src/modules/ai/service/orchestration/v3Schema');
const { businessOutputSchema } = require('../../src/modules/ai/service/business/businessOutputSchema');
const { ASK_USER_MAX_SEQUENCE, createAskUserCard, summarizeAskUserCard, validateAskResolution,
  composeAskAnswerText, deriveDeterministicRequestId } = require('../../src/modules/ai/service/conversation/clarifyCards');
const { AiError } = require('../../src/modules/ai/service/core/errors');
const id = () => crypto.randomUUID();
const now = () => new Date('2026-11-21T04:00:00Z');
const final = output => ({ role: 'assistant', content: JSON.stringify({ answer: '请核对', proposal: null, ...output }) });
const packet = content => ({ role: 'assistant', content });
const askPayload = { question: '这笔 364.82 是记到哪个账户？', allowFreeText: true,
  options: [{ id: 'A', label: '微信账户', detail: '日常小额多用微信' }, { id: 'B', label: '招商银行卡', detail: '原话提到过银行卡' }] };
function fixture(responses = [final({ answer: '你好' })], { storedAskUser = null, priorHistory = [] } = {}) {
  const scriptedResponses = [...responses, responses.at(-1)];
  const history = [...priorHistory], audits = [], appended = [];
  const conversationId = id();
  const conn = { beginTransaction: jest.fn(async () => {}), commit: jest.fn(async () => {}), rollback: jest.fn(async () => {}), release: jest.fn(), execute: jest.fn(async () => [{ affectedRows: 1 }]) };
  const executor = { getConnection: jest.fn(async () => conn), execute: jest.fn(async (sql, params) => {
    // V4 chatCapture 候选直查（PLAN_AI_V4_CHAT_CAPTURE_20261122）：card_base / bus_category。
    if (sql.includes('FROM card_base')) return [[{ id: 'card-fix', alias: '测试卡', card_type: 'debit', last4_no: '0000' }]];
    if (sql.includes('FROM bus_category')) return [[{ id: 'cat-fix', name: '测试分类', type: 'expense', remark: '' }]];
    return [{ affectedRows: 1 }];
  }) };
  const state = { config: { mode: 'deepseek', dataSource: 'user-readonly', baseUrl: 'https://api.example.com', model: 'fixture-model', apiKey: 'fixture', dailyProviderLimit: 100 }, connectionId: id(),
    businessPolicy: { enabled: true, domains: ['finance'], actions: ['transaction.create'] },
    conversationStore: { open: jest.fn(async () => ({ id: conversationId, history, latestDraftId: null })), session: jest.fn(async () => ({ id: conversationId })),
      loadAskUserContext: jest.fn(async () => storedAskUser),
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
      return work(budget);
    }), saveV3Recovery: jest.fn() } };
  const provider = jest.fn(async (...args) => { const response = scriptedResponses[provider.mock.calls.length - 1]; return typeof response === 'function' ? response(...args) : response; });
  const legacy = { getRuntime: () => state, prepareTransactionProposal: jest.fn(), persistTransactionBatch: jest.fn() };
  const service = createV3Service({ legacyService: legacy, businessService: {}, executor,
    repository: { query: jest.fn() }, proposals: { create: jest.fn() }, provider,
    grants: { requireCoverage: jest.fn(async () => {}) }, callLog: { record: entry => audits.push(entry) }, now });
  const send = (message = '平台奖金 364.82 元到账了，记一下', overrides = {}) => service.chat('owner', { requestId: id(), message, conversationId, consent: true, ...overrides });
  return { service, send, state, provider, conn, legacy, audits, appended, history, conversationId, conversationStore: state.conversationStore };
}
const taskInput = f => JSON.parse(f.provider.mock.calls[0][1][1].content.replace('TASK_INPUT:\n', ''));

let consoleError;
beforeEach(() => { consoleError = jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { consoleError.mockRestore(); });
afterAll(() => {
  expect(deepseekChat).not.toHaveBeenCalled();
  expect(publicDb.execute).not.toHaveBeenCalled();
  expect(publicDb.getConnection).not.toHaveBeenCalled();
});

describe('ask_user 输出通道契约', () => {
  const valid = { answer: '这笔要记到哪个账户？请在下方选择。', proposal: null, ask_user: askPayload };
  test('合法 ask_user 通过校验且不改动其他通道', () => {
    const output = validateOutput({ ...valid, clarification: null, chart: null, interpretation: null });
    expect(output.ask_user).toMatchObject({ question: askPayload.question, allowFreeText: true });
    expect(output.ask_user.options).toHaveLength(2);
  });
  test('与 proposal/clarification/interpretation 互斥', () => {
    expect(() => validateOutput({ ...valid, proposal: { kind: 'transaction.create', fields: {}, evidence: null } }))
      .toThrow(expect.objectContaining({ code: 'AI_INVALID_RESULT' }));
    expect(() => validateOutput({ ...valid, clarification: { items: [{ kind: 'transaction.create', fields: {}, evidence: null }] } }))
      .toThrow(expect.objectContaining({ code: 'AI_INVALID_RESULT' }));
    expect(() => validateOutput({ ...valid, interpretation: { version: 1, tasks: [] } }))
      .toThrow(expect.objectContaining({ code: 'AI_INVALID_RESULT' }));
  });
  test('选项编号必须唯一且符合 A-D', () => {
    expect(() => validateOutput({ ...valid, ask_user: { ...askPayload, options: [askPayload.options[0], { ...askPayload.options[1], id: 'A' }] } }))
      .toThrow(expect.objectContaining({ code: 'AI_INVALID_RESULT' }));
    expect(() => validateOutput({ ...valid, ask_user: { ...askPayload, options: [{ ...askPayload.options[0], id: 'E' }, askPayload.options[1]] } }))
      .toThrow(expect.objectContaining({ code: 'AI_INVALID_RESULT' }));
    expect(() => validateOutput({ ...valid, ask_user: { ...askPayload, options: [askPayload.options[0]] } }))
      .toThrow(expect.objectContaining({ code: 'AI_INVALID_RESULT' }));
  });
  test('provider 严格 schema 携带必填 ask_user，且业务投影原样透传', () => {
    expect(OUTPUT_JSON_SCHEMA.required).toContain('ask_user');
    const projected = businessOutputSchema();
    expect(projected.required).toContain('ask_user');
    expect(projected.properties.ask_user.anyOf[1].required).toEqual(['question', 'options', 'allowFreeText']);
  });
});

describe('澄清卡派生状态与闭环工具', () => {
  const card = createAskUserCard({ conversationId: id(), turnId: id(), sequence: 1,
    question: askPayload.question, options: askPayload.options, allowFreeText: true, now });
  test('创建即 open，TTL 24 小时', () => {
    expect(card.status).toBe('open');
    expect(card.expiresAt - card.createdAt).toBe(24 * 60 * 60 * 1000);
  });
  test('summarize 派生 open/resolved/acknowledged/expired', () => {
    expect(summarizeAskUserCard(card, { now }).status).toBe('open');
    expect(summarizeAskUserCard(card, { answered: true, now }).status).toBe('resolved');
    expect(summarizeAskUserCard(card, { replied: true, now }).status).toBe('acknowledged');
    expect(summarizeAskUserCard(card, { now: () => now().getTime() + 25 * 60 * 60 * 1000 }).status).toBe('expired');
    expect(summarizeAskUserCard(null, { now })).toBeNull();
  });
  test('resolve 形状校验：必须二选一、选项须在卡上、自由文本受 allowFreeText 约束', () => {
    expect(() => validateAskResolution(card, { optionId: 'A', freeText: '微信' })).toThrow(AiError);
    expect(() => validateAskResolution(card, {})).toThrow(AiError);
    expect(() => validateAskResolution(card, { optionId: 'E' })).toThrow(expect.objectContaining({ code: 'AI_ASK_OPTION_INVALID' }));
    expect(validateAskResolution(card, { optionId: 'B' })).toMatchObject({ optionId: 'B', label: '招商银行卡' });
    expect(validateAskResolution(card, { freeText: ' 记到微信 ' })).toMatchObject({ freeText: '记到微信' });
    const closed = { ...card, allowFreeText: false };
    expect(() => validateAskResolution(closed, { freeText: '微信' })).toThrow(expect.objectContaining({ code: 'AI_ASK_TEXT_DISALLOWED' }));
  });
  test('答案文案与确定性 requestId：稳定、uuid v4、不同答案不同号', () => {
    expect(composeAskAnswerText(card, { optionId: 'B', label: '招商银行卡' })).toBe('回答澄清提问：招商银行卡');
    expect(composeAskAnswerText(card, { freeText: '记到微信' })).toBe('回答澄清提问：记到微信');
    const first = deriveDeterministicRequestId(card.askId, { optionId: 'B' });
    expect(deriveDeterministicRequestId(card.askId, { optionId: 'B' })).toBe(first);
    expect(deriveDeterministicRequestId(card.askId, { freeText: '记到微信' })).not.toBe(first);
    expect(first).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  });
});

describe('澄清反问全链路（离线编排）', () => {
  test('ask_user 轮：结果与持久化载荷携带卡片、审计 ask-issue、无草稿写入', async () => {
    const f = fixture([final({ answer: '这笔 364.82 要记到哪个账户？', proposal: null, ask_user: askPayload })]);
    const result = await f.send();
    expect(result.askUser).toMatchObject({ question: askPayload.question, status: 'open', sequence: 1, allowFreeText: true });
    expect(result.askUser.askId).toMatch(/^[a-f0-9-]{36}$/);
    expect(result.proposal).toBeUndefined();
    const payload = f.appended[0];
    expect(payload.business.askUser).toMatchObject({ question: askPayload.question, sequence: 1 });
    expect(payload.message).toBe('平台奖金 364.82 元到账了，记一下');
    expect(f.audits.filter(entry => entry.phase === 'ask-issue')).toHaveLength(1);
    expect(f.legacy.prepareTransactionProposal).not.toHaveBeenCalled();
    expect(f.legacy.persistTransactionBatch).not.toHaveBeenCalled();
  });
  test('续跑轮把 open 卡注入 TASK_INPUT.askUser（currentTurnMayAnswer=true）', async () => {
    const askId = id();
    const stored = { ...createAskUserCard({ conversationId: id(), turnId: id(), sequence: 1,
      question: askPayload.question, options: askPayload.options, allowFreeText: true, now }), answered: false, replied: false };
    const f = fixture([final({ answer: '好的，这笔按招商银行卡整理草稿。' })], { storedAskUser: { ...stored, askId } });
    await f.send();
    expect(taskInput(f).askUser).toMatchObject({ status: 'open', currentTurnMayAnswer: true, repliedEarlier: false });
  });
  test('resolve 闭环：选项答案回注为结构化用户轮并触发续跑', async () => {
    const askId = id();
    const stored = { ...createAskUserCard({ conversationId: id(), turnId: id(), sequence: 1,
      question: askPayload.question, options: askPayload.options, allowFreeText: true, now }), answered: false, replied: false };
    const f = fixture([final({ answer: '好的，这笔 364.82 按招商银行卡整理。' })], { storedAskUser: { ...stored, askId } });
    const result = await f.service.resolveAskUser('owner', { conversationId: f.conversationId, askId, optionId: 'B' });
    expect(f.appended[0].message).toBe('回答澄清提问：招商银行卡');
    expect(f.appended[0].askAnswer).toMatchObject({ askId, optionId: 'B', label: '招商银行卡' });
    expect(f.appended[0].requestId).toBe(deriveDeterministicRequestId(askId, { optionId: 'B' }));
    expect(taskInput(f).askUser).toMatchObject({ status: 'open', currentTurnMayAnswer: true });
    expect(result.answer).toBe('好的，这笔 364.82 按招商银行卡整理。');
    expect(f.audits.filter(entry => entry.phase === 'ask-resolve')).toHaveLength(1);
  });
  test('resolve 自由文本：allowFreeText 开启时以自定义回答续跑', async () => {
    const askId = id();
    const stored = { ...createAskUserCard({ conversationId: id(), turnId: id(), sequence: 1,
      question: askPayload.question, options: askPayload.options, allowFreeText: true, now }), answered: false, replied: false };
    const f = fixture([final({ answer: '好的，这笔按现金整理。' })], { storedAskUser: { ...stored, askId } });
    await f.service.resolveAskUser('owner', { conversationId: f.conversationId, askId, freeText: ' 记到现金 ' });
    expect(f.appended[0].message).toBe('回答澄清提问：记到现金');
    expect(f.appended[0].askAnswer).toMatchObject({ askId, freeText: '记到现金' });
  });
  test('resolve 边界：未知卡/已答/过期/非法选项/关闭自由文本', async () => {
    const askId = id();
    const stored = { ...createAskUserCard({ conversationId: id(), turnId: id(), sequence: 1,
      question: askPayload.question, options: askPayload.options, allowFreeText: false, now }), answered: false, replied: false };
    const f = fixture([final({ answer: '好的' })], { storedAskUser: { ...stored, askId } });
    await expect(f.service.resolveAskUser('owner', { conversationId: f.conversationId, askId: id(), optionId: 'A' }))
      .rejects.toMatchObject({ code: 'AI_ASK_NOT_FOUND' });
    await expect(f.service.resolveAskUser('owner', { conversationId: f.conversationId, askId, optionId: 'E' }))
      .rejects.toMatchObject({ code: 'AI_INVALID_INPUT' });
    await expect(f.service.resolveAskUser('owner', { conversationId: f.conversationId, askId, freeText: '现金' }))
      .rejects.toMatchObject({ code: 'AI_ASK_TEXT_DISALLOWED' });
    await expect(f.service.resolveAskUser('owner', { conversationId: f.conversationId, askId }))
      .rejects.toMatchObject({ code: 'AI_INVALID_INPUT' });
    await expect(f.service.resolveAskUser('owner', { conversationId: f.conversationId, askId,
      optionId: 'A', freeText: '现金' })).rejects.toMatchObject({ code: 'AI_INVALID_INPUT' });
    const f2 = fixture([final({ answer: '好的' })], { storedAskUser: { ...stored, askId, answered: true } });
    await expect(f2.service.resolveAskUser('owner', { conversationId: f2.conversationId, askId, optionId: 'A' }))
      .rejects.toMatchObject({ code: 'AI_ASK_ENDED' });
    const f3 = fixture([final({ answer: '好的' })], { storedAskUser: { ...stored, askId,
      expiresAt: now().getTime() - 1 } });
    await expect(f3.service.resolveAskUser('owner', { conversationId: f3.conversationId, askId, optionId: 'A' }))
      .rejects.toMatchObject({ code: 'AI_ASK_ENDED' });
  });
  test('普通 chat 轮带 askAnswer：服务端校验开卡、覆写消息并落标记', async () => {
    const askId = id();
    const stored = { ...createAskUserCard({ conversationId: id(), turnId: id(), sequence: 1,
      question: askPayload.question, options: askPayload.options, allowFreeText: true, now }), answered: false, replied: false };
    const f = fixture([final({ answer: '好的，这笔 364.82 按招商银行卡整理。' })], { storedAskUser: { ...stored, askId } });
    await f.send('', { askAnswer: { askId, optionId: 'B' } });
    expect(f.appended[0].message).toBe('回答澄清提问：招商银行卡');
    expect(f.appended[0].askAnswer).toMatchObject({ askId, optionId: 'B', label: '招商银行卡' });
    expect(taskInput(f).askUser).toMatchObject({ status: 'open', currentTurnMayAnswer: true });
    expect(f.audits.filter(entry => entry.phase === 'ask-issue')).toHaveLength(0);
  });
  test('chat 轮 askAnswer 边界：已答/过期/非法选项', async () => {
    const askId = id();
    const stored = { ...createAskUserCard({ conversationId: id(), turnId: id(), sequence: 1,
      question: askPayload.question, options: askPayload.options, allowFreeText: true, now }), answered: false, replied: false };
    const f = fixture([final({ answer: '好的' })], { storedAskUser: { ...stored, askId } });
    await expect(f.send('', { askAnswer: { askId, optionId: 'E' } })).rejects.toMatchObject({ code: 'AI_INVALID_INPUT' });
    await expect(f.send('', { askAnswer: { askId, optionId: 'A', freeText: '微信' } })).rejects.toMatchObject({ code: 'AI_INVALID_INPUT' });
    const f2 = fixture([final({ answer: '好的' })], { storedAskUser: { ...stored, askId, answered: true } });
    await expect(f2.send('', { askAnswer: { askId, optionId: 'A' } })).rejects.toMatchObject({ code: 'AI_ASK_ENDED' });
    const f3 = fixture([final({ answer: '好的' })], { storedAskUser: { ...stored, askId, expiresAt: now().getTime() - 1 } });
    await expect(f3.send('', { askAnswer: { askId, optionId: 'A' } })).rejects.toMatchObject({ code: 'AI_ASK_ENDED' });
    const f4 = fixture([final({ answer: '好的' })], { storedAskUser: null });
    await expect(f4.send('', { askAnswer: { askId, optionId: 'A' } })).rejects.toMatchObject({ code: 'AI_ASK_NOT_FOUND' });
  });
  test('日期歧义端到端：服务器锚定后日期进待补缺项（含「日期」），不再推断拒绝', async () => {
    const message = '帮我记一下 4 号那笔钱。';
    const datedClarification = { answer: '这笔先按 2026-11-04 理解，请补充金额。', proposal: null,
      clarification: { items: [{ kind: 'transaction.create',
        fields: { direction: null, amount: null, currency: 'CNY', transDate: '2026-11-04', categoryRef: null, accountRef: null, payMethod: null, remark: '' },
        evidence: { sourceTurn: 0, quote: message, dateSourceTurn: 0, dateQuote: '4 号' } }] } };
    const f = fixture([final(datedClarification)]);
    const result = await f.send(message);
    // 服务器锚定扫描 userTurns：'4 号' 无法锚到 2026-11-04（无月份上下文）→ 日期置 null → 待补
    expect(result.pendingTask).toBeTruthy();
    expect(result.pendingTask.items[0].fields.transDate).toBeNull();
    expect(result.pendingTask.items[0].missingFields).toContain('日期');
    expect(result.pendingTask.status).toBe('awaiting_input');
    expect(f.legacy.prepareTransactionProposal).not.toHaveBeenCalled();
  });
  test('修A 方向待补（V4 接管后形态迁移）：带金额记账原话出 captureCard，缺项含「方向」', async () => {
    const message = '帮我记一下 11月4号 38.62元';
    // PLAN_AI_V4_CHAT_CAPTURE_20261122：带显式金额且无待补批次的记账原话由 V4 确定性管道接管，
    // 缺字段不再走 V3 clarification/pendingTask，而是 captureCard.transactions[0].missing（卡片上直接补）。
    const f = fixture([{ message: { content: JSON.stringify([{ amount: '38.62', direction: null, transDate: '2026-11-04',
      categoryHint: null, accountHint: null, payMethod: null }]) } }]);
    const result = await f.send(message);
    expect(result.captureCard).toBeTruthy();
    expect(result.captureCard.transactions).toHaveLength(1);
    expect(result.captureCard.transactions[0].fields.direction).toBeNull();
    expect(result.captureCard.transactions[0].missing).toContain('方向');
    expect(result.captureCard.transactions[0].fields.amount).toBe('38.62');
    expect(f.legacy.prepareTransactionProposal).not.toHaveBeenCalled();
  });
  test('修C→修F 空日期：服务器锚定后日期进待补缺项，不再整轮拒绝', async () => {
    const message = '帮我记一下 4 号那笔钱。';
    const nullDate = { answer: '请告诉我金额。', proposal: null,
      clarification: { items: [{ kind: 'transaction.create',
        fields: { direction: null, amount: null, currency: 'CNY', transDate: null, categoryRef: null, accountRef: null, payMethod: null, remark: '' },
        evidence: { sourceTurn: 0, quote: message } }] } };
    const f = fixture([final(nullDate)]);
    const result = await f.send(message);
    expect(result.pendingTask).toBeTruthy();
    expect(result.pendingTask.items[0].fields.transDate).toBeNull();
    expect(result.pendingTask.items[0].missingFields).toContain('日期');
    expect(result.pendingTask.status).toBe('awaiting_input');
  });
  test('没有绑定原卡或澄清回答时，裸记账命令不能自动拿历史金额和日期', async () => {
    const priorHistory = [{ role: 'user', content: '11 月 4 号那天，我在超市花了 38.62 元，工商银行卡付的。', sourceDate: '2026-11-20' }];
    const narration = '11 月 4 号那天，我在超市花了 38.62 元，工商银行卡付的。';
    const wrongIndex = { answer: '这笔我来记。', proposal: null,
      clarification: { items: [{ kind: 'transaction.create',
        fields: { direction: 0, amount: '38.62', currency: 'CNY', transDate: '2026-11-04', categoryRef: null, accountRef: null, payMethod: null, remark: '超市购物' },
        evidence: { sourceTurn: 0, quote: narration, dateSourceTurn: 1, dateQuote: '11 月 4 号' } }] } };
    const f = fixture([packet('我先核对缺项。'), final(wrongIndex)], { priorHistory });
    const result = await f.send('帮我记一下');
    expect(result.pendingTask).toBeTruthy();
    expect(result.pendingTask.items[0].fields).toMatchObject({ transDate: null, amount: null });
    const stored = f.appended.at(-1).business.pendingTransactions;
    expect(stored.sources.map(source => source.text)).toEqual(['帮我记一下']);
    expect(f.legacy.prepareTransactionProposal).not.toHaveBeenCalled();
  });
  test('修B2 语义计划下标失配：recovery 附 turnIndexMap 指路', async () => {
    const priorHistory = [{ role: 'user', content: '11 月 4 号那天，我在超市花了 38.62 元，工商银行卡付的。', sourceDate: '2026-11-20' }];
    const wrongIndexTask = { answer: '我来整理这笔。', proposal: null, proposals: null,
      interpretation: { version: 1, tasks: [{ kind: 'transaction.create', action: 'prepare',
        fields: { direction: 0, amount: '38.62', currency: 'CNY', transDate: '2026-11-04' },
        requestEvidence: { sourceTurn: 1, quote: '帮我记一下' },
        fieldEvidence: { direction: { sourceTurn: 0, quote: '花了' }, amount: { sourceTurn: 0, quote: '38.62 元' },
          currency: { sourceTurn: 0, quote: '38.62 元' }, transDate: { sourceTurn: 1, quote: '帮我记一下' } },
        taskRef: null, currency: null, alternatives: [] }] }, clarification: null, chart: null };
    const f = fixture([packet('我先核对原话。'), final(wrongIndexTask), final(wrongIndexTask)], { priorHistory });
    await f.send('帮我记一下').catch(error => error);
    const recoveries = f.audits.filter(entry => entry.phase === 'output-recovery');
    expect(recoveries.length).toBeGreaterThanOrEqual(1);
    expect(recoveries[0].response.hints.turnIndexMap).toEqual([
      { sourceTurn: 0, text: '11 月 4 号那天，我在超市花了 38.62 元，工商银行卡付的。' },
      { sourceTurn: 1, text: '帮我记一下' }]);
    expect(recoveries[0].response.hints.turnIndexHint).toContain('sourceTurn 是 userTurns 数组下标');
  });
  test('连问上限：sequence 达标后继续 ask_user 按校验失败链回落', async () => {
    const askId = id();
    const stored = { ...createAskUserCard({ conversationId: id(), turnId: id(), sequence: ASK_USER_MAX_SEQUENCE,
      question: askPayload.question, options: askPayload.options, allowFreeText: true, now }), answered: false, replied: false };
    const f = fixture([final({ answer: '这笔是哪个账户？', ask_user: askPayload }), final({ answer: '这笔是哪个账户？', ask_user: askPayload })],
      { storedAskUser: { ...stored, askId } });
    const error = await f.send().catch(value => value);
    expect(error).toMatchObject({ code: 'AI_VALIDATION_EXHAUSTED', status: 502 });
    expect(f.provider).toHaveBeenCalledTimes(3);
    expect(f.appended).toHaveLength(0);
  });
});
