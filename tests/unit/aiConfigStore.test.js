const { createAiConfigStore } = require('../../src/modules/ai/service/core/aiConfigStore');
const { getConfig } = require('../../src/modules/ai/service/core/config');
const { AiError } = require('../../src/modules/ai/service/core/errors');

const flush = () => new Promise(resolve => setImmediate(resolve));
const row = values => [{ id: 1, daily_provider_calls: null, max_usage_tokens: null, max_output_tokens: null,
  provider_timeout_ms: null, turn_timeout_ms: null, updated_at: 0, ...values }];

test('无行时 get() 为空对象——与现状逐字节一致', async () => {
  const executor = { execute: jest.fn(async () => [[]]) };
  const store = createAiConfigStore({ executor });
  await store.warmup();
  expect(store.get()).toEqual({});
  expect(store.isReady()).toBe(true);
});

test('NULL 列不下发槽位，非 NULL 列映射为 env 字符串槽位', async () => {
  const executor = { execute: jest.fn(async () => [row({ max_usage_tokens: 45000, daily_provider_calls: 150 })]) };
  const store = createAiConfigStore({ executor });
  await store.warmup();
  expect(store.get()).toEqual({ AI_V3_MAX_USAGE_TOKENS: '45000', AI_V3_DAILY_PROVIDER_CALLS: '150' });
});

test('六列全覆盖', async () => {
  const executor = { execute: jest.fn(async () => [row({ daily_provider_calls: 1, max_usage_tokens: 2,
    max_output_tokens: 3, provider_timeout_ms: 4, turn_timeout_ms: 5, history_tokens: 6 })]) };
  const store = createAiConfigStore({ executor });
  await store.warmup();
  expect(store.get()).toEqual({ AI_V3_DAILY_PROVIDER_CALLS: '1', AI_V3_MAX_USAGE_TOKENS: '2',
    AI_V3_MAX_OUTPUT_TOKENS: '3', AI_PROVIDER_TIMEOUT_MS: '4', AI_V3_TURN_TIMEOUT_MS: '5',
    AI_CONTEXT_HISTORY_TOKENS: '6' });
});

test('表未建时降级纯 env 模式，不阻断启动', async () => {
  const executor = { execute: jest.fn(async () => { throw Object.assign(new Error('no table'), { code: 'ER_NO_SUCH_TABLE' }); }) };
  const store = createAiConfigStore({ executor });
  await expect(store.warmup()).resolves.toBeUndefined();
  expect(store.get()).toEqual({});
  expect(store.isReady()).toBe(true);
});

test('搜索列待迁移时原六项覆盖继续生效', async () => {
  const executor = { execute: jest.fn(async sql => {
    if (sql.includes('search_daily_calls')) throw Object.assign(new Error('missing new column'), { code: 'ER_BAD_FIELD_ERROR',
      sqlMessage: "Unknown column 'search_daily_calls' in 'field list'" });
    return [row({ daily_provider_calls: 30 })];
  }) };
  const store = createAiConfigStore({ executor });
  await store.warmup();
  expect(store.get()).toEqual({ AI_V3_DAILY_PROVIDER_CALLS: '30' });
});

test('次数列覆盖站点槽位，缺新列时不丢原七列配置', async () => {
  const executor = { execute: jest.fn(async sql => {
    if (sql.includes('max_provider_calls')) throw Object.assign(new Error('missing call limit columns'), { code: 'ER_BAD_FIELD_ERROR',
      sqlMessage: "Unknown column 'max_provider_calls' in 'field list'" });
    return [row({ daily_provider_calls: 77, search_daily_calls: 9 })];
  }) };
  const legacy = createAiConfigStore({ executor }); await legacy.warmup();
  expect(legacy.get()).toEqual({ AI_V3_DAILY_PROVIDER_CALLS: '77', AI_WEB_SEARCH_DAILY_CALLS: '9' });
  const store = createAiConfigStore({ executor: { execute: jest.fn(async () => [row({ max_provider_calls: 20, max_tool_calls: 50 })]) } });
  await store.warmup(); expect(store.get()).toEqual({ AI_V3_MAX_PROVIDER_CALLS: '20', AI_V3_MAX_TOOL_CALLS: '50' });
});
test('搜索预算通过 ai_config 下发站点槽位', async () => {
  const store = createAiConfigStore({ executor: { execute: jest.fn(async () => [row({ search_daily_calls: 9 })]) } });
  await store.warmup();
  expect(store.get()).toEqual({ AI_WEB_SEARCH_DAILY_CALLS: '9' });
});

test('SWR：过了 refreshMs 后 get() 触发后台刷新，本次仍旧值、下次新值', async () => {
  let data = row({ max_usage_tokens: 45000 });
  const executor = { execute: jest.fn(async () => [data]) };
  const store = createAiConfigStore({ executor, refreshMs: 0 });
  await store.warmup();
  data = row({ max_usage_tokens: 99000 });
  expect(store.get().AI_V3_MAX_USAGE_TOKENS).toBe('45000');
  await flush();
  expect(store.get().AI_V3_MAX_USAGE_TOKENS).toBe('99000');
  expect(executor.execute.mock.calls.length).toBeGreaterThanOrEqual(2);
});

test('覆盖值经 getConfig 生效，越界值与 env 非法同路径拒绝', () => {
  const base = { AI_MODE: 'deepseek', AI_BASE_URL: 'https://api.example.com', AI_API_KEY: 'k',
    AI_DB_HOST: '127.0.0.1', AI_DB_PORT: '3306', AI_DB_NAME: 'db', AI_DB_USER: 'ai_readonly',
    AI_DB_PASSWORD: 'p', NODE_ENV: 'test' };
  expect(getConfig({ ...base, AI_V3_DAILY_PROVIDER_CALLS: '250' }).dailyProviderLimit).toBe(250);
  expect(getConfig({ ...base, AI_V3_MAX_USAGE_TOKENS: '50000' }).maxUsageTokens).toBe(50000);
  expect(getConfig({ ...base, AI_V3_DAILY_PROVIDER_CALLS: '100000' }).dailyProviderLimit).toBe(100000);
  expect(() => getConfig({ ...base, AI_V3_DAILY_PROVIDER_CALLS: '100001' })).toThrow(AiError);
  expect(() => getConfig({ ...base, AI_V3_MAX_USAGE_TOKENS: '999' })).toThrow(AiError);
});

// 2026-11-19（负责人拍板）：上下文摘要开关缺省即开，显式 0/false 才关。
test('上下文摘要开关缺省即开，显式 0 或 false 才关闭', () => {
  const base = { AI_MODE: 'deepseek', AI_BASE_URL: 'https://api.example.com', AI_API_KEY: 'k',
    AI_DB_HOST: '127.0.0.1', AI_DB_PORT: '3306', AI_DB_NAME: 'db', AI_DB_USER: 'ai_readonly',
    AI_DB_PASSWORD: 'p', NODE_ENV: 'test' };
  expect(getConfig(base).contextSummaryModelEnabled).toBe(true);
  expect(getConfig({ ...base, AI_CONTEXT_SUMMARY_MODEL_ENABLED: '' }).contextSummaryModelEnabled).toBe(true);
  expect(getConfig({ ...base, AI_CONTEXT_SUMMARY_MODEL_ENABLED: '1' }).contextSummaryModelEnabled).toBe(true);
  expect(getConfig({ ...base, AI_CONTEXT_SUMMARY_MODEL_ENABLED: 'true' }).contextSummaryModelEnabled).toBe(true);
  expect(getConfig({ ...base, AI_CONTEXT_SUMMARY_MODEL_ENABLED: '0' }).contextSummaryModelEnabled).toBe(false);
  expect(getConfig({ ...base, AI_CONTEXT_SUMMARY_MODEL_ENABLED: 'false' }).contextSummaryModelEnabled).toBe(false);
});

// 2026-11-19：站点默认层开放直写。写后必须立即刷新缓存，否则 60s 惰性 SWR 内
// 前端显示已改而真实行为未变。
test('站点默认可写，且写后立即刷新缓存（不等惰性 SWR）', async () => {
  let data = row({ context_summary_model_enabled: 1 });
  const executor = { execute: jest.fn(async sql => {
    if (sql.startsWith('INSERT IGNORE')) return [{ affectedRows: 1 }];
    if (sql.startsWith('UPDATE ai_config')) { data = row({ context_summary_model_enabled: 0 }); return [{ affectedRows: 1 }]; }
    return [data];
  }) };
  const store = createAiConfigStore({ executor, refreshMs: 60000 });
  await store.warmup();
  expect(store.get().AI_CONTEXT_SUMMARY_MODEL_ENABLED).toBe('1');
  await store.setContextSummaryModelEnabled(false);
  // 立即可读，无需等待 SWR。
  expect(store.get().AI_CONTEXT_SUMMARY_MODEL_ENABLED).toBe('0');
  const update = executor.execute.mock.calls.find(call => String(call[0]).startsWith('UPDATE ai_config'));
  expect(update[1][0]).toBe(0);
});

test('站点默认写入拒绝非布尔值，缺列与内存模式明确报错', async () => {
  const store = createAiConfigStore({ executor: { execute: jest.fn(async () => [row({})]) } });
  await store.warmup();
  await expect(store.setContextSummaryModelEnabled('yes')).rejects.toThrow(AiError);
  const legacy = createAiConfigStore({ executor: { execute: jest.fn(async sql => {
    if (sql.startsWith('UPDATE ai_config')) throw Object.assign(new Error('missing column'), { code: 'ER_BAD_FIELD_ERROR' });
    return [row({})];
  }) } });
  await legacy.warmup();
  await expect(legacy.setContextSummaryModelEnabled(true)).rejects.toThrow(AiError);
  const memory = createAiConfigStore();
  await memory.warmup();
  await expect(memory.setContextSummaryModelEnabled(true)).rejects.toThrow(AiError);
});

// 2026-11-21：AI 站点总开关（kill switch）。mode 列 NULL=跟随 env；'disabled'=全站关闭。
test('mode 列 NULL 不下发槽位，disabled 映射 AI_MODE 槽位', async () => {
  const off = createAiConfigStore({ executor: { execute: jest.fn(async () => [row({ mode: 'disabled' })]) } });
  await off.warmup();
  expect(off.get()).toEqual({ AI_MODE: 'disabled' });
  const follow = createAiConfigStore({ executor: { execute: jest.fn(async () => [row({ mode: null })]) } });
  await follow.warmup();
  expect(follow.get()).toEqual({});
});

test('老库缺 mode 列时按列摘除保留其余槽位', async () => {
  const executor = { execute: jest.fn(async sql => {
    // \bmode\b 精确词边界：context_summary_model_enabled 含 'mode' 子串但不是缺的那列
    if (/\bmode\b/.test(sql)) throw Object.assign(new Error('missing mode column'), { code: 'ER_BAD_FIELD_ERROR',
      sqlMessage: "Unknown column 'mode' in 'field list'" });
    return [row({ daily_provider_calls: 66 })];
  }) };
  const store = createAiConfigStore({ executor });
  await store.warmup();
  expect(store.get()).toEqual({ AI_V3_DAILY_PROVIDER_CALLS: '66' });
});

// 2026-11-21 实证场景（dev 库真况）：缺 search 三列但有 context/mode——固定回退链会把
// mode 连带丢掉；逐列摘除后中间缺口不再殃及更新列。
test('中间缺列（缺 search 但有 context/mode）逐列摘除互不殃及', async () => {
  const missing = new Set(['search_daily_calls']);
  const executor = { execute: jest.fn(async sql => {
    for (const column of missing) if (new RegExp(`\\b${column}\\b`).test(sql)) throw Object.assign(
      new Error('missing column'), { code: 'ER_BAD_FIELD_ERROR', sqlMessage: `Unknown column '${column}' in 'field list'` });
    return [row({ mode: 'disabled', context_summary_model_enabled: 1 })];
  }) };
  const store = createAiConfigStore({ executor });
  await store.warmup();
  expect(store.get()).toEqual({ AI_CONTEXT_SUMMARY_MODEL_ENABLED: '1', AI_MODE: 'disabled' });
});

test('setSiteMode(true) 写 NULL 跟随 env，(false) 写 disabled，写后立即生效', async () => {
  let data = row({ mode: 'disabled' });
  const executor = { execute: jest.fn(async (sql, params) => {
    if (sql.startsWith('INSERT IGNORE')) return [{ affectedRows: 1 }];
    if (sql.startsWith('UPDATE ai_config SET mode')) { data = row({ mode: params[0] }); return [{ affectedRows: 1 }]; }
    return [data];
  }) };
  const store = createAiConfigStore({ executor, refreshMs: 60000 });
  await store.warmup();
  expect(store.get()).toEqual({ AI_MODE: 'disabled' });
  await store.setSiteMode(true);
  expect(store.get()).toEqual({});
  const reopen = executor.execute.mock.calls.filter(call => String(call[0]).startsWith('UPDATE ai_config SET mode')).at(-1);
  expect(reopen[1][0]).toBeNull();
  await store.setSiteMode(false);
  expect(store.get()).toEqual({ AI_MODE: 'disabled' });
  const close = executor.execute.mock.calls.filter(call => String(call[0]).startsWith('UPDATE ai_config SET mode')).at(-1);
  expect(close[1][0]).toBe('disabled');
});

test('setSiteMode 拒绝非布尔值，缺列与内存模式明确报错', async () => {
  const store = createAiConfigStore({ executor: { execute: jest.fn(async () => [row({})]) } });
  await store.warmup();
  await expect(store.setSiteMode('on')).rejects.toThrow(AiError);
  const legacy = createAiConfigStore({ executor: { execute: jest.fn(async sql => {
    if (sql.startsWith('UPDATE ai_config')) throw Object.assign(new Error('missing column'), { code: 'ER_BAD_FIELD_ERROR' });
    return [row({})];
  }) } });
  await legacy.warmup();
  await expect(legacy.setSiteMode(false)).rejects.toThrow(AiError);
  const memory = createAiConfigStore();
  await memory.warmup();
  await expect(memory.setSiteMode(false)).rejects.toThrow(AiError);
});
