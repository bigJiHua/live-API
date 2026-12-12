// V4 对话内记账「确认出草稿」端点（2026-11-23 实机修复）：
// ① 连接设置是惰性暖机的 → confirm 必须先 warmupSettings，否则用户点"确认"会拿到
//    AI_SETTINGS_LOADING（"AI 连接配置正在恢复，请稍后重试"）；
// ② 授权前置必须发生在「读候选」之前；
// ③ 失败必须留审计（此前失败时全库无任何痕迹，只能靠响应体反推）。
jest.mock('../../src/common/config/db', () => ({ execute: jest.fn(() => { throw new Error('Public DB forbidden'); }),
  getConnection: jest.fn(() => { throw new Error('Public DB forbidden'); }) }));
const { createV4Routes } = require('../../src/modules/ai/v4/routes');
const { AiError } = require('../../src/modules/ai/service/core/errors');
const { randomUUID } = require('crypto');

const CARD = { id: 'card-6036', alias: '超惠真金', card_type: 'credit', last4_no: '6036', bankRef: 'bank-icbc', bankName: '中国工商银行' };
const CATEGORY = { id: 'cat-shop', name: '买菜', type: 'expense', remark: '' };
const FIELDS = { amount: '3.8', direction: 0, transDate: '2026-11-23', categoryRef: 'cat-shop', accountRef: 'card-6036', payMethod: '银行卡' };

function makeRes() {
  const res = { statusCode: 200, payload: null };
  res.status = code => { res.statusCode = code; return res; };
  res.json = body => { res.payload = body; return res; };
  return res;
}

function harness(overrides = {}) {
  const order = [];
  const executor = { execute: jest.fn(async sql => {
    order.push('candidates');
    if (sql.includes('FROM card_base')) return [[CARD]];
    if (sql.includes('FROM bus_category')) return [[CATEGORY]];
    return [[]];
  }) };
  const callLog = { record: jest.fn() };
  const routes = createV4Routes({
    executor,
    legacyService: {
      warmupSettings: jest.fn(async () => { order.push('warmup'); }),
      // 2026-11-23：写路径改走公开的本地草稿入口（V3 待补齐/财务核查表单已验证的那条）
      createLocalTransactionDraft: jest.fn(async (userId, input) => {
        order.push('draft');
        return { contractVersion: 2, draft: { id: `draft-${input.fields.amount}`, version: 1, fields: input.fields }, request: { requestId: input.requestId } };
      }),
      peekSessionGrant: jest.fn(async () => ({ granted: true, access: 'operate' })),
    },
    requireAccess: () => { order.push('access'); },
    requireFinanceGrant: async () => { order.push('grant'); },
    callLog,
    ...overrides,
  });
  return { routes, executor, callLog, order };
}

test('原卡恢复绑定当前用户、会话和提交笔数；不匹配时不读取候选或生成草稿', async () => {
  const captureId = randomUUID(), conversationId = randomUUID();
  const createLocalTransactionDraft = jest.fn();
  const loadCaptureCard = jest.fn(async () => null);
  const { routes, executor } = harness({ legacyService: { createLocalTransactionDraft, loadCaptureCard } });
  const req = { userId: 'owner', body: { captureId, requestId: captureId, conversationId, fields: [FIELDS] } };
  const foreign = makeRes(); await routes.handleConfirm(req, foreign);
  expect(foreign.payload.code).toBe('AI_CAPTURE_CONFLICT');
  expect(loadCaptureCard).toHaveBeenCalledWith('owner', conversationId, captureId);
  loadCaptureCard.mockResolvedValueOnce({ captureId, transactions: [FIELDS, FIELDS] });
  const truncated = makeRes(); await routes.handleConfirm(req, truncated);
  expect(truncated.payload.code).toBe('AI_REQUEST_CONFLICT');
  expect(createLocalTransactionDraft).not.toHaveBeenCalled();
  expect(executor.execute).not.toHaveBeenCalled();
});

test('confirm 先暖机连接设置再读配置，避免瞬时 AI_SETTINGS_LOADING', async () => {
  const { routes, order } = harness();
  const res = makeRes();
  await routes.handleConfirm({ userId: 'owner', body: { fields: [FIELDS], conversationId: 'conv-1', mode: 'operate' } }, res);
  expect(order.slice(0, 3)).toEqual(['warmup', 'access', 'grant']);
  // 授权在前、读候选在后、出草稿在最后
  expect(order.indexOf('grant')).toBeLessThan(order.indexOf('candidates'));
  expect(order.at(-1)).toBe('draft');
  expect(res.statusCode).toBe(200);
  expect(res.payload.data.results).toHaveLength(1);
  expect(res.payload.data.results[0].draft.id).toBe('draft-3.8');
});

test('写路径走公开的本地草稿入口（不再调用需要 V3 budget 的内部函数）', async () => {
  const { routes } = harness();
  const res = makeRes();
  await routes.handleConfirm({ userId: 'owner', body: { fields: [FIELDS], conversationId: 'conv-1' } }, res);
  expect(res.statusCode).toBe(200);
  const receipt = res.payload.data.results[0];
  expect(receipt.draft).toMatchObject({ id: 'draft-3.8', version: 1 });
});

test('确认恢复先读取持久回执，已完成笔不受旧候选失效影响，也不重复准备', async () => {
  const replay = { draft: { id: 'previous-draft', version: 3 } };
  const readLocalTransactionDraftReplay = jest.fn(async (_, input) => input.fields.amount === '3.8' ? replay : null);
  const createLocalTransactionDraft = jest.fn(async () => { throw new AiError('临时故障', 503, 'AI_GUARD_UNAVAILABLE'); });
  const { routes } = harness({ legacyService: { readLocalTransactionDraftReplay, createLocalTransactionDraft } });
  const body = { requestId: 'same-card', conversationId: 'conv-1', fields: [{ ...FIELDS, categoryRef: 'removed' }, { ...FIELDS, amount: '12' }] };
  const partial = makeRes();
  await routes.handleConfirm({ userId: 'owner', body }, partial);
  expect(partial.statusCode).toBe(503);
  expect(partial.payload).toMatchObject({ code: 'AI_GUARD_UNAVAILABLE', captureProgress: { total: 2, preparedIndexes: [0] } });
  expect(createLocalTransactionDraft).toHaveBeenCalledTimes(1);
  expect(createLocalTransactionDraft.mock.calls[0][1].fields.amount).toBe('12');
  createLocalTransactionDraft.mockResolvedValueOnce({ draft: { id: 'remaining-draft', version: 1 } });
  const resumed = makeRes();
  await routes.handleConfirm({ userId: 'owner', body: { ...body, fields: [body.fields[0], { ...body.fields[1], amount: '13' }] } }, resumed);
  expect(resumed.payload.data.results.map(item => item.draft.id)).toEqual(['previous-draft', 'remaining-draft']);
  expect(createLocalTransactionDraft.mock.calls.map(([, input]) => input.fields.amount)).toEqual(['12', '13']);
  expect(readLocalTransactionDraftReplay.mock.calls[0][1]).toMatchObject({ conversationId: 'conv-1', fields: { categoryId: 'removed' } });
});

// 2026-11-25 第三轮审计 P1：多笔卡「部分成功后改字段」→ 永久 409 死结。
test('多笔里任一笔不完整 → 一次返回全部不完整笔，且**不产生任何草稿**', async () => {
  const { routes, order } = harness();
  const res = makeRes();
  const second = { ...FIELDS, amount: '12', accountRef: null };   // 缺账户
  await routes.handleConfirm({ userId: 'owner', body: { fields: [FIELDS, second], conversationId: 'conv-1' } }, res);
  expect(res.statusCode).toBe(400);
  expect(res.payload.code).toBe('AI_V4_INCOMPLETE');
  expect(res.payload.incomplete).toHaveLength(1);
  expect(res.payload.incomplete[0].index).toBe(1);
  expect(res.payload.incomplete[0].missing).toContain('账户');
  expect(order).not.toContain('draft');   // 一笔都没落库 → 不存在"前笔已成功"的死结
});

test('回执未保存且已回滚必须失败，不能跳过失败笔或继续准备后面的笔', async () => {
  let calls = 0;
  const { routes } = harness({
    legacyService: {
      warmupSettings: jest.fn(async () => {}),
      createLocalTransactionDraft: jest.fn(async (userId, input) => {
        calls += 1;
        if (calls === 1) throw new AiError('本地草稿回执未保存，本次创建已回滚', 409, 'AI_RECEIPT_UNAVAILABLE');
        return { contractVersion: 2, draft: { id: 'draft-second', version: 1, fields: input.fields }, request: { requestId: input.requestId } };
      }),
      peekSessionGrant: jest.fn(async () => ({ granted: true, access: 'operate' })),
    },
  });
  const res = makeRes();
  const second = { ...FIELDS, amount: '12' };
  await routes.handleConfirm({ userId: 'owner', body: { fields: [FIELDS, second], conversationId: 'conv-1' } }, res);
  expect(res.statusCode).toBe(409);
  expect(res.payload).toMatchObject({ code: 'AI_RECEIPT_UNAVAILABLE' });
  expect(res.payload.data).toBeUndefined();
  expect(calls).toBe(1);
});

test('真实 saveLocalRecovery 零行失败不产生成功重放响应', async () => {
  const { createRequestGuard } = require('../../src/modules/ai/service/core/requestGuard');
  const guard = createRequestGuard({ executor: {} });
  const { routes } = harness({ legacyService: {
    createLocalTransactionDraft: async (userId, input) => {
      await guard.saveLocalRecovery({ execute: async () => [{ affectedRows: 0 }] }, userId, input.requestId,
        { contractVersion: 2, draft: { id: 'rolled-back' }, request: { requestId: input.requestId, providerCalls: 0, maxProviderCalls: 0 } });
      throw new Error('Receipt save should have failed');
    },
  } });
  const res = makeRes();
  await routes.handleConfirm({ userId: 'owner', body: { fields: [FIELDS], requestId: 'receipt-failure' } }, res);
  expect(res.statusCode).toBe(409);
  expect(res.payload.code).toBe('AI_RECEIPT_UNAVAILABLE');
  expect(res.payload.data).toBeUndefined();
});

test('部分准备后遇基础设施失败，同字段重试返回原草稿并继续未完成笔', async () => {
  const saved = new Map(); let secondFailed = false; let created = 0;
  const { routes } = harness({ legacyService: {
    createLocalTransactionDraft: async (userId, input) => {
      if (saved.has(input.requestId)) return saved.get(input.requestId);
      if (input.fields.amount === '12' && !secondFailed) {
        secondFailed = true;
        throw new AiError('回执尚不可用', 503, 'AI_RECEIPT_UNAVAILABLE');
      }
      const result = { draft: { id: `persisted-${++created}`, version: 1 } };
      saved.set(input.requestId, result); return result;
    },
  } });
  const body = { fields: [FIELDS, { ...FIELDS, amount: '12' }], requestId: 'stable-batch' };
  const first = makeRes(); await routes.handleConfirm({ userId: 'owner', body }, first);
  expect(first.statusCode).toBe(503); expect(first.payload.data).toBeUndefined();
  const retry = makeRes(); await routes.handleConfirm({ userId: 'owner', body }, retry);
  expect(retry.statusCode).toBe(200);
  expect(retry.payload.data.results.map(item => item.draft.id)).toEqual(['persisted-1', 'persisted-2']);
  expect(created).toBe(2); expect(retry.payload.data.count).toBe(2);
});

test.each([null, {}, { draft: { id: 'invalid', version: 0 } }])('缺失真实草稿回执时不能确认成功：%p', async receipt => {
  const { routes } = harness({ legacyService: { createLocalTransactionDraft: async () => receipt } });
  const res = makeRes(); await routes.handleConfirm({ userId: 'owner', body: { fields: [FIELDS] } }, res);
  expect(res.statusCode).toBe(503); expect(res.payload.code).toBe('AI_RECEIPT_UNAVAILABLE');
});

test('同一张卡片重复确认 → 请求号按笔稳定派生（幂等，不会重复出草稿）', async () => {
  const calls = [];
  const { routes } = harness({
    legacyService: {
      warmupSettings: jest.fn(async () => {}),
      createLocalTransactionDraft: jest.fn(async (userId, input) => {
        calls.push(input.requestId);
        return { draft: { id: `draft-${input.fields.amount}`, version: 1 }, request: { requestId: input.requestId } };
      }),
      peekSessionGrant: jest.fn(async () => ({ granted: true, access: 'operate' })),
    },
  });
  const body = { fields: [FIELDS, { ...FIELDS, amount: '38' }], conversationId: 'conv-1', requestId: 'card-req-1' };
  await routes.handleConfirm({ userId: 'owner', body }, makeRes());
  const first = [...calls];
  await routes.handleConfirm({ userId: 'owner', body }, makeRes());
  // 同一张卡片 → 同一批请求号（服务端回执重放保护据此挡住重复草稿）
  expect(calls).toEqual([...first, ...first]);
  expect(new Set(first).size).toBe(2);
  for (const id of first) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('授权口径按会话授权现状判定（不采信客户端 mode，APP 旧包无 mode 也能用）', async () => {
  const grants = [];
  const { routes } = harness({
    requireFinanceGrant: async (userId, control) => { grants.push(control); },
    legacyService: {
      warmupSettings: jest.fn(async () => {}),
      createLocalTransactionDraft: jest.fn(async () => ({ draft: { id: 'd1', version: 1 } })),
      // 会话没有会话级授权（业务模式）→ 走站点级口径
      peekSessionGrant: jest.fn(async () => ({ granted: false })),
    },
  });
  const res = makeRes();
  await routes.handleConfirm({ userId: 'owner', body: { fields: [FIELDS], conversationId: 'conv-1' } }, res);
  expect(res.statusCode).toBe(200);
  expect(grants[0]).toMatchObject({ domains: ['finance'] });
  expect(grants[0].access).toBeUndefined();
});

test('授权前置发生在读候选之前（未授权读不到本人卡清单）', async () => {
  const order = [];
  const { routes, executor } = harness({
    requireFinanceGrant: async () => {
      order.push('grant');
      throw new AiError('需要你的授权后才能使用这项能力', 403, 'AI_GRANT_REQUIRED');
    },
  });
  const res = makeRes();
  await routes.handleConfirm({ userId: 'owner', body: { fields: [FIELDS], conversationId: 'conv-1', mode: 'operate' } }, res);
  expect(res.statusCode).toBe(403);
  expect(res.payload.code).toBe('AI_GRANT_REQUIRED');
  expect(order).toEqual(['grant']);
  expect(executor.execute).not.toHaveBeenCalled();
});

test('授权失败带 authorizationRequest（前端就地弹授权卡，授权后自动重试）', async () => {
  const request = { version: 1, conversationId: 'conv-1', access: 'operate', expiresAt: 123 };
  const { routes } = harness({
    requireFinanceGrant: async () => {
      const error = new AiError('需要你的授权后才能使用这项能力', 403, 'AI_GRANT_REQUIRED');
      error.authorizationRequest = request;
      throw error;
    },
  });
  const res = makeRes();
  await routes.handleConfirm({ userId: 'owner', body: { fields: [FIELDS], conversationId: 'conv-1' } }, res);
  // 扁平形态（status/code/message 同级，前端错误归一器只认同级字段）
  expect(res.payload).toMatchObject({ status: 403, code: 'AI_GRANT_REQUIRED',
    message: '需要你的授权后才能使用这项能力', authorizationRequest: request });
});

test('失败留审计（phase=v4-capture / tool=confirm），成功也留一条', async () => {
  const failing = harness({ requireAccess: () => { throw new AiError('AI 连接配置正在恢复，请稍后重试', 503, 'AI_SETTINGS_LOADING'); } });
  const res = makeRes();
  await failing.routes.handleConfirm({ userId: 'owner', body: { fields: [FIELDS], conversationId: 'conv-1', mode: 'operate' } }, res);
  expect(res.statusCode).toBe(503);
  expect(res.payload).toEqual({ status: 503, code: 'AI_SETTINGS_LOADING', message: 'AI 连接配置正在恢复，请稍后重试' });
  expect(failing.callLog.record).toHaveBeenCalledWith(expect.objectContaining({ phase: 'v4-capture', toolName: 'confirm',
    status: 'error', errorCode: 'AI_SETTINGS_LOADING', httpStatus: 503, conversationId: 'conv-1' }));

  const ok = harness();
  const okRes = makeRes();
  await ok.routes.handleConfirm({ userId: 'owner', body: { fields: [FIELDS], conversationId: 'conv-1', mode: 'operate' } }, okRes);
  expect(ok.callLog.record).toHaveBeenCalledWith(expect.objectContaining({ phase: 'v4-capture', toolName: 'confirm',
    status: 'ok', response: { count: 1 } }));
});

test('字段未填齐 → 400 扁平错误体（前端能读到 code/missing），且不再查不存在的重复检测表', async () => {
  const { routes, executor } = harness();
  const res = makeRes();
  await routes.handleConfirm({ userId: 'owner', body: { fields: [{ ...FIELDS, categoryRef: null }], conversationId: 'conv-1' } }, res);
  expect(res.statusCode).toBe(400);
  expect(res.payload).toMatchObject({ status: 400, code: 'AI_V4_INCOMPLETE', missing: ['分类'] });
  expect(res.payload.error).toBeUndefined();
  // 2026-11-23 审计：旧的重复检测 SQL 引用 bus_ai_draft.is_deleted / candidate_id（都不存在），
  // 被 catch 吞掉后从未生效；死代码已删除，确认流不应再触碰这些表。
  expect(executor.execute.mock.calls.some(([sql]) => /bus_ai_draft|ai_transaction_candidate/.test(sql))).toBe(false);
});

test('单次超过 5 笔 → 服务端直接 400，不进入写路径', async () => {
  const { routes, executor } = harness();
  const res = makeRes();
  await routes.handleConfirm({ userId: 'owner', body: { fields: Array.from({ length: 6 }, () => ({ ...FIELDS })), conversationId: 'conv-1' } }, res);
  expect(res.statusCode).toBe(400);
  expect(res.payload).toMatchObject({ status: 400, code: 'AI_REQUEST_INVALID', message: '单次最多确认 5 笔收支' });
  expect(executor.execute).not.toHaveBeenCalled();
});
