// 真实会话 79f1d943（2026-11-18「我当前的分类有哪些」失败）链路回放。
// 断言：开放模式清单查询走 list_choices+categoryType、不弹授权卡、不写无证据数量、
// 不被 finance-categories 统计口径钉死；统计问句与业务模式 create/update 不受影响。
jest.mock('../../src/common/config/db', () => ({ execute: jest.fn(() => { throw new Error('Public DB forbidden'); }), getConnection: jest.fn() }));
jest.mock('mysql2/promise', () => ({ createPool: jest.fn(() => { throw new Error('MySQL forbidden'); }) }));
jest.mock('axios', () => ({ post: jest.fn(() => { throw new Error('AI forbidden'); }) }));
const crypto = require('crypto');
const { createV3Service } = require('../../src/modules/ai/service/orchestration/v3Service');
const { createPreviewStore } = require('../../src/modules/ai/service/query/analysisPreviews');
const { explicitDatasetIntent } = require('../../src/modules/ai/service/query/queryDatasetIntent');
const { OPEN_SYSTEM_PROMPT, OPEN_FINALIZE_PROMPT } = require('../../src/modules/ai/service/conversation/openConversation');
const { SYSTEM_PROMPT } = require('../../src/modules/ai/service/orchestration/v3Prompt');
const { validateTool } = require('../../src/modules/ai/service/orchestration/v3Tools');
const id = () => crypto.randomUUID();
const now = () => new Date('2026-11-18T04:00:00Z');

function replayFixture(responses, { unauthorized = false } = {}) {
  const scripted = [...responses, responses.at(-1)];
  const conversationId = id(), history = [], audits = [], runs = new Map();
  const previewsById = new Map();
  const previewSql = async (sql, params) => {
    if (sql.startsWith("UPDATE ai_analysis_preview SET payload = 'expired'")) return [{ affectedRows: 0 }];
    if (sql.startsWith('INSERT INTO ai_analysis_preview')) {
      const [pid, user_id, digest, payload, created_at, expires_at] = params;
      previewsById.set(pid, { id: pid, user_id, digest, payload, created_at, expires_at, approved_at: null }); return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('SELECT id, user_id, digest')) {
      const row = previewsById.get(params[0]) || [...previewsById.values()].at(-1);
      return [[...(row ? [{ ...row, user_id: params[1], expires_at: Number(row.expires_at) || Date.now() + 900000 }] : [])]];
    }
    if (sql.startsWith('UPDATE ai_analysis_preview SET approved_at')) { const row = previewsById.get(params[1]); if (row) row.approved_at = params[0]; return [{ affectedRows: row ? 1 : 0 }]; }
    if (sql.startsWith('UPDATE ai_analysis_preview SET request_id')) { const row = previewsById.get(params[1]); if (!row || row.request_id) return [{ affectedRows: 0 }]; row.request_id = params[0]; return [{ affectedRows: 1 }]; }
    return [{ affectedRows: 1 }];
  };
  const conn = { beginTransaction: jest.fn(async () => {}), commit: jest.fn(async () => {}), rollback: jest.fn(async () => {}), release: jest.fn(), execute: jest.fn(previewSql) };
  const executor = { getConnection: jest.fn(async () => conn), execute: jest.fn(previewSql) };
  const requestGuard = { run: jest.fn(async (_, request, work) => {
    if (runs.has(request.requestId)) return runs.get(request.requestId);
    let count = 0;
    const budget = { requestId: request.requestId, calls: 0, check: jest.fn(), tool: jest.fn(), invoke: async fn => { if (count >= request.maxProviderCalls) throw Object.assign(new Error('预算'), { code: 'AI_PROVIDER_CALL_LIMIT' }); budget.calls = ++count; return fn(); } };
    const p = work(budget); runs.set(request.requestId, p); return p;
  }), saveV3Recovery: jest.fn() };
  const state = { config: { mode: 'deepseek', dataSource: 'user-readonly', baseUrl: 'https://api.example.com', model: 'fixture-model', apiKey: 'fixture', dailyProviderLimit: 100 }, connectionId: id(), requestGuard,
    businessPolicy: { enabled: true, domains: ['finance', 'account', 'card', 'budget', 'todo', 'fund', 'asset', 'fixedAsset', 'work', 'installment'],
      actions: ['transaction.create', 'budget.create', 'todo.create', 'category.create', 'category.update'] },
    conversationStore: { open: jest.fn(async () => ({ id: conversationId, history, latestDraftId: null })), session: jest.fn(async () => ({ id: conversationId })),
      loadQueryContext: jest.fn(async () => null),
      append: jest.fn(async (_, __, payload) => { if (payload.message) history.push({ role: 'user', content: payload.message, turnId: payload.requestId, sourceDate: '2026-11-18' });
        history.push({ role: 'assistant', content: payload.answer, turnId: payload.requestId, queryContext: payload.queryContext }); }),
      appendFailure: jest.fn(async (_, __, payload) => history.push({ role: 'assistant', content: payload.notice, failure: { code: payload.errorCode } })) } };
  // 清单候选：finance 域、五类候选；无数据集金额行。
  const raw = { scope: { domains: ['finance'], startDate: '2026-11-01', endDate: '2026-11-18' }, asOf: now().toISOString(), datasets: [],
    choices: { cards: [], categories: [
      { id: 'cat-expense-1', name: '餐饮', type: 'expense', remark: '吃饭' },
      { id: 'cat-income-1', name: '工资', type: 'income', remark: '' },
      { id: 'cat-bank-1', name: '招商银行', type: 'bank', remark: '' },
    ], todos: [], funds: [], fixedAssets: [], moods: [] } };
  const repository = { query: jest.fn(async () => raw) };
  const previews = createPreviewStore({ executor, now: () => now().getTime() });
  const grants = { requireCoverage: jest.fn(async (user, domains) => {
    // 模拟"从未授权任何业务域"的用户：只有清单查询豁免时才不应抛卡
    if (unauthorized && Array.isArray(domains) && domains.includes('finance')) {
      const e = new Error('需要你的授权后才能使用这项能力'); e.code = 'AI_GRANT_REQUIRED'; throw e;
    }
  }) };
  const proposals = { create: jest.fn(async (_, input, connection) => ({ id: id(), ...input, status: 'pending', version: 1, connection })), get: jest.fn() };
  const provider = jest.fn(async () => scripted[provider.mock.calls.length - 1] ?? scripted.at(-1));
  const legacy = { getRuntime: () => state, prepareTransactionProposal: jest.fn(), persistTransactionBatch: jest.fn() };
  const service = createV3Service({ legacyService: legacy, businessService: {}, executor, repository, previews, proposals, provider, grants,
    memoryStore: { list: async () => ({ files: [], warnings: [] }) },
    callLog: { record: entry => audits.push(entry) }, now });
  const send = (message, overrides = {}) => service.chat('owner', { requestId: id(), message, conversationId, consent: true, mode: 'analysis', ...overrides });
  return { service, send, provider, grants, repository, audits, state, raw };
}
const toolCall = (name, args) => ({ role: 'assistant', content: null, tool_calls: [{ id: 'call_' + id(), type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const finalAnswer = answer => ({ role: 'assistant', content: answer }); // 开放模式答复是正文，不是 JSON

test('开放模式提示词含分类清单+create/update 指引与"只报名称不报数量"', () => {
  expect(OPEN_SYSTEM_PROMPT).toContain('categoryType');
  expect(OPEN_SYSTEM_PROMPT).toContain('只列候选返回的真实name与remark');
  expect(OPEN_SYSTEM_PROMPT).toContain('不自行统计分类数量');
  expect(OPEN_SYSTEM_PROMPT).toContain('category.create');
  expect(OPEN_FINALIZE_PROMPT).toContain('不自数');
  // 业务模式（v4.44）既有指引仍在
  expect(SYSTEM_PROMPT).toContain('记账缺分类的两阶段衔接');
});

test('清单问句不再钉到 finance-categories 统计；统计问句仍钉住', () => {
  for (const m of ['我当前的分类有哪些', '列出所有分类', '分类清单', '我的银行分类有哪些'])
    expect(explicitDatasetIntent(m, { subject: 'finance', metric: 'summary' }).targetDatasetId).toBeNull();
  for (const m of ['分类收支统计', '按分类统计支出', '各分类消费排行'])
    expect(explicitDatasetIntent(m, { subject: 'finance', metric: 'category-summary' }).targetDatasetId).toBe('finance-categories');
});

test('回放会话 79f1d943：分类清单走 list_choices+categoryType，不弹授权卡，无数量数字不被证据门拦', async () => {
  const categoryTypeCall = toolCall('list_choices', { domain: 'finance', group: 'categories', categoryType: 'expense' });
  const f = replayFixture([
    categoryTypeCall,
    finalAnswer('你当前的支出分类有：餐饮（吃饭）。'),
  ]);
  const result = await f.send('我当前的分类有哪些');
  // 工具确实被调用且带 categoryType
  const toolAudits = f.audits.filter(a => a.phase === 'tool' && a.toolName === 'list_choices');
  expect(toolAudits.length).toBeGreaterThan(0);
  // 清单查询未因分类清单读触发 AI_GRANT_REQUIRED 错误卡（授权门不拦此路径）
  const grantErrors = f.audits.filter(a => a.status === 'error' && a.code === 'AI_GRANT_REQUIRED');
  expect(grantErrors).toHaveLength(0);
  // 无数字证据门拦截 / 无预算耗尽
  expect(f.audits.some(a => a.code === 'AI_NUMBER_NOT_GROUNDED' || a.code === 'AI_VALIDATION_EXHAUSTED')).toBe(false);
  // 应用返回正文答案（不含 JSON 提案）
  expect(result.answer).toContain('餐饮');
  expect(result.answer).not.toMatch(/\d+\s*个(?:分类|收入|支出)/);
});

test('从未授权任何业务域的用户问分类清单，不被数据授权卡拦住', async () => {
  const f = replayFixture([
    toolCall('list_choices', { domain: 'finance', group: 'categories', categoryType: 'expense' }),
    finalAnswer('你当前的支出分类有：餐饮（吃饭）。'),
  ], { unauthorized: true });
  const result = await f.send('我当前的分类有哪些');
  expect(result.answer).toContain('餐饮');
  expect(f.audits.some(a => a.code === 'AI_GRANT_REQUIRED')).toBe(false);
});

test('数字证据门口径未放宽：提示词仍要求数字有据，清单通道只列名称', () => {
  // 清单修复只加"不自数"，未删任何既有数字证据要求
  expect(OPEN_SYSTEM_PROMPT).toContain('派生数字');
  expect(OPEN_SYSTEM_PROMPT).toContain('calculate');
  expect(OPEN_FINALIZE_PROMPT).toContain('不自数');
});

test('categoryType 参数在开放模式工具定义中可用且受五类枚举约束', () => {
  expect(() => validateTool('list_choices', { domain: 'finance', group: 'categories', categoryType: 'expense' }, '2026-11-18')).not.toThrow();
  expect(() => validateTool('list_choices', { domain: 'finance', group: 'categories', categoryType: 'invalid' }, '2026-11-18')).toThrow();
});

test('13:43 实机回归一：不同 categoryType 的查询不命中 seen 回放（缓存键含 categoryType）', async () => {
  // 实机现象：categoryType=expense 与 income（都无 direction）同键，第二次被回放成
  // 第一次的 expense 结果；fixed/bank+both 也回放 asset 结果。
  const f = replayFixture([
    toolCall('list_choices', { domain: 'finance', group: 'categories', categoryType: 'expense' }),
    toolCall('list_choices', { domain: 'finance', group: 'categories', categoryType: 'income' }),
    toolCall('list_choices', { domain: 'finance', group: 'categories', categoryType: 'bank' }),
    finalAnswer('支出分类：餐饮（吃饭）。收入分类：工资。银行分类：招商银行。'),
  ]);
  const result = await f.send('我当前的分类有哪些');
  // repository.query 被真实执行三次（各类型独立查询），不是一次真查两次回放
  expect(f.repository.query).toHaveBeenCalledTimes(3);
  // 每次的 SQL 类型过滤值不同（businessRead 收到不同 categoryType）
  const calls = f.repository.query.mock.calls.map(call => call[1]);
  expect(calls.map(args => args.categoryType)).toEqual(['expense', 'income', 'bank']);
  expect(result.answer).toContain('招商银行');
});

test('13:43 实机回归二：回执 effectiveArgs 透出 categoryType，模型可自证过滤生效', async () => {
  const f = replayFixture([
    toolCall('list_choices', { domain: 'finance', group: 'categories', categoryType: 'expense' }),
    finalAnswer('支出分类：餐饮（吃饭）。'),
  ]);
  await f.send('我当前的分类有哪些');
  const toolAudit = f.audits.find(a => a.phase === 'tool' && a.toolName === 'list_choices');
  const payload = JSON.stringify(toolAudit.response);
  expect(payload).toContain('categoryType');
  expect(payload).toContain('expense');
});

test('13:43 实机回归三：候选回执透出 remark（名称+备注按拍板开放）', async () => {
  const f = replayFixture([
    toolCall('list_choices', { domain: 'finance', group: 'categories', categoryType: 'expense' }),
    finalAnswer('支出分类：餐饮（备注：吃饭）。'),
  ]);
  const result = await f.send('我当前的分类有哪些');
  const toolAudit = f.audits.find(a => a.phase === 'tool' && a.toolName === 'list_choices');
  const categories = JSON.parse(JSON.stringify(toolAudit.response?.result?.choices?.categories || []));
  const dining = categories.find(row => row.name === '餐饮');
  expect(dining?.remark).toBe('吃饭');
  expect(dining?.ref).toMatch(/^r_[0-9a-f]{32}$/);
  expect(result.answer).toContain('吃饭');
});

test('提示词：报告异常不写数量词（数字证据门口径不放宽）', () => {
  expect(OPEN_SYSTEM_PROMPT).toContain('不写数量词');
  expect(OPEN_SYSTEM_PROMPT).toContain('同名重复条目');
});
