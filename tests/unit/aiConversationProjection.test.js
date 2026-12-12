const fs = require('node:fs'), path = require('node:path'), { randomUUID } = require('node:crypto');
const RUNTIME = path.resolve(__dirname, '../../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/runtime');
if (process.platform === 'win32' && !/^d:/i.test(RUNTIME)) throw new Error('Projection tests require D drive');
fs.mkdirSync(RUNTIME, { recursive: true });
for (const name of ['TEMP', 'TMP', 'TMPDIR']) process.env[name] = RUNTIME;
jest.mock('../../src/common/config/db', () => ({ execute: jest.fn(() => { throw Error('Live database forbidden'); }) }));
jest.mock('mysql2/promise', () => ({ createPool: jest.fn(() => { throw Error('Live database forbidden'); }) }));
jest.mock('../../src/modules/ai/service/core/deepseek', () => ({ deepseekChat: jest.fn(() => { throw Error('Provider forbidden'); }) }));
const { createConversationStore } = require('../../src/modules/ai/service/conversation/conversations');
const { digestSemanticFields } = require('../../src/modules/ai/service/business/semanticTaskPolicy');
const NOW = Date.parse('2026-11-15T04:00:00Z'), USER = 'projection-owner', CONVERSATION = randomUUID();
const clone = value => JSON.parse(JSON.stringify(value));
function fixture({ condition, drafts = [] } = {}) {
  const source = { turnId: randomUUID(), sourceDate: '2026-11-15', text: '购物预算1500元人民币', quote: '购物预算1500元人民币' };
  const fields = { title: '购物预算', budgetAmount: '1500' };
  const task = { taskId: randomUUID(), itemId: randomUUID(), revision: 1, kind: 'budget.create', status: 'pending',
    createdAt: NOW - 60000, expiresAt: NOW + 600000, fields, fieldsDigest: digestSemanticFields(fields),
    requestSource: source, fieldSources: {}, policySources: [], proposalId: randomUUID(), proposalVersion: 1 };
  const semanticTasks = { version: 1, userId: USER, conversationId: CONVERSATION, revision: 1, tasks: [task] };
  const row = { id: 2, user_id: USER, conversation_id: CONVERSATION, role: 'assistant', content: '请核对。', draft_id: null,
    meta: { business: { contractVersion: 3, semanticTasks, proposal: { id: task.proposalId, status: 'pending', version: 1 }, draftIds: drafts } } };
  const proposal = { id: task.proposalId, user_id: USER, conversation_id: CONVERSATION, kind: task.kind,
    status: 'committed', version: 3, expires_at: NOW + 60000, missing_fields: [], action_unavailable: false,
    receipt: { kind: task.kind, recordId: 'private-receipt-record', committedAt: NOW } };
  const execute = jest.fn(async (sql, params) => {
    expect(sql).toMatch(/^SELECT /); expect(sql).not.toMatch(/\b(?:UPDATE|INSERT|DELETE|FOR UPDATE)\b/);
    if (sql.startsWith('SELECT id, latest_draft_id')) { expect(params).toEqual([CONVERSATION, USER]); return [condition === 'notOwned' ? [] : [{ id: CONVERSATION }]]; }
    if (sql.startsWith('SELECT id, role, content')) { expect(params.slice(0, 2)).toEqual([CONVERSATION, USER]); return [[clone(row)]]; }
    if (sql.startsWith('SELECT id, user_id, conversation_id, role')) {
      expect(sql).toContain('role = \'assistant\''); expect(sql).toContain('LIMIT 48'); expect(params).toEqual([CONVERSATION, USER]);
      if (condition === 'historyFailure') throw Error('Private history SQL failure'); return [[clone(row)]];
    }
    if (sql.startsWith('SELECT id, meta')) {
      expect(sql).toContain("JSON_CONTAINS_PATH(meta, 'one', '$.business.semanticTasks')");
      expect(sql).toContain('LIMIT 1'); expect(params).toEqual([CONVERSATION, USER]);
      if (condition === 'semanticFailure') throw Error('Private semantic SQL failure');
      return [[{ id: 3, meta: { business: { semanticTasks: condition === 'clearedLatest' ? null : clone(semanticTasks) } } }]];
    }
    if (sql.startsWith('SELECT content, meta')) {
      expect(sql).toContain("role = 'user'"); expect(params).toEqual([CONVERSATION, USER, source.turnId]);
      return [[{ content: condition === 'sourceMismatch' ? '另一条原话' : source.text,
        meta: { turnId: source.turnId }, turn_sent_at: condition === 'sourceDateMismatch' ? NOW - 86400000 : NOW - 1000 }]];
    }
    if (sql.includes('FROM ai_business_proposal') || sql.includes('FROM bus_ai_draft')) {
      expect(sql).toContain('WHERE user_id = ? AND conversation_id = ? AND id IN ('); expect(sql).toContain('LIMIT 24');
      expect(params.slice(0, 2)).toEqual([USER, CONVERSATION]); expect(params.length - 2).toBeLessThanOrEqual(24);
      if (condition === 'artifactFailure') throw Error('Private artifact SQL failure');
      if (sql.includes('FROM bus_ai_draft')) return [params.slice(2).map(id => ({ id, user_id: USER, conversation_id: CONVERSATION,
        status: 'pending', version: 1, expires_at: NOW + 60000, missing_fields: [] }))];
      return [condition === 'missing' ? [] : [{ ...proposal, ...(condition === 'foreignOwner' ? { user_id: 'stranger' } : {}),
        ...(condition === 'foreignConversation' ? { conversation_id: randomUUID() } : {}) }]];
    }
    throw Error('Unsupported isolated projection SQL: ' + sql);
  });
  return { row, task, semanticTasks, execute, store: createConversationStore({ executor: { execute }, now: () => NOW }) };
}
afterAll(() => fs.appendFileSync(path.join(RUNTIME, 'conversation-projection.log'), 'Offline conversation projection assertions completed; no live DB/provider/write path.\n'));

test('public hook preserves historical pending v1 and returns completed v3 separately without raw sources/IDs', async () => {
  const f = fixture(), original = clone(f.row.meta);
  const before = await f.store.messages(USER, CONVERSATION);
  const result = await f.store.loadCurrentArtifactProjection(USER, CONVERSATION);
  const after = await f.store.messages(USER, CONVERSATION);
  expect(after).toEqual(before); expect(f.row.meta).toEqual(original); expect(Array.isArray(after)).toBe(true);
  expect(after[0]).toMatchObject({ proposal: { status: 'pending', version: 1 }, semanticSummary: { tasks: [{ status: 'pending' }] } });
  expect(after[0]).not.toHaveProperty('currentArtifactSnapshot');
  expect(result.currentArtifactSnapshot).toMatchObject({ asOf: NOW, availability: 'available',
    tasks: [{ status: 'completed', boundVersion: 1, observedVersion: 3, versionMismatch: true }] });
  expect(result.currentSemanticSummary.tasks[0]).toMatchObject({ status: 'completed', observedVersion: 3 });
  expect(result.currentArtifactSnapshot.artifacts[0]).toMatchObject({ artifactRef: expect.stringMatching(/^ar_[a-f\d]{32}$/),
    status: 'committed', observedVersion: 3, receipt: { completed: true } });
  for (const secret of [USER, CONVERSATION, f.task.proposalId, f.task.requestSource.text, 'private-receipt-record']) expect(JSON.stringify(result)).not.toContain(secret);
  expect(require('../../src/common/config/db').execute).not.toHaveBeenCalled();
});
test.each(['missing', 'foreignOwner', 'foreignConversation', 'artifactFailure'])('%s current row is unknown, not historical pending or zero', async condition => {
  const f = fixture({ condition }), result = await f.store.loadCurrentArtifactProjection(USER, CONVERSATION);
  expect(result.currentArtifactSnapshot).toMatchObject({ availability: 'unavailable', artifacts: [{ status: 'unknown', observedVersion: null }] });
  expect(result.currentSemanticSummary.tasks[0]).toMatchObject({ status: 'blocked', available: false });
  expect(JSON.stringify(result)).not.toMatch(/Private|createdCount/);
});
test.each(['sourceMismatch', 'sourceDateMismatch', 'clearedLatest', 'semanticFailure', 'historyFailure'])('%s cannot project raw/unverified task state or revive older pending', async condition => {
  const f = fixture({ condition }), result = await f.store.loadCurrentArtifactProjection(USER, CONVERSATION);
  expect(result).toMatchObject({ currentArtifactSnapshot: { availability: 'unavailable', tasks: [], artifacts: [] }, currentSemanticSummary: null });
  expect(f.execute.mock.calls.some(([sql]) => /FROM (?:ai_business_proposal|bus_ai_draft)/.test(sql))).toBe(false);
});
test('owner denial stops before history, semantic source and artifact reads', async () => {
  const f = fixture({ condition: 'notOwned' });
  await expect(f.store.loadCurrentArtifactProjection(USER, CONVERSATION)).rejects.toMatchObject({ status: 404, code: 'AI_CONVERSATION_EXPIRED' });
  expect(f.execute).toHaveBeenCalledTimes(1);
});
test('empty-reference hook skips semantic/artifact reads and ordinary history, sync, open add no queries', async () => {
  const f = fixture(); f.row.meta = { business: { contractVersion: 3 } };
  expect(await f.store.loadCurrentArtifactProjection(USER, CONVERSATION)).toBeNull(); expect(f.execute).toHaveBeenCalledTimes(2);
  for (const read of [() => f.store.messages(USER, CONVERSATION), () => f.store.messagesSince(USER, CONVERSATION, 0), () => f.store.open(USER, CONVERSATION)]) {
    f.execute.mockClear(); const result = await read(); expect(f.execute).toHaveBeenCalledTimes(2);
    expect(result).not.toHaveProperty('currentArtifactSnapshot');
  }
});
test('public hook bounds 12 verified tasks plus history references to 24 artifact IDs across two batches', async () => {
  const f = fixture({ drafts: Array.from({ length: 24 }, () => randomUUID()) });
  f.semanticTasks.tasks = Array.from({ length: 12 }, (_, i) => ({ ...clone(f.task), taskId: randomUUID(), itemId: randomUUID(),
    proposalId: i === 0 ? f.task.proposalId : randomUUID() }));
  const result = await f.store.loadCurrentArtifactProjection(USER, CONVERSATION);
  expect(result.currentArtifactSnapshot.tasks).toHaveLength(12); expect(result.currentArtifactSnapshot.artifacts).toHaveLength(24);
  expect(result.currentArtifactSnapshot.truncated).toBe(true);
  const batches = f.execute.mock.calls.filter(([sql]) => /FROM (?:ai_business_proposal|bus_ai_draft)/.test(sql));
  expect(batches).toHaveLength(2); const queried = batches.flatMap(([, params]) => params.slice(2));
  expect(queried).toHaveLength(24);
  for (const task of f.semanticTasks.tasks) expect(queried).toContain(task.proposalId);
});
test('drafts-only history projects current cards without semantic/source reads', async () => {
  const draftId = randomUUID(), f = fixture({ drafts: [draftId] }); delete f.row.meta.business.semanticTasks; delete f.row.meta.business.proposal;
  const result = await f.store.loadCurrentArtifactProjection(USER, CONVERSATION);
  expect(result.currentSemanticSummary).toBeNull();
  expect(result.currentArtifactSnapshot).toMatchObject({ availability: 'available', tasks: [], artifacts: [{ type: 'draft', status: 'pending' }] });
  expect(f.execute).toHaveBeenCalledTimes(3); expect(JSON.stringify(result)).not.toContain(draftId);
});
test('semantic task without a proposal can be publicly summarized without an artifact batch', async () => {
  const f = fixture(); f.task.proposalId = null; delete f.row.meta.business.proposal;
  const result = await f.store.loadCurrentArtifactProjection(USER, CONVERSATION);
  expect(result.currentSemanticSummary.tasks[0]).toMatchObject({ status: 'pending', available: true });
  expect(result.currentArtifactSnapshot).toMatchObject({ availability: 'not_needed', artifacts: [] });
  expect(f.execute.mock.calls.some(([sql]) => /FROM (?:ai_business_proposal|bus_ai_draft)/.test(sql))).toBe(false);
});
