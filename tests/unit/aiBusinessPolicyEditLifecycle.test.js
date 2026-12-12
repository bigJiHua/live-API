// Real proposal/resolver lifecycle over strict in-memory SQL. No provider, MySQL,
// HTTP, claim repair, timers or actual business action can run in this suite.
jest.mock('../../src/common/config/db', () => ({
  execute: jest.fn(() => { throw new Error('Live DB forbidden in policy lifecycle'); }),
  getConnection: jest.fn(() => { throw new Error('Live DB forbidden in policy lifecycle'); }),
}));
jest.mock('mysql2/promise', () => ({ createPool: jest.fn(() => { throw new Error('MySQL forbidden in policy lifecycle'); }) }));
jest.mock('axios', () => ({
  get: jest.fn(() => { throw new Error('HTTP forbidden in policy lifecycle'); }),
  post: jest.fn(() => { throw new Error('HTTP forbidden in policy lifecycle'); }),
}));
jest.mock('../../src/modules/ai/service/core/deepseek', () => ({
  deepseekChat: jest.fn(() => { throw new Error('Provider forbidden in policy lifecycle'); }),
  deepseekChatStream: jest.fn(() => { throw new Error('Provider forbidden in policy lifecycle'); }),
}));

const { randomUUID } = require('crypto');
const { createBusinessProposalStore } = require('../../src/modules/ai/service/business/businessProposals');
const { normalizeBusinessFields } = require('../../src/common/services/aiBusinessActions');
const { resolveSemanticInterpretation, bindSemanticProposal, digestSemanticFields } = require('../../src/modules/ai/service/business/semanticTaskPolicy');
const { AiError } = require('../../src/modules/ai/service/core/errors');
const NOW = Date.parse('2026-11-15T04:00:00Z'), TODAY = '2026-11-15', USER = 'policy-edit-owner';
const CONVERSATION = 'policy-edit-conversation', TITLE = '2026-11 测试出游-购物预算';
const FIELDS = { title: TITLE, budgetType: '买', budgetAmount: '1500', cycle: '月', planDate: '2026-11-20' };
const SOURCE = `「${TITLE}」：用途「买」，HKD1500，周期月，起始日2026-11-20。`;
const CREATE = '请生成这一笔购物预算，按人民币口径纳入预算，备注保留港币HKD。';
const EDIT = '把原购物预算金额改成1800元，按人民币口径纳入预算，备注保留港币HKD。';
const APPROVAL = '按人民币口径纳入预算';
const SOURCE_QUOTES = { title: TITLE, budgetType: '用途「买」', budgetAmount: 'HKD1500', cycle: '周期月', planDate: '起始日2026-11-20' };
const copy = value => structuredClone(value);

function fixture() {
  let state = { proposals: {}, records: [] }, clock = NOW, tail = Promise.resolve(), failure = null;
  const operations = [], connections = [];
  function sql(target, query, params, inTx) {
    operations.push({ query, params: copy(params), inTx });
    if (query.startsWith('SELECT id,user_id,kind,payload')) {
      const row = target.proposals[params[0]];
      return [row?.user_id === params[1] ? [copy(row)] : []];
    }
    if (query.startsWith('SELECT id FROM ai_conversation')) return [params[0] === CONVERSATION && params[1] === USER ? [{ id: CONVERSATION }] : []];
    if (query.startsWith('INSERT INTO ai_business_proposal')) {
      if (!inTx) throw new Error('Proposal insert outside transaction');
      const [id, user_id, kind, payload, source, conversation_id, preview_id, expires_at, target_snapshot] = params;
      target.proposals[id] = { id, user_id, kind, payload, source, conversation_id, preview_id, expires_at, target_snapshot,
        status: 'pending', version: 1, receipt: null };
      return [{ affectedRows: 1 }];
    }
    if (query.startsWith('UPDATE ai_business_proposal')) {
      if (!inTx) throw new Error('Proposal update outside transaction');
      const [id, owner, version, expiry] = params.slice(-4), row = target.proposals[id];
      const editable = query.includes("status='reviewed' AND") ? ['reviewed'] : ['pending', 'reviewed'];
      if (failure === 'cas' || !row || row.user_id !== owner || row.version !== version
        || row.expires_at <= expiry || !editable.includes(row.status)) return [{ affectedRows: 0 }];
      if (query.includes("SET status='committed'")) {
        if (failure === 'receipt') throw new Error('Isolated receipt save failed');
        row.status = 'committed'; row.receipt = params[0];
      } else if (query.includes('SET payload=')) {
        row.payload = params[0]; row.target_snapshot = params[1]; row.status = 'pending';
      } else row.status = params[0];
      row.version++;
      return [{ affectedRows: 1 }];
    }
    if (query === 'INSERT INTO isolated_business_effect') {
      if (!inTx) throw new Error('Business effect outside transaction');
      target.records.push(copy(params[0]));
      return [{ affectedRows: 1 }];
    }
    throw new Error(`Unsupported isolated policy SQL: ${query}`);
  }
  const executor = { execute: jest.fn(async (query, params = []) => sql(state, query, params, false)), getConnection: jest.fn(async () => {
    let tx, unlock;
    const connection = {
      beginTransaction: jest.fn(async () => {
        const before = tail; tail = new Promise(resolve => { unlock = resolve; }); await before; tx = copy(state);
      }),
      execute: jest.fn(async (query, params = []) => sql(tx, query, params, true)),
      commit: jest.fn(async () => { state = tx; }), rollback: jest.fn(async () => {}), release: jest.fn(() => unlock()),
    };
    connections.push(connection); return connection;
  }) };
  const receipt = { kind: 'budget.create', recordId: 'isolated-budget-record', committedAt: NOW + 1000 };
  const actions = {
    normalize: (kind, fields) => normalizeBusinessFields(kind, fields, { now: clock }),
    prepare: jest.fn(async () => ({ targetSnapshot: null, row: null })),
    execute: jest.fn(async (conn, userId, proposal) => {
      await conn.execute('INSERT INTO isolated_business_effect', [{ userId, proposalId: proposal.id, fields: copy(proposal.fields) }]);
      return { receipt: copy(receipt) };
    }),
    getReceipt: jest.fn(async (_, __, saved) => copy(saved)),
  };
  const store = createBusinessProposalStore({ executor, now: () => clock, actions });
  return { store, executor, actions, connections, operations, receipt, state: () => state,
    advance: ms => { clock += ms; }, now: () => clock, fail: value => { failure = value; } };
}

async function seeded({ reviewed = true } = {}) {
  const f = fixture(), userTurns = [SOURCE, CREATE], userTurnIds = userTurns.map(() => randomUUID());
  const context = { userId: USER, conversationId: CONVERSATION, requestId: userTurnIds[1], userTurns, userTurnIds,
    userTurnDates: [TODAY, TODAY], currentTurn: 1, sentAt: NOW, previousState: null,
    businessPolicy: { enabled: true, domains: ['budget'], actions: ['budget.create'] } };
  const interpretation = { version: 1, tasks: [{ kind: 'budget.create', action: 'prepare', fields: copy(FIELDS),
    requestEvidence: { sourceTurn: 1, quote: CREATE },
    fieldEvidence: Object.fromEntries(Object.entries(SOURCE_QUOTES).map(([key, quote]) => [key, { sourceTurn: 0, quote }])),
    currency: { source: 'HKD', basis: 'CNY', decisionEvidence: { sourceTurn: 1, quote: APPROVAL } }, alternatives: [] }] };
  const resolution = resolveSemanticInterpretation(interpretation, context), decision = resolution.decisions[0];
  let proposal = await f.store.create(USER, { kind: decision.kind, fields: decision.fields, conversationId: CONVERSATION,
    previewId: 'original-preview', sourceDigest: decision.sourceDigest, bookingPolicy: decision.bookingPolicy });
  if (reviewed) proposal = await f.store.act(USER, proposal.id, proposal.version, 'review');
  const previousState = bindSemanticProposal(resolution.state, 0, proposal);
  f.advance(1000);
  return { ...f, context, previousState, proposal };
}
function editInput(f, { current = EDIT, amount = '1800', approval = APPROVAL, currency = true } = {}) {
  const userTurns = [...f.context.userTurns, current], userTurnIds = [...f.context.userTurnIds, randomUUID()];
  const semanticContext = { ...copy(f.context), userTurns, userTurnIds, userTurnDates: userTurns.map(() => TODAY),
    currentTurn: 2, requestId: userTurnIds[2], sentAt: f.now(), previousState: copy(f.previousState) };
  const previous = f.previousState.tasks[0];
  const candidate = { kind: 'budget.create', action: 'update_draft', fields: { budgetAmount: amount },
    requestEvidence: { sourceTurn: 2, quote: current }, fieldEvidence: { budgetAmount: { sourceTurn: 2, quote: amount } },
    taskRef: { taskId: previous.taskId, itemId: previous.itemId, revision: previous.revision }, alternatives: [] };
  if (currency) candidate.currency = { source: 'HKD', basis: approval ? 'CNY' : 'native',
    ...(approval ? { decisionEvidence: { sourceTurn: 2, quote: approval } } : {}) };
  const interpretation = { version: 1, tasks: [candidate] };
  const resolved = resolveSemanticInterpretation(interpretation, semanticContext);
  return { fields: copy(resolved.decisions[0].fields), control: { interpretation, semanticContext, taskIndex: 0 } };
}
const edit = (f, input, conn = null) => f.store.editWithSemanticPolicy(USER, f.proposal.id, f.proposal.version, input.fields, input.control, conn);
const writes = f => f.operations.filter(op => /^(?:INSERT|UPDATE)/.test(op.query)).length;
async function rejectsWithoutWrite(f, input, code = 'AI_PROPOSAL_CONFLICT') {
  const before = copy(f.state()), count = writes(f), connections = f.connections.length;
  await expect(edit(f, input)).rejects.toMatchObject({ code });
  expect(f.state()).toEqual(before); expect(writes(f)).toBe(count); expect(f.actions.execute).not.toHaveBeenCalled();
  if (f.connections.length > connections) expect(f.connections.at(-1).rollback).toHaveBeenCalledTimes(1);
}

test('new selected semantic policy edits the original reviewed card, then re-review executes and replays one receipt', async () => {
  const f = await seeded(), input = editInput(f), count = writes(f);
  const { proposal, resolution } = await edit(f, input);
  expect(proposal).toMatchObject({ id: f.proposal.id, version: 3, status: 'pending', expiresAt: f.proposal.expiresAt,
    source: f.proposal.source, previewId: f.proposal.previewId, sourceDigest: f.proposal.sourceDigest,
    fields: { budgetAmount: '1800' }, bookingPolicy: { decisionStatus: 'selected', originalCurrency: 'HKD', bookingBasis: 'CNY',
      numericAmount: '1800', noConversion: true, fieldsDigest: digestSemanticFields(proposal.fields), expiresAt: f.proposal.bookingPolicy.expiresAt } });
  expect(proposal.bookingPolicy.id).not.toBe(f.proposal.bookingPolicy.id);
  expect(resolution.decisions[0].bookingPolicy).toEqual(proposal.bookingPolicy);
  expect(resolution.state.tasks[0].bookingPolicy).toEqual(proposal.bookingPolicy);
  expect(writes(f) - count).toBe(1); expect(Object.keys(f.state().proposals)).toEqual([f.proposal.id]);
  expect(f.state().records).toHaveLength(0); expect(proposal.fields.notes).toContain('未进行汇率换算');
  const sql = f.connections.at(-1).execute.mock.calls[0][0]; expect(sql).toContain('FOR UPDATE');
  await expect(f.store.execute(USER, proposal.id, proposal.version)).rejects.toMatchObject({ code: 'AI_PROPOSAL_CONFLICT' });
  await expect(f.store.act(USER, proposal.id, f.proposal.version, 'review')).rejects.toMatchObject({ code: 'AI_PROPOSAL_CONFLICT' });
  const reviewed = await f.store.act(USER, proposal.id, proposal.version, 'review');
  const [executed, replay] = await Promise.all([f.store.execute(USER, proposal.id, reviewed.version), f.store.execute(USER, proposal.id, reviewed.version)]);
  expect(executed).toMatchObject({ id: proposal.id, version: 5, status: 'committed', sourceDigest: f.proposal.sourceDigest, receipt: f.receipt });
  expect(replay.receipt).toEqual(executed.receipt); expect(f.actions.execute).toHaveBeenCalledTimes(1);
  expect(f.state().records).toEqual([{ userId: USER, proposalId: proposal.id, fields: proposal.fields }]);
});

test('external transaction shares policy/field update and returned resolution, with no nested connection or commit', async () => {
  const f = await seeded(), input = editInput(f), conn = await f.executor.getConnection(); await conn.beginTransaction();
  const count = f.connections.length, result = await edit(f, input, conn);
  expect(f.connections).toHaveLength(count); expect(conn.commit).not.toHaveBeenCalled();
  expect((await f.store.get(USER, result.proposal.id, conn)).bookingPolicy).toEqual(result.resolution.state.tasks[0].bookingPolicy);
  expect((await f.store.get(USER, result.proposal.id)).version).toBe(2);
  await conn.commit(); conn.release(); expect((await f.store.get(USER, result.proposal.id)).version).toBe(3);
});

test('authorization revoked after internal edit rolls back the entire caller transaction, not just task append', async () => {
  const f = await seeded(), input = editInput(f), before = copy(f.state());
  const requireGrant = jest.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new AiError('revoked', 403, 'AI_GRANT_REQUIRED'));
  const caller = async () => {
    const conn = await f.executor.getConnection();
    try {
      await conn.beginTransaction(); await requireGrant(conn);
      await edit(f, input, conn); await requireGrant(conn); await conn.commit();
    } catch (error) { await conn.rollback(); throw error; } finally { conn.release(); }
  };
  await expect(caller()).rejects.toMatchObject({ code: 'AI_GRANT_REQUIRED' });
  expect(f.state()).toEqual(before); expect(f.connections.at(-1).commit).not.toHaveBeenCalled();
});

test('public edit remains invalidating and model/HTTP bookingPolicy cannot renew it', async () => {
  const f = await seeded(), input = editInput(f);
  const proposal = await f.store.edit(USER, f.proposal.id, f.proposal.version, { budgetAmount: '1800' });
  expect(proposal.bookingPolicy).toMatchObject({ decisionStatus: 'awaiting_selection', numericAmount: '1800', fieldsDigest: digestSemanticFields(proposal.fields) });
  expect(proposal.sourceDigest).toBe(f.proposal.sourceDigest);
  await expect(f.store.act(USER, proposal.id, proposal.version, 'review')).rejects.toMatchObject({ code: 'AI_PROPOSAL_CONFLICT' });
  const before = copy(f.state());
  await expect(f.store.edit(USER, proposal.id, proposal.version, { bookingPolicy: input.control.interpretation })).rejects.toMatchObject({ code: 'AI_ACTION_NOT_ALLOWED' });
  expect(f.state()).toEqual(before);
});

test('notes-only public edit retains policy using normalized fields digest and still requires re-review', async () => {
  const f = await seeded();
  const proposal = await f.store.edit(USER, f.proposal.id, f.proposal.version, { notes: null });
  expect(proposal.fields).not.toHaveProperty('notes');
  expect(proposal.bookingPolicy).toMatchObject({ decisionStatus: 'selected', fieldsDigest: digestSemanticFields(proposal.fields) });
  expect(proposal.status).toBe('pending');
  expect((await f.store.act(USER, proposal.id, proposal.version, 'review')).status).toBe('reviewed');
});

test.each([
  ['wrong user', input => { input.control.semanticContext.userId = 'other-owner'; }],
  ['wrong conversation', input => { input.control.semanticContext.conversationId = 'other-conversation'; }],
  ['wrong request ID', input => { input.control.semanticContext.requestId = randomUUID(); }],
  ['wrong current turn', input => { input.control.semanticContext.currentTurn = 1; }],
  ['duplicate source IDs', input => { input.control.semanticContext.userTurnIds[0] = input.control.semanticContext.userTurnIds[1]; }],
  ['invalid source date', input => { input.control.semanticContext.userTurnDates[0] = '2026-02-30'; }],
  ['changed historical source', input => { input.control.semanticContext.userTurns[0] = SOURCE + 'changed'; }],
  ['disabled operation policy', input => { input.control.semanticContext.businessPolicy.enabled = false; }],
  ['wrong domain', input => { input.control.semanticContext.businessPolicy.domains = ['todo']; }],
  ['action no longer open', input => { input.control.semanticContext.businessPolicy.actions = []; }],
  ['wrong task index', input => { input.control.taskIndex = 1; }],
  ['wrong bound proposal', input => { input.control.semanticContext.previousState.tasks[0].proposalId = randomUUID(); }],
  ['stale bound version', input => { input.control.semanticContext.previousState.tasks[0].proposalVersion--; }],
  ['fake stored selection', input => { input.control.semanticContext.previousState.tasks[0].bookingPolicy.id = randomUUID(); }],
  ['changed amount outside resolved fields', input => { input.fields.budgetAmount = '2280'; }],
  ['fake policy input', input => { input.control.bookingPolicy = { decisionStatus: 'selected', fieldsDigest: digestSemanticFields(input.fields) }; }],
  ['fake resolution input', input => { input.control.resolution = { decisions: [{ action: 'update_draft', bookingPolicy: { decisionStatus: 'selected' } }] }; }],
])('rejects %s without writes', async (_, mutate) => {
  const f = await seeded(), input = editInput(f); mutate(input); await rejectsWithoutWrite(f, input);
});

test.each([
  ['fake amount source', input => { input.control.interpretation.tasks[0].fieldEvidence.budgetAmount.quote = '2280'; }],
  ['fake decision source', input => { input.control.interpretation.tasks[0].currency.decisionEvidence.quote = '我批准CNY'; }],
  ['wrong task reference', input => { input.control.interpretation.tasks[0].taskRef.itemId = randomUUID(); }],
  ['stale task revision', input => { input.control.interpretation.tasks[0].taskRef.revision++; }],
  ['different original currency', input => { input.control.interpretation.tasks[0].currency.source = 'USD'; }],
])('actual resolver rejects %s without writes', async (_, mutate) => {
  const f = await seeded(), input = editInput(f); mutate(input); await rejectsWithoutWrite(f, input, 'AI_INVALID_RESULT');
});

test.each([
  ['no new selection', { current: '把原购物预算金额改成1800元，备注保留港币HKD。', approval: null }],
  ['omitted currency decision', { current: '把原购物预算金额改成1800元。', currency: false }],
])('rejects %s instead of keeping old selected approval', async (_, options) => {
  const f = await seeded(), input = editInput(f, options); await rejectsWithoutWrite(f, input);
});

test.each([
  ['declined', '把原购物预算金额改成1800元，不允许按人民币口径纳入预算。'],
  ['quoted approval', `把原购物预算金额改成1800元，只是引用「${APPROVAL}」，没有批准。`],
])('rejects a %s decision through real source validation', async (_, current) => {
  const f = await seeded(), input = editInput(f);
  input.control.semanticContext.userTurns[2] = current; input.control.interpretation.tasks[0].requestEvidence.quote = current;
  await rejectsWithoutWrite(f, input, 'AI_INVALID_RESULT');
});

test('old selected source cannot approve changed fields in a new turn', async () => {
  const f = await seeded(), input = editInput(f);
  input.control.interpretation.tasks[0].currency.decisionEvidence.sourceTurn = 1;
  await rejectsWithoutWrite(f, input);
});

test('other domain cannot borrow a budget selection even with a matching stored owner/version', async () => {
  const f = await seeded(), input = editInput(f); f.state().proposals[f.proposal.id].kind = 'todo.create';
  await rejectsWithoutWrite(f, input);
});

test('a manual version change is not silently normalized into the old semantic task', async () => {
  const f = await seeded(), input = editInput(f);
  const manual = await f.store.edit(USER, f.proposal.id, f.proposal.version, { notes: '手工修改；原币HKD' });
  const before = copy(f.state()), count = writes(f);
  await expect(f.store.editWithSemanticPolicy(USER, manual.id, manual.version, input.fields, input.control)).rejects.toMatchObject({ code: 'AI_PROPOSAL_CONFLICT' });
  expect(f.state()).toEqual(before); expect(writes(f)).toBe(count);
});

test('proposal ownership, cancellation and TTL remain hard gates for semantic edit', async () => {
  const f = await seeded(), input = editInput(f), count = writes(f);
  await expect(f.store.editWithSemanticPolicy('other-owner', f.proposal.id, f.proposal.version, input.fields, input.control)).rejects.toMatchObject({ code: 'AI_PROPOSAL_NOT_FOUND' });
  expect(writes(f)).toBe(count);
  const cancelled = await f.store.act(USER, f.proposal.id, f.proposal.version, 'discard');
  f.proposal = cancelled; await rejectsWithoutWrite(f, input);
  const expired = await seeded(), expiredInput = editInput(expired); expired.advance(15 * 60 * 1000);
  await rejectsWithoutWrite(expired, expiredInput, 'AI_PROPOSAL_EXPIRED');
});

test.each(['policy', 'task', 'request'])('%s expiry cannot renew an active proposal', async type => {
  const f = await seeded(), input = editInput(f);
  if (type === 'request') input.control.semanticContext.sentAt -= 15 * 60 * 1000;
  else {
    const task = input.control.semanticContext.previousState.tasks[0];
    task.expiresAt = f.now(); task.bookingPolicy.expiresAt = f.now();
    if (type === 'policy') {
      const payload = JSON.parse(f.state().proposals[f.proposal.id].payload); payload.bookingPolicy.expiresAt = f.now();
      f.state().proposals[f.proposal.id].payload = JSON.stringify(payload);
    }
  }
  await rejectsWithoutWrite(f, input);
});

test('CAS failure rolls back policy and field replacement; receipt failure rolls back executor effect', async () => {
  const f = await seeded(), input = editInput(f), before = copy(f.state()); f.fail('cas');
  await expect(edit(f, input)).rejects.toMatchObject({ code: 'AI_PROPOSAL_CONFLICT' }); expect(f.state()).toEqual(before);
  f.fail(null); const { proposal } = await edit(f, input);
  const reviewed = await f.store.act(USER, proposal.id, proposal.version, 'review'); f.fail('receipt');
  await expect(f.store.execute(USER, reviewed.id, reviewed.version)).rejects.toThrow('Isolated receipt save failed');
  expect(f.state().records).toHaveLength(0); expect((await f.store.get(USER, reviewed.id)).status).toBe('reviewed');
});
