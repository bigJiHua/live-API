'use strict';

const { randomBytes } = require('crypto');
const Joi = require('joi');
const { AiError } = require('../core/errors');
const { normalizeBusinessFields } = require('../../../../common/services/aiBusinessActions');
const { canonical, moneyLiterals } = require('../claims/v3Evidence');
const { classifyCurrentTurn } = require('../conversation/currentTurnIntent');
const { readSemanticTasks, resolveSemanticInterpretation, bareAffirmativeReply } = require('./semanticTaskPolicy');

const KIND = 'budget.create', MAX_SOURCES = 16, MAX_TEXT = 1500;
const SOURCE_REF = /^bsrc_[a-f0-9]{16}$/;
const catalogs = new WeakMap();
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const validDate = value => typeof value === 'string' && /^20\d{2}-\d{2}-\d{2}$/.test(value)
  && Number.isFinite(Date.parse(`${value}T00:00:00Z`))
  && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
function fail(rule, path = 'prepare_budget', code = 'AI_BUDGET_PREPARE_INVALID', status = 400) {
  const error = new AiError('预算输入与本轮真实用户来源不一致，请选择目录中的具体预算条目；本次没有保存预算。', status, code);
  Object.defineProperty(error, 'validationDiagnostic', { value: { stage: 'budget-prepare', issues: [{ path, rule }] } });
  throw error;
}
const positiveMoney = Joi.string().pattern(/^(?:0|[1-9]\d{0,9})(?:\.\d{1,2})?$/)
  .custom((value, helpers) => /[1-9]/.test(value) ? value : helpers.error('any.invalid'));
const schema = Joi.object({
  title: Joi.string().min(1).max(50).pattern(/^\S(?:[\s\S]*\S)?$/).required(),
  route: Joi.string().max(50).allow('').empty(null), budgetType: Joi.string().valid('吃', '买', '行').required(),
  budgetAmount: positiveMoney.required(), cycle: Joi.string().valid('月', '季', '年').required(),
  planDate: Joi.string().custom((value, helpers) => validDate(value) ? value : helpers.error('any.invalid')).required(),
  notes: Joi.string().max(2000).allow('').empty(null), sourceRef: Joi.string().pattern(SOURCE_REF).required(),
  originalCurrency: Joi.string().pattern(/^[A-Z]{3}$/).required(),
  bookingChoice: Joi.string().valid('native', 'CNY', 'CNY_if_unsupported').required(),
}).unknown(false).required();
const budgetPrepareDefinitions = [{ type: 'function', function: {
  name: 'prepare_budget',
  description: '只准备一笔预算，不保存或执行。sourceRef必须选择本轮budgetSources的具体预算条目ref，不选当前回话ref。服务器按ref绑定真实完整标题、类型、周期、日期和原币；title只是显示请求值，不是任务身份。金额仍必须匹配当前真正选中的这一条，不换汇、不借另一笔。无当前人民币批准时选native，服务器会要求选择方案。',
  parameters: { type: 'object', properties: {
    title: { type: 'string', minLength: 1, maxLength: 50, description: '显示请求值；最终标题由预算条目ref绑定的真实完整标题决定。' },
    route: { type: ['string', 'null'], maxLength: 50 }, budgetType: { type: 'string', enum: ['吃', '买', '行'] },
    budgetAmount: { type: 'string', pattern: '^(?:0|[1-9]\\d{0,9})(?:\\.\\d{1,2})?$', description: '正金额字符串，不换汇，不借用另一笔金额。' },
    cycle: { type: 'string', enum: ['月', '季', '年'] }, planDate: { type: 'string', pattern: '^20\\d{2}-\\d{2}-\\d{2}$' },
    notes: { type: ['string', 'null'], maxLength: 2000, description: '仅用户确实给出的备注值；否则省略，由服务器注明原币种和未换汇。' },
    sourceRef: { type: 'string', pattern: '^bsrc_[a-f0-9]{16}$', description: '必须选择预算条目sourceRef，不填UUID或抄写证据。' },
    originalCurrency: { type: 'string', pattern: '^[A-Z]{3}$' }, bookingChoice: { type: 'string', enum: ['native', 'CNY', 'CNY_if_unsupported'] },
  }, required: ['title', 'budgetType', 'budgetAmount', 'cycle', 'planDate', 'sourceRef', 'originalCurrency', 'bookingChoice'], additionalProperties: false },
} }];
function validateBudgetPrepareTool(name, args) {
  if (name !== 'prepare_budget') fail('tool.name', 'prepare_budget', 'AI_TOOL_DENIED', 403);
  if (!plain(args) || Object.getOwnPropertySymbols(args).length) fail('arguments.object');
  const { value, error } = schema.validate(args, { convert: false, abortEarly: false });
  if (error) fail(error.details[0].type, `prepare_budget.${error.details[0].path.join('.')}`);
  return value;
}
function sourceRows({ userTurns, userTurnIds, userTurnDates }) {
  if (!Array.isArray(userTurns) || !Array.isArray(userTurnIds) || !Array.isArray(userTurnDates)
    || !userTurns.length || userTurns.length !== userTurnIds.length || userTurns.length !== userTurnDates.length) fail('source.arrays');
  if (userTurns.length > MAX_SOURCES) fail('source.limit', 'budgetSources', 'AI_SEMANTIC_SOURCE_LIMIT', 409);
  const ids = new Set();
  return userTurns.map((text, sourceTurn) => {
    const turnId = userTurnIds[sourceTurn], sourceDate = userTurnDates[sourceTurn];
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT || typeof turnId !== 'string'
      || !turnId.trim() || ids.has(turnId) || !validDate(sourceDate)) fail('source.data', 'budgetSources');
    ids.add(turnId); return Object.freeze({ sourceTurn, turnId, text, sourceDate });
  });
}
const literals = /```[\s\S]*?(?:```|$)|「[^」]*」|『[^』]*』|“[^”]*”|‘[^’]*’|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`]*`/g;
const mask = text => text.replace(literals, value => ' '.repeat(value.length));
const typeWords = { 吃: ['餐饮', '吃饭', '饮食'], 买: ['购物'], 行: ['交通', '出行'] };
function typeIn(text, type) {
  return typeWords[type].some(word => text.includes(word))
    || new RegExp(`(?:用途|类型|分类|预算Type|budgetType)[\\s：:=「“"']*${type}`).test(text);
}
function lines(row) {
  const result = []; let start = 0;
  for (const match of mask(row.text).matchAll(/[\n。；;！？!?]+/g)) {
    const quote = row.text.slice(start, match.index).trim();
    if (quote) result.push({ ...row, quote }); start = match.index + match[0].length;
  }
  const quote = row.text.slice(start).trim(); if (quote) result.push({ ...row, quote }); return result;
}
const titlePattern = /「([^」]*预算)」|“([^”]*预算)”|"([^"\n]*预算)"/g;
const titlesIn = text => [...text.matchAll(titlePattern)].map(match => match.slice(1).find(Boolean));
const evidence = source => ({ sourceTurn: source.sourceTurn, quote: source.quote });
const itemMoney = (source, title) => moneyLiterals(title ? source.quote.split(title).join(' ') : source.quote);
const names = { CNY: ['人民币', 'CNY'], HKD: ['港币', '港元', '香港币', 'HKD'], USD: ['美元', 'USD'],
  EUR: ['欧元', 'EUR'], JPY: ['日元', 'JPY'], GBP: ['英镑', 'GBP'], CAD: ['加元', 'CAD'], AUD: ['澳元', 'AUD'] };
function currencyIn(text, code) {
  const normalized = text.normalize('NFKC');
  return (names[code] || [code]).some(word => /^[A-Z]{3}$/.test(word)
    ? new RegExp(`(?:^|[^A-Za-z])${word}(?:$|[^A-Za-z])`, 'i').test(normalized) : normalized.includes(word));
}
const foreignIn = text => Object.keys(names).filter(code => code !== 'CNY' && currencyIn(text, code));
function bookingRejected(text) { return /(?:不要|不能|不允许|拒绝|禁止|别|不得|不按)[^，。；;！？\n]{0,20}(?:人民币|CNY)/i.test(mask(text)); }
function bookingApproval(text) {
  const active = mask(text);
  if (bookingRejected(text)) return null;
  const approval = /(?:按|以|用|采用|选择|选用|使用|改成|改为)[^，。；;！？\n]{0,12}(?:人民币|CNY)(?:[^，。；;！？\n]{0,20}(?:入账|登记|记账|预算|口径|纳入|数值)|\s*(?:吧|即可|就可以|可以了|就行|也行|。|$))/i;
  if (!approval.test(active) || /(?:是否|可否|能否|吗|么|\?|？)/.test(active)) return null;
  if (/(?:如果|若|要是|假如|如)[^。；;！？\n]{0,40}(?:没有|无外币|无港币|不支持|不提供|不能选|不可选)[^。；;！？\n]{0,40}(?:人民币|CNY)/i.test(active)) return 'CNY_if_unsupported';
  return /(?:如果|假如|假设|若|要是|例如|比如|示例|样例)/.test(active) ? null : 'CNY';
}
const explicitCycles = text => [...text.matchAll(/(?:周期[\s：:=「“"']*(月|季|年)|每(月|季|年)|(月|季|年)度|按(月|季|年))/g)]
  .map(match => match.slice(1).find(Boolean));
function optionalValue(text, field) {
  const match = optionalFieldPattern(field).exec(text);
  return match ? match.slice(1).find(value => value !== undefined)?.trim() : undefined;
}
function optionalFieldPattern(field, flags) {
  const label = field === 'notes' ? '(?:备注|notes)' : '(?:路径|route)';
  return new RegExp(`${label}\\s*[：:=]\\s*(?:「([^」]*)」|“([^”]*)”|"([^"\\n]*)"|([^，。；;！？!?\\n]*))`, flags);
}
// This parser creates identity only from complete, verbatim structured USER
// budget lines. No model title, summary, or assistant text is parsed here.
function parseItem(line) {
  const classified = classifyCurrentTurn(line.text);
  if (classified.businessSuppressed || classified.memoryRequest && !classified.businessMessage.includes(line.quote)
    || /^(?:假设|假如|如果我|示例|例如)/.test(mask(classified.businessMessage).trim())) return null;
  const titles = titlesIn(line.quote); if (titles.length !== 1) return null;
  const title = titles[0], body = line.quote.slice(line.quote.indexOf(title) + title.length);
  const typeMatches = [...body.matchAll(/(?:用途|类型|分类|budgetType)[\s：:=「“"']*(吃|买|行)/g)].map(match => match[1]);
  const dates = [...new Set(body.match(/20\d{2}-\d{2}-\d{2}/g) || [])], cycles = [...new Set(explicitCycles(body))];
  const amounts = [...itemMoney({ quote: body }, '')], currencies = Object.keys(names).filter(code => currencyIn(body, code));
  if (typeMatches.length !== 1 || dates.length !== 1 || cycles.length !== 1 || amounts.length !== 1 || currencies.length !== 1) return null;
  const canonicalFields = { title, budgetType: typeMatches[0], amount: amounts[0], cycle: cycles[0], date: dates[0], originalCurrency: currencies[0] };
  const fields = { title, budgetType: canonicalFields.budgetType, budgetAmount: canonicalFields.amount, cycle: canonicalFields.cycle, planDate: canonicalFields.date };
  for (const field of ['route', 'notes']) { const value = optionalValue(body, field); if (value !== undefined) fields[field] = value; }
  try {
    if (!validDate(dates[0]) || normalizeBusinessFields(KIND, fields).missingFields.length) return null;
  } catch { return null; }
  return Object.freeze({ ...line, canonicalFields: Object.freeze(canonicalFields), fields: Object.freeze(fields) });
}

// Routing proof for a complete structured item. Consume only its known fields
// and a bounded budget-preparation command; any other text stays for the model.
// Unknown text is not an invalid request and must never be silently discarded.
function isBudgetOnlyRequest(message, item) {
  const known = item?.canonicalFields, fields = item?.fields;
  if (!known || !fields || typeof message !== 'string') return false;
  const escape = value => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let remaining = message;
  for (const field of ['route', 'notes']) {
    if (fields[field] === undefined) continue;
    let ambiguous = false;
    remaining = remaining.replace(optionalFieldPattern(field, 'g'), (whole, corner, curved, quoted, plainValue) => {
      if (plainValue != null && /\s|顺便|同时|另外|还有|并且|请|解释|分析|推荐|查一下|说说|如何|怎么/.test(plainValue.trim())) ambiguous = true;
      const value = (corner ?? curved ?? quoted ?? plainValue)?.trim();
      return value === fields[field] ? ' ' : whole;
    });
    if (ambiguous) return false;
  }
  remaining = remaining.replace(titlePattern, (whole, ...groups) =>
    groups.slice(0, 3).find(Boolean) === known.title ? ' ' : whole);
  remaining = remaining.replace(new RegExp(`(?:用途|类型|分类|budgetType)[\\s：:=「“"']*${escape(known.budgetType)}[」”"']?`, 'g'), ' ');
  remaining = remaining.replace(new RegExp(`(?:周期[\\s：:=「“"']*${escape(known.cycle)}[」”"']?|每${escape(known.cycle)}|${escape(known.cycle)}度|按${escape(known.cycle)})`, 'g'), ' ');
  remaining = remaining.replace(new RegExp(`(?:起始日期|开始日期|起始日|开始日|日期|planDate)?\\s*[：:=]?\\s*${escape(known.date)}`, 'g'), ' ');
  const sourceCurrencies = names[known.originalCurrency] || [known.originalCurrency];
  const currencies = [...sourceCurrencies, ...sourceCurrencies.map(value => `元${value}`),
    ...(known.originalCurrency === 'CNY' ? ['元人民币', '元', '块'] : [])].sort((a, b) => b.length - a.length).map(escape).join('|');
  const money = new RegExp(`(?:(?:${currencies})\\s*)?(\\d+(?:\\.\\d{1,2})?)\\s*(?:${currencies})?`, 'g');
  remaining = remaining.replace(money, (whole, amount) => canonical(amount) === canonical(known.amount) ? ' ' : whole);
  const command = /^(?:请|麻烦)?(?:帮我|给我)?(?:先)?(?:生成|准备|创建|建立|登记|记录|保存|做)(?:刚才的|这(?:一)?笔|这(?:一)?条|该|本笔|一个|一笔)?(?:购物|交通|出行|餐饮)?(?:预算)?(?:草稿(?:并登记)?|待核对(?:草稿)?)?(?:给我|即可|吧)?$/;
  const booking = /^(?:不换汇|不做汇率换算|保留原(?:币|币种|港币)(?:口径|背景)?|不要改成人民币|按人民币(?:登记|入账)|备注原币|请?以人民币预算口径准备(?:购物|交通|出行|餐饮)?预算草稿(?:并保留(?:港币|原币)备注)?)$/;
  const continuation = /^(?:(?:购物|交通|出行|餐饮)(?:这(?:一)?条|这(?:一)?笔)?(?:先)?给我草稿|继续(?:原草稿|原卡|那笔预算|这笔预算)|把(?:刚才|之前|原来)?(?:那一笔|这一笔)(?:购物|交通|出行|餐饮)?预算算进去|好|好的|可以|对|没错|你说的没错|就按你的来|现在重新来)$/;
  const approval = /^(?:如果(?:没有|不支持|不能选择)(?:港币|外币|HKD)(?:选择|选项)?|(?:那就)?(?:以|按|用)人民币(?:入账|登记)|备注显示(?:港币|原币|HKD)(?:即可)?)$/;
  return remaining.split(/[，,。；;！？!?\n]/).map(value => value.replace(/[：:「」“”"'\s]/g, ''))
    .every(value => !value || command.test(value) || booking.test(value) || continuation.test(value) || approval.test(value));
}

function hasBudgetAuxiliaryRequest(message, catalog, currentTurn) {
  const items = (catalog?.sources || []).map(source => catalog.map.get(source.sourceRef))
    .filter(item => item?.sourceTurn === currentTurn);
  if (items.length) return items.length !== 1 || !isBudgetOnlyRequest(message, items[0]);
  // Historical selection/approval must cover the whole reply too. Unknown
  // residual text stays in model finalization instead of a keyword denylist.
  return !(catalog?.sources || []).some(source =>
    isBudgetOnlyRequest(String(message || ''), catalog.map.get(source.sourceRef)));
}
function createBudgetSourceCatalog(input) {
  if (!plain(input)) fail('source.arrays'); const rows = sourceRows(input);
  if (input.extraSources != null) {
    if (!Array.isArray(input.extraSources)) fail('source.extra');
    for (const source of input.extraSources) if (!plain(source) || source.role != null && source.role !== 'user'
      || !rows.some(row => row.turnId === source.turnId && row.text === source.text && row.sourceDate === source.sourceDate)) fail('source.extra');
  }
  const map = new Map();
  const bind = row => { let ref; do { ref = `bsrc_${randomBytes(8).toString('hex')}`; } while (map.has(ref)); map.set(ref, row); return ref; };
  // Raw turn refs are server-private compatibility bindings, never published as
  // budget choices. They cannot select anything unless the current user points
  // to exactly one real canonical item by its actual type and amount.
  rows.forEach(row => bind(Object.freeze({ ...row, quote: row.text })));
  const items = rows.flatMap(lines).map(parseItem).filter(Boolean).sort((a, b) => b.sourceTurn - a.sourceTurn).slice(0, MAX_SOURCES);
  const sources = items.map(item => {
    const sourceRef = bind(item);
    return Object.freeze({ sourceRef, text: item.quote, sourceDate: item.sourceDate, canonicalFields: item.canonicalFields });
  });
  const catalog = Object.freeze({ sources: Object.freeze(sources), map });
  catalogs.set(catalog, { rows, items, bindings: new Map(map), map }); return catalog;
}
function checkedCatalog(context) {
  if (!plain(context)) fail('context.object'); const stored = catalogs.get(context.catalog);
  if (!stored || context.catalog.map !== stored.map || stored.map.size !== stored.bindings.size) fail('source.catalog');
  for (const [ref, row] of stored.bindings) if (stored.map.get(ref) !== row) fail('source.catalog');
  const rows = sourceRows(context);
  if (rows.length !== stored.rows.length || rows.some((row, index) => Object.keys(row).some(key => row[key] !== stored.rows[index]?.[key]))) fail('source.changed');
  if (!Number.isInteger(context.currentTurn) || context.currentTurn < 0 || context.currentTurn >= rows.length
    || rows[context.currentTurn].turnId !== context.requestId || !Number.isFinite(context.sentAt)
    || context.userId == null || typeof context.conversationId !== 'string' || !context.conversationId.trim()) fail('context.identity');
  if (!context.businessPolicy || context.businessPolicy.enabled === false || !Array.isArray(context.businessPolicy.actions)
    || !context.businessPolicy.actions.includes(KIND) || !Array.isArray(context.businessPolicy.domains)
    || !context.businessPolicy.domains.includes('budget')) fail('semantic.capability', 'prepare_budget', 'AI_TOOL_DENIED', 403);
  return stored;
}
function one(sources, rule) { if (sources.length !== 1) fail(rule); return sources[0]; }
const sameFields = (fields, task) => Object.entries(fields).every(([key, value]) => key === 'budgetAmount'
  ? canonical(value) === canonical(task.fields[key]) : value === task.fields[key]);
const sameItem = (left, right) => JSON.stringify(left.canonicalFields) === JSON.stringify(right.canonicalFields)
  && JSON.stringify(left.fields) === JSON.stringify(right.fields);
function prepareBudgetInput(input, context) {
  const args = validateBudgetPrepareTool('prepare_budget', input), stored = checkedCatalog(context);
  let selected = stored.bindings.get(args.sourceRef);
  if (!selected) fail('source.reference', 'prepare_budget.sourceRef', 'AI_REF_INVALID', 403);
  const current = stored.rows[context.currentTurn], currentFull = { ...current, quote: current.text };
  const classified = classifyCurrentTurn(current.text), active = mask(classified.businessMessage);
  const currentBusiness = { ...current, text: classified.businessMessage, quote: classified.businessMessage };
  if (classified.businessSuppressed || /^(?:假如|假设|如果我(?:说|让|要求)|举例|例如|示例|样例)/.test(active.trim())) fail('semantic.sourceRole');
  const old = readSemanticTasks(context.previousState, { ...context, now: context.sentAt });
  if (context.previousState != null && !old) fail('semantic.taskState', 'prepare_budget', 'AI_SEMANTIC_SOURCE_CONFLICT', 409);
  const currentLines = lines(currentBusiness), currentTypes = Object.keys(typeWords).filter(type => typeIn(classified.businessMessage, type));
  if (!selected.canonicalFields) {
    if (selected.sourceTurn !== context.currentTurn || currentTypes.length !== 1 || currentTypes[0] !== args.budgetType) fail('source.taskIdentity');
    const relevant = currentLines.filter(line => typeIn(line.quote, args.budgetType));
    const moneyLine = one(relevant.filter(line => moneyLiterals(line.quote).size), 'source.amountAmbiguous');
    const amount = one([...moneyLiterals(moneyLine.quote)], 'source.amountAmbiguous');
    if (canonical(args.budgetAmount) !== amount) fail('semantic.fieldSource', 'prepare_budget.budgetAmount');
    const candidates = stored.items.filter(item => item.canonicalFields.budgetType === currentTypes[0]
      && canonical(item.canonicalFields.amount) === amount && item.canonicalFields.originalCurrency === args.originalCurrency);
    if (!candidates.length || candidates.some(item => !sameItem(item, candidates[0]))) fail('source.taskAmbiguous');
    selected = candidates[0]; // items are newest-first; identical facts only.
  }
  const origin = selected, canonicalFields = origin.canonicalFields, title = canonicalFields.title;
  if (args.budgetType !== canonicalFields.budgetType) fail('source.taskType', 'prepare_budget.budgetType');
  if (args.originalCurrency !== canonicalFields.originalCurrency) fail('semantic.currencySource', 'prepare_budget.originalCurrency');
  const explicitTitles = titlesIn(classified.businessMessage);
  if (explicitTitles.length && !explicitTitles.includes(title)) fail('source.taskIdentity');
  const relevantCurrent = currentLines.filter(line => line.quote.includes(title) || typeIn(line.quote, canonicalFields.budgetType));
  if (!relevantCurrent.length && currentTypes.length) fail('source.taskIdentity');
  const matchingTasks = (old?.tasks || []).filter(task => task.kind === KIND && (task.fields.title === title
    || [task.originalCurrencySource, ...Object.values(task.fieldSources)].some(source => source?.turnId === origin.turnId && source.quote === origin.quote)));
  if (matchingTasks.length > 1) fail('semantic.taskAmbiguous'); const previous = matchingTasks[0];
  if (previous && (previous.expired || ['cancelled', 'completed'].includes(previous.status))) fail('semantic.taskEnded', 'prepare_budget', 'AI_SEMANTIC_SOURCE_CONFLICT', 409);
  const requestedDraft = /(?:给我|帮我|生成|准备|创建|做)[^。；;！？\n]{0,24}(?:草稿|待核对)/.test(active);
  if (!/预算/.test(classified.businessMessage) && !(currentTypes.length === 1 && currentTypes[0] === canonicalFields.budgetType && requestedDraft)
    && !(previous && /人民币|CNY|原卡|原草稿|继续|这一笔|这笔/i.test(active))
    // 追加180（S5b 修复④）：awaiting_selection 状态下服务器自问自答的裸肯定答复不判域外。
    && !(previous?.bookingPolicy?.decisionStatus === 'awaiting_selection' && bareAffirmativeReply(classified.businessMessage.trim()))) fail('intent.domainMismatch');
  if (!relevantCurrent.length && !previous && !classified.businessMessage.includes(title)) fail('source.taskIdentity');
  let freshMoney = relevantCurrent.filter(line => itemMoney(line, title).size);
  if (!freshMoney.length && !relevantCurrent.length && previous && !currentTypes.length)
    freshMoney = currentLines.filter(line => moneyLiterals(line.quote).size && /登记|入账|金额|改成|改为|调整/.test(mask(line.quote)));
  const amountSource = freshMoney.length ? one(freshMoney, 'source.amountAmbiguous') : origin;
  const actualAmounts = [...itemMoney(amountSource, title)];
  if (actualAmounts.length !== 1 || actualAmounts[0] !== canonical(args.budgetAmount)) fail('semantic.fieldSource', 'prepare_budget.budgetAmount');
  const freshDates = [...new Set(relevantCurrent.flatMap(line => line.quote.match(/20\d{2}-\d{2}-\d{2}/g) || []))];
  const freshCycles = [...new Set(relevantCurrent.flatMap(line => explicitCycles(line.quote)))];
  const dateSource = freshDates.length ? one(relevantCurrent.filter(line => line.quote.includes(one(freshDates, 'source.currentDate'))), 'source.currentDate') : origin;
  const cycleSource = freshCycles.length ? relevantCurrent.find(line => explicitCycles(line.quote).includes(one(freshCycles, 'source.currentCycle'))) : origin;
  if (freshDates.length && args.planDate !== freshDates[0]) fail('source.currentDate', 'prepare_budget.planDate');
  if (freshCycles.length && args.cycle !== freshCycles[0]) fail('source.currentCycle', 'prepare_budget.cycle');
  const fields = { title, budgetType: canonicalFields.budgetType, budgetAmount: args.budgetAmount,
    cycle: freshCycles[0] || canonicalFields.cycle, planDate: freshDates[0] || canonicalFields.date };
  const fieldEvidence = { title: evidence(origin), budgetType: evidence(origin), budgetAmount: evidence(amountSource),
    cycle: evidence(cycleSource), planDate: evidence(dateSource) };
  for (const field of ['route', 'notes']) {
    if (args[field] === undefined || args[field] === '') continue;
    let source = [...relevantCurrent, origin].find(line => optionalValue(line.quote, field) === args[field]);
    if (!source && field === 'notes' && /^(?:港币|HKD)$/i.test(args[field]) && /备注[^。；;！？\n]{0,20}(?:港币|HKD)/i.test(classified.businessMessage)) source = currentBusiness;
    if (source) { fields[field] = args[field]; fieldEvidence[field] = evidence(source); }
  }
  const normalized = normalizeBusinessFields(KIND, fields, { now: context.sentAt }); if (normalized.missingFields.length) fail('fields.required');
  if (previous?.bookingPolicy?.decisionStatus === 'selected' && typeof previous.fields.notes === 'string'
    && typeof normalized.fields.notes === 'string' && previous.fields.notes.startsWith(`${normalized.fields.notes}\n原币种 `)) {
    delete normalized.fields.notes; delete fieldEvidence.notes;
  }
  // 追加180（S5b 修复④）：裸肯定答复视作对服务器待选人民币口径的确认（bookingChoice 口径由服务器问题决定）。
  const bareConfirm = previous?.bookingPolicy?.decisionStatus === 'awaiting_selection' && bareAffirmativeReply(classified.businessMessage);
  const approval = bookingApproval(classified.businessMessage) ?? (bareConfirm ? 'CNY' : null),
    selectedApproval = bareConfirm || args.bookingChoice !== 'native' && approval !== null;
  if (foreignIn(amountSource.quote).some(code => code !== canonicalFields.originalCurrency)) fail('semantic.currencySource', 'prepare_budget.originalCurrency');
  if (canonicalFields.originalCurrency === 'CNY' && (old?.tasks.some(task => task.fields.title === title && task.bookingPolicy?.originalCurrency !== undefined
    && task.bookingPolicy.originalCurrency !== 'CNY') || stored.items.some(item => item.canonicalFields.title === title && item.canonicalFields.originalCurrency !== 'CNY')))
    fail('semantic.currencySource', 'prepare_budget.originalCurrency');
  let currency = { source: canonicalFields.originalCurrency, basis: selectedApproval && approval === 'CNY' ? 'CNY' : 'native' };
  const alternatives = [];
  if (selectedApproval) {
    const approvalSource = classified.memoryRequest
      ? currentLines.find(line => bookingApproval(line.quote) === approval) : currentFull;
    if (!approvalSource) fail('semantic.policySource');
    if (approval === 'CNY') currency.decisionEvidence = evidence(approvalSource);
    else alternatives.push({ when: 'unsupported_currency', basis: 'CNY', evidence: evidence(approvalSource) });
  }
  let previousState = context.previousState, taskRef = previous ? { taskId: previous.taskId, itemId: previous.itemId, revision: previous.revision } : undefined;
  if (!previous && canonicalFields.originalCurrency !== 'CNY' && origin.sourceTurn !== amountSource.sourceTurn && currencyIn(amountSource.quote, 'CNY')) {
    const seedFields = { title, budgetType: canonicalFields.budgetType, budgetAmount: canonicalFields.amount };
    const seed = resolveSemanticInterpretation({ version: 1, tasks: [{ kind: KIND, action: 'prepare', fields: seedFields,
      fieldEvidence: Object.fromEntries(Object.keys(seedFields).map(field => [field, evidence(origin)])), requestEvidence: evidence(currentFull),
      currency: { source: canonicalFields.originalCurrency, basis: 'native' } }] }, context);
    previousState = seed.state; const task = seed.decisions[0].task; taskRef = { taskId: task.taskId, itemId: task.itemId, revision: task.revision };
  }
  if (previous?.bookingPolicy?.decisionStatus === 'selected' && !bookingRejected(classified.businessMessage)
    && sameFields(normalized.fields, previous) && canonicalFields.originalCurrency === previous.bookingPolicy.originalCurrency) currency = undefined;
  const candidate = { kind: KIND, action: 'prepare', fields: normalized.fields, fieldEvidence, requestEvidence: evidence(currentFull),
    ...(taskRef ? { taskRef } : {}), ...(currency ? { currency } : {}), alternatives };
  const resolution = resolveSemanticInterpretation({ version: 1, tasks: [candidate] }, { ...context, previousState });
  const decision = resolution.decisions[0], finalFields = normalizeBusinessFields(KIND, decision.fields, { now: context.sentAt });
  const receipt = { status: decision.action === 'needs_specific_review' ? 'needs_specific_review' : decision.action === 'read_original' ? 'read_original' : 'prepared_input',
    action: decision.action, kind: KIND, fields: { ...finalFields.fields }, missingFields: [...finalFields.missingFields], sourceRef: args.sourceRef,
    originalCurrency: canonicalFields.originalCurrency, requestedBookingChoice: args.bookingChoice,
    bookingChoice: decision.bookingPolicy?.decisionStatus === 'selected' ? 'CNY' : 'native', resume: Boolean(previous), saved: false };
  return { resolution, decision, receipt };
}

module.exports = { budgetPrepareDefinitions, validateBudgetPrepareTool, createBudgetSourceCatalog, prepareBudgetInput,
  isBudgetOnlyRequest, hasBudgetAuxiliaryRequest };
