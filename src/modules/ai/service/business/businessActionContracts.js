'use strict';
// Declarative preparation metadata only: no executor, SQL, grants or provider wiring.
const { definitions, TODO_REMINDER_SCHEDULE } = require('../../../../common/services/aiBusinessActions');
const { draftEditSchema } = require('./validation');
const { KIND_FIELDS } = require('../orchestration/v3Schema');
const BUSINESS_ACTION_CONTRACT_VERSION = 1;
const RISK_LEVELS = Object.freeze(['low', 'medium', 'high', 'critical']);
const REFS = { targetId: 'targetRef', fundId: 'fundRef', categoryId: 'categoryRef', accountId: 'accountRef' };
const modelKey = key => REFS[key] || key;
const fail = detail => { throw new Error(`AI business action contract inconsistent: ${detail}`); };
function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
const spec = (domain, risk, mode, safeguards) => ({ domain, risk, mode, safeguards });
const SEMANTICS = {
  'transaction.create': spec('finance', 'medium', 'review', ['ordinary-income-expense-only', 'owned-direction-compatible-choices', 'account-payment-compatible', 'native-risk-review', 'no-transfer-repayment-installment-refund-reversal-or-FX']),
  'budget.create': spec('budget', 'low', 'review', ['plan-not-consumption', 'no-used-amount-or-execution-state-input', 'no-FX-conversion']),
  'todo.create': spec('todo', 'low', 'review', ['annual-recurrence-birthday-anniversary-only', 'daily-capacity-10', `reminder-${TODO_REMINDER_SCHEDULE.time}-${TODO_REMINDER_SCHEDULE.timeZone}`]),
  'todo.update': spec('todo', 'low', 'review', ['nonempty-changes', 'annual-recurrence-checked-after-target-merge', 'daily-capacity-10-on-date-change', 'preserve-unspecified-reminder-offset']),
  'todo.complete': spec('todo', 'low', 'review', ['saved-status-change-not-observed-completion']),
  'todo.delete': spec('todo', 'medium', 'review', ['soft-delete-only']),
  'diary.create': spec('diary', 'low', 'review', ['current-Shanghai-day-only', 'append-to-current-day', 'private-visible-type-0', 'escape-HTML', 'escaped-UTF8-max-65535-bytes']),
  'card.metadata': spec('card', 'medium', 'review', ['nonempty-changes', 'alias-status-only', 'no-system-virtual-accounts', 'no-balance-credit-limit-bill-or-FX-fields']),
  'fixedAsset.create': spec('fixedAsset', 'low', 'prefill', ['original-form-image-and-six-required-fields', 'no-AI-initialization-depreciation-or-financial-recalculation']),
  'fixedAsset.update': spec('fixedAsset', 'low', 'review', ['nonempty-changes', 'info-tag-only', 'no-financial-fields-or-depreciation']),
  'fixedAsset.delete': spec('fixedAsset', 'medium', 'review', ['soft-delete-active-asset-only']),
  'fixedAsset.restore': spec('fixedAsset', 'medium', 'review', ['deleted-asset-only']),
  'fixedAsset.permanentDelete': spec('fixedAsset', 'critical', 'review', ['deleted-asset-only', 'irreversible-delete']),
  'fund.returnBatch': spec('fund', 'high', 'review', ['signed-daily-return-delta-not-unit-net-value', 'unique-dates', 'sort-date-ascending', 'reject-existing-dates-whole-batch', 'atomic-batch-and-original-summary-once', 'no-principal-market-value-rate-or-FX-input', 'original-summary-database-precision-checks']),
  'system.backup': spec('system', 'high', 'review', ['admin-only-original-gate', 'single-active-job', 'durable-commit-before-scheduling', 'queued-not-completed', 'no-auto-retry-or-task-path-disclosure']),
  // 分类管理：名称+备注+受控类型新建；编辑仅备注。图标/排序/type 变更不开放。
  'category.create': spec('category', 'low', 'review', ['name-and-remark-only', 'controlled-type-enum', 'no-icon-no-sort-input', 'reserved-name-rejected', 'duplicate-name-rejected', 'max-three-per-conversation']),
  'category.update': spec('category', 'low', 'review', ['remark-only', 'no-name-type-sort-icon-change', 'virtual-bank-protected', 'used-category-kept']),
};
const money = (scale, maxIntegerDigits, signed = false, allowZero = false) => ({ representation: 'decimal-string', scale, maxIntegerDigits, signed, allowZero, rounding: 'reject-excess-precision' });
const MONEY = { 'transaction.create': { amount: money(4, 10) }, 'budget.create': { budgetAmount: money(2, 10) },
  'fixedAsset.create': { buyPrice: money(2, 10) }, 'fund.returnBatch': { 'entries.amount': money(4, 6, true, true) } };
const DATES = { 'transaction.create': { transDate: 'history-through-today' }, 'budget.create': { planDate: 'plan-date-future-allowed' },
  'todo.create': { happenDate: 'event-date-future-allowed' }, 'todo.update': { happenDate: 'event-date-future-allowed' },
  'diary.create': { date: 'current-day-only' }, 'fixedAsset.create': { buyDate: 'purchase-date' }, 'fund.returnBatch': { 'entries.date': 'history-through-today' } };
const DEFAULTS = { 'todo.create': { priority: 2, needRemind: false, remindDays: 0, isRecurring: false },
  'diary.create': { date: { strategy: 'current-day', timeZone: 'Asia/Shanghai', acceptsTodayLiteral: true } } };
const transaction = draftEditSchema.describe().keys.fields;
const SOURCES = Object.fromEntries(Object.keys(KIND_FIELDS).map(kind => [kind, kind === 'transaction.create'
  ? { fields: transaction.keys, required: Object.keys(transaction.keys).filter(key => transaction.keys[key].flags?.presence === 'required') }
  : { fields: Object.fromEntries(Object.entries(definitions[kind]?.fields || {}).map(([key, joi]) => [key, joi.describe()])), required: definitions[kind]?.required, target: definitions[kind]?.target }]));
// Not a general Joi converter. Custom domain checks remain in original validators;
// only the known money/calendar customs have explicitly described semantics here.
function fieldSchema(desc, path, kind) {
  if (!desc || !['string', 'number', 'boolean', 'array', 'object'].includes(desc.type)) fail(`${kind}.${path}: unsupported Joi type`);
  const allowedFlags = ['presence', 'only', 'unknown'];
  if (Object.keys(desc).some(key => !['type', 'flags', 'rules', 'allow', 'keys', 'items'].includes(key))
    || Object.keys(desc.flags || {}).some(key => !allowedFlags.includes(key)) || desc.flags?.presence === 'forbidden') fail(`${kind}.${path}: unsupported Joi feature`);
  const rules = desc.rules || [], only = desc.flags?.only;
  const integer = rules.some(rule => rule.name === 'integer') || (only && desc.type === 'number' && desc.allow.every(Number.isInteger));
  const schema = { type: integer ? 'integer' : desc.type };
  if (only) schema.enum = [...desc.allow];
  if (desc.type === 'string' && !only && !(desc.allow || []).includes('')) schema.minLength = 1;
  for (const { name, args = {} } of rules) {
    if (name === 'integer') { if (desc.type !== 'number') fail(`${path}: integer`); }
    else if (name === 'trim') { if (desc.type !== 'string' || args.enabled !== true) fail(`${path}: trim`); }
    else if (name === 'custom') {
      if (!MONEY[kind]?.[path] && !DATES[kind]?.[path]) fail(`${kind}.${path}: unsupported custom validation`);
    } else if (name === 'pattern') {
      const match = typeof args.regex === 'string' && /^\/(.*)\/$/.exec(args.regex);
      if (desc.type !== 'string' || !match || args.options || schema.pattern) fail(`${path}: unsupported pattern`);
      schema.pattern = match[1];
    } else if (name === 'sign' && desc.type === 'number' && args.sign === 'positive') schema.exclusiveMinimum = 0;
    else if (['min', 'max'].includes(name) && ['string', 'array', 'number'].includes(desc.type) && Number.isFinite(args.limit)) {
      const key = desc.type === 'string' ? `${name}Length` : desc.type === 'array' ? `${name}Items` : name === 'min' ? 'minimum' : 'maximum';
      schema[key] = args.limit;
    } else fail(`${kind}.${path}: unsupported Joi rule ${name}`);
  }
  if (desc.type === 'object') {
    if (desc.flags?.unknown !== false || !desc.keys) fail(`${path}: open object`);
    schema.properties = Object.fromEntries(Object.entries(desc.keys).map(([key, child]) => [key, fieldSchema(child, `${path}.${key}`, kind)]));
    schema.required = Object.keys(desc.keys).filter(key => desc.keys[key].flags?.presence === 'required');
    schema.additionalProperties = false;
  }
  if (desc.type === 'array') {
    if (desc.items?.length !== 1) fail(`${path}: unsupported array items`);
    schema.items = fieldSchema(desc.items[0], path, kind);
  }
  const allow = (desc.allow || []).filter(value => !only && value !== null && value !== '');
  if (allow.length || (!only && desc.allow?.includes('') && desc.type !== 'string')) fail(`${path}: unsupported allowed values`);
  if (desc.allow?.includes(null)) schema.type = [schema.type, 'null'];
  return schema;
}
const KINDS = Object.keys(KIND_FIELDS);
if (KINDS.length !== 17 || Object.keys(definitions).length !== 16 || Object.keys(SEMANTICS).length !== 17
  || KINDS.some(kind => !Object.hasOwn(SEMANTICS, kind) || !SOURCES[kind].required)
  || Object.keys(definitions).some(kind => !Object.hasOwn(KIND_FIELDS, kind))) fail('kind coverage');
const CONTRACTS = freeze(Object.fromEntries(KINDS.map(kind => {
  const source = SOURCES[kind], writableFields = Object.keys(source.fields), compatibleFields = writableFields.map(modelKey);
  if (JSON.stringify(compatibleFields) !== JSON.stringify(KIND_FIELDS[kind]) || source.required.some(key => !writableFields.includes(key))) fail(`${kind}: source fields`);
  const fields = Object.fromEntries(writableFields.map(key => [key, fieldSchema(source.fields[key], key, kind)]));
  const modelFields = kind === 'fixedAsset.create' ? ['info', 'buyPrice'] : compatibleFields;
  const refMap = Object.fromEntries(writableFields.filter(key => Object.hasOwn(REFS, key)).map(key => [key, modelKey(key)]));
  const needsChanges = ['todo.update', 'card.metadata', 'fixedAsset.update'].includes(kind);
  return [kind, { version: BUSINESS_ACTION_CONTRACT_VERSION, kind, ...SEMANTICS[kind],
    source: kind === 'transaction.create' ? 'validation.draftEditSchema.fields' : 'common/services/aiBusinessActions.definitions',
    effect: 'prepare-input', formalExecution: 'original-executor-review', available: kind === 'fixedAsset.create' ? 'prefill' : true,
    availabilityMeaning: 'catalog-capability-not-runtime-grant', riskMeaning: 'domain-safeguards-not-permission',
    required: [...source.required], writableFields, modelFields, modelRequired: source.required.map(modelKey).filter(key => modelFields.includes(key)), refMap, fields,
    displayFields: [...modelFields], defaults: DEFAULTS[kind] || {},
    missing: { null: kind === 'transaction.create' ? 'native-required-nullable-choices-or-incomplete-model-input' : 'absent',
      blankRequired: kind === 'transaction.create' ? 'native-validation' : 'absent', incomplete: 'editable-not-executable',
      additionalRequired: needsChanges ? ['changes'] : [], changesFields: needsChanges ? writableFields.filter(key => key !== 'targetId') : [] },
    target: source.target ? { type: source.target, refField: source.target === 'admin' ? null : source.target === 'fund' ? 'fundRef' : 'targetRef',
      owned: true, state: source.target === 'admin' ? 'admin' : ['fixedAsset.restore', 'fixedAsset.permanentDelete'].includes(kind) ? 'deleted' : 'active', reviewSnapshot: true }
      : kind === 'transaction.create' ? { type: 'record-choices', refFields: ['categoryRef', 'accountRef'], owned: true, state: 'native-compatible-choices' } : null,
    currency: { basis: kind === 'transaction.create' ? 'CNY-only' : kind === 'budget.create' ? 'CNY-booking-basis-no-conversion' : MONEY[kind] ? 'unverified-no-currency-field' : 'not-applicable', FX: 'excluded' },
    precision: kind === 'transaction.create' ? { amount: money(2, 10) } : MONEY[kind] || {},
    nativePrecision: MONEY[kind] || {}, modelPrecision: kind === 'transaction.create' ? { amount: money(2, 10) } : MONEY[kind] || {},
    datetime: { timeZone: 'Asia/Shanghai', format: 'YYYY-MM-DD', calendarValidation: 'original-validator', fields: DATES[kind] || {} },
    review: { required: true, editsInvalidateReview: true, status: ['pending', 'reviewed', 'discarded', 'committed'],
      completionEvidence: 'original-persisted-receipt-only', prefillOnly: kind === 'fixedAsset.create' },
    ...(definitions[kind]?.unavailable ? { unavailableReason: definitions[kind].unavailable } : {}),
  }];
})));
function getBusinessActionContract(kind) {
  if (typeof kind !== 'string' || !Object.hasOwn(CONTRACTS, kind)) fail('unknown kind');
  return CONTRACTS[kind];
}
function modelActionSchema(kind, { prefillOnly = kind === 'fixedAsset.create' } = {}) {
  const contract = getBusinessActionContract(kind);
  if (typeof prefillOnly !== 'boolean' || prefillOnly !== contract.review.prefillOnly) fail(`${kind}: prefill mode`);
  const properties = {};
  for (const key of contract.writableFields) {
    const name = modelKey(key);
    if (!contract.modelFields.includes(name)) continue;
    const field = contract.fields[key], type = Array.isArray(field.type) ? [...field.type] : [field.type];
    if (!type.includes('null')) type.push('null');
    properties[name] = { ...field, type, ...(field.enum ? { enum: [...new Set([...field.enum, null])] } : {}) };
    // Shared native drafts permit four decimals; the ordinary AI CNY channel is cents-only.
    if (kind === 'transaction.create' && key === 'amount') {
      if (field.pattern !== '^(0|[1-9]\\d{0,9})(\\.\\d{1,4})?$') fail('transaction.create: native precision drift');
      properties[name].pattern = field.pattern.replace('1,4', '1,2');
    }
  }
  // Strict model output lists every key; null represents missing input, not a default
  // or permission to review/commit. Original native validation remains authoritative.
  return freeze({ type: 'object', properties: { kind: { type: 'string', enum: [kind] },
    fields: { type: 'object', properties, required: [...contract.modelFields], additionalProperties: false } },
  required: ['kind', 'fields'], additionalProperties: false });
}
module.exports = { BUSINESS_ACTION_CONTRACT_VERSION, RISK_LEVELS, BUSINESS_ACTION_KINDS: freeze([...KINDS]), getBusinessActionContract, modelActionSchema };
