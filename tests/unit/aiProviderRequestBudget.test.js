const { pushFeedbackMessage } = require('../../src/modules/ai/service/orchestration/feedbackSlots');
const { providerError, providerRequestOptions, prepareChatRequest, PROVIDER_REQUEST_BYTE_LIMIT,
  deepseekChat, deepseekChatStream } = require('../../src/modules/ai/service/core/deepseek');

// 2026-11-16（域7 复现，用户实机复验）：【招商银行借记卡尾号 6001 这个月的银行卡收支明细】
// 这次不再报「数字缺少本轮可信依据」，而是 ERR_BAD_REQUEST / AI_PROVIDER_FAILED。
// 取证（会话 211445c4，17:31）：诊断原文 "Request body larger than maxBodyLength limit"。
// 两处根因：传输层请求体上限 128KB 对「长会话 + 全量工具定义 + TASK_INPUT + 工具回执」偏紧；
// 同一轮内反复纠正时纠正提示不断追加（一次请求曾达 37 条消息，其中 25 条是纠正提示）。

test('传输层请求体上限不再用 128KB 这种短问答量级', () => {
  expect(providerRequestOptions({ apiKey: 'k' }).maxBodyLength).toBeGreaterThanOrEqual(1024 * 1024);
});

test('请求体过大时给出可执行文案，不再误报为提供方不可用', () => {
  const error = providerError(Object.assign(new Error('Request body larger than maxBodyLength limit'),
    { code: 'ERR_BAD_REQUEST' }), null);
  expect(error.code).toBe('AI_PROVIDER_FAILED');
  expect(error.message).toContain('本次请求内容过长');
  expect(error.message).not.toContain('提供方暂时不可用');
});

test('同类纠正提示替换旧提示，消息条数不随纠正轮次增长', () => {
  const messages = [{ role: 'system', content: '系统提示' }, { role: 'user', content: '原话' }];
  pushFeedbackMessage(messages, 'numeric', { role: 'system', content: '本轮答复含没有本轮证据的数字：11、12。' });
  pushFeedbackMessage(messages, 'numeric', { role: 'system', content: '本轮答复含没有本轮证据的数字：21、22。' });
  expect(messages.length).toBe(3);
  expect(messages[2].content).toContain('21、22');
  expect(messages[2].content).not.toContain('11、12');
});

test('不同类别的反馈互不覆盖，各自占一条', () => {
  const messages = [{ role: 'user', content: '原话' }];
  pushFeedbackMessage(messages, 'numeric', { role: 'system', content: '数字纠正：11。' });
  pushFeedbackMessage(messages, 'registry', { role: 'system', content: '{"code":"AI_QUERY_EVIDENCE_REQUIRED"}' });
  expect(messages.length).toBe(3);
  expect(messages[1].content).toContain('11');
  expect(messages[2].content).toContain('AI_QUERY_EVIDENCE_REQUIRED');
});

test('the body budget includes framing, tool schemas, arguments and reasoning', () => {
  const config = { baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', apiKey: 'test-key', thinking: false };
  const messages = [{ role: 'user', content: '范围\\\"\n'.repeat(100) },
    { role: 'assistant', content: '', reasoning_content: '思考'.repeat(1000),
      tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'query_data', arguments: JSON.stringify({ filter: '条件'.repeat(1000) }) } }] }];
  const tools = [{ type: 'function', function: { name: 'query_data', description: '说明'.repeat(2000), parameters: { type: 'object' } } }];
  const prepared = prepareChatRequest(config, messages, tools, { maxTokens: 200 }, true);
  expect(prepared.bodyBytes).toBe(Buffer.byteLength(JSON.stringify(prepared.body)));
  expect(prepared.bodyBytes).toBeGreaterThan(messages.reduce((bytes, message) => bytes + Buffer.byteLength(message.content), 0));
  expect(prepared.body.tools).toEqual(tools);
  expect(prepared.body.messages[1].tool_calls).toEqual(messages[1].tool_calls);
});

test('the soft folding target does not reject a fixed prompt above 96KiB', () => {
  const config = { baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', apiKey: 'test-key', thinking: false };
  const messages = [{ role: 'system', content: 's'.repeat(120 * 1024) }, { role: 'user', content: 'hello' }];
  const prepared = prepareChatRequest(config, messages, [], { maxTokens: 200 });
  expect(prepared.bodyBytes).toBeGreaterThan(96 * 1024);
  expect(prepared.bodyBytes).toBeLessThan(PROVIDER_REQUEST_BYTE_LIMIT);
  expect(prepared.body.messages).toEqual(messages);
});

test.each([deepseekChat, deepseekChatStream])('an oversized adapted request is stopped before HTTP dispatch', async provider => {
  const axios = require('axios');
  const post = jest.spyOn(axios, 'post').mockRejectedValue(new Error('unexpected HTTP'));
  try {
    const config = { baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', apiKey: 'test-key', thinking: false };
    const messages = [{ role: 'user', content: '小请求' }];
    const tools = [{ type: 'function', function: { name: 'query_data', description: 'x'.repeat(PROVIDER_REQUEST_BYTE_LIMIT), parameters: { type: 'object' } } }];
    await expect(provider(config, messages, tools, { maxTokens: 200 })).rejects.toMatchObject({ code: 'AI_PROVIDER_FAILED' });
    expect(post).not.toHaveBeenCalled();
  } finally { post.mockRestore(); }
});

test('反馈索引记录在数组自定义属性上，不进入序列化请求体', () => {
  const messages = [{ role: 'user', content: '原话' }];
  pushFeedbackMessage(messages, 'numeric', { role: 'system', content: '数字纠正：11。' });
  expect(JSON.parse(JSON.stringify(messages))).toHaveLength(2);
});