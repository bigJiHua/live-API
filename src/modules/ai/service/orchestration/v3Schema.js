const Joi = require('joi');
const { AiError } = require('../core/errors');
const { validationRuleMessage } = require('./validationFeedbackRules');

const KIND_FIELDS = Object.freeze({
  'transaction.create': ['direction', 'amount', 'currency', 'transDate', 'categoryRef', 'accountRef', 'payMethod', 'remark'],
  'budget.create': ['title', 'route', 'budgetType', 'budgetAmount', 'cycle', 'planDate', 'notes'],
  'todo.create': ['content', 'eventType', 'happenDate', 'priority', 'needRemind', 'remindDays', 'isRecurring', 'remark'],
  'todo.update': ['targetRef', 'content', 'eventType', 'happenDate', 'priority', 'needRemind', 'remindDays', 'isRecurring', 'remark'],
  'todo.complete': ['targetRef', 'status'], 'todo.delete': ['targetRef'],
  'diary.create': ['content', 'mood', 'date'], 'card.metadata': ['targetRef', 'alias', 'status'],
  'fixedAsset.create': ['info', 'tag', 'buyPrice', 'useYears', 'residualRate', 'buyDate'],
  'fixedAsset.update': ['targetRef', 'info', 'tag'], 'fixedAsset.delete': ['targetRef'],
  'fixedAsset.restore': ['targetRef'], 'fixedAsset.permanentDelete': ['targetRef'],
  'fund.returnBatch': ['fundRef', 'entries'], 'system.backup': [],
  // 分类管理（PLAN_AI_CATEGORY_MANAGEMENT）：新增仅开放 name/remark/type（图标不开放）；
  // 编辑仅开放 remark，targetRef 为本轮 list_choices 返回的真实分类引用。
  'category.create': ['categoryType', 'name', 'remark'], 'category.update': ['targetRef', 'remark'],
});
const evidence = Joi.object({ sourceTurn: Joi.number().integer().min(0).max(15).required(), quote: Joi.string().min(1).max(1500).required(),
  transactionSourceTurn: Joi.number().integer().min(0).max(15).allow(null), transactionQuote: Joi.string().min(1).max(1500).allow(null),
  dateSourceTurn: Joi.number().integer().min(0).max(15).allow(null), dateQuote: Joi.string().min(1).max(500).allow(null) }).unknown(false).allow(null);
const item = Joi.object({ kind: Joi.string().valid(...Object.keys(KIND_FIELDS)).required(), fields: Joi.object().max(15).required(), evidence }).unknown(false);
const chart = Joi.object({ datasetId: Joi.string().max(64).required(), type: Joi.string().valid('bar', 'line', 'pie').required(),
  queryId: Joi.string().pattern(/^q_[a-f0-9]{24}$/).allow(null),
  xKey: Joi.string().max(40).required(), yKeys: Joi.array().items(Joi.string().max(40)).min(1).max(4).unique().required(), title: Joi.string().max(80).required() }).unknown(false).allow(null);
// 澄清反问（PLAN_AI_CLARIFY_20261121）：模型无法决策时的结构化反问通道。选项编号 A-D 与
// 前端选项卡一一对应；只提问不执行，与一切草稿/待补充/语义任务互斥。
const askOption = Joi.object({ id: Joi.string().pattern(/^[ABCD]$/).required(), label: Joi.string().min(1).max(60).required(),
  detail: Joi.string().max(200).allow('', null) }).unknown(false);
const askUser = Joi.object({ question: Joi.string().min(1).max(300).required(),
  options: Joi.array().items(askOption).min(2).max(4).required(),
  allowFreeText: Joi.boolean().required() }).unknown(false).allow(null);
// Semantic interpretation is evidence to verify, never a grant or execution receipt.
// Keep this module independent so server task/policy validators can share the contract.
const SEMANTIC_ACTIONS = Object.freeze(['prepare', 'update_draft', 'cancel', 'query', 'clarify']);
const semanticEvidence = Joi.object({ sourceTurn: Joi.number().integer().min(0).max(15).required(),
  quote: Joi.string().min(1).max(1500).required() }).unknown(false);
const semanticTaskRef = Joi.object({ taskId: Joi.string().guid({ separator: '-' }).required(),
  revision: Joi.number().integer().min(1).max(Number.MAX_SAFE_INTEGER).required(),
  itemId: Joi.alternatives().try(Joi.string().guid({ separator: '-' }), Joi.string().pattern(/^st_[a-f0-9]{32}$/)).required() }).unknown(false).empty(null);
const semanticCurrency = Joi.object({ source: Joi.string().pattern(/^[A-Z]{3}$/).required(),
  basis: Joi.string().valid('CNY', 'native').required(), decisionEvidence: semanticEvidence.empty(null),
  noteEvidence: semanticEvidence.empty(null) }).unknown(false).empty(null);
const semanticAlternative = Joi.object({ when: Joi.string().valid('unsupported_currency').required(),
  basis: Joi.string().valid('CNY').required(), evidence: semanticEvidence.required() }).unknown(false);
const semanticEntry = Joi.object({ date: Joi.string().max(30).required(), amount: Joi.string().max(40).required() }).unknown(false);
const semanticField = key => (key === 'entries' ? Joi.array().items(semanticEntry).max(31)
  : key === 'direction' ? Joi.number().valid(0, 1)
    : ['priority', 'remindDays', 'useYears', 'residualRate'].includes(key) ? Joi.number()
    : ['needRemind', 'isRecurring'].includes(key) ? Joi.boolean() : Joi.string().allow('').max(3000)).empty(null);
const semanticFields = Object.entries(KIND_FIELDS).map(([kind, fields]) => ({ is: kind,
  then: Joi.object(Object.fromEntries(fields.map(key => [key, semanticField(key)]))).unknown(false).required() }));
const semanticFieldSources = Object.entries(KIND_FIELDS).map(([kind, fields]) => ({ is: kind,
  then: Joi.object(Object.fromEntries(fields.map(key => [key, semanticEvidence.empty(null)]))).unknown(false).required() }));
const SEMANTIC_TASK_SCHEMA = Joi.object({ kind: Joi.string().valid(...Object.keys(KIND_FIELDS)).required(),
  action: Joi.string().valid(...SEMANTIC_ACTIONS).required(), fields: Joi.when('kind', { switch: semanticFields }),
  requestEvidence: semanticEvidence.required(), fieldEvidence: Joi.when('kind', { switch: semanticFieldSources }),
  taskRef: semanticTaskRef, currency: semanticCurrency,
  alternatives: Joi.array().items(semanticAlternative).max(3).empty(null) }).unknown(false).custom((task, helpers) =>
  Object.keys(task.fieldEvidence || {}).every(key => Object.hasOwn(task.fields || {}, key)) ? task : helpers.error('any.invalid'));
const INTERPRETATION_SCHEMA = Joi.object({ version: Joi.number().valid(1).required(),
  tasks: Joi.array().items(SEMANTIC_TASK_SCHEMA).min(1).max(3).required() }).unknown(false);
const OUTPUT_SCHEMA = Joi.object({ answer: Joi.string().allow('').max(4000).required(), proposal: item.allow(null),
  proposals: Joi.array().min(2).max(3).items(item).allow(null),
  clarification: Joi.object({ items: Joi.array().min(1).max(3).items(item).required() }).unknown(false).allow(null), chart,
  ask_user: askUser,
  interpretation: INTERPRETATION_SCHEMA.allow(null) }).unknown(false);
const jsonObjectFailures = new WeakMap();
function getSingleJsonObjectFailureReason(error) { return jsonObjectFailures.get(error) || null; }
function parseSingleJsonObject(content) {
  const invalid = (reason, singleObjectEncoding = false) => {
    const error = new AiError('模型未返回唯一有效JSON对象', 502, 'AI_INVALID_RESULT');
    jsonObjectFailures.set(error, reason);
    if (singleObjectEncoding) Object.defineProperty(error, 'singleObjectEncoding', { value: true });
    throw error;
  };
  if (typeof content !== 'string' || content.length > 30000) invalid('type');
  const text = content.trim();
  try {
    const value = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    invalid('type');
  } catch (error) { if (error instanceof AiError) throw error; }
  const start = text.indexOf('{');
  if (start < 0) invalid('syntax');
  let depth = 0, inString = false, escaped = false, end = -1;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) { end = index + 1; break; }
  }
  if (end < 0) invalid('incomplete');
  // Decode one complete object surrounded by explanatory text/fences. Never repair syntax, choose among multiple objects or execute wrappers.
  const outside = text.slice(0, start) + text.slice(end);
  if (/^\s*"/.test(text.slice(0, start)) && /"\s*$/.test(text.slice(end))) invalid('type');
  if (/[{}\[\]]/.test(outside)) invalid('multiple');
  let value;
  try { value = JSON.parse(text.slice(start, end)); } catch (_) { invalid('syntax', true); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('type');
  return value;
}
function outputIssue(input, path, rule) {
  const actual = path.reduce((value, key) => value !== null && value !== undefined ? value[key] : undefined, input);
  return { path: path.reduce((value, key) => typeof key === 'number' ? `${value}[${key}]` : `${value ? `${value}.` : ''}${key}`, '') || '$',
    rule, message: validationRuleMessage(rule),
    actualType: actual === null ? 'null' : Array.isArray(actual) ? 'array' : typeof actual };
}
function outputError(message, status, code, issues) {
  const error = new AiError(message, status, code);
  // Console-only diagnostic: never enumerate raw Joi context or persist it in the public error payload.
  Object.defineProperty(error, 'validationDiagnostic', { value: {
    stage: 'output-schema', issues: issues.slice(0, 20), truncated: issues.length > 20,
  } });
  return error;
}
function omitEmptyTransactionRemarkEvidence(interpretation) {
  if (!Array.isArray(interpretation?.tasks)) return interpretation;
  return { ...interpretation, tasks: interpretation.tasks.map(task => {
    const evidence = task?.fieldEvidence?.remark;
    if (task?.kind !== 'transaction.create' || task.action !== 'prepare' || task.taskRef != null ||
        task.fields?.remark !== '' || evidence?.quote !== '' ||
        !Number.isInteger(evidence.sourceTurn) || evidence.sourceTurn < 0 || evidence.sourceTurn > 15 ||
        Object.keys(evidence).length !== 2 || !Object.hasOwn(evidence, 'sourceTurn') || !Object.hasOwn(evidence, 'quote')) return task;
    const { remark, ...fieldEvidence } = task.fieldEvidence;
    return { ...task, fieldEvidence };
  }) };
}
function validateInterpretation(input) {
  if (input == null) return null;
  const { error, value } = INTERPRETATION_SCHEMA.validate(omitEmptyTransactionRemarkEvidence(input), { abortEarly: false, convert: false });
  if (error) throw outputError('模型生成的任务解释不符合允许格式，本轮没有生成可执行草稿', 502, 'AI_INVALID_RESULT',
    error.details.map(detail => outputIssue(input, detail.path, detail.type)));
  return value;
}
function validateOutput(input) {
  const normalized = input?.interpretation?.tasks ? { ...input, interpretation: omitEmptyTransactionRemarkEvidence(input.interpretation) } : input;
  const { error, value: output } = OUTPUT_SCHEMA.validate(normalized, { abortEarly: false, convert: false });
  if (error) throw outputError('模型生成的答复或草稿结构不符合允许格式，本轮没有生成可执行草稿', 502, 'AI_INVALID_RESULT',
    error.details.map(detail => outputIssue(input, detail.path, detail.type)));
  if (output.proposal && output.proposals?.length) throw outputError('模型不能同时返回单笔与多笔提案', 502, 'AI_INVALID_RESULT',
    [outputIssue(input, ['proposals'], 'intent.exclusive')]);
  if (output.clarification && (output.proposal || output.proposals?.length)) throw outputError('待补充意图与草稿必须择一', 502, 'AI_INVALID_RESULT',
    [outputIssue(input, ['clarification'], 'intent.exclusive')]);
  if (output.ask_user && (output.proposal || output.proposals?.length || output.clarification)) throw outputError('澄清反问与草稿或待补充必须择一', 502, 'AI_INVALID_RESULT',
    [outputIssue(input, ['ask_user'], 'intent.exclusive')]);
  if (output.ask_user && output.interpretation) throw outputError('澄清反问与语义任务必须择一', 502, 'AI_INVALID_RESULT',
    [outputIssue(input, ['ask_user'], 'intent.exclusive')]);
  if (output.ask_user && new Set(output.ask_user.options.map(option => option.id)).size !== output.ask_user.options.length)
    throw outputError('澄清选项编号必须唯一且互不重复', 502, 'AI_INVALID_RESULT',
      [outputIssue(input, ['ask_user', 'options'], 'ask.option.unique')]);
  const list = output.clarification?.items || output.proposals || (output.proposal ? [output.proposal] : []);
  const listPath = output.clarification ? ['clarification', 'items'] : output.proposals ? ['proposals'] : ['proposal'];
  const itemPath = index => listPath.concat(output.clarification || output.proposals ? [index] : []);
  if (output.clarification && list.some(proposal => proposal.kind !== 'transaction.create')) throw outputError('待补充协议仅支持普通收支', 502, 'AI_INVALID_RESULT',
    list.flatMap((proposal, index) => proposal.kind === 'transaction.create' ? [] : [outputIssue(input, itemPath(index).concat('kind'), 'kind.clarification')]));
  if (list.length > 1 && list.some(proposal => proposal.kind !== 'transaction.create')) throw outputError('混合业务须分别核对，本轮多卡只支持普通收支', 400, 'AI_INVALID_RESULT',
    list.flatMap((proposal, index) => proposal.kind === 'transaction.create' ? [] : [outputIssue(input, itemPath(index).concat('kind'), 'kind.multiple')]));
  for (const [index, proposal] of list.entries()) {
    const disallowed = Object.keys(proposal.fields).filter(key => !KIND_FIELDS[proposal.kind].includes(key));
    if (disallowed.length) throw outputError('模型返回了未开放字段或真实ID', 403, 'AI_REF_INVALID',
      disallowed.map(key => outputIssue(input, itemPath(index).concat('fields', key), 'fields.allowlist')));
  }
  return output;
}
const nullable = type => ({ type: [type, 'null'] });
const entrySchema = { type: 'object', properties: { date: { type: 'string' }, amount: { type: 'string' } }, required: ['date', 'amount'], additionalProperties: false };
const evidenceJson = { anyOf: [{ type: 'null' }, { type: 'object', properties: { sourceTurn: { type: 'integer', minimum: 0, maximum: 15 }, quote: { type: 'string' },
  transactionSourceTurn: { type: ['integer', 'null'], minimum: 0, maximum: 15 }, transactionQuote: { type: ['string', 'null'] },
  dateSourceTurn: { type: ['integer', 'null'], minimum: 0, maximum: 15 }, dateQuote: { type: ['string', 'null'] } }, required: ['sourceTurn', 'quote', 'transactionSourceTurn', 'transactionQuote', 'dateSourceTurn', 'dateQuote'], additionalProperties: false }] };
const proposalJson = { anyOf: Object.entries(KIND_FIELDS).map(([kind, compatibleFields]) => {
  // Model output only prefills the name and purchase price. Local business
  // validation retains its six-field contract for the review page.
  const fields = kind === 'fixedAsset.create' ? ['info', 'buyPrice'] : compatibleFields;
  return { type: 'object',
    properties: { kind: { type: 'string', enum: [kind] }, fields: { type: 'object', properties: Object.fromEntries(fields.map(key => [key,
      key === 'entries' ? { type: ['array', 'null'], items: entrySchema } : key === 'direction' ? { type: ['number', 'null'], enum: [0, 1, null] }
        : ['priority', 'remindDays', 'useYears', 'residualRate'].includes(key) ? nullable('number')
        : ['needRemind', 'isRecurring'].includes(key) ? nullable('boolean') : nullable('string')])), required: fields, additionalProperties: false }, evidence: evidenceJson },
    required: ['kind', 'fields', 'evidence'], additionalProperties: false };
}) };
const semanticEvidenceJson = { type: 'object', properties: {
  sourceTurn: { type: 'integer', minimum: 0, maximum: 15 }, quote: { type: 'string', minLength: 1, maxLength: 1500 },
}, required: ['sourceTurn', 'quote'], additionalProperties: false };
const optionalJson = schema => ({ anyOf: [{ type: 'null' }, schema] });
const semanticUuidPattern = '[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}';
const semanticTaskRefJson = optionalJson({ type: 'object', properties: {
  taskId: { type: 'string', pattern: `^${semanticUuidPattern}$` },
  revision: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
  itemId: { type: 'string', pattern: `^(?:${semanticUuidPattern}|st_[a-f0-9]{32})$` },
}, required: ['taskId', 'revision', 'itemId'], additionalProperties: false });
const semanticCurrencyJson = optionalJson({ type: 'object', properties: {
  source: { type: 'string', pattern: '^[A-Z]{3}$' }, basis: { type: 'string', enum: ['CNY', 'native'] },
  decisionEvidence: optionalJson(semanticEvidenceJson), noteEvidence: optionalJson(semanticEvidenceJson),
}, required: ['source', 'basis', 'decisionEvidence', 'noteEvidence'], additionalProperties: false });
const semanticAlternativesJson = { type: ['array', 'null'], maxItems: 3, items: { type: 'object', properties: {
  when: { type: 'string', enum: ['unsupported_currency'] }, basis: { type: 'string', enum: ['CNY'] }, evidence: semanticEvidenceJson,
}, required: ['when', 'basis', 'evidence'], additionalProperties: false } };
const semanticFieldJson = key => key === 'entries' ? { type: ['array', 'null'], maxItems: 31, items: {
  type: 'object', properties: { date: { type: 'string', maxLength: 30 }, amount: { type: 'string', maxLength: 40 } },
  required: ['date', 'amount'], additionalProperties: false,
} } : key === 'direction' ? { type: ['number', 'null'], enum: [0, 1, null] }
  : ['priority', 'remindDays', 'useYears', 'residualRate'].includes(key) ? nullable('number')
  : ['needRemind', 'isRecurring'].includes(key) ? nullable('boolean') : { ...nullable('string'), maxLength: 3000 };
const semanticTaskJson = { anyOf: Object.entries(KIND_FIELDS).map(([kind, fields]) => ({
  type: 'object', properties: { kind: { type: 'string', enum: [kind] }, action: { type: 'string', enum: SEMANTIC_ACTIONS },
    fields: { type: 'object', properties: Object.fromEntries(fields.map(key => [key, semanticFieldJson(key)])), required: fields, additionalProperties: false },
    requestEvidence: semanticEvidenceJson,
    fieldEvidence: { type: 'object', properties: Object.fromEntries(fields.map(key => [key, optionalJson(semanticEvidenceJson)])), required: fields, additionalProperties: false },
    taskRef: semanticTaskRefJson, currency: semanticCurrencyJson, alternatives: semanticAlternativesJson,
  }, required: ['kind', 'action', 'fields', 'requestEvidence', 'fieldEvidence', 'taskRef', 'currency', 'alternatives'], additionalProperties: false,
})) };
// Provider strict mode requires all properties; nullable optionals normalize to absent Joi keys.
const INTERPRETATION_JSON_SCHEMA = optionalJson({ type: 'object', properties: {
  version: { type: 'integer', enum: [1] }, tasks: { type: 'array', minItems: 1, maxItems: 3, items: semanticTaskJson },
}, required: ['version', 'tasks'], additionalProperties: false });
const OUTPUT_JSON_SCHEMA = { type: 'object', properties: { answer: { type: 'string' },
  proposal: { anyOf: [{ type: 'null' }, ...proposalJson.anyOf] }, proposals: { type: ['array', 'null'], items: proposalJson, minItems: 2, maxItems: 3 },
  clarification: { anyOf: [{ type: 'null' }, { type: 'object', properties: { items: { type: 'array', items: proposalJson, minItems: 1, maxItems: 3 } }, required: ['items'], additionalProperties: false }] },
  ask_user: { anyOf: [{ type: 'null' }, { type: 'object', properties: { question: { type: 'string', minLength: 1, maxLength: 300 },
    options: { type: 'array', minItems: 2, maxItems: 4, items: { type: 'object', properties: { id: { type: 'string', pattern: '^[ABCD]$' },
      label: { type: 'string', minLength: 1, maxLength: 60 }, detail: { type: ['string', 'null'], maxLength: 200 } },
      required: ['id', 'label', 'detail'], additionalProperties: false } },
    allowFreeText: { type: 'boolean' } }, required: ['question', 'options', 'allowFreeText'], additionalProperties: false }] },
  chart: { anyOf: [{ type: 'null' }, { type: 'object', properties: { datasetId: { type: 'string' }, type: { type: 'string', enum: ['bar', 'line', 'pie'] },
    queryId: { type: ['string', 'null'] }, xKey: { type: 'string' }, yKeys: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 4 }, title: { type: 'string' } }, required: ['datasetId', 'type', 'xKey', 'yKeys', 'title', 'queryId'], additionalProperties: false }] },
  interpretation: INTERPRETATION_JSON_SCHEMA },
  required: ['answer', 'proposal', 'proposals', 'clarification', 'ask_user', 'chart', 'interpretation'], additionalProperties: false };
module.exports = { KIND_FIELDS, OUTPUT_JSON_SCHEMA, INTERPRETATION_JSON_SCHEMA, validateInterpretation,
  validateOutput, parseSingleJsonObject, getSingleJsonObjectFailureReason };
