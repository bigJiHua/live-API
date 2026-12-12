jest.mock('../../src/common/config/db', () => ({ execute: jest.fn(), getConnection: jest.fn() }));
const { deriveCacheUsage } = require('../../src/modules/ai/service/core/requestBodyStats');
const { createCallLogStore } = require('../../src/modules/ai/service/core/callLog');
const { normalizeProviderUsage, accumulateProviderUsage, auditProviderUsage } = require('../../src/modules/ai/service/core/providerUsage');

test('normalization distinguishes explicit zero, missing splits and fallback totals without summing aliases', () => {
  const totals = {};
  accumulateProviderUsage(totals, { input_tokens: 12, output_tokens: 3, prompt_cache_hit_tokens: 4,
    input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 2 } });
  accumulateProviderUsage(totals, { promptTokens: 7 });
  accumulateProviderUsage(totals, { total_tokens: 0 });
  accumulateProviderUsage(totals, { prompt_tokens: null, completion_tokens: -1 });
  expect(totals).toEqual({ prompt_tokens: 19, completion_tokens: 3, total_tokens: 15, cached_tokens: 4,
    reasoning_tokens: 2, reported_calls: 2, unreported_calls: 2 });
  expect(normalizeProviderUsage({ total_tokens: null }).total_tokens).toBeNull();
  expect(auditProviderUsage({ prompt_tokens: 10, privatePayload: 'not a counter' })).toEqual({ prompt_tokens: 10 });
});

// 2026-11-17：用量量化（缓存命中率、请求体字节）与可对账的用量账单。
describe('cache usage derivation', () => {
  test('cached prompt tokens produce a hit ratio over the input tokens', () => {
    const derived = deriveCacheUsage({ prompt_tokens: 17646, prompt_tokens_details: { cached_tokens: 17408 } });
    expect(derived).toEqual({ cachedTokens: 17408, cacheHitRatio: 0.9865, uncachedPromptTokens: 238 });
  });

  test('usage without cache details has no derived cache figures', () => {
    expect(deriveCacheUsage({ prompt_tokens: 100 })).toBeNull();
    expect(deriveCacheUsage(null)).toBeNull();
    expect(deriveCacheUsage({ prompt_tokens: 0, prompt_tokens_details: { cached_tokens: 0 } })).toBeNull();
  });
});

describe('usage ledger', () => {
  let executor;
  beforeEach(() => {
    executor = { execute: jest.fn().mockResolvedValue([[{
      request_id: 'req_1', conversation_id: 'conv_1', provider_host: 'api.deepseek.com', model: 'deepseek-flash',
      provider_calls: 3, prompt_tokens: 17646, completion_tokens: 693, total_tokens: 18339,
      cached_tokens: 17408, cache_hit_tokens: 17408, cache_prompt_tokens: 17646, uncached_prompt_tokens: 238, max_request_bytes: 44526, average_request_bytes: 44000,
      max_context_messages: 13, estimated_context_tokens: 14791, first_at: 1, last_at: 2 }]]) };
  });

  test('the ledger groups by request and keeps every reconciliation field', async () => {
    const rows = await createCallLogStore({ executor }).usageLedger('owner', { days: 7 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ requestId: 'req_1', conversationId: 'conv_1', model: 'deepseek-flash',
      providerCalls: 3, promptTokens: 17646, completionTokens: 693, cachedTokens: 17408,
      uncachedPromptTokens: 238, cacheHitRatio: 0.9865, maxRequestBytes: 44526, maxContextMessages: 13 });
    const [sql, params] = executor.execute.mock.calls[0];
    expect(sql).toContain('GROUP BY request_id');
    expect(params).toEqual(['owner', expect.any(Number)]);
  });

  test('a request filter narrows the ledger to that request only', async () => {
    await createCallLogStore({ executor }).usageLedger('owner', { days: 3, requestId: '12345678-1234-1234-1234-123456789012' });
    const [sql, params] = executor.execute.mock.calls[0];
    expect(sql).toContain('request_id = ?');
    expect(params[2]).toBe('12345678-1234-1234-1234-123456789012');
  });

  test('summary calls and failed usage are included with separate lane reconciliation', async () => {
    executor.execute.mockResolvedValueOnce([[{ lane: 'v3-summary', request_id: 'summary-stable', provider_calls: 1,
      prompt_tokens: 21, completion_tokens: 7, total_tokens: 28 }]]);
    const rows = await createCallLogStore({ executor }).usageLedger('owner', { requestId: 'summary-stable' });
    expect(rows[0]).toMatchObject({ lane: 'v3-summary', usageKind: 'summary', chatProviderCalls: 0, summaryProviderCalls: 1,
      promptTokens: 21, completionTokens: 7 });
    const [sql,params] = executor.execute.mock.calls[0];
    expect(sql).toContain("lane IN ('v3-chat','v3-summary','profile-generation')"); expect(sql).toContain('GROUP BY request_id,lane');
    expect(sql).not.toContain("status='ok'"); expect(params[2]).toBe('summary-stable');
  });

  test('metrics totals share chat/summary quota while preserving a weighted lane split', async () => {
    executor.execute.mockResolvedValueOnce([[
      { lane: 'v3-chat', requests: 2, provider_calls: 3, failed_requests: 0, running_requests: 0 },
      { lane: 'v3-summary', requests: 2, provider_calls: 2, failed_requests: 1, running_requests: 0 },
    ]]).mockResolvedValueOnce([[
      { lane: 'v3-chat', provider_records: 3, provider_errors: 0, prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
        cached_tokens: 80, cache_hit_tokens: 80, cache_prompt_tokens: 100, uncached_prompt_tokens: 20, average_request_bytes: 3000, request_bytes_records: 3,
        max_request_bytes: 4000, average_duration_ms: 100, duration_records: 3 },
      { lane: 'v3-summary', provider_records: 2, provider_errors: 1, prompt_tokens: 50, completion_tokens: 10, total_tokens: 60,
        cached_tokens: 10, cache_hit_tokens: 10, cache_prompt_tokens: 50, uncached_prompt_tokens: 40, average_request_bytes: 1000, request_bytes_records: 2,
        max_request_bytes: 2000, average_duration_ms: 200, duration_records: 2 },
    ]]);
    const data = await createCallLogStore({ executor }).metrics('owner');
    expect(data).toMatchObject({ requests: 4, providerCalls: 5, providerRecords: 5, providerErrors: 1, promptTokens: 150,
      weightedCacheHitRatio: 0.6, averageRequestBytes: 2200, maxRequestBytes: 4000, chatProviderCalls: 3, summaryProviderCalls: 2,
      chat: { providerCalls: 3, weightedCacheHitRatio: 0.8 }, summary: { providerCalls: 2, providerErrors: 1, weightedCacheHitRatio: 0.2 } });
  });

  test('shared averages ignore NULL legacy byte and duration diagnostics across lanes', async () => {
    executor.execute.mockResolvedValueOnce([[
      { lane: 'v3-chat', requests: 4, provider_calls: 4 }, { lane: 'v3-summary', requests: 2, provider_calls: 2 },
    ]]).mockResolvedValueOnce([[
      { lane: 'v3-chat', provider_records: 4, average_request_bytes: 3000, request_bytes_records: 1,
        max_request_bytes: 3000, average_duration_ms: 100, duration_records: 1,
        average_cache_hit_ratio: 0.9, cache_ratio_records: 1 },
      { lane: 'v3-summary', provider_records: 2, average_request_bytes: 1500, request_bytes_records: 2,
        max_request_bytes: 2000, average_duration_ms: 400, duration_records: 2,
        average_cache_hit_ratio: 0.3, cache_ratio_records: 2 },
    ]]);
    const data = await createCallLogStore({ executor }).metrics('owner');
    expect(data.averageRequestBytes).toBe(2000); expect(data.averageProviderMs).toBe(300);
    expect(data.averageCacheHitRatio).toBeCloseTo(0.5); expect(data.providerRecords).toBe(6);
    const sql = executor.execute.mock.calls[1][0];
    expect(sql).toContain("COUNT(JSON_EXTRACT(request_payload,'$.protocol.context.bodyBytes')) AS request_bytes_records");
    expect(sql).toContain('COUNT(duration_ms) AS duration_records');
  });

  test('an entirely unmeasured chat lane does not dilute measured summary bytes or durations', async () => {
    executor.execute.mockResolvedValueOnce([[]]).mockResolvedValueOnce([[
      { lane: 'v3-chat', provider_records: 40, average_request_bytes: null, request_bytes_records: 0,
        average_duration_ms: null, duration_records: 0 },
      { lane: 'v3-summary', provider_records: 1, average_request_bytes: 1234, request_bytes_records: 1,
        max_request_bytes: 1234, average_duration_ms: 500, duration_records: 1 },
    ]]);
    const data = await createCallLogStore({ executor }).metrics('owner');
    expect(data.averageRequestBytes).toBe(1234); expect(data.averageProviderMs).toBe(500);
    expect(data.chat.averageRequestBytes).toBeNull(); expect(data.summary.averageRequestBytes).toBe(1234);
  });

  test('metrics expose the weighted cache hit ratio and request byte scale', async () => {
    executor.execute.mockResolvedValueOnce([[{ requests: 2, provider_calls: 3, failed_requests: 0, running_requests: 0 }]])
      .mockResolvedValueOnce([[{ provider_records: 3, provider_errors: 0, prompt_tokens: 17646, completion_tokens: 693,
        total_tokens: 18339, cached_tokens: 17408, cache_hit_tokens: 17408, cache_prompt_tokens: 17646, uncached_prompt_tokens: 238, average_cache_hit_ratio: 0.9, cache_ratio_records: 3,
        average_request_bytes: 44000, request_bytes_records: 3, max_request_bytes: 44526, average_duration_ms: 1200, duration_records: 3 }]]);
    const data = await createCallLogStore({ executor }).metrics('owner');
    expect(data.weightedCacheHitRatio).toBe(0.9865);
    expect(data.cachedTokens).toBe(17408);
    expect(data.uncachedPromptTokens).toBe(238);
    expect(data.averageRequestBytes).toBe(44000);
    expect(data.maxRequestBytes).toBe(44526);
  });
});

// 2026-11-17：路由层此前没有任何测试 require 过，一处语法错误会让服务整体起不来。
test('the AI route module loads', () => {
  expect(() => require('../../src/modules/ai/api/index.js')).not.toThrow();
});
