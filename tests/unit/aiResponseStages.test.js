const { responseStage, QUERY_JSON_SCHEMA, QUERY_FINALIZE_PROMPT, validateQueryOutput } =
  require('../../src/modules/ai/service/conversation/responseStages');
const { buildTaskContext } = require('../../src/modules/ai/service/conversation/taskContext');
const { buildQueryTaskBindings } = require('../../src/modules/ai/service/query/queryTaskBindings');
const { KIND_FIELDS, OUTPUT_JSON_SCHEMA } = require('../../src/modules/ai/service/orchestration/v3Schema');

const actions = Object.keys(KIND_FIELDS);
const message = '找一下关于测试出游的预算情况。';
const today = '2026-11-15';
const queryTask = { version: 1, mode: 'query', subject: 'budget', targetDatasetId: 'budget-plans' };
const route = (text, hasVerifiedRead = false) => responseStage({ message: text, actions, hasVerifiedRead,
  taskContext: buildTaskContext({ message: text, today }),
  bindings: buildQueryTaskBindings({ message: text, today }) });
const packet = { kind: 'budget.create', fields: { title: '测试出游', budgetAmount: '2280' } };

function rejected(input) {
  try { validateQueryOutput(input); } catch (error) { return error; }
  throw new Error('Query operation packet was accepted');
}

test('small answer/chart and legacy null operation fields remain compatible', () => {
  const small = { answer: '本轮查询已保存的测试出游预算。', chart: null };
  expect(validateQueryOutput(small)).toMatchObject(small);
  expect(validateQueryOutput({ ...small, proposal: null, proposals: null, clarification: null, interpretation: null }))
    .toEqual(validateQueryOutput(small));
});

test.each([
  { proposal: packet },
  { proposals: [{ kind: 'transaction.create', fields: { amount: '10' } },
    { kind: 'transaction.create', fields: { amount: '20' } }] },
  { clarification: { items: [{ kind: 'transaction.create', fields: {} }] } },
  { interpretation: { version: 1, tasks: [{ ...packet, action: 'prepare',
    requestEvidence: { sourceTurn: 0, quote: '测试出游预算2280元' }, fieldEvidence: {} }] } },
])('query validation rejects non-null operations without stripping the original candidate: %j', extra => {
  const original = { answer: '查得预算2280元。', chart: null, ...extra };
  const before = structuredClone(original);
  expect(rejected(original).code).toBe('AI_ACTION_NOT_REQUESTED');
  expect(original).toEqual(before);
});

test('legacy original-task query is retained, but the same original reference cannot authorize preparation', () => {
  const task = { kind: 'budget.create', action: 'query', fields: {}, fieldEvidence: {},
    requestEvidence: { sourceTurn: 0, quote: '查询原预算草稿状态' },
    taskRef: { taskId: 'ae828418-a930-4aeb-a3c9-8a03890eaa69', revision: 1,
      itemId: '9d5f37d6-7e01-4b25-b687-73bd5541d6ae' } };
  const original = { answer: '请查看原预算草稿的当前状态。', chart: null,
    interpretation: { version: 1, tasks: [task] } };
  const before = structuredClone(original);
  expect(validateQueryOutput(original).interpretation).toEqual(original.interpretation);
  expect(rejected({ ...original, interpretation: { version: 1, tasks: [{ ...task, action: 'prepare' }] } }).code)
    .toBe('AI_ACTION_NOT_REQUESTED');
  expect(original).toEqual(before);
});

test('query schema and prompt offer only answer/chart, not business interpretation', () => {
  expect(Object.keys(QUERY_JSON_SCHEMA.properties).sort()).toEqual(['answer', 'chart']);
  expect(QUERY_JSON_SCHEMA.required).toEqual(['answer', 'chart']);
  expect(QUERY_JSON_SCHEMA.additionalProperties).toBe(false);
  expect(QUERY_JSON_SCHEMA.properties.chart).toEqual(OUTPUT_JSON_SCHEMA.properties.chart);
  expect(QUERY_FINALIZE_PROMPT).toContain('QUERY_FINALIZE');
  expect(QUERY_FINALIZE_PROMPT).toContain('不要返回interpretation');
});

test('natural Hong Kong lookup switches to query only after a server-verified read with all actions enabled', () => {
  expect(route(message)).toBe('business');
  expect(route(message, true)).toBe('query');
});

test('every binding must describe a query dataset and native preparation remains business', () => {
  expect(responseStage({ taskContext: queryTask, message, actions })).toBe('query');
  expect(responseStage({ taskContext: { ...queryTask, targetDatasetId: null }, message, actions })).toBe('business');
  expect(responseStage({ taskContext: { ...queryTask, mode: 'chat' }, message, actions })).toBe('business');
  expect(responseStage({ taskContext: queryTask, message, actions,
    bindings: [{ taskContext: queryTask }, { taskContext: { mode: 'record' } }] })).toBe('business');
  expect(responseStage({ taskContext: queryTask, message, actions, nativePrepared: true, hasVerifiedRead: true })).toBe('business');
  for (const mode of ['record', 'pending-supplement', 'pending-cancel']) {
    expect(responseStage({ taskContext: { ...queryTask, mode }, message, actions, hasVerifiedRead: true })).toBe('business');
  }
});

test.each([
  '查询测试出游预算；然后请新增待办，明天取快递。',
  '查询测试出游预算；然后请新增购物预算1500元。',
  '查询测试出游预算；然后请删除待办。',
])('explicit mixed query and mutation remains business even with query bindings: %s', text => {
  expect(responseStage({ taskContext: queryTask, bindings: [{ taskContext: queryTask }], message: text, actions, hasVerifiedRead: true })).toBe('business');
});

test.each([
  '查询标题为“新增待办”的测试出游预算。',
  '查询标题为“删除待办”的测试出游预算。',
  '查询标题为“新增测试出游预算”的预算情况。',
])('quoted operation phrases are data, not authorization: %s', text => {
  expect(responseStage({ taskContext: queryTask, message: text, actions })).toBe('query');
});
