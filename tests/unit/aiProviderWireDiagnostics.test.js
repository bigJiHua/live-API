jest.mock('axios', () => ({ post: jest.fn() }));
jest.mock('../../src/modules/ai/service/core/providerCapabilities', () => { const actual = jest.requireActual('../../src/modules/ai/service/core/providerCapabilities'); return { ...actual, adaptChatRequest: jest.fn(actual.adaptChatRequest) }; });
const axios = require('axios'), { Readable } = require('stream'), { createHash } = require('crypto');
const { adaptChatRequest } = require('../../src/modules/ai/service/core/providerCapabilities');
const { deepseekChat, deepseekChatStream } = require('../../src/modules/ai/service/core/deepseek');
const canary = 'sk-wire-secret-123456', schema = { type: 'object', description: canary }, tool = name => ({ type: 'function', function: { name, description: canary } });
const config = (host = 'token.sensenova.cn', model = 'deepseek-flash') => ({ baseUrl: `https://${host}/v1`, model, apiKey: canary, thinking: false });
beforeEach(() => { axios.post.mockReset(); adaptChatRequest.mockReset().mockImplementation(jest.requireActual('../../src/modules/ai/service/core/providerCapabilities').adaptChatRequest); });
async function run(stream, state, control = {}, tools = [tool('query_data'), tool('history_read')]) {
  const onRequestProtocol = control.onRequestProtocol || jest.fn(); axios.post.mockClear();
  axios.post.mockImplementation(async () => {
    expect(onRequestProtocol).toHaveBeenCalledTimes(1);
    return { data: stream ? Readable.from(['data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'])
      : { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'done' } }] } };
  });
  await expect((stream ? deepseekChatStream : deepseekChat)(state, [{ role: 'user', content: `${canary} SELECT private_payload` }], tools, { ...control, onRequestProtocol })).resolves.toMatchObject({ message: { content: 'done' } });
  return { safe: onRequestProtocol.mock.calls[0][0], body: axios.post.mock.calls[0][1] };
}
test.each([false, true])('adapted wire contract, stream=%s', async stream => {
  for (const [state, control, format, choice, names] of [
    [config(), { responseSchema: schema, schemaName: 'assistant_result', toolChoice: 'required' }, 'json_schema', 'required', ['query_data', 'history_read']],
    [config('api.deepseek.com'), { responseSchema: schema, toolChoice: 'none' }, 'json_object', 'none', []],
    [config('open.bigmodel.cn', 'glm-5.3'), { responseSchema: schema, toolChoice: { type: 'function', function: { name: 'query_data' } } }, 'json_object', 'auto', ['query_data']],
    [config('custom.example', 'unsupported-model'), { responseSchema: schema }, 'json_schema', 'auto', ['query_data', 'history_read']],
    [config(), { json: true }, 'json_object', 'auto', ['query_data', 'history_read']],
    [config(), { toolChoice: { type: 'function', function: { name: 'query_data' } } }, 'none', 'function', ['query_data', 'history_read']],
  ]) {
    const { safe, body } = await run(stream, state, control);
    expect(safe).toMatchObject({ version: 1, model: state.model, stream, responseFormat: format, toolChoice: choice, toolNames: names, thinkingMode: body.thinking?.type || 'absent' });
    expect(body.response_format?.type || 'none').toBe(format);
    expect((body.tools || []).map(item => item.function.name)).toEqual(names);
    if (format === 'json_schema') expect(safe.schemaDigest).toBe(createHash('sha256').update(JSON.stringify(body.response_format.json_schema.schema)).digest('hex'));
    else expect(safe).not.toHaveProperty('schemaDigest');
    expect(JSON.stringify(safe)).not.toMatch(/sk-wire-secret|SELECT|private_payload|description|messages|apiKey/);
  }
});
test.each([false, true])('callbacks cannot stop transport or wait on promises, stream=%s', async stream => {
  for (const callback of [() => { throw Error(canary); }, () => Promise.reject(Error(canary)), () => new Promise(() => {})])
    await run(stream, config(), { onRequestProtocol: jest.fn(callback) });
});
test('credentials, unsafe names and unpublished tools are never emitted; names are bounded', async () => {
  const { safe } = await run(false, config('custom.example', canary), { responseSchema: schema, schemaName: canary }, [tool(canary), tool('query_data'), ...Array.from({ length: 40 }, () => tool('query_data'))]);
  expect(safe).toMatchObject({ model: null, toolNames: ['query_data'] }); expect(safe).not.toHaveProperty('schemaName');
  for (const schemaName of ['x'.repeat(64), 'x'.repeat(65), 'private SQL']) {
    const result = await run(false, config(), { responseSchema: schema, schemaName });
    expect(result.safe.schemaName).toBe(schemaName.length === 64 ? schemaName : undefined);
  }
});
test('unknown final wire types fail closed without serializing them', async () => {
  adaptChatRequest.mockReturnValueOnce({ model: 'ignored', stream: false, max_tokens: 1800, response_format: { type: canary }, tool_choice: { type: canary }, thinking: { type: canary } });
  // 2026-11-17：协议快照新增 context（请求体上下文规模统计：条数/字节/估算 tokens），
  // 只含数量、不含内容；未知类型仍然失败闭合，不被序列化。
  expect((await run(false, config())).safe).toEqual({ version: 1, model: 'deepseek-flash', stream: false, responseFormat: 'unknown', toolNames: [], toolChoice: 'unknown', thinkingMode: 'unknown',
    context: expect.objectContaining({ messageCount: 0, estimatedTokens: expect.any(Number) }) });
});
test('no callback preserves response and original transport body', async () => {
  axios.post.mockResolvedValue({ data: { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'done' } }] } });
  await expect(deepseekChat(config(), [], [])).resolves.toEqual({ message: { role: 'assistant', content: 'done' }, usage: null });
  expect(axios.post.mock.calls[0][1]).toEqual(jest.requireActual('../../src/modules/ai/service/core/providerCapabilities').adaptChatRequest(config(), [], []));
});
