const { sanitizeDiagnosticValue, redactSecretText, reportAiError } = require('./diagnostics');
const { requestBodyStats } = require('./requestBodyStats');
const { TOKEN_FIELDS, TOKEN_COUNT_LIMIT, auditProviderUsage } = require('./providerUsage');

const usageLanes = "lane IN ('v3-chat','v3-summary','profile-generation')";
const captureCalls = "SUM(CASE WHEN lane='v3-chat' AND tool_name='v4-capture' THEN 1 ELSE 0 END) AS capture_provider_calls";
const accountedTotal = 'COALESCE(total_tokens, prompt_tokens + completion_tokens)';
const cachePrompt = 'CASE WHEN cached_tokens IS NOT NULL AND prompt_tokens IS NOT NULL THEN prompt_tokens END';
const knownCache = 'LEAST(cached_tokens, prompt_tokens)';
const tokenSums = `SUM(prompt_tokens) AS prompt_tokens, SUM(completion_tokens) AS completion_tokens,
  SUM(${accountedTotal}) AS total_tokens, COUNT(${accountedTotal}) AS reported_calls,
  COUNT(*) - COUNT(${accountedTotal}) AS unreported_calls,
  SUM(CASE WHEN total_tokens IS NULL AND prompt_tokens IS NOT NULL AND completion_tokens IS NOT NULL THEN 1 ELSE 0 END) AS derived_total_calls,
  SUM(CASE WHEN prompt_tokens IS NULL THEN cached_tokens ELSE ${knownCache} END) AS cached_tokens,
  SUM(${knownCache}) AS cache_hit_tokens, SUM(${cachePrompt}) AS cache_prompt_tokens,
  SUM(prompt_tokens - ${knownCache}) AS uncached_prompt_tokens,
  SUM(CASE WHEN completion_tokens IS NULL THEN reasoning_tokens ELSE LEAST(reasoning_tokens, completion_tokens) END) AS reasoning_tokens`;

function usageProjection(paths) {
  const expressions = paths.map(path => {
    const value = `JSON_UNQUOTE(JSON_EXTRACT(\`usage\`,'$.${path}'))`;
    const numeric = `CASE WHEN ${value} REGEXP '^[0-9]{1,13}$' THEN CAST(${value} AS DECIMAL(13,0)) END`;
    return `CASE WHEN (${numeric}) <= ${TOKEN_COUNT_LIMIT} THEN (${numeric}) END`;
  });
  return `COALESCE(${expressions.join(', ')})`;
}

function providerRowsSql(filter) {
  const usageFields = Object.entries(TOKEN_FIELDS).map(([name, paths]) => `${usageProjection(paths)} AS ${name}`).join(',\n');
  return `(SELECT request_id, conversation_id, lane, provider_host, model, tool_name, request_payload, duration_ms, status, created_at,
    ${usageFields} FROM ai_call_log WHERE user_id=? AND ${usageLanes} AND phase='provider' AND created_at>=?${filter}) AS observed_usage`;
}

// 追加164（2026-11-07 负责人指令）：AI 全链路审计日志——AI 思考/供应商调用/工具执行/门控拒绝
// 尝试异步保存到 ai_call_log；写入失败另记带请求上下文的脱敏诊断，便于排查缺失记录。
// 红线（唯一不放松项）：API Key/凭据永不入表——record 出口统一再擦一遍已知凭据字段。
// 保留期默认 90 天（与聊天历史对齐，AI_LOG_RETENTION_DAYS 可调），每 200 条写入惰性清理一次。
// executor 为空 = 纯 no-op（单测注入默认不产生副作用，既有 732 用例不受影响）。

const PAYLOAD_CAP = 64 * 1024;
const PHASE_LIMIT = 32;
const SWEEP_EVERY = 200;
const CREDENTIAL_NAME = /^(?:api[_ -]?key|authorization|password|token|access[_ -]?token|refresh[_ -]?token|secret)$/i;
const RAW_KEY_PATTERN = /("key"\s*:\s*)"(?:\\.|[^"\\])*"/gi;
const INVALID_JSON_CREDENTIAL = /"(?:key|api[_ -]?key|authorization|password|token|access[_ -]?token|refresh[_ -]?token|secret)"\s*:/i;
function scrubAuditKeys(value, parent = '', depth = 0) {
  // Encoded tool JSON adds a nesting layer beyond the surrounding provider
  // messages. Keep bounded data schemas intact while still limiting recursion.
  if (depth > 20) return '[truncated]';
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' || typeof parsed === 'string' && parsed !== value)
        return JSON.stringify(scrubAuditKeys(parsed, '', depth + 1));
    } catch (_) { /* Invalid credential-bearing JSON is omitted, not partially copied. */ }
    // A truncated/wrapped JSON fragment may contain objects or escaped quotes as
    // credential values. A quoted-value regex cannot safely find their boundary.
    if (INVALID_JSON_CREDENTIAL.test(value) || /\\+"(?:key|api[_ -]?key|authorization|password|token|access[_ -]?token|refresh[_ -]?token|secret)\\+"\s*:/i.test(value)
      || /"(?:\\.|[^"\\])*\\u[0-9a-f]{4}(?:\\.|[^"\\])*"\s*:/i.test(value))
      return '[已擦除：无法安全解析的凭据文本]';
    return redactSecretText(value).replace(RAW_KEY_PATTERN, '$1"[已擦除]"')
      .replace(/((?:token|refresh[_ -]?token)\s*[=:]\s*)[^\s,;}；，。！？、]+/gi, '$1[已擦除]');
  }
  if (Array.isArray(value)) return value.map(item => scrubAuditKeys(item, parent, depth + 1));
  if (!value || typeof value !== 'object') return value;
  const column = parent === 'columns' && ['key', 'label', 'type'].every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => ['key', 'label', 'type'].includes(key)) &&
    typeof value.label === 'string' && value.label.length <= 80 &&
    typeof value.key === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(value.key) &&
    ['text', 'date', 'money', 'decimal', 'number', 'boolean', 'ref'].includes(value.type);
  // Preserve safe column descriptors while omitting credentials hidden in the
  // key or label text itself (known credential patterns/environment values).
  const columnTextSafe = column && redactSecretText(value.key) === value.key && redactSecretText(value.label) === value.label;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    CREDENTIAL_NAME.test(key) || key.toLowerCase() === 'key' && !columnTextSafe ? '[已擦除]' : scrubAuditKeys(item, key, depth + 1)]));
}

function capPayload(value) {
  let text = typeof value === 'string' ? scrubAuditKeys(value)
    : JSON.stringify(sanitizeDiagnosticValue(scrubAuditKeys(value ?? null)));
  if (text === undefined) text = 'null';
  if (Buffer.byteLength(text) <= PAYLOAD_CAP) return text;
  // Keep the stored JSON readable when a multi-tool conversation grows. A
  // character slice used to destroy JSON and hide the very failure metadata.
  const summary = {};
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of ['round', 'promptVersion', 'finalRound', 'transport', 'maxTokens', 'json', 'thinkingEnabled'])
      if (['string', 'number', 'boolean'].includes(typeof value[key])) summary[key] = value[key];
    if (Array.isArray(value.messages)) {
      summary.messageCount = value.messages.length;
      summary.roles = value.messages.reduce((counts, item) => { const role = ['system', 'user', 'assistant', 'tool'].includes(item?.role) ? item.role : 'other';
        counts[role] = (counts[role] || 0) + 1; return counts; }, {});
      summary.messageBytes = value.messages.reduce((bytes, item) => bytes + Buffer.byteLength(String(item?.content ?? '')), 0);
    }
    if (Array.isArray(value.tools)) summary.toolNames = value.tools.slice(0, 32).map(item => item?.function?.name).filter(name => typeof name === 'string').map(name => name.slice(0, 100));
    // 2026-11-17：请求体被裁剪时，摘要里必须仍能回答「这次带了多少上下文」，
    // 否则请求体过大这类失败在日志里看不到规模（只能人工数原始 payload）。
    summary.context = requestBodyStats(value);
  }
  return JSON.stringify({ truncated: true, originalBytes: Buffer.byteLength(text),
    summary: sanitizeDiagnosticValue(summary), preview: Array.from(text).slice(0, 8000).join('') });
}

function createCallLogStore({ executor = null, now = Date.now, retentionDays = Number(process.env.AI_LOG_RETENTION_DAYS) || 90 } = {}) {
  if (!executor) return { record() {}, list: async () => [], metrics: async () => ({ available: false }) };
  let writes = 0;
  const sweep = () => Promise.resolve().then(() => executor.execute('DELETE FROM ai_call_log WHERE created_at < ?',
    [now() - retentionDays * 86400000])).catch(() => {});
  return {
    // fire-and-forget：审计失败不改变业务结果；诊断保留请求/阶段/SQL错误码，
    // 不带 payload、SQL文本或数据库错误回显。
    record(entry) {
      const stamp = now();
      Promise.resolve().then(() => executor.execute(
        `INSERT INTO ai_call_log (user_id, request_id, conversation_id, lane, phase, provider_host, model,
          thinking_enabled, tool_name, request_payload, response_payload, \`usage\`, duration_ms, status, error_code, http_status, origin, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [entry.userId || '', entry.requestId || null, entry.conversationId || null, entry.lane || 'unknown',
          String(entry.phase || 'provider').slice(0, PHASE_LIMIT), entry.providerHost || null, entry.model || null,
          entry.thinkingEnabled ? 1 : 0, entry.toolName || null,
          capPayload(entry.request), capPayload(entry.response),
          entry.usage ? JSON.stringify((entry.phase || 'provider') === 'provider' ? auditProviderUsage(entry.usage) : entry.usage) : null,
          Number.isFinite(entry.durationMs) ? entry.durationMs : null,
          entry.status === 'error' ? 'error' : 'ok', entry.errorCode || null,
          Number.isFinite(entry.httpStatus) ? entry.httpStatus : null, entry.origin || null, stamp],
      )).catch(error => reportAiError(Object.assign(new Error('AI 审计写入失败'), {
        code: error?.code || error?.name || 'UNKNOWN', sqlState: error?.sqlState, errno: error?.errno,
      }), { phase: 'audit-write', requestId: entry.requestId || null, conversationId: entry.conversationId || null,
        lane: entry.lane || 'unknown', auditPhase: entry.phase || 'provider',
        providerHost: entry.providerHost || null, ...(entry.traceId ? { traceId: entry.traceId } : {}) }));
      if (++writes % SWEEP_EVERY === 0) sweep();
    },
    async list(userId, limit = 100) {
      const [rows] = await executor.execute(
        `SELECT id, request_id, conversation_id, lane, phase, provider_host, model, thinking_enabled, tool_name,
           request_payload, response_payload, \`usage\`, duration_ms, status, error_code, http_status, origin, created_at
         FROM ai_call_log WHERE user_id = ? ORDER BY id DESC LIMIT ?`, [userId, Math.min(Number(limit) || 100, 200)]);
      return rows.map(row => ({
        id: String(row.id), requestId: row.request_id || null, conversationId: row.conversation_id || null,
        lane: row.lane, phase: row.phase, providerHost: row.provider_host || null, model: row.model || null,
        thinkingEnabled: row.thinking_enabled === 1, toolName: row.tool_name || null,
        request: safeParse(row.request_payload), response: safeParse(row.response_payload),
        usage: row.usage || null, durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
        status: row.status, errorCode: row.error_code || null, httpStatus: row.http_status == null ? null : Number(row.http_status),
        origin: row.origin || null, createdAt: Number(row.created_at),
      }));
    },
    // 2026-11-17：用量账单（按请求聚合，可逐条对账）。
    // 只读本人数据；返回输入/缓存命中/输出 tokens、请求体字节与模型、供应商。
    async usageLedger(userId, { days = 7, requestId = null } = {}) {
      const span = Number.isSafeInteger(Number(days)) && Number(days) >= 1 && Number(days) <= 90 ? Number(days) : 7;
      const since = now() - span * 86400000;
      const params = [userId, since];
      let filter = '';
      if (typeof requestId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(requestId)) { filter = ' AND request_id = ?'; params.push(requestId); }
      const [rows] = await executor.execute(
        `SELECT request_id, lane, MIN(conversation_id) AS conversation_id, MIN(provider_host) AS provider_host,
           MIN(model) AS model, COUNT(*) AS provider_calls,
           ${tokenSums}, ${captureCalls}, SUM(status='error') AS provider_errors,
           MAX(JSON_EXTRACT(request_payload,'$.protocol.context.bodyBytes')) AS max_request_bytes,
           AVG(JSON_EXTRACT(request_payload,'$.protocol.context.bodyBytes')) AS average_request_bytes,
           MAX(JSON_EXTRACT(request_payload,'$.protocol.context.messageCount')) AS max_context_messages,
           MAX(JSON_EXTRACT(request_payload,'$.protocol.context.estimatedTokens')) AS estimated_context_tokens,
           MIN(created_at) AS first_at, MAX(created_at) AS last_at
         FROM ${providerRowsSql(filter)}
         GROUP BY request_id,lane ORDER BY last_at DESC LIMIT 200`, params);
      return rows.map(row => {
        const lane = row.lane || 'v3-chat';
        return { requestId: row.request_id, lane, usageKind: lane === 'profile-generation' ? 'profile' : lane === 'v3-summary' ? 'summary' : 'chat',
          chatProviderCalls: lane === 'v3-chat' ? Number(row.provider_calls || 0) : 0,
          summaryProviderCalls: lane === 'v3-summary' ? Number(row.provider_calls || 0) : 0,
          profileProviderCalls: lane === 'profile-generation' ? Number(row.provider_calls || 0) : 0,
          captureProviderCalls: Number(row.capture_provider_calls || 0), providerErrors: Number(row.provider_errors || 0),
          conversationId: row.conversation_id, providerHost: row.provider_host,
          model: row.model, providerCalls: Number(row.provider_calls || 0),
          ...usageTotals(row), cacheHitRatio: cacheRatio(row),
          maxRequestBytes: row.max_request_bytes == null ? null : Math.round(Number(row.max_request_bytes)),
          averageRequestBytes: row.average_request_bytes == null ? null : Math.round(Number(row.average_request_bytes)),
          maxContextMessages: row.max_context_messages == null ? null : Number(row.max_context_messages),
          estimatedContextTokens: row.estimated_context_tokens == null ? null : Number(row.estimated_context_tokens),
          firstAt: Number(row.first_at), lastAt: Number(row.last_at) };
      });
    },
    async metrics(userId) {
      const dayStart = Math.floor((now() + 28800000) / 86400000) * 86400000 - 28800000;
      const results = await Promise.all([
        executor.execute(`SELECT lane,COUNT(*) AS requests,COALESCE(SUM(provider_calls),0) AS provider_calls,
          COALESCE(SUM(status='failed'),0) AS failed_requests,COALESCE(SUM(status='running'),0) AS running_requests
          FROM ai_request_run WHERE user_id=? AND lane IN ('v3-chat','v3-summary') AND created_at>=? AND created_at<? GROUP BY lane`, [userId,dayStart,dayStart + 86400000]),
        executor.execute(`SELECT lane,COUNT(*) AS provider_records,COALESCE(SUM(status='error'),0) AS provider_errors,
          ${tokenSums}, ${captureCalls},
          AVG(${knownCache} / NULLIF(prompt_tokens,0)) AS average_cache_hit_ratio,
          COUNT(${knownCache} / NULLIF(prompt_tokens,0)) AS cache_ratio_records,
          AVG(JSON_EXTRACT(request_payload,'$.protocol.context.bodyBytes')) AS average_request_bytes,
          COUNT(JSON_EXTRACT(request_payload,'$.protocol.context.bodyBytes')) AS request_bytes_records,
          MAX(JSON_EXTRACT(request_payload,'$.protocol.context.bodyBytes')) AS max_request_bytes,
          AVG(duration_ms) AS average_duration_ms, COUNT(duration_ms) AS duration_records
          FROM ${providerRowsSql(' AND created_at<?')} GROUP BY lane`, [userId,dayStart,dayStart + 86400000]),
      ]);
      const requestRows = results[0][0], providerRows = results[1][0];
      const laneData = lane => metricsData(requestRows.find(row => (row.lane || 'v3-chat') === lane) || {},
        providerRows.find(row => (row.lane || 'v3-chat') === lane) || {});
      const chat = laneData('v3-chat'), summary = laneData('v3-summary'), profile = laneData('profile-generation');
      profile.providerCalls = profile.providerRecords;
      const request = sumRows(requestRows, ['requests','provider_calls','failed_requests','running_requests']);
      const provider = sumRows(providerRows, ['provider_records','provider_errors','reported_calls','unreported_calls',
        'derived_total_calls','capture_provider_calls']);
      for (const key of ['prompt_tokens','completion_tokens','total_tokens','cached_tokens','uncached_prompt_tokens',
        'reasoning_tokens','cache_hit_tokens','cache_prompt_tokens']) {
        const reported = providerRows.filter(row => row[key] != null);
        provider[key] = reported.length ? sumRows(reported, [key])[key] : null;
      }
      for (const [key, countKey] of [['average_cache_hit_ratio','cache_ratio_records'],
        ['average_request_bytes','request_bytes_records'],['average_duration_ms','duration_records']]) {
        // AVG ignores NULL diagnostics. Combine lanes using the same measured
        // record count, not every provider record (legacy logs may lack bytes).
        const measured = providerRows.filter(row => row[key] != null && Number(row[countKey]) > 0);
        const count = measured.reduce((total, row) => total + Number(row[countKey]), 0);
        provider[key] = count ? measured.reduce((total, row) => total + Number(row[key]) * Number(row[countKey]), 0) / count : null;
      }
      const maxima = providerRows.filter(row => row.max_request_bytes != null).map(row => Number(row.max_request_bytes));
      provider.max_request_bytes = maxima.length ? Math.max(...maxima) : null;
      return { available: true, day: new Date(dayStart + 28800000).toISOString().slice(0,10), timezone: 'Asia/Shanghai',
        chat, summary, profile, chatProviderCalls: chat.providerCalls, summaryProviderCalls: summary.providerCalls,
        profileProviderCalls: profile.providerRecords, captureProviderCalls: Number(provider.capture_provider_calls || 0),
        requests: Number(request.requests || 0), providerCalls: Number(request.provider_calls || 0),
        failedRequests: Number(request.failed_requests || 0), runningRequests: Number(request.running_requests || 0),
        providerRecords: Number(provider.provider_records || 0), providerErrors: Number(provider.provider_errors || 0),
        ...usageTotals(provider), weightedCacheHitRatio: cacheRatio(provider),
        averageCacheHitRatio: provider.average_cache_hit_ratio == null ? null : Number(provider.average_cache_hit_ratio),
        averageRequestBytes: provider.average_request_bytes == null ? null : Math.round(Number(provider.average_request_bytes)),
        maxRequestBytes: provider.max_request_bytes == null ? null : Math.round(Number(provider.max_request_bytes)),
        averageProviderMs: provider.average_duration_ms == null ? null : Number(provider.average_duration_ms),
        currencyCost: null, costStatus: 'provider_pricing_not_configured' };
    },
  };
}

function sumRows(rows, keys) {
  return Object.fromEntries(keys.map(key => [key, rows.reduce((total, row) => total + Number(row[key] || 0), 0)]));
}
function usageTotals(row) {
  const known = key => row[key] == null ? null : Number(row[key]);
  return { promptTokens: known('prompt_tokens'), completionTokens: known('completion_tokens'), totalTokens: known('total_tokens'),
    cachedTokens: known('cached_tokens'), uncachedPromptTokens: known('uncached_prompt_tokens'), reasoningTokens: known('reasoning_tokens'),
    cacheMeasuredPromptTokens: known('cache_prompt_tokens'), reportedCalls: Number(row.reported_calls || 0),
    unreportedCalls: Number(row.unreported_calls || 0), derivedTotalCalls: Number(row.derived_total_calls || 0) };
}
function cacheRatio(row) {
  return Number(row.cache_prompt_tokens) > 0 ? Number((Number(row.cache_hit_tokens) / Number(row.cache_prompt_tokens)).toFixed(4)) : null;
}
function metricsData(request, provider) {
  return { requests: Number(request.requests || 0), providerCalls: Number(request.provider_calls || 0),
    failedRequests: Number(request.failed_requests || 0), runningRequests: Number(request.running_requests || 0),
    providerRecords: Number(provider.provider_records || 0), providerErrors: Number(provider.provider_errors || 0),
    ...usageTotals(provider), weightedCacheHitRatio: cacheRatio(provider),
    averageRequestBytes: provider.average_request_bytes == null ? null : Math.round(Number(provider.average_request_bytes)),
    maxRequestBytes: provider.max_request_bytes == null ? null : Math.round(Number(provider.max_request_bytes)),
    averageProviderMs: provider.average_duration_ms == null ? null : Number(provider.average_duration_ms) };
}

function safeParse(text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch (_) { return text; }
}

// 2026-11-17：导出 payload 压缩器，供回归用例断言截断摘要里仍带上下文规模统计。
module.exports = { createCallLogStore, capPayload };
