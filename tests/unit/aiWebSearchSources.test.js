// P2（chat-demo 模式④）：done 回执 sources 字段契约（只增不改）。
// 正例：facts.webSources 逐项投影到 result.sources；
// 负例：无 webSources 时 result 不带 sources 键（无搜索轮不出现该字段）。
const { assembleTurnResult } = require('../../src/modules/ai/service/orchestration/v3ResultAssembly');
const { randomUUID } = require('crypto');

const stamp = 1763539200000;
const minimalFacts = () => ({
  modelAnswer: '这是一条联网检索后的答复。', chart: null, chartNote: '', relaxedMode: false,
  openMode: false, request: { requestId: randomUUID(), message: '查一下最新政策' }, responseLanguage: 'zh', scopeText: null,
  conversationId: randomUUID(), promptVersion: 'p2-sources', promptDigest: 'a'.repeat(64), contractDigest: 'b'.repeat(64),
  disclosureBytes: 0, usage: {}, budget: { calls: 2 }, maxProviderCalls: 5, toolTrace: [], readDatasets: [],
  transactionIntents: [], businessInputs: [], proposedList: [], priorDraftMessage: '', missingTransactionFields: [],
  incompleteBatch: false, cancelledPending: false, clarificationOnly: false, asksDraftStatus: false, actualDrafts: [],
  nextPendingContext: null, pendingTransactions: null, queryContext: null, taskContext: null, queryTaskBindings: [],
  storedTaskContexts: { version: 1, tasks: [] }, storedCoverage: { version: 1, results: [] }, contextSummary: null,
  currentQueryGoals: [], queryInputs: new Map(), financeBindings: [], missingFresh: [], memoryReceipts: [],
  memoryReadReceipts: [], memorySearchReceipts: [], memoryErrors: [], failedTools: new Map(),
  egress: { scrub: value => value }, now: () => new Date(stamp),
});

test('a turn with web sources exposes them verbatim on the done receipt', () => {
  const webSources = [
    { title: 'DeepSeek API 文档', url: 'https://api-docs.deepseek.com/guides/reasoning', snippet: '官方接口说明。', date: '2026-11-01' },
    { title: '国家金融监督管理总局', url: 'https://www.nfra.gov.cn/outline/announcement', snippet: '最新公告摘要。', date: null },
  ];
  const { result } = assembleTurnResult({ ...minimalFacts(),
    toolTrace: [{ tool: 'web_search', records: 2, bytes: 512, digest: 'c'.repeat(64), query: '最新政策' }], webSources }, []);
  expect(result.sources).toEqual(webSources);
  expect(result.sources).toHaveLength(2);
  expect(Object.keys(result.sources[0]).sort()).toEqual(['date', 'snippet', 'title', 'url']);
  expect(result.toolTrace[0].query).toBe('最新政策');
});

test('a turn without web search carries no sources key at all', () => {
  const { result } = assembleTurnResult(minimalFacts(), []);
  expect(result).not.toHaveProperty('sources');
});

test('an empty webSources snapshot still omits the sources key', () => {
  const { result } = assembleTurnResult({ ...minimalFacts(), webSources: [] }, []);
  expect(result).not.toHaveProperty('sources');
});