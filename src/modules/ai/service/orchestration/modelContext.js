const { selectHistoryTurns } = require('../conversation/historyContext');
const { sanitizeContextSummary } = require('../conversation/contextState');
const { sourceId, contextCursorForSource, compareContextCursors, isBeforeContextCursor } = require('../conversation/contextCursor');

function estimateTokens(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  let ascii = 0, other = 0;
  for (const char of text || '') char.codePointAt(0) < 128 ? ascii++ : other++;
  return Math.ceil(ascii / 3) + other;
}
// §10（2026-11-11）：预算解析链 config.historyTokens（含 ai_config 覆盖，getConfig 合并
// 生效）> env.AI_CONTEXT_HISTORY_TOKENS > contextWindowTokens/3（上限 12000，留系统提示、
// 工具定义与输出余量）> 3500。全部整数有效域 500~12000，非法静默回落（沿用现有容忍语义）。
function historyTokenBudget(config = null) {
  const fromConfig = Number(config?.historyTokens);
  if (Number.isInteger(fromConfig) && fromConfig >= 500 && fromConfig <= 12000) return fromConfig;
  const value = Number(process.env.AI_CONTEXT_HISTORY_TOKENS);
  if (Number.isInteger(value) && value >= 500 && value <= 12000) return value;
  const window = Number(config?.modelCapabilities?.contextWindowTokens);
  if (Number.isFinite(window) && window > 0) return Math.min(12000, Math.max(500, Math.floor(window / 3)));
  return 3500;
}
function selectBudgetedHistory(history, { budget = historyTokenBudget(), limit = 12, compactedBefore = null } = {}) {
  const selectedBudget = Number.isSafeInteger(budget) && budget >= 0 ? budget : historyTokenBudget();
  const candidates = selectHistoryTurns(history, { limit: Number.isSafeInteger(limit) ? Math.max(0, Math.min(limit, 12)) : 12 });
  const selected = [], omitted = []; let estimatedTokens = 0;
  for (const turn of [...candidates].reverse()) {
    // 2026-11-17：「立即压缩」水位线——压缩点之前的轮次不占原文预算，直接进摘要
    // （contextSummary；有 turnDigest 用 digest，没有则确定性拼装）。原文消息本身不删除。
    if (isBeforeContextCursor(turn, compactedBefore)) {
      omitted.unshift(turn);
      continue;
    }
    // Original prose appears in the structured turn and parallel compatibility
    // fields. Count both copies rather than silently under-budgeting Chinese.
    const cost = estimateTokens([turn.user, turn.answer]) * 2 + (turn.historyToolsSummary ? estimateTokens(turn.historyToolsSummary) : 0);
    if (estimatedTokens + cost <= selectedBudget) { selected.unshift(turn); estimatedTokens += cost; }
    else omitted.unshift(turn);
  }
  return { turns: selected, omitted, estimatedTokens, budget: selectedBudget, truncated: omitted.length > 0 };
}
// 2026-11-17（PLAN_AI_CONTEXT_SUMMARY 阶段一）：被省略轮次的摘要从「问句掐头」升级为
// **确定性事实摘要**：问句（保留头尾约束）+ 结论摘录 + 工具足迹 + 失败码，
// 全部来自服务端已有事实，零额外模型调用。
// 红线：摘要永远不是执行证据——其中的金额/日期/结论一律要重新查询（提示词已声明）。
const SUMMARY_MAX = 320;
function clipQuestion(text) {
  const chars = Array.from(String(text || ''));
  if (chars.length <= 160) return chars.join('');
  // 尾部常含关键约束（卡尾号、日期、否定词），不能只留头部。
  // 用码点切，不能用 slice（会截断 emoji 代理对，产生半个字符）。
  return `${chars.slice(0, 100).join('')}…${chars.slice(-50).join('')}`;
}
function clipAnswer(text) {
  return Array.from(String(text || '')).slice(0, 100).join('');
}
function toolFootprint(summary) {
  const tools = Array.isArray(summary?.tools) ? summary.tools : [];
  return tools.slice(0, 3)
    .map(item => (item?.datasetId ? `${item.name}(${item.datasetId})` : item?.name))
    .filter(Boolean).join('、');
}
function buildContextSummaryItem(turn, scrub = value => value) {
  const question = clipQuestion(scrub(String(turn.user || '')));
  // Service-observed failure/tools survive even if a semantic digest exists.
  const failure = turn.status === 'failed' && turn.failure?.code
    ? `；失败：${Array.from(scrub(String(turn.failure.code))).slice(0, 40).join('')}` : '';
  const tools = toolFootprint(turn.historyToolsSummary);
  const prose = turn.turnDigest ? `；${Array.from(String(scrub(String(turn.turnDigest)))).slice(0, 160).join('')}`
    : turn.status === 'completed' && turn.answer ? `；答：${clipAnswer(scrub(String(turn.answer)))}` : '';
  const suffix = Array.from(failure + (tools ? `；工具：${scrub(tools)}` : ''))
    .slice(0, turn.turnDigest ? SUMMARY_MAX - Array.from(prose).length : SUMMARY_MAX).join('');
  const questionChars = Array.from(question);
  // A semantic digest's final constraints must not be clipped behind a long
  // question. Reserve its whole 160-codepoint payload plus observed receipts.
  const questionBudget = Math.max(0, SUMMARY_MAX - Array.from(suffix).length
    - (turn.turnDigest ? Array.from(prose).length : 0));
  const retainedQuestion = questionChars.length <= questionBudget ? question
    : questionBudget >= 3 ? questionChars.slice(0, Math.ceil((questionBudget - 1) / 2)).join('') + '…'
      + questionChars.slice(-Math.floor((questionBudget - 1) / 2)).join('') : questionChars.slice(0, questionBudget).join('');
  const available = Math.max(0, SUMMARY_MAX - Array.from(retainedQuestion + suffix).length);
  const text = retainedQuestion + Array.from(prose).slice(0, available).join('') + suffix;
  return sanitizeContextSummary({ version: 1, items: [{ text, sourceDate: turn.sourceDate || null, status: turn.status }], truncated: false })?.items[0] || null;
}
// Internal source metadata is stored separately from the public v1 summary.
// Updating a digest replaces that source's excerpt, never appends a second copy.
function buildContextSummaryState(previous, omitted = [], scrub = value => value) {
  const prior = sanitizeContextSummary(previous?.summary || previous);
  const sources = Array.isArray(previous?.sources) ? previous.sources.slice(-8) : [];
  const entries = (prior?.items || []).map((item, index) => ({ ...sources[index],
    item: { ...item, text: String(scrub(item.text)) } }));
  for (const turn of omitted) {
    const item = buildContextSummaryItem(turn, scrub);
    if (!item) continue;
    const id = sourceId(turn.sourceUserMessageId), cursor = contextCursorForSource(turn);
    const identity = id ? `source:${id}` : turn.turnId ? `turn:${turn.turnId}` : null;
    const found = entries.findIndex(entry => identity ? entry.identity === identity
      : JSON.stringify([entry.item.text, entry.item.sourceDate]) === JSON.stringify([item.text, item.sourceDate]));
    const entry = { item, ...(identity ? { identity } : {}), ...(id ? { sourceUserMessageId: id } : {}), ...(cursor ? { cursor } : {}) };
    if (found >= 0) entries[found] = entry;
    else entries.push(entry);
  }
  // 2026-11-19：比较器必须是全序，否则 Array.prototype.sort 的结果依赖引擎实现。
  // 双方都有游标时按游标比较；任一方缺游标时，「缺游标者视为更早」，给出确定性顺序；
  // 双方都缺游标时返回 0，保持既有稳定序（历史摘要项即属此类）。
  entries.sort((left, right) => {
    if (left.cursor && right.cursor) return compareContextCursors(left.cursor, right.cursor);
    if (left.cursor) return 1;
    if (right.cursor) return -1;
    return 0;
  });
  const retained = entries.slice(-8);
  return { summary: sanitizeContextSummary({ version: 1, items: retained.map(entry => entry.item),
    truncated: Boolean(prior?.truncated || omitted.length || entries.length > 8) }),
    sources: retained.map(({ item, ...source }) => source) };
}
// A WeakMap supports same-process legacy callers without exposing internal IDs
// as public summary fields. Durable store callers persist the state separately.
const summarySources = new WeakMap();
function buildContextSummary(previous, omitted = [], scrub = value => value) {
  const state = buildContextSummaryState(previous && summarySources.has(previous)
    ? { summary: previous, sources: summarySources.get(previous) } : previous, omitted, scrub);
  if (state.summary) summarySources.set(state.summary, state.sources);
  return state.summary;
}
// Scrub individual strings so a large structured context is never sliced into
// invalid JSON. This also keeps numeric evidence indices unchanged.
function redactContextData(value, scrub) {
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return scrub(value);
  if (Array.isArray(value)) return value.map(item => redactContextData(item, scrub));
  return Object.fromEntries(Object.entries(value).filter(([key]) => !['turnId', 'requestId', 'conversationId', 'userId',
    'messageId', 'sourceUserMessageId', 'assistantMessageId', 'originRequestId', 'sourceOriginRequestId', 'contextCursor', 'contextCompression', 'contextSummaryCoverage'].includes(key))
    .map(([key, item]) => [key, typeof item === 'string' && (key === 'queryId' && /^q_[a-f0-9]{24}$/.test(item)
      || key === 'nextCursor' && item.length <= 2048 && /^lq1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(item))
      ? item : redactContextData(item, scrub)]));
}
module.exports = { estimateTokens, historyTokenBudget, selectBudgetedHistory, sanitizeContextSummary, buildContextSummary,
  buildContextSummaryItem, buildContextSummaryState, redactContextData };
