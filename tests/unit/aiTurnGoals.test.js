const { createTurnGoals } = require('../../src/modules/ai/service/conversation/turnGoals');
const { queryGoals, explicitQueriesComplete } = require('../../src/modules/ai/service/claims/queryEvidenceGate');
const { buildTaskContext } = require('../../src/modules/ai/service/conversation/taskContext');
const { classifyCurrentTurn } = require('../../src/modules/ai/service/conversation/currentTurnIntent');
const { KIND_FIELDS } = require('../../src/modules/ai/service/orchestration/v3Schema');

const today = '2026-11-15';
const budgetMessage = '创建一个旅游预算';
const task = { version: 1, mode: 'query', subject: 'cards', metric: 'card-count', targetDatasetId: 'card-counts', cardTypes: [] };
const cardGoals = () => queryGoals({ taskContext: task, message: '查询银行卡数量' });
const budget = options => createTurnGoals({ actions: ['budget.create'], message: budgetMessage, ...options });
const state = controller => controller.snapshot();
const prepared = controller => controller.markPrepare('budget.create', { status: 'prepared', ref: 'server-budget' });

test('empty goals do not manufacture completion or prepare rights', () => {
  const controller = createTurnGoals();
  expect(state(controller)).toMatchObject({ goals: [], complete: false, settled: false, unresolved: [] });
  expect(controller.canFinalizePrepared()).toBe(false);
  expect(controller.markPrepare('budget.create', { status: 'prepared' })).toBe(false);
  expect(controller.markMemory('memory_write', { status: 'saved' })).toBe(false);
  expect(controller.allowedAfterPrepare('query_data')).toBe(false);
});

test('single validated budget stops without unrequested memory or transport work', () => {
  const controller = budget();
  expect(controller.canFinalizePrepared()).toBe(false);
  expect(state(controller).goals).toEqual([{ id: 'tg_1', family: 'prepare', kind: 'budget.create', status: 'pending' }]);
  expect(prepared(controller)).toBe(true);
  expect(controller.canFinalizePrepared()).toBe(true);
  expect(state(controller)).toMatchObject({ complete: true, settled: true, unresolved: [] });
  for (const tool of ['memory_write', 'memory_read', 'query_data', 'list_choices', 'calculate', 'prepare_budget',
    'budget.create', 'request_authorization', 'web_search', 'transport_retry', 'unknown']) {
    expect(controller.allowedAfterPrepare(tool)).toBe(false);
  }
});

test('query-only cannot create or finalize a preparation, even with every registered action enabled', () => {
  const message = '查询银行卡数量';
  const controller = createTurnGoals({ message, queryGoals: cardGoals(), taskContext: task, actions: Object.keys(KIND_FIELDS) });
  expect(state(controller).goals.map(goal => goal.family)).toEqual(['query']);
  expect(prepared(controller)).toBe(false);
  expect(controller.allowedAfterPrepare('prepare_budget')).toBe(false);
  expect(controller.allowedAfterPrepare('query_data')).toBe(true);
  controller.setQueriesComplete(true);
  expect(state(controller).complete).toBe(true);
  expect(controller.canFinalizePrepared()).toBe(false);
});

test('query IDs and apparent coverage never stand in for queryEvidenceGate completion', () => {
  const controller = budget({ queryGoals: [...cardGoals(), ...cardGoals()] });
  prepared(controller);
  controller.markQuery('q_fresh', { rowsComplete: true, summaryComplete: true });
  controller.markQuery('q_other', { rowsComplete: true });
  expect(state(controller)).toMatchObject({ queriesComplete: false, settled: false, complete: false });
  expect(state(controller).goals.filter(goal => goal.family === 'query').every(goal => goal.status === 'pending')).toBe(true);
  expect(controller.canFinalizePrepared()).toBe(false);
  expect(controller.setQueriesComplete('true')).toBe(false);
  expect(controller.setQueriesComplete(true)).toBe(true);
  expect(controller.canFinalizePrepared()).toBe(true);
});

test('caller computes the actual completion verdict from existing queryEvidenceGate', () => {
  const goals = cardGoals(), inputs = new Map();
  const dataset = { datasetId: 'card-counts', domain: 'card', rows: [], queryMeta: {
    queryId: 'q_cards', filters: { direction: 'both', cardTypes: [] }, returnedRowCount: 0, rowsComplete: true,
  } };
  const controller = budget({ queryGoals: goals });
  const verdict = datasets => explicitQueriesComplete({ goals, taskContext: task, message: '查询银行卡数量', datasets, queryInputs: inputs, today });
  prepared(controller);
  controller.markQuery(dataset.queryMeta.queryId, dataset.queryMeta);
  controller.setQueriesComplete(verdict([dataset]));
  expect(controller.canFinalizePrepared()).toBe(false);
  inputs.set('q_cards', { datasetId: 'card-counts', limit: 100 });
  controller.setQueriesComplete(verdict([dataset]));
  expect(controller.canFinalizePrepared()).toBe(true);
});

test('current query task without a dataset binding conservatively retains a read goal', () => {
  const controller = budget({ taskContext: { ...task, targetDatasetId: undefined } });
  prepared(controller);
  expect(controller.canFinalizePrepared()).toBe(false);
  expect(controller.allowedAfterPrepare('query_data')).toBe(true);
  expect(state(controller).goals.filter(goal => goal.family === 'query')).toHaveLength(1);
});

test('mixed query, prepare, memory continues only unfinished requested families', () => {
  const controller = budget({ queryGoals: cardGoals(), memoryOperation: 'write' });
  prepared(controller);
  expect(controller.canFinalizePrepared()).toBe(false);
  expect(controller.allowedAfterPrepare('prepare_budget')).toBe(false);
  expect(controller.allowedAfterPrepare('memory_write')).toBe(true);
  expect(controller.allowedAfterPrepare('memory_read')).toBe(true); // prerequisite revision read
  expect(controller.allowedAfterPrepare('memory_delete')).toBe(false);
  expect(controller.allowedAfterPrepare('query_data')).toBe(true);
  expect(controller.allowedAfterPrepare('calculate')).toBe(true); // actual numeric-source gate remains caller-owned
  expect(controller.allowedAfterPrepare('web_search')).toBe(false);
  expect(controller.markMemory('memory_write', { status: 'saved' })).toBe(true);
  expect(controller.allowedAfterPrepare('memory_write')).toBe(false);
  expect(controller.canFinalizePrepared()).toBe(false);
  controller.setQueriesComplete(true);
  expect(controller.allowedAfterPrepare('query_data')).toBe(false);
  expect(controller.allowedAfterPrepare('calculate')).toBe(false);
  expect(controller.canFinalizePrepared()).toBe(true);
  expect(state(controller).complete).toBe(true);
});

test('queries finishing first do not drop unfinished preparation or memory', () => {
  const controller = budget({ queryGoals: cardGoals(), memoryOperation: 'read' });
  controller.setQueriesComplete(true);
  expect(state(controller).settled).toBe(false);
  expect(controller.allowedAfterPrepare('prepare_budget')).toBe(true);
  expect(controller.allowedAfterPrepare('memory_read')).toBe(true);
  expect(controller.allowedAfterPrepare('memory_write')).toBe(false);
  prepared(controller);
  expect(controller.canFinalizePrepared()).toBe(false);
  controller.markMemory('memory_read', { content: 'actual read' }, 'succeeded');
  expect(controller.canFinalizePrepared()).toBe(true);
});

test.each(['write', 'delete', 'read', 'search', 'list'])('an attempted %s memory request is not fulfillment', operation => {
  const controller = budget({ memoryOperation: operation });
  prepared(controller);
  expect(controller.markMemory(`memory_${operation}`, {}, 'attempted')).toBe(false);
  expect(controller.markMemory(`memory_${operation}`, {}, undefined)).toBe(false);
  expect(state(controller).unresolved).toEqual([expect.objectContaining({ family: 'memory', status: 'pending' })]);
  expect(controller.canFinalizePrepared()).toBe(false);
});

test.each(['read', 'search', 'list'])('%s memory success needs an explicit actual server outcome', operation => {
  const controller = createTurnGoals({ memoryOperation: operation });
  expect(controller.markMemory(`memory_${operation}`, {}, 'succeeded')).toBe(true);
  expect(state(controller)).toMatchObject({ complete: true, unresolved: [] });
  expect(controller.markMemory(`memory_${operation}`, {}, 'succeeded')).toBe(false);
});

test('prerequisite memory reads do not fulfill writes, and wrong mutations never count', () => {
  const controller = budget({ memoryOperation: 'write' });
  prepared(controller);
  expect(controller.markMemory('memory_read', { content: 'old record' }, 'succeeded')).toBe(false);
  expect(controller.markMemory('memory_delete', { deleted: true }, 'succeeded')).toBe(false);
  expect(controller.markMemory('memory_write', {}, 'succeeded')).toBe(false);
  expect(controller.markMemory('memory_write', { status: 'saved', partialDeleted: true })).toBe(false);
  expect(controller.canFinalizePrepared()).toBe(false);
  expect(controller.markMemory('memory_write', { saved: true, changed: false }, 'succeeded')).toBe(true);
  expect(controller.canFinalizePrepared()).toBe(true);
});

test('explicit delete needs a deletion receipt, including validated partial deletion', () => {
  const controller = createTurnGoals({ memoryOperation: 'delete' });
  expect(controller.allowedAfterPrepare('memory_write')).toBe(true);
  expect(controller.markMemory('memory_write', { status: 'saved' })).toBe(false);
  expect(controller.markMemory('memory_read', {}, 'succeeded')).toBe(false);
  expect(controller.markMemory('memory_write', { saved: true, partialDeleted: true, changed: false })).toBe(false);
  expect(controller.markMemory('memory_write', { saved: true, partialDeleted: true, changed: true })).toBe(true);
  expect(state(controller).complete).toBe(true);
  const full = createTurnGoals({ memoryOperation: 'delete' });
  expect(full.markMemory('memory_delete', { status: 'deleted' })).toBe(true);
});

test.each(['error', 'failed', 'blocked', 'needs_input'])('memory %s settles honestly without false fulfillment or replay', status => {
  const controller = budget({ memoryOperation: 'write' });
  prepared(controller);
  expect(controller.markMemory('memory_write', { status })).toBe(true);
  const outcome = status === 'needs_input' ? status : 'blocked';
  expect(state(controller)).toMatchObject({ settled: true, complete: false,
    unresolved: [expect.objectContaining({ family: 'memory', status: outcome })] });
  expect(controller.canFinalizePrepared()).toBe(true);
  expect(controller.allowedAfterPrepare('memory_write')).toBe(false);
  expect(controller.markMemory('memory_write', { saved: true })).toBe(false);
});

test('error beats apparent successful memory receipt and preserves unfinished query', () => {
  const controller = budget({ memoryOperation: 'write', queryGoals: cardGoals() });
  prepared(controller);
  controller.markMemory('memory_write', { status: 'saved', error: 'server failure' });
  expect(state(controller).unresolved.map(goal => goal.status)).toEqual(['pending', 'blocked']);
  expect(controller.canFinalizePrepared()).toBe(false);
  controller.setQueriesComplete(true);
  expect(controller.canFinalizePrepared()).toBe(true);
  expect(state(controller).complete).toBe(false);
});

test.each(['blocked', 'needs_input'])('query %s remains unresolved but allows honest finalization after prepare', status => {
  const controller = budget({ queryGoals: cardGoals() });
  prepared(controller);
  expect(controller.setQueriesComplete(false, status)).toBe(true);
  expect(state(controller)).toMatchObject({ settled: true, complete: false, queriesComplete: false,
    unresolved: [expect.objectContaining({ family: 'query', status })] });
  expect(controller.canFinalizePrepared()).toBe(true);
  expect(controller.allowedAfterPrepare('query_data')).toBe(false);
});

test.each(['blocked', 'needs_input'])('prepare %s is unresolved and is not a validated prepared goal', status => {
  const controller = budget();
  expect(controller.markPrepare('budget.create', { status })).toBe(true);
  expect(state(controller)).toMatchObject({ settled: true, complete: false,
    unresolved: [expect.objectContaining({ family: 'prepare', status })] });
  expect(controller.canFinalizePrepared()).toBe(false);
  expect(prepared(controller)).toBe(false);
});

test('one prepared action cannot hide another pending action', () => {
  const controller = createTurnGoals({ actions: ['budget.create', 'todo.create'], message: '请创建旅游预算并且新增买菜待办' });
  expect(state(controller).goals).toHaveLength(2);
  prepared(controller);
  expect(controller.canFinalizePrepared()).toBe(false);
  expect(controller.allowedAfterPrepare('todo.create')).toBe(true);
  controller.markPrepare('todo.create', { status: 'needs_input' });
  expect(controller.canFinalizePrepared()).toBe(true);
  expect(state(controller).complete).toBe(false);
});

test('preparation marks require a requested enabled kind and a validated status', () => {
  const controller = budget();
  expect(controller.markPrepare('todo.create', { status: 'prepared' })).toBe(false);
  expect(controller.markPrepare('budget.create', { status: 'fulfilled' })).toBe(false);
  expect(controller.markPrepare('budget.create', { status: 'attempted' })).toBe(false);
  expect(controller.markPrepare('budget.create', { status: 'prepared', ref: {} })).toBe(false);
  expect(state(controller).goals[0].status).toBe('pending');
  const disabled = createTurnGoals({ actions: ['sql.execute', 'unknown'], message: budgetMessage });
  expect(state(disabled).goals).toEqual([]);
});

test.each([
  ['todo.create', '明天取快递', null], ['transaction.create', '午饭花了32元', null], ['budget.create', budgetMessage, null],
  ['todo.delete', '删除取快递待办', 'todo'], ['card.metadata', '把信用卡别名改成生活卡', 'cards'],
  ['diary.create', '整理今天的工作日记', null], ['fixedAsset.restore', '恢复回收站里的固定资产电脑', 'fixedAsset'],
  ['fund.returnBatch', '登记收益\n2026-11-04 -0.8658', null], ['system.backup', '帮我备份系统数据库', null],
])('registered %s goal uses the established V3 gate: %s', (kind, message, subject) => {
  const controller = createTurnGoals({ actions: [kind], message, taskContext: { subject } });
  expect(state(controller).goals).toEqual([{ id: 'tg_1', family: 'prepare', kind, status: 'pending' }]);
});

test.each([
  ['budget.create', '不要创建旅游预算'], ['todo.delete', '查看已删除待办'],
  ['todo.create', '查看待办'], ['system.backup', '查看备份记录'], ['todo.create', '明天取快递吗？'],
  ['diary.create', '记住：整理今天的工作日记'], ['todo.create', '记住：以后新增待办都不要提醒'],
])('read-only, negated, quoted or memory-body %s intent does not add preparation: %s', (kind, message) => {
  const controller = createTurnGoals({ message, actions: [kind], taskContext: { subject: 'todo' } });
  expect(state(controller).goals).toEqual([]);
});

test('uses existing currentTurnIntent boundary and only caller-declared current memory operation', () => {
  const message = '记住：以后用人民币。同时创建一个旅游预算';
  const intent = classifyCurrentTurn(message);
  expect(intent.memoryOperation).toBe('write');
  const controller = budget({ message, memoryOperation: intent.memoryOperation });
  expect(state(controller).goals.map(goal => goal.family)).toEqual(['memory', 'prepare']);
  expect(state(budget({ message })).goals.map(goal => goal.family)).toEqual(['prepare']);
  expect(state(budget({ memoryOperation: 'unknown' })).goals.map(goal => goal.family)).toEqual(['prepare']);
});

test('established taskContext carries server domain disambiguation without broad parsing', () => {
  const message = '删除取快递待办';
  const taskContext = buildTaskContext({ message, today });
  const controller = createTurnGoals({ message, taskContext, actions: ['todo.delete', 'card.metadata'] });
  expect(taskContext.subject).toBe('todo');
  expect(state(controller).goals.map(goal => goal.kind)).toEqual(['todo.delete']);
  const ambiguous = createTurnGoals({ message: '设置一个旅游预算', actions: ['budget.create', 'card.metadata'] });
  expect(state(ambiguous).goals.map(goal => goal.kind)).toEqual(['budget.create']);
});

test('trusted server targets supplement ambiguous same-domain gates and do not bypass registration or intent', () => {
  const controller = createTurnGoals({ message: '把待办改成已完成', actions: ['todo.update', 'todo.complete', 'sql.execute'],
    taskContext: { prepareTargets: [{ kind: 'todo.complete', ref: 'server-todo' }, { kind: 'sql.execute', ref: 'bad' }] } });
  expect(state(controller).goals).toEqual([{ id: 'tg_1', family: 'prepare', kind: 'todo.complete', targetRef: 'server-todo', status: 'pending' }]);
  expect(controller.markPrepare('todo.update', { status: 'prepared', ref: 'server-todo' })).toBe(false);
  expect(controller.markPrepare('todo.complete', { status: 'prepared', ref: 'wrong-todo' })).toBe(false);
  expect(controller.markPrepare('todo.complete', { status: 'prepared' })).toBe(false);
  expect(controller.markPrepare('todo.complete', { status: 'prepared', ref: 'server-todo' })).toBe(true);
  const denied = createTurnGoals({ message: '不要删除待办', actions: ['todo.delete'],
    taskContext: { prepareTargets: [{ kind: 'todo.delete', ref: 'server-todo' }] } });
  expect(state(denied).goals).toEqual([]);
});

test('counts and stable IDs come from explicit server bindings; done effects never replay', () => {
  const targets = ['first', 'second'].map(ref => ({ kind: 'budget.create', ref }));
  const controller = budget({ actions: ['budget.create', 'budget.create'],
    taskContext: { prepareTargets: [targets[0], targets[0], targets[1]] } });
  const initial = state(controller).goals;
  expect(initial).toHaveLength(2);
  expect(controller.markPrepare('budget.create', { status: 'prepared' })).toBe(false);
  expect(controller.markPrepare('budget.create', { status: 'prepared', ref: 'first' })).toBe(true);
  expect(controller.markPrepare('budget.create', { status: 'prepared', ref: 'first' })).toBe(false);
  expect(controller.canFinalizePrepared()).toBe(false);
  expect(controller.allowedAfterPrepare('prepare_budget')).toBe(true);
  expect(controller.markPrepare('budget.create', { status: 'prepared', ref: 'second' })).toBe(true);
  expect(controller.canFinalizePrepared()).toBe(true);
  expect(state(controller).goals.map(goal => goal.id)).toEqual(initial.map(goal => goal.id));
  expect(controller.markPrepare('budget.create', { status: 'prepared', ref: 'second' })).toBe(false);
});

test('controller and snapshots isolate caller objects and omit raw messages, model goals and receipt content', () => {
  const bindings = cardGoals(), targets = [{ kind: 'budget.create', ref: 'server-target' }];
  const controller = budget({ queryGoals: bindings, taskContext: { prepareTargets: targets }, memoryOperation: 'read',
    requestedGoals: [{ family: 'transport' }] });
  const coverage = { rowsComplete: true, returnedRowCount: 4, content: 'private evidence', rows: ['private row'] };
  controller.markQuery('q_record', coverage);
  coverage.rowsComplete = false;
  targets[0].ref = 'changed';
  bindings[0].task.targetDatasetId = 'changed';
  const snapshot = state(controller);
  snapshot.goals[0].status = 'fulfilled';
  snapshot.unresolved[0].status = 'fulfilled';
  snapshot.queries[0].coverage.rowsComplete = false;
  snapshot.goals.push({ family: 'transport', status: 'prepared' });
  expect(state(controller).goals).toHaveLength(3);
  expect(state(controller).goals[0].status).toBe('pending');
  expect(state(controller).goals[2].targetRef).toBe('server-target');
  expect(state(controller).queries).toEqual([{ queryId: 'q_record', coverage: { rowsComplete: true, returnedRowCount: 4 } }]);
  expect(JSON.stringify(state(controller))).not.toMatch(/private|创建|changed|transport/);
  expect(Object.isFrozen(controller)).toBe(true);
});

test('bounded opaque goals fail closed instead of truncating declared obligations', () => {
  const controller = createTurnGoals({ queryGoals: Array.from({ length: 16 }, () => ({})) });
  expect(state(controller).goals).toHaveLength(16);
  expect(new Set(state(controller).goals.map(goal => goal.id)).size).toBe(16);
  expect(() => createTurnGoals({ queryGoals: Array.from({ length: 17 }, () => ({})) })).toThrow(RangeError);
  expect(() => budget({ queryGoals: Array.from({ length: 16 }, () => ({})) })).toThrow(RangeError);
  expect(() => createTurnGoals({ queryGoals: Array.from({ length: 16 }, () => ({})), memoryOperation: 'read' })).toThrow(RangeError);
  expect(() => createTurnGoals({ queryGoals: {} })).toThrow(TypeError);
  expect(() => budget({ taskContext: { prepareTargets: {} } })).toThrow(TypeError);
});

test('read ledger is bounded, deduplicated and inert on completion', () => {
  const controller = createTurnGoals({ queryGoals: [{}] });
  expect(controller.markQuery('')).toBe(false);
  expect(controller.markQuery('q'.repeat(129))).toBe(false);
  for (let index = 0; index < 16; index++) expect(controller.markQuery(`q_${index}`, { returnedRowCount: index })).toBe(true);
  expect(controller.markQuery('q_overflow')).toBe(false);
  expect(controller.markQuery('q_0', { returnedRowCount: -1, matchedRowCount: NaN, rowsComplete: 'true' })).toBe(true);
  expect(state(controller).queries).toHaveLength(16);
  expect(state(controller).queries[0].coverage).toEqual({});
  expect(state(controller).queriesComplete).toBe(false);
});
