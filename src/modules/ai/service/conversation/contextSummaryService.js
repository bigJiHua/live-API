const crypto = require('crypto');
const { AiError } = require('../core/errors');
const { createEgressPolicy } = require('../core/egressPolicy');
const { buildDigestPrompt, extractDigest, sanitizeTurnDigest } = require('./contextDigest');
const { createRequestGuard } = require('../core/requestGuard');
const { resolveProviderCapabilities, effectiveThinking } = require('../core/providerCapabilities');
const { requestBodyStats } = require('../core/requestBodyStats');
const { auditProviderUsage: providerUsage } = require('../core/providerUsage');
const { prepareChatRequest } = require('../core/providerRequestBody');

const SUMMARY_TIMEOUT_MS = 20000;
const QUEUE_TTL_MS = 5 * 60000;
const COOLDOWN_MS = 60000;
const MAX_PENDING = 64;
const MAX_OWNER_PENDING = 8;
const MAX_REMEMBERED = 512;
// 2026-11-19：摘要 lane 的 requestId 会落 ai_request_run.id 与 ai_call_log.request_id，
// 两列均为 CHAR(36)。此常量即该列宽契约，改动 requestId 构造前必须先看它。
const SUMMARY_REQUEST_ID_MAX = 36;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const missingDigestSql = alias => `(JSON_EXTRACT(${alias}.meta,'$.turnDigest') IS NULL OR JSON_TYPE(JSON_EXTRACT(${alias}.meta,'$.turnDigest'))='NULL' OR JSON_UNQUOTE(JSON_EXTRACT(${alias}.meta,'$.turnDigest'))='')`;
// 2026-11-19：origin 的候选顺序是唯一事实来源，SQL 与 JS 必须一致。
// 任何一侧增删候选，都要同步另一侧，否则 sources() 的校验与 writeDigest 的
// 写入条件会基于不同来源判定，出现「校验通过但写不进去」或反之的漂移。
// origin 的候选顺序是唯一事实来源：一份键路径定义同时生成 SQL 与 JS 两侧，
// 任何增删候选都自动同步，杜绝 sources() 校验与 writeDigest 写入条件判定漂移。
const ORIGIN_META_KEYS = [['requestId'], ['turnId'], ['business', 'request', 'requestId'], ['failure', 'requestId']];
// NULLIF(...,'') 让 SQL 与 JS 的 origin() 一样跳过空串（COALESCE 只跳过 NULL）。
const originSql = alias => `COALESCE(${ORIGIN_META_KEYS.map(keys => {
  const path = '$.' + keys.join('.');
  return `NULLIF(JSON_UNQUOTE(JSON_EXTRACT(${alias}.meta,'${path}')),'')`;
}).join(',')})`;
function object(value) {
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch (_) { return {}; } }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}
const origin = meta => {
  for (const keys of ORIGIN_META_KEYS) {
    const value = keys.reduce((node, key) => (node == null ? node : node[key]), meta);
    if (value !== null && value !== undefined && value !== '') return String(value);
  }
  return null;
};
const summaryError = code => new AiError('后台摘要已停止，不影响本轮答复', 409, code);
function normalizeTarget(target) {
  if (!target || typeof target !== 'object' || Array.isArray(target)) return null;
  // Explicit whitelist: never copy caller-provided text/config/secrets into the queue.
  const assistantMessageId = String(target.assistantMessageId ?? '');
  const sourceUserMessageId = String(target.sourceUserMessageId ?? '');
  const originRequestId = target.originRequestId || target.originAssistantRequestId;
  const sourceOriginRequestId = target.originUserRequestId || originRequestId;
  if (!/^[1-9][0-9]{0,19}$/.test(assistantMessageId) || !/^[1-9][0-9]{0,19}$/.test(sourceUserMessageId)
    || assistantMessageId === sourceUserMessageId || !ID.test(originRequestId || '') || !ID.test(sourceOriginRequestId || '')) return null;
  return { assistantMessageId, sourceUserMessageId, originRequestId, sourceOriginRequestId };
}
function taskRequestId(userId, conversationId, target) {
  // Connection changes or a new trigger must never authorize another paid call
  // for the same stored turn. ai_request_run retains permanent replay tombstones.
  //
  // 2026-11-19：输出长度必须落在 ai_request_run.id / ai_call_log.request_id 的
  // CHAR(36) 列宽内——真库 sql_mode 含 STRICT_ALL_TABLES，超长会在建闸落库
  // 阶段直接 ER_DATA_TOO_LONG，摘要 lane 静默失效且不留审计痕迹。
  // 哈希输入不变（重放墓碑语义不变），仅缩短输出长度：224 bit → 112 bit，
  // 仍远超同一用户/会话/轮次的唯一性需求。改长度前先看 SUMMARY_REQUEST_ID_MAX。
  return 'summary-' + crypto.createHash('sha256').update(JSON.stringify([
    userId, conversationId, String(target.assistantMessageId), String(target.sourceUserMessageId),
    target.originRequestId, target.sourceOriginRequestId || target.originRequestId])).digest('hex').slice(0, 28);
}
function runtimeFingerprint(runtime) {
  const config = runtime?.config || {};
  return crypto.createHash('sha256').update(JSON.stringify([
    runtime?.connectionId || null, config.baseUrl, config.model, config.apiKey])).digest('hex');
}
function createContextSummaryService({ executor, getRuntime, provider, grants, callLog, now = Date.now } = {}) {
  if (!executor?.execute || typeof getRuntime !== 'function' || typeof provider !== 'function'
    || typeof grants?.requireCoverage !== 'function') throw new TypeError('Summary service requires executor/runtime/provider/grants');
  const stamp = () => new Date(now()).getTime();
  const pending = [], remembered = new Map(), owners = new Map(), idleWaiters = [];
  let running = false, closed = false, capturing = 0, activeController = null;
  // Use the real guard, sharing the SQL daily reservation with chat even when
  // a runtime fixture does not expose its guard. No separate quota cache.
  const fallbackGuard = createRequestGuard({ executor, clock: stamp, queueWaitMs: 0 });
  const record = entry => { try { callLog?.record(entry); } catch (_) { /* Audit is not a retry trigger. */ } };
  const settleIdle = () => {
    if (!running && !pending.length && !capturing) while (idleWaiters.length) idleWaiters.shift()();
  };
  function trimRemembered() {
    for (const [key, entry] of remembered) if (!entry.pending && entry.until <= stamp()) remembered.delete(key);
    if (remembered.size > MAX_REMEMBERED) for (const [key, entry] of remembered) {
      if (!entry.pending) remembered.delete(key);
      if (remembered.size <= MAX_REMEMBERED) break;
    }
  }
  function release(task) {
    const count = (owners.get(task.userId) || 1) - 1;
    if (count) owners.set(task.userId, count); else owners.delete(task.userId);
    remembered.set(task.requestId, { pending: false, until: stamp() + COOLDOWN_MS });
    trimRemembered();
  }
  async function checkedRuntime(task) {
    if (closed || task.signal?.aborted || stamp() >= task.expiresAt || task.deadlineAt && stamp() >= task.deadlineAt) throw summaryError('AI_SUMMARY_CANCELLED');
    const runtime = await getRuntime(task.userId);
    await runtime?.assertGenerationAllowed?.();
    const config = runtime?.config;
    if (closed || task.signal?.aborted) throw summaryError('AI_SUMMARY_CANCELLED');
    if (!config || config.contextSummaryModelEnabled !== true || config.mode !== 'deepseek'
      || config.dataSource !== 'user-readonly' || runtime.businessPolicy?.enabled === false
      || !config.apiKey || !config.model || !config.baseUrl) throw summaryError('AI_SUMMARY_DISABLED');
    if (task.fingerprint && task.fingerprint !== runtimeFingerprint(runtime)) throw summaryError('AI_CONNECTION_EXPIRED');
    return runtime;
  }
  async function sources(task, queryExecutor = executor, lock = false) {
    const [rows] = await queryExecutor.execute(`SELECT m.id,m.user_id,m.conversation_id,m.role,m.content,m.meta,m.draft_id
      FROM ai_message m JOIN ai_conversation c ON c.id=m.conversation_id AND c.user_id=m.user_id
      WHERE c.id=? AND c.user_id=? AND m.user_id=? AND m.id IN (?,?)${lock ? ' FOR UPDATE' : ''}`,
    [task.conversationId, task.userId, task.userId, task.assistantMessageId, task.sourceUserMessageId]);
    const assistant = rows.find(row => String(row.id) === task.assistantMessageId && row.role === 'assistant');
    const user = rows.find(row => String(row.id) === task.sourceUserMessageId && row.role === 'user');
    if (rows.length !== 2 || !assistant || !user || rows.some(row => row.user_id !== task.userId || row.conversation_id !== task.conversationId))
      throw summaryError('AI_SUMMARY_SOURCE_MISSING');
    const assistantMeta = object(assistant.meta), userMeta = object(user.meta);
    if (origin(assistantMeta) !== task.originRequestId || origin(userMeta) !== task.sourceOriginRequestId
      || assistantMeta.sourceUserMessageId != null && String(assistantMeta.sourceUserMessageId) !== task.sourceUserMessageId
      || assistantMeta.standalone === true || assistantMeta.turnDigest != null && assistantMeta.turnDigest !== '')
      throw summaryError('AI_SUMMARY_SOURCE_CHANGED');
    if (typeof user.content !== 'string' || typeof assistant.content !== 'string') throw summaryError('AI_SUMMARY_SOURCE_MISSING');
    return { assistant, user, assistantMeta };
  }
  async function authorize(task, runtime, source, queryExecutor, lock = false) {
    const domains = [...new Set((Array.isArray(source.assistantMeta.business?.datasets)
      ? source.assistantMeta.business.datasets : []).map(item => item?.domain).filter(value => typeof value === 'string'))];
    const mode = source.assistantMeta.business?.mode || source.assistantMeta.mode;
    // Legacy financial turns used domain grants; open chat/analysis/operate
    // stored their session mode. Recheck the original disclosure authority.
    if (!mode && !domains.includes('finance')) domains.push('finance');
    if (domains.some(domain => !runtime.businessPolicy?.domains?.includes(domain))) throw summaryError('AI_SCOPE_DENIED');
    await grants.requireCoverage(task.userId, domains, new URL(runtime.config.baseUrl).host, {
      ...(mode ? { conversationId: task.conversationId, access: 'read' } : {}),
      ...(queryExecutor ? { executor: queryExecutor, lock } : {}) });
    await checkedRuntime(task);
  }
  async function writeDigest(task, digest, budget) {
    if (typeof executor.getConnection !== 'function') throw summaryError('AI_TRANSACTION_REQUIRED');
    const conn = await executor.getConnection();
    try {
      await conn.beginTransaction();
      budget.check();
      let runtime = await checkedRuntime(task);
      // Grant -> conversation/message locks, matching revoke/delete ordering.
      const source = await sources(task);
      await authorize(task, runtime, source, conn, true);
      await sources(task, conn, true);
      runtime = await checkedRuntime(task);
      budget.check();
      // 2026-11-19：digest 必须是 JSON 字符串，故此处**不能**用 CAST(? AS JSON)。
      // 真库实测：CAST(? AS JSON) 对纯文本摘要直接抛 ER_INVALID_JSON_TEXT_IN_PARAM，
      // 且会把 "123" 存成 INTEGER、"{\"a\":1}" 存成 OBJECT —— 读回后不再是字符串，
      // sanitizeTurnDigest 会把它整条丢弃。直传字符串参数由 MySQL 隐式存为 JSON STRING，
      // 5 种样本（中文散文/纯数字/JSON对象串/JSON数组串/布尔串）实测均为 STRING。
      // conversations.js 的 contextSummaryCoverage 用 CAST(? AS JSON) 是因为它存的是
      // 真正的 JSON 对象，两者语义不同，不可强行统一。
      const [result] = await conn.execute(`UPDATE ai_message a
        JOIN ai_conversation c ON c.id=a.conversation_id AND c.user_id=a.user_id
        JOIN ai_message u ON u.id=? AND u.user_id=a.user_id AND u.conversation_id=a.conversation_id AND u.role='user'
        SET a.meta=JSON_SET(COALESCE(a.meta,JSON_OBJECT()),'$.turnDigest',?)
        WHERE a.id=? AND a.user_id=? AND a.conversation_id=? AND c.user_id=? AND a.role='assistant'
          AND ${missingDigestSql('a')} AND ${originSql('a')}=? AND ${originSql('u')}=?`,
      [task.sourceUserMessageId, digest, task.assistantMessageId, task.userId, task.conversationId,
        task.userId, task.originRequestId, task.sourceOriginRequestId]);
      budget.check();
      await checkedRuntime(task);
      if (result.affectedRows !== 1) throw summaryError('AI_SUMMARY_SOURCE_CHANGED');
      await conn.commit();
      return { written: true };
    } catch (error) { await conn.rollback().catch(() => {}); throw error; }
    finally { conn.release(); }
  }
  async function execute(task, controller) {
    let runtime = await checkedRuntime(task);
    let source = await sources(task);
    await authorize(task, runtime, source);
    runtime = await checkedRuntime(task);
    const guard = runtime.requestGuard || fallbackGuard;
    return guard.run(task.userId, { requestId: task.requestId, lane: 'v3-summary',
      input: { conversationId: task.conversationId, assistantMessageId: task.assistantMessageId,
        sourceUserMessageId: task.sourceUserMessageId, originRequestId: task.originRequestId,
        sourceOriginRequestId: task.sourceOriginRequestId }, maxProviderCalls: 1, maxToolCalls: 0,
      dailyProviderLimit: runtime.config.dailyProviderLimit ?? 100,
      timeoutMs: SUMMARY_TIMEOUT_MS, signal: controller.signal }, async budget => {
      // Admission may wait behind chat. Never reuse enqueue/pre-admission prose,
      // credentials, authorization or configuration after the wait.
      runtime = await checkedRuntime(task);
      source = await sources(task);
      await authorize(task, runtime, source);
      budget.check();
      const egress = createEgressPolicy({ userId: task.userId,
        knownIds: [task.conversationId, task.assistantMessageId, task.sourceUserMessageId,
          task.originRequestId, task.sourceOriginRequestId], extraSecrets: [runtime.config.apiKey] });
      const scrub = value => egress.scrub(value);
      const messages = [{ role: 'user', content: buildDigestPrompt(source.user.content, source.assistant.content, scrub) }];
      const config = { ...runtime.config, thinking: false, providerTimeoutMs: SUMMARY_TIMEOUT_MS };
      const thinkingEnabled = effectiveThinking(resolveProviderCapabilities(config), false);
      const control = { maxTokens: 200, timeoutMs: SUMMARY_TIMEOUT_MS, toolChoice: 'none', json: false };
      const prepared = prepareChatRequest(config, messages, [], control, true);
      let protocol = { version: 1, context: requestBodyStats(prepared.body) }, usage = null;
      const started = stamp();
      let raw, providerLogged = false;
      const logProvider = (status, error) => {
        if (providerLogged) return;
        providerLogged = true;
        record({ userId: task.userId, requestId: task.requestId, conversationId: task.conversationId,
          lane: 'v3-summary', phase: 'provider', providerHost: new URL(config.baseUrl).host, model: config.model,
          thinkingEnabled, durationMs: Math.max(0, stamp() - started), status,
          errorCode: error?.code || null, httpStatus: error?.providerStatus || error?.status || null,
          request: { transport: 'stream', maxTokens: 200, json: false, thinkingEnabled, protocol, messages, tools: [] },
          response: status === 'error' ? { code: error?.code || 'AI_SUMMARY_FAILED' }
            : { content: sanitizeTurnDigest(extractDigest(raw?.message?.content ?? raw?.content), scrub) },
          usage: providerUsage(usage || error?.usage || error?.diagnostics?.usage || raw?.usage) });
      };
      raw = await budget.invoke(async signal => {
        // This callback runs after the atomic quota reservation. Check again
        // immediately before egress; changed settings never silently reroute.
        await checkedRuntime(task);
        const currentSource = await sources(task);
        if (currentSource.user.content !== source.user.content || currentSource.assistant.content !== source.assistant.content)
          throw summaryError('AI_SUMMARY_SOURCE_CHANGED');
        await authorize(task, runtime, currentSource);
        budget.check();
        const onAbort = () => logProvider('error', signal.reason?.code ? signal.reason : summaryError('AI_SUMMARY_TIMEOUT'));
        signal.addEventListener('abort', onAbort, { once: true });
        try {
          raw = await provider(config, messages, [], { ...control, signal,
            onRequestProtocol: value => { protocol = value; },
            onUsage: value => { usage = value; } });
          usage = raw?.usage || usage;
          budget.check();
          logProvider('ok');
          return raw;
        } catch (error) { logProvider('error', error); throw error; }
        finally { signal.removeEventListener('abort', onAbort); }
      });
      budget.check();
      const message = raw?.message ?? raw;
      if (message?.tool_calls?.length || message?.function_call) throw summaryError('AI_SUMMARY_TOOLS_FORBIDDEN');
      const digest = sanitizeTurnDigest(extractDigest(message?.content), scrub);
      if (!digest) throw summaryError('AI_SUMMARY_INVALID_RESULT');
      const result = await writeDigest(task, digest, budget);
      record({ userId: task.userId, requestId: task.requestId, conversationId: task.conversationId,
        lane: 'v3-summary', phase: 'meta', status: 'ok', response: { written: true } });
      return result;
    });
  }
  async function pump() {
    if (running) return;
    running = true;
    try {
      while (pending.length && !closed) {
        const task = pending.shift();
        const controller = new AbortController(); activeController = controller;
        task.signal = controller.signal; task.deadlineAt = stamp() + SUMMARY_TIMEOUT_MS;
        let timer, execution;
        try {
          if (stamp() >= task.expiresAt) throw summaryError('AI_SUMMARY_EXPIRED');
          const timeout = new Promise((_, reject) => { timer = setTimeout(() => {
            const error = summaryError('AI_SUMMARY_TIMEOUT'); controller.abort(error); reject(error);
          }, SUMMARY_TIMEOUT_MS); });
          const cancellation = new Promise((_, reject) => controller.signal.addEventListener('abort',
            () => reject(controller.signal.reason || summaryError('AI_SUMMARY_CANCELLED')), { once: true }));
          execution = execute(task, controller);
          await Promise.race([execution, timeout, cancellation]);
        } catch (error) {
          controller.abort(error);
          record({ userId: task.userId, requestId: task.requestId, conversationId: task.conversationId,
            lane: 'v3-summary', phase: 'meta', status: 'error', errorCode: error?.code || 'AI_SUMMARY_FAILED',
            response: { written: false } });
        } finally {
          clearTimeout(timer);
          // Give the real guard its bounded failed-receipt/lease cleanup window.
          // Hung auxiliary SQL/provider promises cannot hold idle/close forever.
          if (controller.signal.aborted && execution) await new Promise(resolve => {
            const finish = () => { clearTimeout(wait); resolve(); };
            const wait = setTimeout(finish, 1100);
            execution.catch(() => {}).then(finish);
          });
          release(task); activeController = null;
        }
      }
    } finally { running = false; settleIdle(); }
  }
  return {
    async enqueue(userId, conversationId, targets) {
      const result = { queued: 0, skipped: 0 };
      if (closed || typeof userId !== 'string' || !ID.test(userId) || typeof conversationId !== 'string'
        || !ID.test(conversationId) || !Array.isArray(targets)) return result;
      trimRemembered();
      const reserved = [];
      for (const value of targets) {
        const target = normalizeTarget(value);
        if (!target) { result.skipped++; continue; }
        const requestId = taskRequestId(userId, conversationId, target);
        // 长度契约自检：requestId 要落 ai_request_run.id / ai_call_log.request_id（均 CHAR(36)）。
        // 超长会在真库建闸落库阶段才炸（严格模式 ER_DATA_TOO_LONG），此处提前拒绝，
        // 让契约破坏变成可归因的应用层错误而不是无声的摘要失效。
        if (requestId.length > SUMMARY_REQUEST_ID_MAX) { result.skipped++; continue; }
        if (remembered.has(requestId) || [...owners.values()].reduce((sum, count) => sum + count, 0) >= MAX_PENDING
          || (owners.get(userId) || 0) >= MAX_OWNER_PENDING) { result.skipped++; continue; }
        remembered.set(requestId, { pending: true });
        owners.set(userId, (owners.get(userId) || 0) + 1);
        reserved.push({ userId, conversationId, ...target, requestId, expiresAt: stamp() + QUEUE_TTL_MS });
      }
      if (!reserved.length) return result;
      capturing++;
      try {
        const runtime = await getRuntime(userId);
        await runtime?.assertGenerationAllowed?.();
        if (closed || runtime?.config?.contextSummaryModelEnabled !== true) throw summaryError('AI_SUMMARY_DISABLED');
        const fingerprint = runtimeFingerprint(runtime);
        for (const task of reserved) { pending.push({ ...task, fingerprint }); result.queued++; }
      } catch (_) { for (const task of reserved) release(task); result.skipped += reserved.length; }
      finally { capturing--; }
      if (pending.length && !closed) void pump();
      settleIdle();
      return result;
    },
    close() {
      closed = true;
      activeController?.abort(summaryError('AI_SUMMARY_CANCELLED'));
      while (pending.length) release(pending.shift());
      settleIdle();
      return this.idle();
    },
    idle() { return !running && !pending.length && !capturing ? Promise.resolve()
      : new Promise(resolve => idleWaiters.push(resolve)); },
    size: () => pending.length,
  };
}
module.exports = { createContextSummaryService, taskRequestId, SUMMARY_TIMEOUT_MS, QUEUE_TTL_MS,
  COOLDOWN_MS, MAX_PENDING, MAX_OWNER_PENDING, SUMMARY_REQUEST_ID_MAX };
