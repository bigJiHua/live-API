jest.mock('../../src/common/config/db', () => ({ execute: jest.fn(() => { throw new Error('Database forbidden'); }) }));
jest.mock('../../src/modules/ai/service/core/deepseek', () => ({ deepseekChat: jest.fn(() => { throw new Error('Provider forbidden'); }) }));
const { estimateTokens, historyTokenBudget, selectBudgetedHistory, buildContextSummary, sanitizeContextSummary,
  redactContextData, buildContextSummaryState } = require('../../src/modules/ai/service/orchestration/modelContext');
const date = '2026-11-08';
const history = (count, userText = index => `用户问题${index}`, answerText = index => `答复${index}`) => Array.from({ length: count }, (_, index) => [
  { role: 'user', turnId: `turn_${index}`, content: userText(index), sourceDate: date },
  { role: 'assistant', turnId: `turn_${index}`, content: answerText(index) },
]).flat();

test('Chinese context has a larger token estimate than the same number of ASCII characters', () => {
  expect(estimateTokens('中文'.repeat(20))).toBeGreaterThan(estimateTokens('ab'.repeat(20)));
  expect(estimateTokens({ text: '中文', currentTurn: 0 })).toBeGreaterThan(0);
  expect(estimateTokens(undefined)).toBe(0);
});

test('history selection retains complete recent pairs and caps requested windows at twelve user turns', () => {
  const original = history(16), before = structuredClone(original);
  const result = selectBudgetedHistory(original, { budget: 12000, limit: 99 });
  expect(result.turns.map(turn => turn.turnId)).toEqual(Array.from({ length: 12 }, (_, index) => `turn_${index + 4}`));
  expect(result.turns.every(turn => turn.user && turn.answer && turn.status === 'completed')).toBe(true);
  expect(original).toEqual(before);
});

test('an oversized recent history turn is summarized instead of bypassing the token budget', () => {
  const original = history(2, index => index ? '原'.repeat(1500) : '短问题', index => index ? '答'.repeat(1200) : '短答复');
  const result = selectBudgetedHistory(original, { budget: 500 });
  expect(result.turns.map(turn => turn.turnId)).toEqual(['turn_0']);
  expect(result.omitted.map(turn => turn.turnId)).toEqual(['turn_1']);
  expect(result.estimatedTokens).toBeLessThanOrEqual(result.budget);
  // 2026-11-17（PLAN 阶段一）：摘要升级为确定性事实摘要 —— 问句保留头尾（>160 字时前 100 + … + 后 50），
  // 追加完成态答案摘录（前 100 字）。不再是「纯问句掐头 320 字」。
  expect(buildContextSummary(null, result.omitted)).toEqual({ version: 1,
    items: [{ text: '原'.repeat(100) + '…' + '原'.repeat(50) + '；答：' + '答'.repeat(100),
      sourceDate: date, status: 'completed' }], truncated: true });
});

test('a zero history budget or zero window carries no partial user/assistant pairs', () => {
  const zeroBudget = selectBudgetedHistory(history(2), { budget: 0 });
  expect(zeroBudget).toMatchObject({ turns: [], estimatedTokens: 0, budget: 0, truncated: true });
  expect(zeroBudget.omitted).toHaveLength(2);
  expect(selectBudgetedHistory(history(2), { budget: 500, limit: 0 })).toMatchObject({ turns: [], omitted: [], estimatedTokens: 0 });
});

test('history budget settings accept bounded integer values and fall back for invalid inputs', () => {
  const previous = process.env.AI_CONTEXT_HISTORY_TOKENS;
  try {
    process.env.AI_CONTEXT_HISTORY_TOKENS = '800';
    expect(historyTokenBudget()).toBe(800);
    for (const value of ['499', '12001', '1.5', 'invalid']) {
      process.env.AI_CONTEXT_HISTORY_TOKENS = value;
      expect(historyTokenBudget()).toBe(3500);
    }
  } finally {
    if (previous === undefined) delete process.env.AI_CONTEXT_HISTORY_TOKENS;
    else process.env.AI_CONTEXT_HISTORY_TOKENS = previous;
  }
});

test('§10 budget chain: config override wins, then context window ratio capped at 12000, then default', () => {
  expect(historyTokenBudget({ historyTokens: 800 })).toBe(800);
  expect(historyTokenBudget({ historyTokens: 800, modelCapabilities: { contextWindowTokens: 1048576 } })).toBe(800);
  expect(historyTokenBudget({ modelCapabilities: { contextWindowTokens: 1048576 } })).toBe(12000);
  expect(historyTokenBudget({ modelCapabilities: { contextWindowTokens: 3000 } })).toBe(1000);
  expect(historyTokenBudget({ modelCapabilities: { contextWindowTokens: 900 } })).toBe(500);
  expect(historyTokenBudget({ modelCapabilities: { contextWindowTokens: null } })).toBe(3500);
  expect(historyTokenBudget({ historyTokens: 499 })).toBe(3500);
  expect(historyTokenBudget({ historyTokens: 'junk' })).toBe(3500);
});

test('long history stays within the resolved provider-aware budget', () => {
  const budget = historyTokenBudget({ historyTokens: 600 });
  const big = history(16, index => `问题${index} ${'文'.repeat(150)}`, index => `答复${index} ${'文'.repeat(120)}`);
  const result = selectBudgetedHistory(big, { budget });
  expect(result.estimatedTokens).toBeLessThanOrEqual(budget);
  expect(result.truncated).toBe(true);
  expect(result.turns.at(-1).turnId).toBe('turn_15');
});

test('summary merges deterministic user excerpts without assistant content, references or evidence indices', () => {
  const prior = { version: 1, items: [{ text: '之前要饼图', sourceDate: date, status: 'completed' }], truncated: false };
  const omitted = [{ user: '银行卡数量应该用张数 SECRET', answer: '助手曾说9999元', sourceDate: date, status: 'failed',
    turnId: 'private_turn', sourceTurn: 5 }];
  const summary = buildContextSummary(prior, omitted, text => text.replace('SECRET', '[已隐藏]'));
  expect(summary.items).toEqual([...prior.items, { text: '银行卡数量应该用张数 [已隐藏]', sourceDate: date, status: 'failed' }]);
  expect(JSON.stringify(summary)).not.toMatch(/9999|private_turn|sourceTurn|SECRET/);
  expect(buildContextSummary(summary, omitted, text => text.replace('SECRET', '[已隐藏]')).items).toHaveLength(2);
});

test('summary sanitization uses the persisted schema, bounds excerpts, and rejects invalid dates and statuses', () => {
  const summary = sanitizeContextSummary({ version: 1, truncated: false, items: [
    { text: '有效'.repeat(200), sourceDate: date, status: 'completed', ref: 'old-ref' },
    { text: '非法日期', sourceDate: '2026-02-30', status: 'completed' },
    { text: '非法状态', sourceDate: date, status: 'executed' },
  ] });
  expect(summary.items).toEqual([{ text: '有效'.repeat(160), sourceDate: date, status: 'completed' }]);
  expect(sanitizeContextSummary({ version: 1, items: [], truncated: false })).toEqual({ version: 1, items: [], truncated: false });
});
test('summary excerpts preserve whole Unicode characters at the head/tail clip boundary', () => {
  // 2026-11-17（PLAN 阶段一）：超长问句按「前 100 + … + 后 50」裁剪，裁剪按码点进行，
  // 不能截断 emoji 代理对（半个字符会让 JSON 变成非法序列）。
  const original = '字'.repeat(319) + '🙂';
  const summary = buildContextSummary(null, [{ user: original + '后续文本', sourceDate: date, status: 'completed' }]);
  const text = summary.items[0].text;
  expect(text.startsWith('字'.repeat(100))).toBe(true);
  expect(text).toContain('…');
  expect(text.endsWith('后续文本')).toBe(true);
  expect(Array.from(text).every(char => char.codePointAt(0) !== 0xFFFD)).toBe(true);
  expect(JSON.stringify(summary)).not.toMatch(/\\ud[89ab][0-9a-f]{2}|\\ud[cdef][0-9a-f]{2}|�/i);
});

test('structured redaction keeps JSON valid and evidence indices unchanged even for long nested context', () => {
  const original = { conversationId: 'private_conversation', userId: 'private_owner', currentTurn: 15,
    pending: { turnId: 'private_turn', evidence: { sourceTurn: 12, dateSourceTurn: 15, quote: 'SECRET' } },
    userTurns: ['SECRET', '字'.repeat(6000)], count: 79, enabled: true, empty: null };
  const result = redactContextData(original, text => text.replaceAll('SECRET', '[已隐藏]'));
  expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  expect(result.pending.evidence).toEqual({ sourceTurn: 12, dateSourceTurn: 15, quote: '[已隐藏]' });
  expect(result.userTurns[1]).toHaveLength(6000);
  expect(JSON.stringify(result)).not.toMatch(/private_conversation|private_owner|private_turn|SECRET/);
  expect(original.pending.evidence.quote).toBe('SECRET');
});
test('generated query metadata keeps its exact identifier while the same digits in prose remain scrubbed', () => {
  const queryId = `q_${'12345678'.repeat(3)}`;
  const result = redactContextData({ queryId, quote: `用户原话 ${queryId}`, invalid: { queryId: 'q_12345678' } },
    text => text.replace(/\d{8}/g, '[号码已隐藏]'));
  expect(result.queryId).toBe(queryId);
  expect(result.quote).toContain('[号码已隐藏]');
  expect(result.invalid.queryId).toContain('[号码已隐藏]');
});

// 2026-11-17（PLAN_AI_CONTEXT_SUMMARY 阶段一）：确定性事实摘要的正反例。
describe('deterministic fact summary for omitted turns', () => {
  const omitted = (over = {}) => [{ user: '问题', sourceDate: '2026-11-01', status: 'completed', ...over }];

  test('a completed turn keeps the answer excerpt', () => {
    const summary = buildContextSummary(null, omitted({ answer: '本月支出 6051.08 元。' }));
    expect(summary.items[0].text).toBe('问题；答：本月支出 6051.08 元。');
  });

  test('a failed turn keeps the failure code', () => {
    const summary = buildContextSummary(null, omitted({ status: 'failed', failure: { code: 'AI_NUMBER_NOT_GROUNDED' } }));
    expect(summary.items[0].text).toBe('问题；失败：AI_NUMBER_NOT_GROUNDED');
  });

  test('the tool footprint lists at most three observed tools with their dataset', () => {
    const tools = { version: 1, tools: [
      { name: 'query_data', datasetId: 'finance-transactions' }, { name: 'calculate' },
      { name: 'query_data', datasetId: 'card-monthlyConsumption' }, { name: 'memory_read' }] };
    const summary = buildContextSummary(null, omitted({ historyToolsSummary: tools }));
    expect(summary.items[0].text).toBe('问题；工具：query_data(finance-transactions)、calculate、query_data(card-monthlyConsumption)');
  });

  test('every summary stays within 320 characters and keeps whole characters', () => {
    const summary = buildContextSummary(null, omitted({
      user: '长'.repeat(400), answer: '答'.repeat(400),
      historyToolsSummary: { version: 1, tools: [{ name: 'query_data', datasetId: 'finance-daily' }] } }));
    expect(Array.from(summary.items[0].text).length).toBeLessThanOrEqual(320);
    expect(summary.items[0].text).not.toMatch(/�/u);
  });

  test('answer excerpts are scrubbed before they are kept', () => {
    const summary = buildContextSummary(null, omitted({ answer: '密钥 sk-secret-value 出现在答复里' }),
      value => String(value).replace(/sk-[A-Za-z0-9-]+/g, '[已擦除]'));
    expect(summary.items[0].text).not.toContain('sk-secret-value');
    expect(summary.items[0].text).toContain('[已擦除]');
  });

  test('a summary item keeps only text, sourceDate and status', () => {
    const summary = buildContextSummary(null, omitted({ turnId: 'turn_x', ref: 'r_abc', userId: 'u' }));
    expect(Object.keys(summary.items[0]).sort()).toEqual(['sourceDate', 'status', 'text']);
  });

  test('legacy plain-question summaries still load unchanged', () => {
    const legacy = { version: 1, items: [{ text: '旧形状问句', sourceDate: '2026-11-01', status: 'completed' }], truncated: false };
    const summary = buildContextSummary(legacy, []);
    expect(summary.items[0].text).toBe('旧形状问句');
  });
});

// 2026-11-19（审计 P2-3 回归防护）：摘要聚合的排序比较器必须是全序，
// 否则结果依赖 Array.prototype.sort 的引擎实现。缺游标的历史项视为更早。
describe('context summary aggregation ordering', () => {
  const withCursor = (id, sentAt) => ({ user: `问题${id}`, sourceDate: '2026-11-01', status: 'completed',
    sourceUserMessageId: String(id), sentAt });

  test('items with cursors keep receipt-time order', () => {
    const state = buildContextSummaryState(null, [withCursor(30, 300), withCursor(10, 100), withCursor(20, 200)]);
    expect(state.sources.map(source => source.sourceUserMessageId)).toEqual([10, 20, 30]);
  });

  test('entries without a cursor are ordered deterministically before cursor-bearing ones', () => {
    const previous = { version: 1, truncated: false,
      items: [{ text: '历史项无游标', sourceDate: '2026-11-01', status: 'completed' }], sources: [] };
    const state = buildContextSummaryState(previous, [withCursor(10, 100)]);
    expect(state.sources.map(source => source.sourceUserMessageId)).toEqual([undefined, 10]);
    // 同一输入多次调用必须得到同一顺序（确定性）。
    const again = buildContextSummaryState(previous, [withCursor(10, 100)]);
    expect(again.sources.map(source => source.sourceUserMessageId)).toEqual(state.sources.map(source => source.sourceUserMessageId));
  });
});