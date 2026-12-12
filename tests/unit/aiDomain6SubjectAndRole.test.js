const { inferTaskSubject } = require('../../src/modules/ai/service/conversation/taskContext');
const { adaptChatRequest, normalizeMessageRoles } = require('../../src/modules/ai/service/core/providerCapabilities');

// 2026-11-15（域6 复现）：主体推断原来不看否定，「我说错了，不是固定资产，是资产走势」仍被判成
// fixedAsset，资产快照/登记被 dataset.intent.required 钉死拒绝，用户拿不到资产流水与走势。
test('否定的主体词不参与命中，资产类词汇覆盖走势与流水', () => {
  expect(inferTaskSubject('我说错了，不是固定资产，是资产走势，看一下我的资产流水')).toBe('asset');
  expect(inferTaskSubject('查看我的固定资产列表，给我看一下')).toBe('fixedAsset');
  expect(inferTaskSubject('我的资产总览。列出我看看，你分析这些数据，然后以一个图表的形式给我')).toBe('asset');
  expect(inferTaskSubject('列出我的资产总览和走势')).toBe('asset');
  expect(inferTaskSubject('当前按账户类型和币种的资产组成汇总')).toBe('asset');
  // 已知缺口：登记类原话（「登记一个资产…热水器 380 元」）不含「固定资产」字样，主体仍为 null，
  // 写路径靠模型与 businessIntent 判定归属，本轮不动写路径。
  expect(inferTaskSubject('帮我登记一个资产，这个资产是一个热水器，价格是 380 元')).toBeNull();
});

// 「分别查询」里的「别」不是否定：负向后顾与既有 affirmed() 一致。
test('分别查询不被当成否定', () => {
  expect(inferTaskSubject('分别查询：当前每个账户余额明细')).toBe('account');
  expect(inferTaskSubject('分别查询：6月收支')).toBe('finance');
  expect(inferTaskSubject('别看固定资产了，看账户余额')).toBe('account');
});

// 2026-11-15（域6 复现）：能力询问「对于固定资产，你的能力有哪些？」整轮 400。
// 根因是把「重新取数」反馈以 system 消息追加在 assistant 内容消息之后，
// OpenAI 兼容供应商（DeepSeek/Qwen 网关）直接 ERR_BAD_REQUEST，商汤宽松所以此前未暴露。
test('system 跟在 assistant 内容消息之后时降级为 user', () => {
  const out = normalizeMessageRoles([
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'u' },
    { role: 'assistant', content: '{"answer":"x"}' },
    { role: 'system', content: '{"code":"AI_QUERY_EVIDENCE_REQUIRED"}' },
  ]);
  expect(out.map(message => message.role)).toEqual(['system', 'user', 'assistant', 'user']);
  expect(out[3].content).toBe('{"code":"AI_QUERY_EVIDENCE_REQUIRED"}');
});

test('assistant 带工具调用后的 system 反馈保持原结构', () => {
  const out = normalizeMessageRoles([
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'u' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'query_data', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: '{}' },
    { role: 'system', content: 'feedback' },
  ]);
  expect(out.map(message => message.role)).toEqual(['system', 'user', 'assistant', 'tool', 'system']);
});

test('实际请求体同样做了角色规范化', () => {
  const body = adaptChatRequest({ baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', thinking: true },
    [{ role: 'system', content: 'sys' }, { role: 'user', content: 'u' },
      { role: 'assistant', content: '{"answer":"x"}' }, { role: 'system', content: 'feedback' }], []);
  expect(body.messages.map(message => message.role)).toEqual(['system', 'user', 'assistant', 'user']);
  expect(body.messages[3].content).toBe('feedback');
});