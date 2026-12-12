// 2026-11-19（负责人拍板）：上下文摘要「站点默认」层开放前端直写。
// 本文件覆盖三条契约：缺省即开、站点默认可写、siteDefault 取值不含本人覆盖。
jest.mock('../../src/common/config/db', () => ({
  execute: jest.fn(() => { throw new Error('Test must not open DB'); }),
  getConnection: jest.fn(() => { throw new Error('Test must not open DB'); }),
}));

const { createAiConfigStore } = require('../../src/modules/ai/service/core/aiConfigStore');
const { createTestService, testEnv } = require('../helpers/aiFixture');

const env = testEnv({ AI_ALLOW_SESSION_SETTINGS: 'true', AI_BASE_URL: 'https://global.example/v1',
  AI_API_KEY: 'synthetic-global-key', AI_MODEL: 'global-model' });

// 内存版 ai_config：单行表，updated_at 为 BIGINT 毫秒。
function configExecutor(initial = {}) {
  const state = { context_summary_model_enabled: 1, ...initial };
  const executor = { execute: jest.fn(async (sql, params) => {
    if (sql.startsWith('INSERT IGNORE')) return [{ affectedRows: 1 }];
    if (sql.startsWith('UPDATE ai_config SET context_summary_model_enabled')) {
      state.context_summary_model_enabled = Number(params[0]);
      return [{ affectedRows: 1 }];
    }
    return [[{ id: 1, daily_provider_calls: null, max_usage_tokens: null, max_output_tokens: null,
      provider_timeout_ms: null, turn_timeout_ms: null, max_provider_calls: null, max_tool_calls: null,
      search_daily_calls: null, context_summary_model_enabled: state.context_summary_model_enabled, updated_at: 1 }]];
  }) };
  return { executor, state };
}

test('站点默认可写并立即反映到偏好响应', async () => {
  const { executor } = configExecutor();
  const aiConfigStore = createAiConfigStore({ executor });
  const service = createTestService({ env, aiConfigStore });
  await service.warmupSettings();
  const before = service.getPreferences('owner');
  expect(before.contextSummarySiteDefault).toBe(true);
  const after = await service.setSiteContextSummary('owner', false);
  expect(after.contextSummarySiteDefault).toBe(false);
  expect(after.contextSummaryModelEnabled).toBe(false);
  expect(service.getPreferences('owner').contextSummarySiteDefault).toBe(false);
});

test('站点默认写入拒绝非布尔与未登录身份', async () => {
  const { executor } = configExecutor();
  const service = createTestService({ env, aiConfigStore: createAiConfigStore({ executor }) });
  await service.warmupSettings();
  await expect(service.setSiteContextSummary('owner', 'yes')).rejects.toMatchObject({ code: 'AI_REQUEST_INVALID' });
  await expect(service.setSiteContextSummary('', true)).rejects.toMatchObject({ code: 'AI_INVALID_INPUT', status: 401 });
});

test('本人显式关闭时，站点默认仍显示站点真实值而非本人覆盖', async () => {
  const { executor } = configExecutor({ context_summary_model_enabled: 1 });
  const service = createTestService({ env, aiConfigStore: createAiConfigStore({ executor }) });
  await service.warmupSettings();
  // 本人显式关闭摘要。
  await service.setPreference('owner', { contextSummaryModelEnabled: false });
  const prefs = service.getPreferences('owner');
  // 本人有效值 = 显式关闭。
  expect(prefs.contextSummaryModelEnabled).toBe(false);
  expect(prefs.contextSummaryUserSet).toBe(true);
  // 站点默认仍是开启——不得被本人覆盖污染（这是本次修正的既有缺陷）。
  expect(prefs.contextSummarySiteDefault).toBe(true);
});

test('本人未设置时，有效值等于站点默认', async () => {
  const { executor } = configExecutor({ context_summary_model_enabled: 0 });
  const service = createTestService({ env, aiConfigStore: createAiConfigStore({ executor }) });
  await service.warmupSettings();
  const prefs = service.getPreferences('owner');
  expect(prefs.contextSummaryUserSet).toBe(false);
  expect(prefs.contextSummarySiteDefault).toBe(false);
  expect(prefs.contextSummaryModelEnabled).toBe(false);
});

