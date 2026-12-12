const { createToolRegistry, toolRegistry } = require('../../src/modules/ai/service/orchestration/toolRegistry');
const definition = name => ({ type: 'function', function: { name, parameters: { type: 'object', additionalProperties: false } } });
const family = (overrides = {}) => ({ id: 'test', definitions: [definition('unit_tool')], matches: name => name === 'unit_tool',
  validate: () => {}, access: 'read', effect: 'read', ...overrides });

test.each([
  { definitions: [definition('unit_tool'), definition('unit_tool')] },
  { matches: () => false }, { validate: null }, { effect: null },
  { definitions: [{ type: 'function', function: { name: 'unit_tool', parameters: {} } }] },
])('startup rejects incomplete or ambiguous wiring: %j', overrides => {
  expect(() => createToolRegistry([family(overrides)])).toThrow();
});
test('overlapping classifiers cannot claim the same definition', () => {
  expect(() => createToolRegistry([family(), family({ id: 'other', definitions: [] })])).toThrow(/classifier mismatch/);
});
test('published tools route to the registered execution family; a missing executor stops startup', async () => {
  const handlers = Object.fromEntries(['business', 'context', 'budget-prepare', 'calculate', 'authorization', 'search'].map(name => [name, jest.fn((tool, args) => ({ tool, args }))]));
  const dispatch = toolRegistry.dispatcher(handlers, { open: true, searchEnabled: true });
  for (const entry of toolRegistry.entries()) {
    expect(dispatch(entry.name, { value: entry.name })).toEqual({ tool: entry.name, args: { value: entry.name } });
    expect(handlers[entry.family]).toHaveBeenCalledWith(entry.name, { value: entry.name }, undefined);
  }
  delete handlers.search;
  expect(() => toolRegistry.dispatcher(handlers)).toThrow(/execution family missing/);
});
test('native budget preparation publishes its schema and routes through the actual budget-prepare handler', () => {
  const { validateBudgetPrepareTool } = require('../../src/modules/ai/service/business/budgetPrepareTools');
  const entry = toolRegistry.resolve('prepare_budget');
  expect(entry).toMatchObject({ family: 'budget-prepare', access: 'operate', effect: 'prepare-input', validate: validateBudgetPrepareTool });
  const published = toolRegistry.definitions().find(tool => tool.function.name === 'prepare_budget');
  expect(published).toBeDefined();
  expect(published.function.parameters.additionalProperties).toBe(false);
  expect(published.function.parameters.properties.bookingChoice.enum).toEqual(['native', 'CNY', 'CNY_if_unsupported']);
  const args = { title: '2026-11 测试出游-购物预算', budgetType: '买', budgetAmount: '1500', cycle: '月', planDate: '2026-11-20',
    sourceRef: 'bsrc_0123456789abcdef', originalCurrency: 'HKD', bookingChoice: 'CNY_if_unsupported' };
  expect(entry.validate('prepare_budget', args)).toEqual(args);
  expect(() => entry.validate('prepare_budget', { ...args, budgetType: '购物' })).toThrow();
  const handlers = Object.fromEntries(['business', 'context', 'budget-prepare', 'calculate', 'authorization', 'search']
    .map(name => [name, jest.fn((tool, input) => ({ tool, args: input }))]));
  const call = { id: 'fixture_native_budget_call' };
  expect(toolRegistry.dispatcher(handlers)('prepare_budget', args, call)).toEqual({ tool: 'prepare_budget', args });
  expect(handlers['budget-prepare']).toHaveBeenCalledTimes(1);
  expect(handlers['budget-prepare']).toHaveBeenCalledWith('prepare_budget', args, call);
  expect(handlers.business).not.toHaveBeenCalled();
  delete handlers['budget-prepare'];
  expect(() => toolRegistry.dispatcher(handlers)).toThrow(/execution family missing: budget-prepare/);
});
test('disabled search, legacy authorization and unregistered tools never reach an executor', () => {
  const execute = jest.fn();
  const dispatch = toolRegistry.dispatcher(Object.fromEntries(['business', 'context', 'budget-prepare', 'calculate', 'authorization', 'search'].map(name => [name, execute])));
  for (const name of ['web_search', 'request_authorization', 'unregistered']) expect(() => dispatch(name, {})).toThrow(expect.objectContaining({ code: 'AI_TOOL_DENIED' }));
  expect(execute).not.toHaveBeenCalled();
});
