// PLAN_AI_CLARIFY_20261121 方案一：87ec3c37 真实对话全序列重放。
// 用户消息逐字复刻当次实测；模型按「优秀模型」标准作答——引用从工具回执动态取（同真模型）。
// 断言目标：每一轮的门都必须接受正确候选——任何拒绝都是系统剩余缺陷，不是模型问题。
jest.mock('../../src/common/config/db', () => ({ execute: jest.fn(() => { throw new Error('Public DB forbidden'); }), getConnection: jest.fn(() => { throw new Error('Public DB forbidden'); }) }));
jest.mock('../../src/modules/ai/service/core/deepseek', () => ({ deepseekChat: jest.fn(() => { throw new Error('Real provider forbidden'); }) }));
const publicDb = require('../../src/common/config/db');
const { deepseekChat } = require('../../src/modules/ai/service/core/deepseek');
const crypto = require('crypto');
const { createV3Service } = require('../../src/modules/ai/service/orchestration/v3Service');
const { createPreviewStore } = require('../../src/modules/ai/service/query/analysisPreviews');
const { AiError } = require('../../src/modules/ai/service/core/errors');
const id = () => crypto.randomUUID();
const now = () => new Date('2026-11-21T10:30:00Z');
const final = output => ({ role: 'assistant', content: JSON.stringify({ answer: '请核对', proposal: null, ...output }) });
const call = (name, args, suffix = '') => ({ id: 'call_' + id() + suffix, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const calls = (...toolCalls) => ({ role: 'assistant', content: null, tool_calls: toolCalls });
// 动态响应：从 provider 入参里取最近的 tool 回执，按真模型方式提取 ref 再作答。
const toolRefs = call => {
  const messages = call[1] || [];
  const toolMsgs = messages.filter(m => m && m.role === 'tool');
  const parsedList = toolMsgs.map(toolMsg => {
    const rawContent = typeof toolMsg.content === 'string' ? toolMsg.content : JSON.stringify(toolMsg.content);
    try { return JSON.parse(rawContent); } catch (error) { return {}; }
  });
  return { cards: parsedList.flatMap(parsed => parsed.choices?.cards || []),
    categories: parsedList.flatMap(parsed => parsed.choices?.categories || []) };
};
const refsFromLast2Tools = toolRefs;

function fixture() {
  const scripted = [];
  let round = 0;
  const history = [], audits = [], appended = [];
  const conversationId = id();
  const conn = { beginTransaction: jest.fn(async () => {}), commit: jest.fn(async () => {}), rollback: jest.fn(async () => {}), release: jest.fn(), execute: jest.fn(async () => [{ affectedRows: 1 }]) };
  const previewsById = new Map();
  const executor = { getConnection: jest.fn(async () => conn), execute: jest.fn(async (sql, params) => {
    if (sql.startsWith("UPDATE ai_analysis_preview SET payload = 'expired'")) return [{ affectedRows: 0 }];
    if (sql.startsWith('INSERT INTO ai_analysis_preview')) {
      const [pid, user_id, digest, payload, created_at, expires_at] = params;
      previewsById.set(pid, { id: pid, user_id, digest, payload, created_at, expires_at, approved_at: null }); return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('SELECT id, user_id, digest')) { const row = previewsById.get(params[0]); return [[...(row && row.user_id === params[1] ? [row] : [])]]; }
    if (sql.startsWith('UPDATE ai_analysis_preview SET approved_at')) { const row = previewsById.get(params[1]); if (row) row.approved_at = params[0]; return [{ affectedRows: 1 }]; }
    if (sql.startsWith('UPDATE ai_analysis_preview SET request_id')) { const row = previewsById.get(params[1]); if (!row || row.request_id) return [{ affectedRows: 0 }]; row.request_id = params[0]; return [{ affectedRows: 1 }]; }
    return [{ affectedRows: 1 }];
  }) };
  const state = { config: { mode: 'deepseek', dataSource: 'user-readonly', baseUrl: 'https://api.example.com', model: 'replay-model', apiKey: 'fixture', dailyProviderLimit: 100 }, connectionId: id(),
    businessPolicy: { enabled: true, domains: ['finance', 'card'], actions: ['transaction.create'] },
    conversationStore: { open: jest.fn(async () => ({ id: conversationId, history, latestDraftId: null })), session: jest.fn(async () => ({ id: conversationId })),
      append: jest.fn(async (_, __, payload) => {
        appended.push(payload);
        if (payload.message) history.push({ role: 'user', content: payload.message, turnId: payload.requestId, sourceDate: '2026-11-21' });
        // business 透传（PLAN_AI_V4_CHAT_CAPTURE_20261122）：pendingContext 靠 meta.business.pendingTransactions
        // 投影（store 无 loadPendingTransactionContext 时），缺它会让续接轮的 pendingContext 判 null。
        history.push({ role: 'assistant', content: payload.answer, turnId: payload.requestId, ...(payload.business ? { business: payload.business } : {}) });
      }),
      appendFailure: jest.fn(async (_, __, payload) => history.push({ role: 'user', content: payload.message, turnId: payload.requestId, sourceDate: '2026-11-21' },
        { role: 'assistant', content: payload.notice, turnId: payload.requestId, failure: { requestId: payload.requestId, code: payload.errorCode } })) },
    requestGuard: { run: jest.fn(async (_, request, work) => {
      const budget = { requestId: request.requestId, calls: 0, check: jest.fn(), tool: jest.fn(),
        invoke: async fn => { if (++budget.calls > request.maxProviderCalls) throw new AiError('预算', 502, 'AI_PROVIDER_CALL_LIMIT'); return fn(); } };
      return work(budget);
    }), saveV3Recovery: jest.fn() } };
  const raw = { scope: { domains: ['finance'], startDate: '2026-11-01', endDate: '2026-11-21' }, asOf: now().toISOString(),
    choices: { cards: [{ id: 'internal-card-6042', name: '主刷卡', type: 'debit', bankName: '中国工商银行', tail: '6042' },
      { id: 'internal-card-9999', name: '备用卡', type: 'credit', bankName: '中国招商银行', tail: '9999' }],
      categories: [{ id: 'internal-cat-shop', name: '购物', type: 'expense' }, { id: 'internal-cat-food', name: '餐饮', type: 'expense' }],
      todos: [], funds: [], fixedAssets: [], moods: [] }, datasets: [] };
  const repository = { query: jest.fn(async (_, scope) => ({ ...raw, scope })) };
  const grants = { requireCoverage: jest.fn(async () => {}) };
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
  const send = (message, responses) => {
    scripted.length = 0; scripted.push(...responses, responses.at(-1)); round = 0;
    return service.chat('owner', { requestId: id(), message, conversationId, consent: true });
  };
  return { service, send, state, raw, provider, legacy, audits, appended, history, conversationId, conversationStore: state.conversationStore, previewsById };
}
const auditsOf = f => f.audits.map(entry => entry.phase + (entry.errorCode ? ':' + entry.errorCode : '')).join(', ');
const dump = (f, label) => console.log('REPLAY[' + label + ']', auditsOf(f));

const dateAskCard = { question: '「4 号」指的是哪个月的 4 号？', allowFreeText: true,
  options: [{ id: 'A', label: '本月（2026-11-04）', detail: '' }, { id: 'B', label: '上月（2026-10-04）', detail: '' }] };

test('重放①：首问出澄清卡（已验收行为保持）', async () => {
  const f = fixture();
  const result = await f.send('帮我记一下 4 号那笔钱。', [final({ answer: '「4 号」指的是哪个月的 4 号？', ask_user: dateAskCard })]);
  expect(result.askUser).toMatchObject({ status: 'open', question: dateAskCard.question });
});

test('重放②：澄清回答后出待补充卡，缺项含「方向」（修A）', async () => {
  const f = fixture();
  await f.send('帮我记一下 4 号那笔钱。', [final({ answer: '「4 号」指的是哪个月的 4 号？', ask_user: dateAskCard })]);
  const result = await f.send('回答澄清提问：2026-11-04（本月）', [final({ answer: '日期记下了，还缺金额和支付方式。',
    clarification: { items: [{ kind: 'transaction.create',
      fields: { direction: null, amount: null, currency: 'CNY', transDate: '2026-11-04', categoryRef: null, accountRef: null, payMethod: null, remark: '' },
      evidence: null }] } })]);
  expect(result.pendingTask).toBeTruthy();
  expect(result.pendingTask.items[0].fields.transDate).toBe('2026-11-04');
  expect(result.pendingTask.items[0].missingFields).toContain('方向');
  expect(result.pendingTask.items[0].missingFields).toContain('金额');
});

test('重放③：补金额+分类后卡更新，仍缺方向/账户（待补通道）', async () => {
  const f = fixture();
  await f.send('帮我记一下 4 号那笔钱。', [final({ answer: '「4 号」指的是哪个月的 4 号？', ask_user: dateAskCard })]);
  await f.send('回答澄清提问：2026-11-04（本月）', [final({ answer: '日期记下了。', clarification: { items: [{ kind: 'transaction.create',
    fields: { direction: null, amount: null, currency: 'CNY', transDate: '2026-11-04', categoryRef: null, accountRef: null, payMethod: null, remark: '' },
    evidence: null }] } })]);
  const result = await f.send('38.62 元。 超市购物', [
    calls(call('list_choices', { domain: 'finance', group: 'categories', direction: 'expense' })),
    (...call) => { const { categories } = toolRefs(call); const shop = categories.find(row => row.name === '购物');
      return final({ answer: '金额和分类记下了，还缺方向和账户。', clarification: { items: [{ kind: 'transaction.create',
        fields: { direction: null, amount: '38.62', currency: 'CNY', transDate: '2026-11-04', categoryRef: shop.ref, accountRef: null, payMethod: null, remark: '超市购物' },
        evidence: null }] } }); } ]);
  dump(f, '③');
  expect(result.pendingTask).toBeTruthy();
  expect(result.pendingTask.items[0].fields.amount).toBe('38.62');
  expect(result.pendingTask.items[0].missingFields).toContain('方向');
  expect(result.pendingTask.items[0].missingFields).not.toContain('金额');
});

test('重放④：报卡号时仍无用户方向声明，保留原金额和日期，不提前出草稿', async () => {
  const f = fixture();
  await f.send('帮我记一下 4 号那笔钱。', [final({ answer: '「4 号」指的是哪个月的 4 号？', ask_user: dateAskCard })]);
  const afterDate = await f.send('回答澄清提问：2026-11-04（本月）', [final({ answer: '日期记下了。', clarification: { items: [{ kind: 'transaction.create',
    fields: { direction: null, amount: null, currency: 'CNY', transDate: '2026-11-04', categoryRef: null, accountRef: null, payMethod: null, remark: '' },
    evidence: null }] } })]);
  expect(afterDate.pendingTask.items[0].fields.transDate).toBe('2026-11-04');
  const afterAmount = await f.send('38.62 元。 超市购物', [
    calls(call('list_choices', { domain: 'finance', group: 'categories', direction: 'expense' })),
    (...call) => { const { categories } = toolRefs(call); const shop = categories.find(row => row.name === '购物');
      return final({ answer: '金额和分类记下了。', clarification: { items: [{ kind: 'transaction.create',
        fields: { direction: null, amount: '38.62', currency: 'CNY', transDate: '2026-11-04', categoryRef: shop.ref, accountRef: null, payMethod: null, remark: '超市购物' },
        evidence: null }] } }); } ]);
  expect(afterAmount.pendingTask.items[0].fields.transDate).toBe('2026-11-04');
  expect(afterAmount.pendingTask.taskId).toBe(afterDate.pendingTask.taskId);
  const result = await f.send('我用了工商银行借记卡 6042', [
    calls(call('list_choices', { domain: 'finance', group: 'categories', direction: 'expense' }),
      call('list_choices', { domain: 'finance', group: 'cards' })),
    (...call) => { const refs = refsFromLast2Tools(call); const shop = refs.categories.find(row => row.name === '购物');
      const card = refs.cards.find(row => row.tail === '6042');
      if (!card) { const msgs = (call[1] || []).filter(m => m && m.role === 'tool'); console.log('DEBUG-T4 toolmsgs:', JSON.stringify(msgs.map(m => String(typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).slice(0, 200)))); }
      return final({ answer: '草稿好了：11月4日超市购物 38.62 元，工商银行主刷卡。请核对确认，确认前不会入账。',
        proposal: { kind: 'transaction.create', fields: { direction: 0, amount: '38.62', currency: 'CNY', transDate: '2026-11-04', categoryRef: shop.ref, accountRef: card.ref, payMethod: '银行卡', remark: '超市购物' },
          evidence: null } }); } ]);
  dump(f, '④');
  expect(result.pendingTask).toMatchObject({ status: 'awaiting_input' });
  expect(result.pendingTask.items[0].fields).toMatchObject({ direction: null, amount: '38.62', transDate: '2026-11-04', payMethod: '银行卡' });
  expect(result.pendingTask.items[0].missingFields).toContain('方向');
  expect(f.legacy.prepareTransactionProposal).not.toHaveBeenCalled();
});

afterAll(() => {
  expect(deepseekChat).not.toHaveBeenCalled();
  expect(publicDb.execute).not.toHaveBeenCalled();
});
