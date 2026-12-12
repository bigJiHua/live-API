const { estimateTokens } = require('../orchestration/modelContext');

// 2026-11-17（域7 复现后的可观测性补充）：请求体上下文规模统计。
// 触发场景：会话 211445c4 在长会话里撞上传输层请求体上限（ERR_BAD_REQUEST /
// AI_PROVIDER_FAILED），但日志里看不到「这次到底带了多少上下文」——只有失败行被裁剪成
// 摘要，成功行只能人工数 request_payload.messages。
// 这里给出请求体的规模分解：消息条数与角色分布、上下文字符/字节、工具定义体积、
// 请求体总字节与估算 tokens。只统计数量，不含任何内容。
const ROLES = ['system', 'user', 'assistant', 'tool'];

function requestBodyStats(body) {
  const empty = { messageCount: 0, roles: {}, messageChars: 0, messageBytes: 0,
    toolCount: 0, toolSchemaChars: 0, toolSchemaBytes: 0, bodyBytes: 0, estimatedTokens: 0 };
  if (!body || typeof body !== 'object') return empty;
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const roles = {};
  let messageChars = 0, messageBytes = 0;
  for (const message of messages) {
    const role = ROLES.includes(message?.role) ? message.role : 'other';
    roles[role] = (roles[role] || 0) + 1;
    const content = typeof message?.content === 'string' ? message.content
      : Array.isArray(message?.content) ? JSON.stringify(message.content) : '';
    messageChars += content.length;
    messageBytes += Buffer.byteLength(content);
    // 工具调用的参数也是上下文的一部分（会回灌给模型）。
    if (Array.isArray(message?.tool_calls)) messageChars += JSON.stringify(message.tool_calls).length;
  }
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const toolSchemaChars = tools.reduce((sum, tool) => sum + JSON.stringify(tool?.function?.schema ?? tool ?? {}).length, 0);
  const toolSchemaBytes = tools.reduce((sum, tool) => sum + Buffer.byteLength(JSON.stringify(tool?.function?.schema ?? tool ?? {})), 0);
  let bodyBytes = 0;
  try { bodyBytes = Buffer.byteLength(JSON.stringify(body)); } catch (_) { bodyBytes = 0; }
  return {
    messageCount: messages.length,
    roles,
    messageChars,
    messageBytes,
    toolCount: tools.length,
    toolSchemaChars,
    toolSchemaBytes,
    bodyBytes,
    estimatedTokens: estimateTokens(body.messages) + estimateTokens(tools),
  };
}

// 本轮请求级汇总：上下文规模取本轮最大的一次（后续轮次只会更大或相当），
// tokens 用量取各轮累加（供应商真实计费口径：每轮都重新付了 prompt）。
function mergeRequestStats(current, next) {
  if (!next) return current;
  const base = current || { messageCount: 0, messageChars: 0, messageBytes: 0, bodyBytes: 0, estimatedTokens: 0, providerCalls: 0 };
  return {
    messageCount: Math.max(base.messageCount || 0, next.messageCount || 0),
    messageChars: Math.max(base.messageChars || 0, next.messageChars || 0),
    messageBytes: Math.max(base.messageBytes || 0, next.messageBytes || 0),
    bodyBytes: Math.max(base.bodyBytes || 0, next.bodyBytes || 0),
    estimatedTokens: Math.max(base.estimatedTokens || 0, next.estimatedTokens || 0),
    providerCalls: (base.providerCalls || 0) + 1,
  };
}

module.exports = { requestBodyStats, mergeRequestStats, deriveCacheUsage };
// 2026-11-17：缓存命中派生量。供应商只报原始 usage，缓存命中率要自己算，
// 才能在「追溯账单」口径下对账：输入 tokens 里有多少是缓存命中（便宜且不重复计费）。
function deriveCacheUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const prompt = Number(usage.prompt_tokens ?? usage.promptTokens);
  const cached = Number(usage.prompt_tokens_details?.cached_tokens ?? usage.cachedTokens);
  if (!Number.isFinite(prompt) || prompt <= 0 || !Number.isFinite(cached) || cached < 0) return null;
  const ratio = Math.min(1, cached / prompt);
  return {
    cachedTokens: Math.floor(cached),
    // 命中率的含义要写清楚：占「输入 tokens」的比例。
    cacheHitRatio: Number(ratio.toFixed(4)),
    uncachedPromptTokens: Math.max(0, Math.floor(prompt - cached)),
  };
}