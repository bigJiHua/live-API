const { AiError } = require('./errors');
const { adaptChatRequest } = require('./providerCapabilities');
const { compactToBudget, REQUEST_BYTE_BUDGET } = require('../conversation/contextCompaction');

const PROVIDER_REQUEST_BYTE_LIMIT = 1024 * 1024;

function prepareChatRequest(config, messages, tools, control = {}, stream = false) {
  const bodies = new Map();
  const adapt = view => {
    if (!bodies.has(view)) bodies.set(view, adaptChatRequest(config, view, tools, control, stream));
    return bodies.get(view);
  };
  const measure = view => Buffer.byteLength(JSON.stringify(adapt(view)));
  const compacted = compactToBudget(messages, REQUEST_BYTE_BUDGET, { measure });
  const body = adapt(compacted);
  const bodyBytes = Buffer.byteLength(JSON.stringify(body));
  if (bodyBytes > PROVIDER_REQUEST_BYTE_LIMIT) throw new AiError(
    '本次请求内容过长（对话历史与工具回执累积过多），请新开一个对话或缩小查询范围后重试', 502, 'AI_PROVIDER_FAILED');
  return { body, messages: compacted, bodyBytes };
}

module.exports = { prepareChatRequest, PROVIDER_REQUEST_BYTE_LIMIT };
