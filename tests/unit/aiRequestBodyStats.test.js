const { requestBodyStats, mergeRequestStats } = require('../../src/modules/ai/service/core/requestBodyStats');
const { capPayload } = require('../../src/modules/ai/service/core/callLog');
const { notifyRequestProtocol } = require('../../src/modules/ai/service/core/deepseek');

// 2026-11-17（域7 复现后的可观测性补充）：长会话撞上传输层请求体上限时，日志里必须能回答
// 「这次带了多少上下文、本轮消耗多少 tokens」。此前只有失败行被裁剪成摘要、且没有任何规模统计，
// 成功行只能人工数 request_payload.messages。

test('请求体统计给出消息条数、角色分布、体积与估算 tokens', () => {
  const stats = requestBodyStats({
    messages: [{ role: 'system', content: '系统提示'.repeat(20) }, { role: 'user', content: '原话' },
      { role: 'assistant', content: '答复' }, { role: 'tool', content: '{"rows":[]}' }],
    tools: [{ function: { name: 'query_data', schema: { type: 'object', properties: { a: { type: 'string' } } } } }],
  });
  expect(stats.messageCount).toBe(4);
  expect(stats.roles).toEqual({ system: 1, user: 1, assistant: 1, tool: 1 });
  expect(stats.messageChars).toBeGreaterThan(0);
  expect(stats.messageBytes).toBeGreaterThan(stats.messageChars / 4);
  expect(stats.toolCount).toBe(1);
  expect(stats.toolSchemaChars).toBeGreaterThan(0);
  expect(stats.bodyBytes).toBeGreaterThan(stats.messageBytes);
  expect(stats.estimatedTokens).toBeGreaterThan(0);
});

test('空或非法请求体不抛错，返回零值统计', () => {
  expect(requestBodyStats(null).messageCount).toBe(0);
  expect(requestBodyStats({}).bodyBytes).toBeGreaterThanOrEqual(0);
  expect(requestBodyStats({ messages: 'not-an-array' }).messageCount).toBe(0);
});

test('协议快照里带上下文规模，成功与失败请求都能拿到', () => {
  let protocol = null;
  notifyRequestProtocol({ apiKey: 'k', model: 'm' }, { messages: [{ role: 'user', content: '你好' }], tools: [] },
    { onRequestProtocol: value => { protocol = value; } });
  expect(protocol).toBeTruthy();
  expect(protocol.context.messageCount).toBe(1);
  expect(protocol.context.roles).toEqual({ user: 1 });
  expect(protocol.context.estimatedTokens).toBeGreaterThan(0);
});

test('请求体被裁剪时，摘要里仍带上下文规模统计', () => {
  const big = { messages: Array.from({ length: 400 }, (_, index) => ({ role: 'user', content: 'x'.repeat(400) + index })),
    tools: [{ function: { name: 'query_data', schema: { x: 'y'.repeat(400) } } }] };
  const stored = JSON.parse(capPayload(big));
  expect(stored.truncated).toBe(true);
  expect(stored.originalBytes).toBeGreaterThan(0);
  expect(stored.summary.context.messageCount).toBe(400);
  expect(stored.summary.context.estimatedTokens).toBeGreaterThan(0);
});

test('本轮汇总取上下文最大值并累加调用次数', () => {
  const first = mergeRequestStats(null, { messageCount: 12, messageChars: 100, messageBytes: 300, bodyBytes: 900, estimatedTokens: 40 });
  const second = mergeRequestStats(first, { messageCount: 13, messageChars: 90, messageBytes: 280, bodyBytes: 950, estimatedTokens: 41 });
  expect(second.messageCount).toBe(13);
  expect(second.messageChars).toBe(100);
  expect(second.estimatedTokens).toBe(41);
  expect(second.providerCalls).toBe(2);
});