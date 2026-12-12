const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const RUNTIME = path.resolve(__dirname, '../../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/runtime');
if (process.platform === 'win32' && !/^d:/i.test(RUNTIME)) throw new Error('Projection tests must use D drive');
fs.mkdirSync(RUNTIME, { recursive: true });
for (const name of ['TEMP', 'TMP', 'TMPDIR']) process.env[name] = RUNTIME;
process.env.NODE_ENV = 'test';

jest.mock('../../src/common/config/db', () => ({ execute: jest.fn(() => { throw new Error('Live database forbidden'); }) }));
jest.mock('mysql2/promise', () => ({ createPool: jest.fn(() => { throw new Error('Live database forbidden'); }) }));
jest.mock('../../src/modules/ai/service/core/deepseek', () => ({ deepseekChat: jest.fn(() => { throw new Error('Provider forbidden'); }) }));

const { readSemanticTasks, digestSemanticFields } = require('../../src/modules/ai/service/business/semanticTaskPolicy');
const { projectSemanticArtifacts, summarizeProjectedSemanticTasks, bindConversationArtifactReferences,
  semanticArtifactTaskKey, MAX_SEMANTIC_TASKS, MAX_ARTIFACT_REFERENCES } = require('../../src/modules/ai/service/orchestration/artifactProjection');
const NOW = Date.parse('2026-11-15T04:00:00Z');
const USER = 'artifact-projection-owner';
const CONVERSATION = randomUUID();
const clone = value => JSON.parse(JSON.stringify(value));
const options = state => ({ state, userId: USER, conversationId: CONVERSATION, now: NOW });
function task(overrides = {}) {
  const text = '请生成购物预算1500元人民币，2026-11-20开始。';
  const fields = { title: '购物预算', budgetType: '买', budgetAmount: '1500', cycle: '月', planDate: '2026-11-20' };
  const source = { turnId: randomUUID(), sourceDate: '2026-11-15', text, quote: text };
  return { taskId: randomUUID(), itemId: randomUUID(), revision: 2, kind: 'budget.create', status: 'pending',
    createdAt: NOW - 60000, expiresAt: NOW + 600000, fields, fieldsDigest: digestSemanticFields(fields),
    fieldSources: { budgetAmount: { ...source, quote: '1500元人民币' } }, requestSource: source,
    policySources: [], proposalId: randomUUID(), proposalVersion: 1, ...overrides };
}
function state(tasks = [task()]) { return { version: 1, userId: USER, conversationId: CONVERSATION, revision: 5, tasks }; }
function proposalRow(task, overrides = {}) {
  return { id: task.proposalId, user_id: USER, conversation_id: CONVERSATION, kind: task.kind,
    status: 'pending', version: 1, expires_at: NOW + 500000, missing_fields: [], action_unavailable: false,
    receipt: null, ...overrides };
}
function draftRow(id, overrides = {}) {
  return { id, user_id: USER, conversation_id: CONVERSATION, status: 'pending', version: 1,
    expires_at: NOW + 500000, missing_fields: [], committed_record_id: null, committed_at_ms: null, ...overrides };
}
// Explicit owner+conversation filters are asserted before rows are supplied.
// No fixtures/providers/DB pool or alternate service ever run during these tests.
function executor({ drafts = [], proposals = [], jobs = [], failure } = {}) {
  return { execute: jest.fn(async (sql, params) => {
    expect(sql).toMatch(/^SELECT /);
    expect(sql).not.toMatch(/\b(?:UPDATE|INSERT|DELETE|FOR UPDATE)\b/);
    expect(sql).toContain('LIMIT 24');
    if (sql.includes('FROM ai_background_job j')) {
      expect(sql).toContain('JOIN ai_business_proposal p ON p.id = j.proposal_id');
      expect(sql).toContain('j.user_id = ? AND p.user_id = ? AND p.conversation_id = ?');
      expect(params.slice(0, 3)).toEqual([USER, USER, CONVERSATION]);
      expect(sql).toMatch(/p\.id IN \([?,]+\) AND j\.id IN \([?,]+\)/);
      if (failure === 'jobs') throw new Error('job read unavailable');
      return [jobs];
    }
    expect(sql).toContain('WHERE user_id = ? AND conversation_id = ? AND id IN (');
    expect(params.slice(0, 2)).toEqual([USER, CONVERSATION]);
    expect(params.length - 2).toBeLessThanOrEqual(MAX_ARTIFACT_REFERENCES);
    const table = sql.includes('FROM bus_ai_draft') ? 'drafts' : 'proposals';
    if (failure === table || failure === 'all') throw new Error('simulated private SQL read failure');
    const source = table === 'drafts' ? drafts : proposals;
    return [typeof source === 'function' ? source(params.slice(2)) : source];
  }) };
}

beforeAll(() => fs.appendFileSync(path.join(RUNTIME, 'artifact-projection.log'), '\nOffline artifact projection tests started\n'));
afterAll(() => fs.appendFileSync(path.join(RUNTIME, 'artifact-projection.log'), 'Offline artifact projection tests finished; see Jest test results in this log.\n'));

test('committed proposal overrides stale pending using actual version/receipt without rebinding CAS', async () => {
  const input = state(), old = clone(input), current = input.tasks[0];
  const row = proposalRow(current, { status: 'committed', version: '4', expires_at: String(NOW - 1),
    receipt: JSON.stringify({ kind: current.kind, recordId: 'private-business-record', committedAt: NOW - 2000 }) });
  const result = await projectSemanticArtifacts({ ...options(input), executor: executor({ proposals: [row] }) });
  expect(input).toEqual(old);
  expect(result.state).not.toBe(input);
  expect(result.state.tasks[0]).toMatchObject({ status: 'completed', proposalVersion: 1, revision: 2,
    fieldsDigest: current.fieldsDigest, expiresAt: current.expiresAt, observedVersion: 4, observedStatus: 'committed' });
  expect(result.snapshot.tasks[0]).toMatchObject({ taskKey: semanticArtifactTaskKey(current), status: 'completed',
    boundVersion: 1, observedVersion: 4, versionMismatch: true, available: true, blocked: false });
  expect(result.snapshot.artifacts[0]).toMatchObject({ status: 'committed', observedVersion: 4,
    receipt: { available: true, status: 'committed', completed: true, committedAt: NOW - 2000 } });
  expect(result.snapshot).toMatchObject({ scope: 'current-conversation', asOf: NOW, status: 'current', availability: 'available' });
  expect(readSemanticTasks(result.state, options(input))).not.toBeNull();
  expect(summarizeProjectedSemanticTasks(result).tasks[0].status).toBe('completed');
});

test('discarded stays cancelled beyond artifact TTL and never revives an old pending task', async () => {
  const input = state(), row = proposalRow(input.tasks[0], { status: 'discarded', version: 3, expires_at: NOW - 1 });
  const result = await projectSemanticArtifacts({ ...options(input), executor: executor({ proposals: [row] }) });
  expect(result.state.tasks[0]).toMatchObject({ status: 'cancelled', proposalVersion: 1 });
  expect(result.snapshot.tasks[0]).toMatchObject({ status: 'cancelled', observedStatus: 'discarded', blocked: false });
});

test.each(['pending', 'reviewed'])('manual %s version change is observed, not silently upgraded', async status => {
  const input = state(), row = proposalRow(input.tasks[0], { status, version: 2 });
  const result = await projectSemanticArtifacts({ ...options(input), executor: executor({ proposals: [row] }) });
  expect(result.state.tasks[0]).toMatchObject({ status: 'pending', proposalVersion: 1, revision: 2,
    blocked: true, blockReason: 'version_mismatch', observedVersion: 2 });
  expect(result.snapshot.tasks[0]).toMatchObject({ status: 'blocked', versionMismatch: true, boundVersion: 1,
    observedVersion: 2, observedStatus: status, available: true, blocked: true });
  expect(summarizeProjectedSemanticTasks(result).tasks[0].status).toBe('blocked');
  expect(input.tasks[0].proposalVersion).toBe(1);
  expect(readSemanticTasks(result.state, options(input)).tasks[0].blocked).toBe(true);
});

test('missing binding version blocks mutable task but does not mask an actual terminal state', async () => {
  const item = task(); delete item.proposalVersion;
  const input = state([item]);
  const pending = await projectSemanticArtifacts({ ...options(input), executor: executor({ proposals: [proposalRow(item)] }) });
  expect(pending.snapshot.tasks[0]).toMatchObject({ status: 'blocked', boundVersion: null, blockReason: 'binding_version_unavailable' });
  const completed = await projectSemanticArtifacts({ ...options(input), executor: executor({ proposals: [proposalRow(item, { status: 'committed' })] }) });
  expect(completed.snapshot.tasks[0]).toMatchObject({ status: 'completed', blocked: false });
});

test('artifact TTL yields expired view/flag while preserving raw source-task TTL and revision', async () => {
  const input = state(), old = clone(input);
  const result = await projectSemanticArtifacts({ ...options(input), executor: executor({ proposals: [proposalRow(input.tasks[0], { expires_at: NOW })] }) });
  expect(result.state.tasks[0]).toMatchObject({ status: 'pending', expired: true, expiresAt: old.tasks[0].expiresAt,
    proposalVersion: 1, revision: old.tasks[0].revision });
  expect(result.snapshot.tasks[0]).toMatchObject({ status: 'expired', blocked: true, blockReason: 'expired' });
  expect(result.snapshot.artifacts[0]).toMatchObject({ status: 'expired', observedStatus: 'pending', expiresAt: NOW, readyForReview: false });
  expect(readSemanticTasks(result.state, options(input))).not.toBeNull();
});

test('source-task TTL independently expires even when DB artifact remains live', async () => {
  const input = state([task({ expiresAt: NOW })]);
  const result = await projectSemanticArtifacts({ ...options(input), executor: executor({ proposals: [proposalRow(input.tasks[0])] }) });
  expect(result.snapshot.tasks[0]).toMatchObject({ status: 'expired', blocked: true });
  expect(result.snapshot.artifacts[0].status).toBe('pending');
});

test.each(['completed', 'cancelled'])('persisted %s cannot be revived by a pending DB row', async status => {
  const input = state([task({ status })]);
  const result = await projectSemanticArtifacts({ ...options(input), executor: executor({ proposals: [proposalRow(input.tasks[0])] }) });
  expect(result.state.tasks[0].status).toBe(status);
  expect(result.snapshot.tasks[0]).toMatchObject({ status, blocked: true, blockReason: 'terminal_state_conflict' });
});

test('DB failure is unavailable/unknown, blocks mutable task, preserves fields and discloses no fake zero', async () => {
  const input = state(), old = clone(input), sql = executor({ failure: 'all' });
  const result = await projectSemanticArtifacts({ ...options(input), executor: sql });
  expect(result.snapshot).toMatchObject({ availability: 'unavailable', status: 'unavailable' });
  expect(result.snapshot.artifacts[0]).toMatchObject({ available: false, status: 'unknown', observedVersion: null, reason: 'read_failed' });
  expect(result.snapshot.tasks[0]).toMatchObject({ available: false, blocked: true, status: 'blocked', blockReason: 'projection_unavailable' });
  expect(result.state.tasks[0]).toMatchObject({ status: 'pending', fields: old.tasks[0].fields, fieldsDigest: old.tasks[0].fieldsDigest,
    proposalVersion: 1, revision: 2 });
  expect(input).toEqual(old);
  const payload = JSON.stringify(result.snapshot);
  expect(payload).not.toContain('createdCount');
  expect(payload).not.toContain('simulated private SQL');
  expect(payload).not.toContain(input.tasks[0].proposalId);
});

test('missing current row does not fall back to historical pending or older semantic state', async () => {
  const input = state();
  const result = await projectSemanticArtifacts({ ...options(input), executor: executor() });
  expect(result.snapshot.artifacts[0]).toMatchObject({ reason: 'not_found', status: 'unknown', observedVersion: null });
  expect(result.snapshot.tasks[0]).toMatchObject({ status: 'blocked', blockReason: 'projection_unavailable' });
});

test.each([
  { user_id: 'another-owner' }, { conversation_id: randomUUID() }, { version: null }, { expires_at: null },
  { status: 'executed' }, { missing_fields: '{malformed-json' }, { missing_fields: {} }, { action_unavailable: 'unexpected' },
])('invalid or foreign row remains unavailable %#', async patch => {
  const input = state();
  const result = await projectSemanticArtifacts({ ...options(input), executor: executor({ proposals: [proposalRow(input.tasks[0], patch)] }) });
  expect(result.snapshot.artifacts[0]).toMatchObject({ available: false, reason: 'invalid_row' });
  expect(result.snapshot.tasks[0]).toMatchObject({ status: 'blocked', blockReason: 'projection_unavailable' });
});

test('kind-mismatched committed row never completes the semantic task', async () => {
  const input = state();
  const result = await projectSemanticArtifacts({ ...options(input), executor: executor({ proposals: [proposalRow(input.tasks[0], { kind: 'todo.create', status: 'committed' })] }) });
  expect(result.state.tasks[0].status).toBe('pending');
  expect(result.snapshot.tasks[0]).toMatchObject({ blocked: true, blockReason: 'kind_mismatch', status: 'blocked' });
});

test('committed status survives malformed readiness/receipt; missing receipt never fabricates completion evidence', async () => {
  const input = state();
  const result = await projectSemanticArtifacts({ ...options(input), executor: executor({ proposals: [proposalRow(input.tasks[0], {
    status: 'committed', missing_fields: 'invalid-json', receipt: 'encrypted-or-invalid-json',
  })] }) });
  expect(result.snapshot.tasks[0].status).toBe('completed');
  expect(result.snapshot.artifacts[0]).toMatchObject({ available: true, status: 'committed', receipt: { available: false, status: 'unknown', completed: null } });
  expect(result.snapshot.availability).toBe('partial');
});

test('12 tasks plus owned real history IDs are deduplicated and bounded to 24, not arbitrary message/model IDs', async () => {
  const input = state(Array.from({ length: MAX_SEMANTIC_TASKS }, () => task()));
  const drafts = Array.from({ length: 20 }, () => randomUUID());
  const otherProposal = randomUUID(), fake = randomUUID();
  const historyReferences = bindConversationArtifactReferences({ userId: USER, conversationId: CONVERSATION, history: [
    { role: 'user', content: fake, draftId: fake, proposalIds: [fake] },
    { role: 'assistant', user_id: 'other-owner', draftId: fake },
    { role: 'assistant', conversationId: randomUUID(), proposalId: fake },
    { role: 'assistant', content: fake, draftId: drafts[0], draftIds: drafts, artifacts: [{ id: fake }],
      business: { draftIds: [drafts[0]], proposal: { id: otherProposal }, proposalIds: [input.tasks[0].proposalId], candidateIds: [fake] } },
  ] });
  const sql = executor({ drafts: ids => ids.map(id => draftRow(id)), proposals: ids => ids.map(id => {
    const matching = input.tasks.find(task => task.proposalId === id) || { proposalId: id, kind: 'todo.create' };
    return proposalRow(matching);
  }) });
  const result = await projectSemanticArtifacts({ ...options(input), executor: sql, historyReferences });
  expect(result.snapshot.artifacts).toHaveLength(MAX_ARTIFACT_REFERENCES);
  expect(result.snapshot.tasks).toHaveLength(MAX_SEMANTIC_TASKS);
  expect(result.snapshot.truncated).toBe(true);
  expect(sql.execute).toHaveBeenCalledTimes(2);
  const queriedIds = sql.execute.mock.calls.flatMap(([, params]) => params.slice(2));
  expect(queriedIds).toHaveLength(MAX_ARTIFACT_REFERENCES);
  expect(new Set(queriedIds).size).toBe(MAX_ARTIFACT_REFERENCES);
  expect(queriedIds).not.toContain(fake);
  for (const item of input.tasks) expect(queriedIds).toContain(item.proposalId);
  expect(JSON.stringify(result.snapshot)).not.toContain(drafts[0]);
});

test('trusted drafts use bus_ai_draft committed_record_id receipt without leaking business ID', async () => {
  const draft = randomUUID();
  const historyReferences = bindConversationArtifactReferences({ userId: USER, conversationId: CONVERSATION,
    history: [{ role: 'assistant', draftId: draft }] });
  const sql = executor({ drafts: [draftRow(draft, { status: 'committed', version: 4, expires_at: NOW - 1,
    committed_record_id: 'private-ledger-id', committed_at_ms: NOW - 3000 })] });
  const result = await projectSemanticArtifacts({ ...options(null), executor: sql, historyReferences });
  expect(result.state).toBeNull();
  expect(result.snapshot.artifacts[0]).toMatchObject({ type: 'draft', kind: 'transaction.create', status: 'committed', observedVersion: 4,
    receipt: { available: true, status: 'committed', completed: true, committedAt: NOW - 3000 } });
  expect(sql.execute.mock.calls[0][0]).not.toContain('ai_draft ');
  expect(JSON.stringify(result.snapshot)).not.toContain('private-ledger-id');
  expect(JSON.stringify(result.snapshot)).not.toContain(draft);
});

test.each(['queued', 'running', 'succeeded', 'failed'])('backup persisted %s receipt is separate from committed proposal, with owner-bound read only', async status => {
  const input = state([task({ kind: 'system.backup', fields: {}, fieldsDigest: digestSemanticFields({}), fieldSources: {} })]);
  const item = input.tasks[0], jobId = randomUUID();
  const sql = executor({ proposals: [proposalRow(item, { status: 'committed', version: 3,
    receipt: JSON.stringify({ kind: 'system.backup', jobRef: jobId, status: 'queued', completed: false }) })],
  jobs: [{ id: jobId, user_id: USER, proposal_id: item.proposalId, conversation_id: CONVERSATION, status }] });
  const result = await projectSemanticArtifacts({ ...options(input), executor: sql });
  expect(result.snapshot.tasks[0].status).toBe('completed');
  expect(result.snapshot.artifacts[0].receipt).toEqual({ available: true, kind: 'system.backup', status, completed: status === 'succeeded' });
  expect(sql.execute).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(result.snapshot)).not.toContain(jobId);
});

test.each(['missing', 'failure', 'foreign'])('backup %s current receipt remains unknown, not failed or succeeded', async condition => {
  const input = state([task({ kind: 'system.backup', fields: {}, fieldsDigest: digestSemanticFields({}), fieldSources: {} })]);
  const item = input.tasks[0], jobId = randomUUID();
  const sql = executor({ proposals: [proposalRow(item, { status: 'committed', receipt: { kind: item.kind, jobRef: jobId } })],
    failure: condition === 'failure' ? 'jobs' : null,
    jobs: condition === 'foreign' ? [{ id: jobId, proposal_id: item.proposalId, user_id: 'other-owner', conversation_id: CONVERSATION, status: 'succeeded' }] : [] });
  const result = await projectSemanticArtifacts({ ...options(input), executor: sql });
  expect(result.snapshot.tasks[0].status).toBe('completed');
  expect(result.snapshot.artifacts[0].receipt).toMatchObject({ status: 'unknown', available: false, completed: null });
  expect(result.snapshot.availability).toBe('partial');
});

test('public summary whitelists policy/receipt metadata; snapshot refs are stable and owner-scoped', async () => {
  const item = task();
  item.bookingPolicy = { id: randomUUID(), ruleId: 'budget.numericBasisRestatement', version: 1, bookingBasis: 'CNY', originalCurrency: 'HKD',
    numericAmount: '1500', noConversion: true, fieldsDigest: item.fieldsDigest, decisionStatus: 'selected', expiresAt: item.expiresAt };
  item.policySources = [item.requestSource];
  const input = state([item]);
  const sql = executor({ proposals: [proposalRow(item, { status: 'committed', receipt: { kind: item.kind, recordId: 'private-id',
    recordIds: ['private-one', 'private-two'], count: 2, committedAt: NOW, unexpected: 'secret' } })] });
  const result = await projectSemanticArtifacts({ ...options(input), executor: sql });
  const again = await projectSemanticArtifacts({ ...options(input), executor: sql });
  expect(result.snapshot.artifacts[0].artifactRef).toMatch(/^ar_[a-f\d]{32}$/);
  expect(result.snapshot.artifacts[0].artifactRef).toBe(again.snapshot.artifacts[0].artifactRef);
  expect(result.snapshot.artifacts[0].receipt.recordCount).toBe(2);
  const summary = summarizeProjectedSemanticTasks(result);
  const payload = JSON.stringify({ summary, snapshot: result.snapshot });
  for (const secret of [USER, CONVERSATION, item.proposalId, item.bookingPolicy.id, item.requestSource.text,
    item.fields.title, 'private-id', 'private-one', 'private-two', 'secret']) expect(payload).not.toContain(secret);
  expect(summary.tasks[0].taskRef).toEqual({ taskId: item.taskId, itemId: item.itemId, revision: item.revision });
  expect(summary.tasks[0].bookingPolicy).toMatchObject({ decisionStatus: 'selected', bookingBasis: 'CNY' });
  const otherInput = { ...clone(input), userId: 'other-owner' };
  const different = await projectSemanticArtifacts({ ...options(otherInput), userId: 'other-owner', executor: { execute: jest.fn(async () => [[]]) } });
  expect(different.snapshot.artifacts[0].artifactRef).not.toBe(result.snapshot.artifacts[0].artifactRef);
  expect(Object.isFrozen(result.snapshot)).toBe(true);
  expect(Object.isFrozen(result.snapshot.artifacts[0].receipt)).toBe(true);
  expect(summarizeProjectedSemanticTasks({ state: clone(result.state), snapshot: result.snapshot })).toBeNull();
  expect(summarizeProjectedSemanticTasks({ state: result.state, snapshot: clone(result.snapshot) })).toBeNull();
});

test('partial draft failure does not optimistically mutate proposal or suppress actual terminal evidence', async () => {
  const input = state(), draft = randomUUID();
  const historyReferences = bindConversationArtifactReferences({ userId: USER, conversationId: CONVERSATION, history: [{ role: 'assistant', draftId: draft }] });
  const result = await projectSemanticArtifacts({ ...options(input), historyReferences,
    executor: executor({ failure: 'drafts', proposals: [proposalRow(input.tasks[0], { status: 'discarded' })] }) });
  expect(result.snapshot.availability).toBe('partial');
  expect(result.snapshot.tasks[0].status).toBe('cancelled');
  expect(result.snapshot.artifacts.find(artifact => artifact.type === 'draft').status).toBe('unknown');
});

test.each(['forgedHistory', 'foreignHistory', 'invalidOwner', 'invalidConversation', 'invalidTime', 'invalidDigest', 'tooManyTasks'])('invalid input %s refuses projection with no SQL or stale pending model view', async invalid => {
  const input = state(), args = options(input), sql = executor();
  if (invalid === 'forgedHistory') args.historyReferences = { version: 1, references: [{ type: 'proposal', id: randomUUID() }] };
  if (invalid === 'foreignHistory') args.historyReferences = bindConversationArtifactReferences({ userId: 'foreign-owner', conversationId: CONVERSATION, history: [] });
  if (invalid === 'invalidOwner') args.userId = 'foreign-owner';
  if (invalid === 'invalidConversation') args.conversationId = 'r_' + 'a'.repeat(32);
  if (invalid === 'invalidTime') args.now = NaN;
  if (invalid === 'invalidDigest') input.tasks[0].fieldsDigest = 'forged';
  if (invalid === 'tooManyTasks') input.tasks.push(...Array.from({ length: MAX_SEMANTIC_TASKS }, () => task()));
  const result = await projectSemanticArtifacts({ ...args, executor: sql });
  expect(sql.execute).not.toHaveBeenCalled();
  expect(result.snapshot.availability).toBe('unavailable');
  expect(result.snapshot.artifacts).toEqual([]);
  expect(result.snapshot.tasks.every(task => task.blocked && task.status === 'blocked')).toBe(true);
});

test('no references means not_needed, not proof of zero saved artifacts, and source-only expired task is retained', async () => {
  const input = state([task({ proposalId: null, expiresAt: NOW })]);
  const sql = executor();
  const result = await projectSemanticArtifacts({ ...options(input), executor: sql });
  expect(sql.execute).not.toHaveBeenCalled();
  expect(result.snapshot).toMatchObject({ availability: 'not_needed', artifacts: [] });
  expect(result.snapshot.tasks[0]).toMatchObject({ status: 'expired', blocked: true });
  expect(JSON.stringify(result.snapshot)).not.toContain('createdCount');
});

test('now accepts Date-returning application clock and missing executor yields unavailable rather than default DB access', async () => {
  const input = state();
  const result = await projectSemanticArtifacts({ ...options(input), now: () => new Date(NOW) });
  expect(result.snapshot.asOf).toBe(NOW);
  expect(result.snapshot.tasks[0]).toMatchObject({ blocked: true, blockReason: 'projection_unavailable' });
  expect(result.snapshot.artifacts[0].reason).toBe('read_failed');
  expect(require('../../src/common/config/db').execute).not.toHaveBeenCalled();
});

test('duplicate rows cannot manufacture authoritative current state', async () => {
  const input = state(), row = proposalRow(input.tasks[0]);
  const result = await projectSemanticArtifacts({ ...options(input), executor: executor({ proposals: [row, clone(row)] }) });
  expect(result.snapshot.tasks[0]).toMatchObject({ available: false, blocked: true });
});
