'use strict';
// Real definitions/Joi descriptors, with every external execution boundary blocked.
jest.mock('../../src/common/config/db', () => ({ execute: jest.fn(() => { throw new Error('DB forbidden'); }), getConnection: jest.fn(() => { throw new Error('DB forbidden'); }) }));
jest.mock('mysql2/promise', () => ({ createPool: jest.fn(() => { throw new Error('MySQL forbidden'); }) }));
jest.mock('axios', () => ({ post: jest.fn(() => { throw new Error('Provider forbidden'); }) }));
const Joi = require('joi');
const actions = require('../../src/common/services/aiBusinessActions');
const { draftEditSchema } = require('../../src/modules/ai/service/business/validation');
const { KIND_FIELDS, OUTPUT_JSON_SCHEMA } = require('../../src/modules/ai/service/orchestration/v3Schema');
const { BUSINESS_ACTION_CONTRACT_VERSION, BUSINESS_ACTION_KINDS, RISK_LEVELS, getBusinessActionContract: get, modelActionSchema: schema } = require('../../src/modules/ai/service/business/businessActionContracts');
const NOW = Date.parse('2026-11-15T16:30:00Z');
const remap = key => ({ targetId: 'targetRef', fundId: 'fundRef', categoryId: 'categoryRef', accountId: 'accountRef' }[key] || key);
const fields = kind => schema(kind).properties.fields;
const actual = kind => kind === 'transaction.create' ? draftEditSchema.describe().keys.fields.keys
  : Object.fromEntries(Object.entries(actions.definitions[kind].fields).map(([key, value]) => [key, value.describe()]));
function assertClosed(node) {
  if (node.properties) { expect(node.additionalProperties).toBe(false); Object.values(node.properties).forEach(assertClosed); }
  if (node.items) assertClosed(node.items);
}
function assertFrozen(node) {
  if (node && typeof node === 'object') { expect(Object.isFrozen(node)).toBe(true); Object.values(node).forEach(assertFrozen); }
}
function matches(node, value) {
  const types = Array.isArray(node.type) ? node.type : [node.type];
  if (value === null) return types.includes('null') && (!node.enum || node.enum.includes(null));
  const type = Array.isArray(value) ? 'array' : typeof value;
  if (!types.includes(type) && !(type === 'number' && Number.isInteger(value) && types.includes('integer'))) return false;
  if (node.enum && !node.enum.includes(value)) return false;
  if (type === 'string' && ((node.pattern && !new RegExp(node.pattern).test(value)) || value.length < (node.minLength || 0) || value.length > (node.maxLength ?? Infinity))) return false;
  if (type === 'number' && (value < (node.minimum ?? -Infinity) || value > (node.maximum ?? Infinity) || value <= (node.exclusiveMinimum ?? -Infinity))) return false;
  if (type === 'array' && (value.length < (node.minItems || 0) || value.length > (node.maxItems ?? Infinity) || !value.every(entry => matches(node.items, entry)))) return false;
  if (type === 'object' && ((node.required || []).some(key => !Object.hasOwn(value, key)) || Object.entries(value).some(([key, entry]) => !node.properties[key] || !matches(node.properties[key], entry)))) return false;
  return true;
}

test('closed registry covers exactly the current 17 kinds, independently including native transaction', () => {
  expect(BUSINESS_ACTION_CONTRACT_VERSION).toBe(1);
  expect(BUSINESS_ACTION_KINDS).toEqual(Object.keys(KIND_FIELDS));
  expect(BUSINESS_ACTION_KINDS).toHaveLength(17);
  expect(Object.keys(actions.definitions)).toHaveLength(16);
  expect(get('transaction.create').source).toBe('validation.draftEditSchema.fields');
  expect(RISK_LEVELS).toEqual(['low', 'medium', 'high', 'critical']);
  expect(new Set(BUSINESS_ACTION_KINDS.map(kind => get(kind).risk))).toEqual(new Set(RISK_LEVELS));
});
test.each(BUSINESS_ACTION_KINDS)('%s preserves source required fields, field types/enums/limits and ref-only model keys', kind => {
  const contract = get(kind), source = actual(kind), output = fields(kind);
  const required = kind === 'transaction.create' ? Object.keys(source).filter(key => source[key].flags?.presence === 'required') : actions.definitions[kind].required;
  expect(contract.required).toEqual(required);
  expect(contract.writableFields).toEqual(Object.keys(source));
  expect(Object.keys(contract.fields)).toEqual(Object.keys(source));
  const modelKeys = kind === 'fixedAsset.create' ? ['info', 'buyPrice'] : KIND_FIELDS[kind];
  expect(contract.modelFields).toEqual(modelKeys);
  expect(output.required).toEqual(modelKeys);
  expect(Object.keys(output.properties)).toEqual(modelKeys);
  expect(contract.modelRequired).toEqual(required.map(remap).filter(key => modelKeys.includes(key)));
  expect(schema(kind).required).toEqual(['kind', 'fields']);
  expect(schema(kind).properties.kind.enum).toEqual([kind]);
  assertClosed(schema(kind));
  for (const [key, desc] of Object.entries(source)) {
    const native = contract.fields[key], model = output.properties[remap(key)];
    const integer = desc.type === 'number' && (desc.rules?.some(rule => rule.name === 'integer') || desc.flags?.only && desc.allow.every(Number.isInteger));
    expect(Array.isArray(native.type) ? native.type[0] : native.type).toBe(integer ? 'integer' : desc.type);
    if (desc.flags?.only) { expect(native.enum).toEqual(desc.allow); if (model) expect(model.enum).toEqual([...new Set([...desc.allow, null])]); }
    for (const rule of desc.rules || []) {
      if (['max', 'min'].includes(rule.name)) {
        const limitKey = desc.type === 'string' ? `${rule.name}Length` : desc.type === 'array' ? `${rule.name}Items` : rule.name === 'min' ? 'minimum' : 'maximum';
        expect(native[limitKey]).toBe(rule.args.limit);
      }
      if (rule.name === 'pattern') expect(native.pattern).toBe(rule.args.regex.slice(1, -1));
    }
    if (model) { expect(model.type).toContain('null'); expect(matches(model, null)).toBe(true); }
  }
  for (const raw of ['targetId', 'fundId', 'categoryId', 'accountId']) expect(output.properties).not.toHaveProperty(raw);
});
test.each(BUSINESS_ACTION_KINDS)('%s is immutable advisory preparation metadata, never an execution or grant', kind => {
  const contract = get(kind);
  expect(contract).toMatchObject({ effect: 'prepare-input', formalExecution: 'original-executor-review', availabilityMeaning: 'catalog-capability-not-runtime-grant', riskMeaning: 'domain-safeguards-not-permission',
    available: kind === 'fixedAsset.create' ? 'prefill' : true, review: { required: true, completionEvidence: 'original-persisted-receipt-only' } });
  expect(RISK_LEVELS).toContain(contract.risk);
  for (const key of ['execute', 'SQL', 'grant', 'authorized', 'formalWriteEnabled', 'receipt', 'committed', 'completed']) expect(contract).not.toHaveProperty(key);
  expect(contract.safeguards.length).toBeGreaterThan(0);
  assertFrozen(contract); assertFrozen(schema(kind));
});
test('fixed asset creation remains two-field prefill, never legacy financial model initialization', () => {
  const contract = get('fixedAsset.create');
  expect(contract.required).toEqual(['info', 'tag', 'buyPrice', 'useYears', 'residualRate', 'buyDate']);
  expect(contract.unavailableReason).toBe(actions.definitions['fixedAsset.create'].unavailable);
  expect(fields('fixedAsset.create').required).toEqual(['info', 'buyPrice']);
  expect(schema('fixedAsset.create', { prefillOnly: true })).toEqual(schema('fixedAsset.create'));
  expect(() => schema('fixedAsset.create', { prefillOnly: false })).toThrow('prefill mode');
  expect(() => schema('budget.create', { prefillOnly: true })).toThrow('prefill mode');
  expect(() => schema('budget.create', { prefillOnly: 'false' })).toThrow('prefill mode');
  const legacy = OUTPUT_JSON_SCHEMA.properties.proposal.anyOf.find(item => item.properties?.kind.enum[0] === 'fixedAsset.create');
  expect(Object.keys(legacy.properties.fields.properties)).toEqual(contract.modelFields);
  expect(contract.fields.useYears).toMatchObject({ type: 'number', exclusiveMinimum: 0, maximum: 100 });
  expect(contract.fields.residualRate).toMatchObject({ type: 'number', minimum: 0, maximum: 100 });
});
test('money scales are separate from currency; fund is signed daily return including zero at four decimals', () => {
  expect(get('transaction.create').precision.amount).toMatchObject({ scale: 2, maxIntegerDigits: 10, signed: false, allowZero: false });
  expect(get('transaction.create').nativePrecision.amount.scale).toBe(4);
  expect(get('transaction.create').modelPrecision.amount.scale).toBe(2);
  expect(matches(get('transaction.create').fields.amount, '39.9099')).toBe(true);
  expect(matches(fields('transaction.create').properties.amount, '39.9099')).toBe(false);
  expect(matches(fields('transaction.create').properties.amount, '39.91')).toBe(true);
  expect(fields('transaction.create').properties.currency.enum).toEqual(['CNY', null]);
  expect(get('budget.create').precision.budgetAmount).toMatchObject({ scale: 2, signed: false, allowZero: false });
  expect(get('fixedAsset.create').precision.buyPrice.scale).toBe(2);
  expect(get('fund.returnBatch').precision['entries.amount']).toMatchObject({ scale: 4, maxIntegerDigits: 6, signed: true, allowZero: true, rounding: 'reject-excess-precision' });
  expect(get('fund.returnBatch').currency.basis).toBe('unverified-no-currency-field');
  const entry = fields('fund.returnBatch').properties.entries;
  expect(entry).toMatchObject({ minItems: 1, maxItems: 31, items: { required: ['date', 'amount'], additionalProperties: false } });
  const amount = entry.items.properties.amount;
  for (const value of ['+12.5000', '-12.5000', '0', '0.0000', '-0.0000', '999999.9999']) {
    expect(matches(amount, value)).toBe(true);
    expect(() => actions.normalizeBusinessFields('fund.returnBatch', { fundId: 'fund-a', entries: [{ date: '2026-11-15', amount: value }] }, { now: NOW })).not.toThrow();
  }
  for (const value of ['1.00001', '1000000', '1e3', '.5', '01.00']) expect(matches(amount, value)).toBe(false);
  expect(matches(entry, [])).toBe(false); expect(matches(entry, Array(32).fill({ date: '2026-11-15', amount: '0' }))).toBe(false);
  expect(matches(entry, [{ date: '2026-11-15', amount: null }])).toBe(false);
  expect(get('fund.returnBatch').safeguards).toContain('signed-daily-return-delta-not-unit-net-value');
});
test('positive money still rejects zero through original customs, not a fabricated string schema promise', () => {
  for (const kind of ['budget.create', 'fixedAsset.create']) {
    const key = kind === 'budget.create' ? 'budgetAmount' : 'buyPrice';
    const moneySchema = fields(kind).properties[key];
    expect(matches(moneySchema, '39.91')).toBe(true);
    expect(matches(moneySchema, '39.9099')).toBe(false);
    expect(matches(moneySchema, '-1')).toBe(false);
    expect(() => actions.normalizeBusinessFields(kind, { [key]: '0' }, { now: NOW })).toThrow();
  }
});
test('defaults describe only real normalization, not schema defaults or missing-field auto-completion', () => {
  expect(get('todo.create').defaults).toEqual({ priority: 2, needRemind: false, remindDays: 0, isRecurring: false });
  expect(actions.normalizeBusinessFields('todo.create', {}).fields).toEqual(get('todo.create').defaults);
  expect(get('diary.create').defaults.date).toEqual({ strategy: 'current-day', timeZone: 'Asia/Shanghai', acceptsTodayLiteral: true });
  const diary = actions.normalizeBusinessFields('diary.create', { date: null }, { now: NOW });
  expect(diary.fields.date).toBe('2026-11-16'); expect(diary.missingFields).toEqual(['content', 'mood']);
  for (const kind of BUSINESS_ACTION_KINDS.filter(kind => !['todo.create', 'diary.create'].includes(kind))) expect(get(kind).defaults).toEqual({});
  for (const kind of BUSINESS_ACTION_KINDS) {
    expect(JSON.stringify(schema(kind))).not.toContain('"default"');
    expect(get(kind).missing.incomplete).toBe('editable-not-executable');
  }
  for (const kind of ['todo.update', 'card.metadata', 'fixedAsset.update']) {
    expect(get(kind).missing.additionalRequired).toEqual(['changes']);
    expect(get(kind).missing.changesFields).toEqual(get(kind).writableFields.filter(key => key !== 'targetId'));
    expect(actions.normalizeBusinessFields(kind, { targetId: 'target' }).missingFields).toEqual(['changes']);
  }
});
test('dates, recurrence, metadata and target state safeguards match native boundaries', () => {
  expect(get('diary.create').datetime).toMatchObject({ timeZone: 'Asia/Shanghai', fields: { date: 'current-day-only' } });
  expect(get('diary.create').safeguards).toContain('private-visible-type-0');
  expect(() => actions.normalizeBusinessFields('diary.create', { date: '2026-11-15' }, { now: NOW })).toThrow('当天');
  expect(() => actions.normalizeBusinessFields('todo.create', { eventType: 'schedule', isRecurring: true })).toThrow('每年重复');
  expect(get('todo.create').safeguards).toContain('annual-recurrence-birthday-anniversary-only');
  expect(fields('todo.create').properties.priority).toMatchObject({ type: ['integer', 'null'], minimum: 1, maximum: 3 });
  expect(fields('todo.create').properties.remindDays).toMatchObject({ type: ['integer', 'null'], minimum: 0, maximum: 365 });
  expect(get('card.metadata').missing.changesFields).toEqual(['alias', 'status']);
  expect(get('fixedAsset.update').missing.changesFields).toEqual(['info', 'tag']);
  for (const kind of ['fixedAsset.restore', 'fixedAsset.permanentDelete']) expect(get(kind).target).toMatchObject({ type: 'asset', refField: 'targetRef', state: 'deleted', reviewSnapshot: true });
  expect(get('fixedAsset.delete').target.state).toBe('active');
  expect(get('fund.returnBatch').refMap).toEqual({ fundId: 'fundRef' });
  expect(get('system.backup').target).toMatchObject({ type: 'admin', refField: null, state: 'admin' });
  expect(get('system.backup').safeguards).toContain('queued-not-completed');
  expect(fields('system.backup')).toEqual({ type: 'object', properties: {}, required: [], additionalProperties: false });
  for (const kind of BUSINESS_ACTION_KINDS) expect(get(kind).currency.FX).toBe('excluded');
});
test.each(['constructor', '__proto__', 'toString', 'fund.trade', 'fixedAsset.depreciate', '', null, {}, 1])('unknown kind %p fails closed', kind => {
  expect(() => get(kind)).toThrow('unknown kind'); expect(() => schema(kind)).toThrow('unknown kind');
});
test('mutations cannot change contracts, nested schemas, kind lists or source definitions', () => {
  const before = actions.definitions['budget.create'].fields.title.describe();
  expect(() => get('budget.create').required.push('SQL')).toThrow(TypeError);
  expect(() => get('card.metadata').fields.status.enum.push('任意')).toThrow(TypeError);
  expect(() => fields('fund.returnBatch').properties.entries.items.properties.amount.type = 'number').toThrow(TypeError);
  expect(() => BUSINESS_ACTION_KINDS.push('fund.trade')).toThrow(TypeError);
  expect(() => RISK_LEVELS.push('granted')).toThrow(TypeError);
  expect(actions.definitions['budget.create'].fields.title.describe()).toEqual(before);
  expect(Object.isFrozen(actions.definitions['budget.create'].required)).toBe(false);
});
test.each([Joi.any(), Joi.string().email(), Joi.string().default('invented'), Joi.string().custom(value => value), Joi.alternatives().try(Joi.string(), Joi.number()), Joi.object({}).unknown(true)])('unsupported source feature fails closed rather than falling back to string', field => {
  jest.isolateModules(() => {
    jest.doMock('../../src/common/services/aiBusinessActions', () => ({ definitions: { ...actions.definitions,
      'budget.create': { ...actions.definitions['budget.create'], fields: { ...actions.definitions['budget.create'].fields, title: field } } }, TODO_REMINDER_SCHEDULE: actions.TODO_REMINDER_SCHEDULE }));
    try { expect(() => require('../../src/modules/ai/service/business/businessActionContracts')).toThrow(/unsupported|open object/); }
    finally { jest.dontMock('../../src/common/services/aiBusinessActions'); }
  });
});
test('reading every contract and generating schemas performs no DB, executor, provider or backup I/O', () => {
  const executor = jest.spyOn(actions, 'createAiBusinessActions').mockImplementation(() => { throw new Error('Executor forbidden'); });
  try { for (const kind of BUSINESS_ACTION_KINDS) { get(kind); schema(kind); } expect(executor).not.toHaveBeenCalled(); }
  finally { executor.mockRestore(); }
  const db = require('../../src/common/config/db');
  expect(db.execute).not.toHaveBeenCalled(); expect(db.getConnection).not.toHaveBeenCalled();
  expect(require('mysql2/promise').createPool).not.toHaveBeenCalled(); expect(require('axios').post).not.toHaveBeenCalled();
});
