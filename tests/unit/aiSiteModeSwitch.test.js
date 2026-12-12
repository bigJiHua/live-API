// 2026-11-21：AI 站点总开关（kill switch）服务级语义。
// 覆盖：旗标写入与 capabilities 联动、env 总闸不可越过（只能关不能复活）、参数与身份门。
jest.mock('../../src/common/config/db', () => ({
  execute: jest.fn(() => { throw new Error('Test must not open DB'); }),
  getConnection: jest.fn(() => { throw new Error('Test must not open DB'); }),
}));

const { createAiConfigStore } = require('../../src/modules/ai/service/core/aiConfigStore');
const { createTestService, testEnv } = require('../helpers/aiFixture');
const { siteGateWhitelisted } = require('../../src/modules/ai/api');

const env = testEnv({ AI_ALLOW_SESSION_SETTINGS: 'true', AI_BASE_URL: 'https://global.example/v1',
  AI_API_KEY: 'synthetic-global-key', AI_MODEL: 'global-model' });

// 内存版 ai_config：mode 列可写（NULL=跟随 env，'disabled'=全站关闭）。
function configExecutor(initial = {}) {
  const state = { mode: null, ...initial };
  const executor = { execute: jest.fn(async (sql, params) => {
    if (sql.startsWith('INSERT IGNORE')) return [{ affectedRows: 1 }];
    if (sql.startsWith('UPDATE ai_config SET mode')) {
      state.mode = params[0];
      return [{ affectedRows: 1 }];
    }
    return [[{ id: 1, daily_provider_calls: null, max_usage_tokens: null, max_output_tokens: null,
      provider_timeout_ms: null, turn_timeout_ms: null, max_provider_calls: null, max_tool_calls: null,
      search_daily_calls: null, context_summary_model_enabled: null, mode: state.mode, updated_at: 1 }]];
  }) };
  return { executor, state };
}

test('setSiteMode(false) 全站关闭并立即反映到 capabilities，重开即恢复', async () => {
  const { executor } = configExecutor();
  const service = createTestService({ env, aiConfigStore: createAiConfigStore({ executor }) });
  await service.warmupSettings();
  const before = service.getCapabilities('owner');
  expect(before.siteMode).toBeNull();
  expect(before.enabled).toBe(true);

  const closed = await service.setSiteMode('owner', false);
  expect(closed).toMatchObject({ contractVersion: 1, siteMode: 'disabled', enabled: false });
  const caps = service.getCapabilities('owner');
  expect(caps.siteMode).toBe('disabled');
  expect(caps.enabled).toBe(false);

  // 重开 = 写 NULL 恢复跟随 env 语义（env 是 deepseek 即开）。
  const reopened = await service.setSiteMode('owner', true);
  expect(reopened.siteMode).toBeNull();
  expect(reopened.enabled).toBe(true);
  expect(service.getCapabilities('owner').enabled).toBe(true);
});

test('旗标只能关不能复活：env.AI_MODE=disabled 时开启被拒，关闭仍允许', async () => {
  const { executor } = configExecutor();
  const service = createTestService({ env: testEnv({ AI_MODE: 'disabled' }), aiConfigStore: createAiConfigStore({ executor }) });
  await service.warmupSettings();
  expect(service.getCapabilities('owner').enabled).toBe(false);
  await expect(service.setSiteMode('owner', true)).rejects.toMatchObject({ code: 'AI_SITE_MODE_LOCKED', status: 403 });
  // 关永远是允许的（kill switch 单向语义）。
  const closed = await service.setSiteMode('owner', false);
  expect(closed.siteMode).toBe('disabled');
  expect(service.getCapabilities('owner').enabled).toBe(false);
});

test('setSiteMode 拒绝非布尔与未登录身份', async () => {
  const { executor } = configExecutor();
  const service = createTestService({ env, aiConfigStore: createAiConfigStore({ executor }) });
  await service.warmupSettings();
  await expect(service.setSiteMode('owner', 'on')).rejects.toMatchObject({ code: 'AI_REQUEST_INVALID' });
  await expect(service.setSiteMode('', false)).rejects.toMatchObject({ code: 'AI_INVALID_INPUT', status: 401 });
});

// 2026-11-21：/ai 路由级总闸的白名单（纯函数）。关闭时只留状态读/重新打开/在途回执（drain）三口。
describe('site gate whitelist', () => {
  test('状态读与重开开关放行', () => {
    expect(siteGateWhitelisted('GET', '/capabilities')).toBe(true);
    expect(siteGateWhitelisted('PUT', '/site-config/mode')).toBe(true);
  });

  test('在途回执与 SSE 流放行（drain：关闭后进行中的回复继续可读）', () => {
    expect(siteGateWhitelisted('GET', '/v3/requests/req_abc123')).toBe(true);
    expect(siteGateWhitelisted('GET', '/v3/turns/turn_abc123/stream')).toBe(true);
  });

  test('其余端点全拒：对话/草稿/偏好/站点配置/多段路径不误放', () => {
    expect(siteGateWhitelisted('POST', '/v3/chat')).toBe(false);
    expect(siteGateWhitelisted('POST', '/v3/chat/stream')).toBe(false);
    expect(siteGateWhitelisted('GET', '/preferences')).toBe(false);
    expect(siteGateWhitelisted('PUT', '/site-config/context-summary')).toBe(false);
    expect(siteGateWhitelisted('GET', '/v3/turns/turn_abc123/stream/extra')).toBe(false);
    expect(siteGateWhitelisted('GET', '/v3/requests')).toBe(false);
    expect(siteGateWhitelisted('POST', '/capabilities')).toBe(false);
  });
});

describe('service.siteDisabled', () => {
  test('动态关闭时为 true，重开后为 false', async () => {
    const { executor } = configExecutor();
    const service = createTestService({ env, aiConfigStore: createAiConfigStore({ executor }) });
    await service.warmupSettings();
    expect(service.siteDisabled()).toBe(false);
    await service.setSiteMode('owner', false);
    expect(service.siteDisabled()).toBe(true);
    await service.setSiteMode('owner', true);
    expect(service.siteDisabled()).toBe(false);
  });

  test('env.AI_MODE=disabled 的部署不触发动态旗标（行为不变）', async () => {
    const { executor } = configExecutor();
    const service = createTestService({ env: testEnv({ AI_MODE: 'disabled' }), aiConfigStore: createAiConfigStore({ executor }) });
    await service.warmupSettings();
    expect(service.siteDisabled()).toBe(false);
    expect(service.getCapabilities('owner').enabled).toBe(false);
  });
});
