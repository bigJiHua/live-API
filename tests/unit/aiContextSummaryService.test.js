jest.mock('../../src/common/config/db', () => ({ execute: jest.fn(() => { throw new Error('Public DB forbidden'); }), getConnection: jest.fn() }));
const { createContextSummaryService, taskRequestId, SUMMARY_TIMEOUT_MS, QUEUE_TTL_MS, MAX_OWNER_PENDING, MAX_PENDING, SUMMARY_REQUEST_ID_MAX } = require('../../src/modules/ai/service/conversation/contextSummaryService');
const { createMemoryRequestGuard } = require('../helpers/aiRequestFixture');
const { createDigestQueue } = require('../../src/modules/ai/service/conversation/contextDigest');
const { adaptChatRequest } = require('../../src/modules/ai/service/core/providerCapabilities');
const START = Date.parse('2026-11-19T04:00:00Z');
const flush = async () => { for (let n = 0; n < 70; n++) await Promise.resolve(); };
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { resolve, promise }; }
function fixture(options = {}) {
  let clock = START, next = 1, revoked = false, deleted = false, allowed = true;
  const rows = new Map(), runtimes = new Map(), writes = [], transactions = [];
  const guard = createMemoryRequestGuard({ clock: () => clock });
  const getRuntime = jest.fn(user => {
    if (!allowed) throw Object.assign(new Error('authorization disabled'), { code: 'AI_ROLLOUT_DENIED' });
    return runtimes.get(user);
  });
  const grants = { requireCoverage: jest.fn(async () => {
    if (revoked) throw Object.assign(new Error('revoked'), { code: 'AI_GRANT_REQUIRED' });
  }) };
  const execute = jest.fn(async (sql, params) => {
    if (sql.startsWith('SELECT m.id')) {
      const [conversationId, userId, owner, assistantId, userMessageId] = params;
      if (deleted || userId !== owner) return [[]];
      return [[...rows.values()].filter(row => row.user_id === owner && row.conversation_id === conversationId
        && [String(assistantId), String(userMessageId)].includes(String(row.id))).map(row => structuredClone(row))];
    }
    if (sql.startsWith('UPDATE ai_message a')) {
      const [sourceId, digest, assistantId, userId, conversationId, owner, originId, userOrigin] = params;
      const assistant = rows.get(String(assistantId)), user = rows.get(String(sourceId));
      // 2026-11-19（P1-1）：回写条件按统一的 origin 语义判定（requestId → turnId →
      // business.request.requestId → failure.requestId，跳过空串），与服务端 SQL 同源。
      const resolveOrigin = meta => {
        for (const keys of [['requestId'], ['turnId'], ['business','request','requestId'], ['failure','requestId']]) {
          const value = keys.reduce((node, key) => (node == null ? node : node[key]), meta);
          if (value !== null && value !== undefined && value !== '') return String(value);
        }
        return null;
      };
      if (deleted || !assistant || !user || assistant.user_id !== userId || owner !== userId || user.user_id !== owner
        || assistant.conversation_id !== conversationId || user.conversation_id !== conversationId || assistant.role !== 'assistant'
        || user.role !== 'user' || resolveOrigin(assistant.meta) !== originId || resolveOrigin(user.meta) !== userOrigin
        || assistant.meta.turnDigest)
        return [{ affectedRows: 0 }];
      assistant.meta.turnDigest = digest; writes.push({ sql, params }); return [{ affectedRows: 1 }];
    }
    throw new Error('Unexpected summary SQL: ' + sql);
  });
  const executor = { execute, getConnection: jest.fn(async () => {
    let snapshot;
    const conn = { execute, beginTransaction: jest.fn(async () => { snapshot = structuredClone(rows); }),
      commit: jest.fn(async () => {}), rollback: jest.fn(async () => { rows.clear(); for (const [key, row] of snapshot) rows.set(key,row); }),
      release: jest.fn() };
    transactions.push(conn); return conn;
  }) };
  const callLog = { record: jest.fn() };
  const provider = options.provider || jest.fn(async () => ({ message: { role: 'assistant', content: '讨论本月的总体主题' },
    usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60, prompt_tokens_details: { cached_tokens: 30 } } }));
  const service = (options.alias ? createDigestQueue : createContextSummaryService)({ executor, getRuntime, provider, grants, callLog, now: () => clock });
  function add(userId = 'owner', conversationId = 'conversation', meta = {}) {
    if (!runtimes.has(userId)) runtimes.set(userId, { connectionId: 'connection-' + userId,
      config: { mode: 'deepseek', dataSource: 'user-readonly', contextSummaryModelEnabled: true,
        baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', apiKey: 'sk-' + 'b'.repeat(32),
        thinking: true, dailyProviderLimit: 100 }, businessPolicy: { enabled: true, domains: ['finance','budget'] }, requestGuard: guard });
    const sourceUserMessageId = next++, assistantMessageId = next++, originRequestId = 'origin-' + assistantMessageId;
    rows.set(String(sourceUserMessageId), { id: sourceUserMessageId, user_id: userId, conversation_id: conversationId, role: 'user',
      content: '问题 ' + userId + ' person@example.com 13812345678', meta: { requestId: originRequestId } });
    rows.set(String(assistantMessageId), { id: assistantMessageId, user_id: userId, conversation_id: conversationId, role: 'assistant',
      content: '答复 https://private.example/test ' + runtimes.get(userId).config.apiKey,
      meta: { requestId: originRequestId, business: { mode: 'chat', datasets: [] }, keep: 'preserved', ...meta } });
    return { assistantMessageId, sourceUserMessageId, originRequestId };
  }
  return { service, add, provider, executor, guard, callLog, grants, getRuntime, rows, runtimes, writes, transactions,
    advance: ms => { clock += ms; }, revoke: () => { revoked = true; }, delete: () => { deleted = true; }, deny: () => { allowed = false; } };
}

test('real guard summary service isolates owners, re-reads source prose, scrubs egress, and conditionally writes one meta key', async () => {
  const f = fixture({ alias: true }), a = f.add('owner-A','conv-A'), b = f.add('owner-B','conv-B');
  await Promise.all([f.service.enqueue('owner-A','conv-A',[{ ...a, user: 'attacker raw secret', answer: 'fake answer', config: { apiKey: 'fake-key' } }]),
    f.service.enqueue('owner-B','conv-B',[b])]);
  await f.service.idle();
  expect(f.provider).toHaveBeenCalledTimes(2); expect(f.writes).toHaveLength(2);
  for (const [config, messages, tools, control] of f.provider.mock.calls) {
    const text = JSON.stringify(messages);
    expect(text).not.toContain('attacker'); expect(text).not.toContain('fake answer'); expect(text).not.toContain('person@example.com');
    expect(text).not.toContain('13812345678'); expect(text).not.toContain(config.apiKey); expect(text).not.toContain('https://private.example');
    expect(tools).toEqual([]); expect(control).toMatchObject({ timeoutMs: 20000, maxTokens: 200, toolChoice: 'none', json: false });
    expect(control.signal).toBeInstanceOf(AbortSignal); expect(config.thinking).toBe(false);
  }
  for (const write of f.writes) {
    expect(write.sql).toContain('JSON_SET'); expect(write.sql).toContain("a.role='assistant'");
    expect(write.sql).toContain('a.user_id=?'); expect(write.sql).toContain('a.conversation_id=?');
    expect(write.sql).toContain("JSON_TYPE(JSON_EXTRACT(a.meta,'$.turnDigest'))='NULL'");
  }
  expect(f.rows.get(String(a.assistantMessageId)).meta.keep).toBe('preserved');
  expect(f.callLog.record.mock.calls.filter(([entry]) => entry.phase === 'provider')).toHaveLength(2);
  expect(f.callLog.record.mock.calls.map(([entry]) => entry.lane)).toEqual(['v3-summary','v3-summary','v3-summary','v3-summary']);
  const logged = f.callLog.record.mock.calls.find(([entry]) => entry.phase === 'provider')[0];
  expect(logged.usage).toMatchObject({ prompt_tokens: 50, derived: { cachedTokens: 30 } });
  expect(logged.request.protocol.context.bodyBytes).toBeGreaterThan(0);
});

test.each(['stranger','wrong-conversation','missing-source','wrong-origin','standalone','has-digest'])('%s sources never invoke provider', async kind => {
  const f = fixture(), target = f.add();
  let user = 'owner', conversation = 'conversation';
  if (kind === 'stranger') { f.add('stranger'); user = 'stranger'; }
  if (kind === 'wrong-conversation') conversation = 'other';
  if (kind === 'missing-source') target.sourceUserMessageId = 900;
  if (kind === 'wrong-origin') target.originRequestId = 'foreign-origin';
  if (kind === 'standalone') f.rows.get(String(target.assistantMessageId)).meta.standalone = true;
  if (kind === 'has-digest') f.rows.get(String(target.assistantMessageId)).meta.turnDigest = 'already';
  await f.service.enqueue(user, conversation, [target]); await f.service.idle();
  expect(f.provider).not.toHaveBeenCalled(); expect(f.writes).toHaveLength(0);
});

test.each(['switch','key','connection','model','revoke','delete','authorization'])('queued task rejects changed %s before egress', async kind => {
  const held = deferred(), started = deferred();
  const f = fixture({ provider: jest.fn(async () => { started.resolve(); return held.promise; }) });
  const first = f.add('blocker','blocker-conv'), target = f.add('owner','conversation');
  await f.service.enqueue('blocker','blocker-conv',[first]); await started.promise;
  await f.service.enqueue('owner','conversation',[target]);
  const runtime = f.runtimes.get('owner');
  if (kind === 'switch') runtime.config.contextSummaryModelEnabled = false;
  if (kind === 'key') runtime.config.apiKey = 'replacement';
  if (kind === 'connection') runtime.connectionId = 'replacement';
  if (kind === 'model') runtime.config.model = 'other-model';
  if (kind === 'revoke') f.revoke();
  if (kind === 'delete') f.rows.delete(String(target.sourceUserMessageId));
  if (kind === 'authorization') f.deny();
  held.resolve({ message: { content: '摘要' } }); await f.service.idle();
  expect(f.provider).toHaveBeenCalledTimes(1);
  expect(f.rows.get(String(target.assistantMessageId)).meta.turnDigest).toBeUndefined();
});

test.each(['switch','connection','revoke','delete','authorization','digest-race'])('%s during provider execution rejects late meta write', async kind => {
  const held = deferred(), started = deferred();
  const f = fixture({ provider: jest.fn(async () => { started.resolve(); return held.promise; }) }), target = f.add();
  await f.service.enqueue('owner','conversation',[target]); await started.promise;
  if (kind === 'switch') f.runtimes.get('owner').config.contextSummaryModelEnabled = false;
  if (kind === 'connection') f.runtimes.get('owner').connectionId = 'other';
  if (kind === 'revoke') f.revoke();
  if (kind === 'delete') f.delete();
  if (kind === 'authorization') f.deny();
  if (kind === 'digest-race') f.rows.get(String(target.assistantMessageId)).meta.turnDigest = 'winner';
  held.resolve({ message: { content: '迟到摘要' }, usage: { prompt_tokens: 11, completion_tokens: 4 } });
  await f.service.idle(); expect(f.writes).toHaveLength(0);
  expect(f.callLog.record.mock.calls.some(([entry]) => entry.phase === 'meta' && entry.status === 'error')).toBe(true);
});

test('disabled switch skips queue/provider/SQL and dedup survives concurrent enqueue and later replay', async () => {
  const f = fixture(), target = f.add(); f.runtimes.get('owner').config.contextSummaryModelEnabled = false;
  expect(await f.service.enqueue('owner','conversation',[target])).toMatchObject({ queued: 0 });
  await f.service.idle(); expect(f.executor.execute).not.toHaveBeenCalled(); expect(f.provider).not.toHaveBeenCalled();
  f.advance(60001); f.runtimes.get('owner').config.contextSummaryModelEnabled = true;
  const results = await Promise.all(Array.from({ length: 6 }, () => f.service.enqueue('owner','conversation',[target])));
  await f.service.idle(); expect(results.reduce((total, result) => total + result.queued,0)).toBe(1);
  expect(f.provider).toHaveBeenCalledTimes(1);
  f.rows.get(String(target.assistantMessageId)).meta.turnDigest = null; f.advance(60001);
  await f.service.enqueue('owner','conversation',[target]); await f.service.idle();
  expect(f.provider).toHaveBeenCalledTimes(1);
  expect(await f.guard.get('owner',taskRequestId('owner','conversation',target))).toMatchObject({ providerCalls: 1, maxProviderCalls: 1 });
});

test('queue has global and owner bounds, TTL, cooldown, and close aborts active work with no late writes', async () => {
  const started = deferred(), held = deferred(); let signal;
  const f = fixture({ provider: jest.fn(async (_config,_messages,_tools,control) => { signal = control.signal; started.resolve(); return held.promise; }) });
  const targets = Array.from({ length: 16 }, () => f.add());
  const first = await f.service.enqueue('owner','conversation',targets); expect(first.queued).toBe(MAX_OWNER_PENDING);
  await started.promise;
  let queued = first.queued;
  for (let n = 0; n < 20; n++) {
    const owner = 'other-' + n, conversation = 'conv-' + n;
    const result = await f.service.enqueue(owner,conversation,Array.from({ length: 8 }, () => f.add(owner,conversation)));
    queued += result.queued;
  }
  expect(queued).toBe(MAX_PENDING); expect(f.service.size()).toBe(MAX_PENDING - 1);
  f.advance(QUEUE_TTL_MS + 1); held.resolve({ message: { content: 'expired' } }); await f.service.idle();
  expect(f.provider).toHaveBeenCalledTimes(1); expect(f.writes).toHaveLength(0);
  const cooldown = await f.service.enqueue('owner','conversation',[targets[1]]); expect(cooldown.queued).toBe(0);
  await f.service.close(); expect(signal.aborted).toBe(true);
  expect((await f.service.enqueue('owner','conversation',[targets[8]])).queued).toBe(0);
});

test('close aborts active signal, clears queue, and rejects late success after idle', async () => {
  const started = deferred(), held = deferred(); let signal;
  const f = fixture({ provider: jest.fn(async (_c,_m,_t,control) => { signal = control.signal; started.resolve(); return held.promise; }) });
  const targets = [f.add(),f.add()]; await f.service.enqueue('owner','conversation',targets); await started.promise;
  await f.service.close(); expect(signal.aborted).toBe(true); expect(f.service.size()).toBe(0);
  held.resolve({ message: { content: 'late' } }); await flush();
  expect(f.writes).toHaveLength(0); expect(f.provider).toHaveBeenCalledTimes(1);
});

test('real 20 second abort deadline rejects a hanging provider and logs observed failure usage once', async () => {
  jest.useFakeTimers();
  try {
    const held = deferred(); let signal;
    const f = fixture({ provider: jest.fn(async (_c,_m,_t,control) => {
      signal = control.signal; control.onUsage({ prompt_tokens: 21, completion_tokens: 7, total_tokens: 28 }); return held.promise;
    }) }), target = f.add();
    await f.service.enqueue('owner','conversation',[target]); await flush(); expect(signal.aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(SUMMARY_TIMEOUT_MS + 1100); await f.service.idle();
    expect(signal.aborted).toBe(true); expect(f.writes).toHaveLength(0);
    expect(await f.guard.get('owner', taskRequestId('owner','conversation',target))).toMatchObject({ status: 'failed', providerCalls: 1 });
    const logs = f.callLog.record.mock.calls.filter(([entry]) => entry.phase === 'provider');
    expect(logs).toHaveLength(1); expect(logs[0][0]).toMatchObject({ status: 'error', usage: { prompt_tokens: 21, completion_tokens: 7 } });
    held.resolve({ message: { content: 'late' }, usage: { prompt_tokens: 21 } });
    await jest.advanceTimersByTimeAsync(1001); await flush(); expect(f.writes).toHaveLength(0);
    expect(f.callLog.record.mock.calls.filter(([entry]) => entry.phase === 'provider')).toHaveLength(1);
  } finally { jest.useRealTimers(); }
});

test('no tools survive request or response and required-thinking provider capability is respected', async () => {
  const f = fixture(), target = f.add();
  f.runtimes.get('owner').config.baseUrl = 'https://open.bigmodel.cn/api/paas/v4';
  f.runtimes.get('owner').config.model = 'glm-5.3';
  f.provider.mockImplementation(async (config,messages,tools,control) => {
    const body = adaptChatRequest(config,messages,tools,control,true);
    expect(body.thinking).toEqual({ type: 'enabled' }); expect(body.tools).toBeUndefined();
    return { message: { content: '摘要', tool_calls: [{ function: { name: 'query_data' } }] } };
  });
  await f.service.enqueue('owner','conversation',[target]); await f.service.idle();
  expect(f.writes).toHaveLength(0);
  expect(f.callLog.record.mock.calls.find(([entry]) => entry.phase === 'provider')[0].thinkingEnabled).toBe(true);
});

test('legacy domain and open-session grants are rechecked using only owner stored source domains', async () => {
  const f = fixture(), legacy = f.add('legacy','legacy-conv', { business: { datasets: [{ domain: 'budget' }] } }),
    open = f.add('open','open-conv', { business: { mode: 'chat', datasets: [{ domain: 'budget' }] } });
  await f.service.enqueue('legacy','legacy-conv',[legacy]); await f.service.enqueue('open','open-conv',[open]);
  await f.service.idle();
  expect(f.grants.requireCoverage).toHaveBeenCalledWith('legacy', ['budget','finance'], 'api.deepseek.com', {});
  expect(f.grants.requireCoverage).toHaveBeenCalledWith('open', ['budget'], 'api.deepseek.com', { conversationId: 'open-conv', access: 'read' });
  expect(f.grants.requireCoverage.mock.calls.some(call => call[3]?.lock === true)).toBe(true);
  expect(f.provider).toHaveBeenCalledTimes(2);
});

test('closed source domain and explicit foreign source binding stop without paid calls', async () => {
  const f = fixture(), domain = f.add('domain','domain-conv',{ business: { mode: 'chat', datasets: [{ domain: 'unopened' }] } }),
    source = f.add('source','source-conv', { sourceUserMessageId: 999 });
  await f.service.enqueue('domain','domain-conv',[domain]); await f.service.enqueue('source','source-conv',[source]);
  await f.service.idle(); expect(f.provider).not.toHaveBeenCalled(); expect(f.writes).toHaveLength(0);
});

test('source is re-read after guard admission and before actual provider invocation', async () => {
  const f = fixture(), target = f.add(), admitted = deferred(), proceed = deferred();
  const real = f.guard.run.bind(f.guard);
  f.runtimes.get('owner').requestGuard = { run: async (...args) => {
    admitted.resolve(); await proceed.promise; return real(...args);
  } };
  await f.service.enqueue('owner','conversation',[target]); await admitted.promise;
  f.rows.get(String(target.sourceUserMessageId)).content = '最新原话 不要旧内容';
  proceed.resolve(); await f.service.idle();
  expect(f.provider.mock.calls[0][1][0].content).toContain('最新原话');
});

// 2026-11-19（审计 P0 回归防护）：摘要 requestId 会落 ai_request_run.id 与
// ai_call_log.request_id，两列均为 CHAR(36)，真库严格模式下超长直接 ER_DATA_TOO_LONG，
// 摘要 lane 静默失效且不留审计痕迹。本用例把「长度 ≤ 列宽」固化为契约。
test('the summary request id fits the database column width and stays a stable tombstone key', () => {
  const target = { assistantMessageId: '11', sourceUserMessageId: '22',
    originRequestId: 'origin-1', sourceOriginRequestId: 'origin-1' };
  const id = taskRequestId('owner', 'conversation', target);
  expect(id.length).toBeLessThanOrEqual(SUMMARY_REQUEST_ID_MAX);
  expect(SUMMARY_REQUEST_ID_MAX).toBe(36);
  expect(id).toMatch(/^[A-Za-z0-9_-]+$/);
  // 同一轮次必须始终映射到同一 ID（重放墓碑语义），不同轮次必须不同。
  expect(taskRequestId('owner', 'conversation', target)).toBe(id);
  expect(taskRequestId('owner', 'conversation', { ...target, assistantMessageId: '12' })).not.toBe(id);
  expect(taskRequestId('other', 'conversation', target)).not.toBe(id);
});

// 2026-11-19（审计 P1-1 回归防护）：SQL 与 JS 的 origin 取值来源必须一致。
// 历史上 JS 用 || 短路、SQL 用 COALESCE，空串场景下两侧会取到不同字段，
// 导致 sources() 的校验与 writeDigest 的写入条件判定漂移。
test('origin resolution skips empty candidates identically in the store and the write condition', async () => {
  const f = fixture(), target = f.add();
  // 真实形态：requestId 为空串时，两侧都必须回落到 turnId，而不是一边取空串一边取 turnId。
  const userRow = f.rows.get(String(target.sourceUserMessageId));
  const assistantRow = f.rows.get(String(target.assistantMessageId));
  userRow.meta = { requestId: '', turnId: target.originRequestId };
  assistantRow.meta = { requestId: '', turnId: target.originRequestId, business: { mode: 'chat', datasets: [] } };
  await f.service.enqueue('owner','conversation',[target]); await f.service.idle();
  expect(f.provider).toHaveBeenCalledTimes(1);
  expect(f.writes).toHaveLength(1);
  // 回写 SQL 的 origin 条件必须绑定同一来源字段（turnId），否则写不进去。
  const { sql, params } = f.writes[0];
  expect(sql).toContain("JSON_EXTRACT(a.meta,'$.turnId')");
  expect(sql).toContain("JSON_EXTRACT(u.meta,'$.turnId')");
  expect(params[params.length - 2]).toBe(target.originRequestId);
  expect(params[params.length - 1]).toBe(target.originRequestId);
});
