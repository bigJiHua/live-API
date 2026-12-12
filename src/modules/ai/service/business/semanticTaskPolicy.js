const crypto = require('crypto');
const { AiError } = require('../core/errors');
const { canonical, moneyLiterals } = require('../claims/v3Evidence');
const { classifyCurrentTurn } = require('../conversation/currentTurnIntent');
const { KIND_FIELDS, validateInterpretation } = require('../orchestration/v3Schema');
const { TODO_WRITES, todoDateEvidence, matchesTodoEventType, reminderClockNotice } = require('./todoConversationEvidence');

const VERSION = 1, TTL = 24 * 60 * 60 * 1000;
const POLICY_RULES = Object.freeze([
  { ruleId: 'execution.identityAndSource', version: 1, class: 'invariant', negotiable: false },
  { ruleId: 'execution.reviewVersionAndReceipt', version: 1, class: 'invariant', negotiable: false },
  { ruleId: 'budget.currencyColumn', version: 1, class: 'storage', negotiable: false },
  { ruleId: 'budget.numericBasisRestatement', version: 1, class: 'negotiable', kind: 'budget.create',
    alternatives: ['CNY'], noConversion: true },
]);
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value == null ? null :
  Object.keys(value).sort().map(key => [key, value[key]]))).digest('hex');
const copy = value => JSON.parse(JSON.stringify(value));
const uuid = value => typeof value === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);
const validDate = value => typeof value === 'string' && /^20\d{2}-\d{2}-\d{2}$/.test(value)
  && Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
function invalid(rule, path = 'interpretation') {
  const error = new AiError('语义任务缺少对应用户来源或与当前任务不一致，请纠正解释，不要要求用户改成固定口令。', 400, 'AI_INVALID_RESULT');
  Object.defineProperty(error, 'validationDiagnostic', { value: { issues: [{ path, rule }] } });
  throw error;
}
function sourceEvidence(evidence, context, field, noRepair = false, path = 'interpretation') {
  if (!evidence || !Number.isInteger(evidence.sourceTurn) || typeof evidence.quote !== 'string' || !evidence.quote.trim()) invalid('semantic.source', path);
  const text = context.userTurns[evidence.sourceTurn];
  if (typeof text !== 'string' || !text.includes(evidence.quote) && (field == null || noRepair)
    || !context.userTurnIds[evidence.sourceTurn]) invalid('semantic.source', path);
  // This is a user-source boundary, not an action-keyword interpreter.
  const classified = classifyCurrentTurn(text);
  // 追加179（S2b）：转写责任反转（语义层）——模型复述失真不再整轮拒绝。request 证据指
  // 当前轮时由服务器锚定整轮原文；fieldEvidence 重建为服务器切分后的业务子句（记忆混排
  // 轮不越语义角色边界）。政策证据（decision/note，field==null）与金额字段携带异额字面时
  // 不救援：伪造批准/金额挪用照旧拒绝。sourceTurn/turnId/text 永不改写。
  let quote = evidence.quote;
  if (field === 'request' && evidence.sourceTurn === context.currentTurn) quote = text;
  else if (field != null && !noRepair && !text.includes(quote)) quote = classified.businessMessage || text;
  if (!quote.trim()) invalid('semantic.source', path);
  const currentRequest = field === 'request' && evidence.sourceTurn === context.currentTurn
    && quote === text && classified.businessMessage;
  if (classified.memoryRequest && (classified.businessSuppressed
    || !currentRequest && !classified.businessMessage.includes(quote))) invalid('semantic.sourceRole', path);
  return { turnId: context.userTurnIds[evidence.sourceTurn], sourceDate: context.userTurnDates[evidence.sourceTurn],
    text, quote, ...(field ? { field } : {}) };
}
const currencyNames = Object.freeze({ CNY: ['人民币', 'CNY'], HKD: ['港币', '港元', '香港币', 'HKD'], USD: ['美元', 'USD'],
  EUR: ['欧元', 'EUR'], JPY: ['日元', 'JPY'], GBP: ['英镑', 'GBP'], CAD: ['加元', 'CAD'], AUD: ['澳元', 'AUD'] });
function currencyIn(text, code) {
  const normalized = String(text || '').normalize('NFKC');
  return (currencyNames[code] || [code]).some(word => normalized.toUpperCase().includes(word.toUpperCase()));
}
// 2026-11-22（负责人拍板）：用户没点名币种就一律人民币，不猜。
// 币种决策对象由服务器填（模型只负责听懂），弱模型在 currency.decisionEvidence 上写错
// 是「纠正轮耗尽 → AI_VALIDATION_EXHAUSTED」的主因之一。
const FOREIGN_CURRENCIES = Object.freeze(Object.keys(currencyNames).filter(code => code !== 'CNY'));
function foreignCurrencyIn(text) {
  const normalized = String(text || '').normalize('NFKC').toUpperCase();
  return FOREIGN_CURRENCIES.filter(code => currencyNames[code].some(word => normalized.includes(word.toUpperCase())));
}
// 普通收支（budget.create 走它自己的折算策略，不动）：币种决策由服务器填成 CNY。
// 用户原话点名了外币 → 不猜、不静默改写：保留模型的币种决定交给既有策略判定
// （普通记账不支持外币会按 semantic.currencySource 报错；预算折算链照旧）。
// 2026-11-23 审计修复：外币判定必须同时看**用户本轮原话**——此前只看模型写的 quote，
// 模型漏引「美元」两个字时，会把用户点名用美元记的账静默改成 CNY。
function normalizeInterpretationCurrency(output, message) {
  const interpretation = output?.interpretation;
  if (!interpretation || !Array.isArray(interpretation.tasks)) return output;
  return { ...output, interpretation: { ...interpretation, tasks: interpretation.tasks.map(task => {
    if (!task || typeof task !== 'object' || task.kind === 'budget.create') return task;
    const quotes = [typeof message === 'string' ? message : '', task.requestEvidence?.quote,
      ...Object.values(task.fieldEvidence || {}).map(item => item?.quote)]
      .filter(quote => typeof quote === 'string');
    const model = task.currency;
    const modelValid = model && typeof model === 'object' && !Array.isArray(model) && typeof model.source === 'string';
    if (foreignCurrencyIn(quotes.join(' ')).length) return modelValid ? task : { ...task, currency: null };
    const amountEvidence = task.fieldEvidence?.amount;
    const decisionEvidence = amountEvidence && Number.isInteger(amountEvidence.sourceTurn) && typeof amountEvidence.quote === 'string'
      ? { sourceTurn: amountEvidence.sourceTurn, quote: amountEvidence.quote } : null;
    return { ...task, currency: { source: 'CNY', basis: 'CNY', decisionEvidence } };
  }) } };
}
function evidenceClause(source) {
  const index = source.text.indexOf(source.quote);
  if (index < 0) return '';
  const before = source.text.slice(0, index).split(/[。；;！？\n]/).at(-1);
  const after = source.text.slice(index + source.quote.length).split(/[。；;！？\n]/)[0];
  return before + source.quote + after;
}
function moneySourceContext(source) {
  if (!source) return '';
  const index = source.text.indexOf(source.quote);
  const line = source.text.slice(0, index).split('\n').at(-1) + source.quote + source.text.slice(index + source.quote.length).split('\n')[0];
  return line;
}
function activeDecisionQuote(source) {
  const masked = source.text.replace(/「[^」]*」|『[^』]*』|“[^”]*”|"(?:\\.|[^"\\])*"|`[^`]*`/g, text => ' '.repeat(text.length));
  const start = source.text.indexOf(source.quote);
  if (start < 0 || !masked.slice(start, start + source.quote.length).trim()) return false;
  const clause = evidenceClause(source);
  return currencyIn(source.quote, 'CNY') && !/(?:不要|不能|不允许|拒绝|禁止|别|不得|不按)[^，。；;！？\n]{0,20}(?:人民币|CNY)/i.test(clause);
}
function deniedOperation(text) {
  // These are explicit non-authority boundaries, not a vocabulary required to
  // permit natural requests. The model still owns positive intent interpretation.
  return /(?:不要|别|不用|不必|禁止|不得|不能)\s*(?:再)?\s*(?:生成|准备|创建|登记|录入|执行|启动|删除|修改|更新|取消)/.test(text)
    || /^(?:假如|假设|如果我(?:说|让|要求))/.test(text.trim());
}
// 追加180（S5b 修复④）：服务器自问自答。bookingPolicy 处于 awaiting_selection 即服务器
// 已就人民币口径发问并等待选择；此时用户本轮的裸肯定答复（是/好的/确认…）就是对该
// 问题的确认，语义门不再要求答复里出现「人民币」字面。仅限该状态，不放宽其它授权边界。
const BARE_AFFIRMATIVE = /^(?:是的?|好(?:的|呀|啊)?|嗯+|确认|可以|行|对|OK|ok)[。！!？?，,\s]*$/;
function bareAffirmativeReply(text) { return typeof text === 'string' && BARE_AFFIRMATIVE.test(text.trim()); }
// 2026-11-15 fieldMatches 对齐修复（PLAN_AI_FIELDMATCH_DIRECTION_ALIGNMENT_20261115）：
// 原兜底分支把任何非文本值 String() 后要求 quote 含该字面（direction 0/1 → 「quote 须含
// 字符 "0"/"1"」），实测五道门全灭、交易 prepare 通道结构性不可通过。以下按字段语义
// 重设验收条件；均为「证据文本须真实支撑字段值」的窄口径，不引入任何白名单放行。
// direction 词表同时供反馈层 directionSourceHints 使用（单一来源）。
const DIRECTION_WORDS = Object.freeze({
  0: Object.freeze(['支出', '消费', '花', '付', '买', '吃', '购物']),
  1: Object.freeze(['收入', '收款', '进账', '到账', '奖金', '工资', '红包', '退款', '报销', '返现', '收益', '利息']),
});
const CNY_TEXT = /元|块|人民币|RMB|CNY/i;
const DAY_MS = 86400000;
// 2026-11-15 数字字段按值语义验收（负责人批准的同类审计修复）：数字字面 或 中文数词+
// 字段单位/枚举词精确对齐，不再把数字值 String() 后当字面字符匹配。词表窄口径，表驱动。
const CHINESE_DIGITS = Object.freeze({ 零: 0, 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 });
const PRIORITY_WORDS = Object.freeze({ 1: Object.freeze(['高', '重要', '紧急']), 2: Object.freeze(['中', '一般']), 3: Object.freeze(['低', '不重要']) });
const NUMBER_UNITS = Object.freeze({ remindDays: ['天', '日'], useYears: ['年'], residualRate: ['％', '%', '百分之'] });
function chineseNumeralValue(run) {
  if (run === '十') return 10;
  const tenIndex = run.indexOf('十');
  if (tenIndex < 0) return Object.hasOwn(CHINESE_DIGITS, run) ? CHINESE_DIGITS[run] : null;
  const tens = run[0] === '十' ? 1 : CHINESE_DIGITS[run[0]];
  const ones = run.length > tenIndex + 1 ? CHINESE_DIGITS[run[tenIndex + 1]] : 0;
  return tens == null || ones == null ? null : tens * 10 + ones;
}
function chineseQuantityMatches(quote, value, units) {
  const runChars = Object.keys(CHINESE_DIGITS);
  for (let index = 0; index < quote.length; index++) {
    if (!runChars.includes(quote[index])) continue;
    let end = index;
    while (end + 1 < quote.length && runChars.includes(quote[end + 1])) end++;
    const run = quote.slice(index, end + 1);
    const after = quote.slice(end + 1, end + 1 + 3);
    // 「百分之十」是前缀形态：数词前缀 百分之 也算命中（仅 residualRate 的单位表含它）
    const prefixed = units.includes('百分之') && quote.slice(0, index).endsWith('百分之');
    if (units.some(unit => after.startsWith(unit)) || prefixed) {
      const parsed = chineseNumeralValue(run);
      if (parsed === value) return true;
    }
    index = end;
  }
  return false;
}
function fieldMatches(field, value, quote, sourceDate) {
  if (value == null) return true;
  if (field === 'direction' && (value === 0 || value === 1)) return DIRECTION_WORDS[value].some(word => quote.includes(word));
  if (field === 'currency' && typeof value === 'string' && /^[A-Z]{3}$/.test(value)) {
    // 币种：三字母码必须由原话币种字面支撑；CNY 由「元/人民币」等口语字面支撑，
    // 或按 S4b 同口径——金额字面存在且全文无任何币种字面时按裸数字人民币理解；
    // 原话出现任何外币字面时一律不得判 CNY（防洗币，与 currencySource 门同口径）。
    if (value === 'CNY') {
      if (Object.keys(currencyNames).some(code => code !== 'CNY' && currencyIn(quote, code))) return false;
      return CNY_TEXT.test(String(quote).normalize('NFKC')) || moneyLiterals(quote).size > 0;
    }
    return currencyIn(quote, value);
  }
  if (['transDate', 'happenDate', 'planDate', 'buyDate', 'date'].includes(field) && typeof value === 'string' && validDate(value)) {
    // 日期：原话含同一 ISO 字面即支撑；否则相对日期词必须与该轮服务器已知的轮日期精确对齐
    //（今天/现在→当日，昨天→前一日，明天→次日）。当日另有 S4b 同口径：金额字面子句且
    // 无任何相对日期词时按当日理解（交易锚定在该轮，轮日期服务器已知）。
    if (quote.includes(value)) return true;
    if (!validDate(sourceDate)) return false;
    const offset = Date.parse(`${value}T00:00:00Z`) - Date.parse(`${sourceDate}T00:00:00Z`);
    if (offset === 0) return /今天|今日|现在|马上|立刻/.test(quote)
      || moneyLiterals(quote).size > 0 && !/昨天|昨日|前天|明天|明日|后天|大后天/.test(quote);
    if (offset === -DAY_MS) return /昨天|昨日/.test(quote);
    if (offset === DAY_MS) return /明天|明日/.test(quote);
    return false;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (field === 'priority') return quote.includes(String(value)) || (PRIORITY_WORDS[value] || []).some(word => quote.includes(word));
    const units = NUMBER_UNITS[field];
    if (units) return quote.includes(String(value)) || chineseQuantityMatches(quote, value, units);
  }
  if (['amount', 'budgetAmount', 'buyPrice'].includes(field)) return typeof value === 'string' && moneyLiterals(quote).has(canonical(value));
  if (['accountRef', 'categoryRef', 'targetRef', 'fundRef'].includes(field)) return true; // Fresh refs are independently resolved by the mainline.
  if (field === 'entries') return true; // The production date/return pair guard remains authoritative.
  if (typeof value === 'boolean') return true;
  const aliases = { 买: ['买', '购物'], 吃: ['吃', '餐饮'], 行: ['行', '交通', '出行'], 月: ['月'], 季: ['季'], 年: ['年'] };
  return (aliases[value] || [String(value)]).some(text => quote.includes(text));
}
function readSemanticTasks(value, { userId, conversationId, now = Date.now() } = {}) {
  if (!value || value.version !== VERSION || String(value.userId) !== String(userId) || value.conversationId !== conversationId
    || !Number.isSafeInteger(value.revision) || !Array.isArray(value.tasks) || value.tasks.length > 12) return null;
  try {
    const tasks = value.tasks.map(task => {
      if (!uuid(task.taskId) || !uuid(task.itemId) || !Number.isSafeInteger(task.revision) || task.revision < 1 || !KIND_FIELDS[task.kind]
        || !['pending', 'needs_input', 'needs_specific_review', 'cancelled', 'completed'].includes(task.status)
        || !Number.isFinite(task.expiresAt) || !Number.isFinite(task.createdAt) || task.createdAt > now || task.expiresAt <= task.createdAt || task.expiresAt > task.createdAt + TTL
        || !task.fields || Object.keys(task.fields).some(key => !KIND_FIELDS[task.kind].includes(key))
        || task.fieldsDigest !== digest(task.fields) || !task.fieldSources || !task.requestSource
        || task.proposalId != null && !uuid(task.proposalId)) throw new Error('Invalid task');
      for (const source of [task.requestSource, ...Object.values(task.fieldSources), ...(task.policySources || [])]) {
        if (!source || typeof source.text !== 'string' || typeof source.quote !== 'string' || !source.text.includes(source.quote)
          || typeof source.turnId !== 'string' || !validDate(source.sourceDate)) throw new Error('Invalid source');
      }
      if (task.bookingPolicy) {
        const policy = task.bookingPolicy;
        if (task.kind !== 'budget.create' || policy.ruleId !== 'budget.numericBasisRestatement' || policy.version !== 1
          || policy.bookingBasis !== 'CNY' || policy.noConversion !== true || policy.fieldsDigest !== task.fieldsDigest
          || canonical(String(task.fields.budgetAmount)) !== policy.numericAmount || policy.expiresAt !== task.expiresAt
          || !['selected', 'awaiting_selection', 'revoked', 'expired'].includes(policy.decisionStatus)
          || !uuid(policy.id) || !task.policySources?.length && policy.decisionStatus === 'selected') throw new Error('Invalid policy');
      }
      const safe = copy(task);
      if (safe.expiresAt <= now && !['cancelled', 'completed'].includes(safe.status)) safe.expired = true;
      return safe;
    });
    return { version: VERSION, userId: String(userId), conversationId, revision: value.revision, tasks };
  } catch { return null; }
}
function loadSemanticTasks(history, context) {
  for (let index = (history || []).length - 1; index >= 0; index--) {
    const business = history[index].business || history[index].meta?.business;
    if (business && Object.hasOwn(business, 'semanticTasks')) return readSemanticTasks(business.semanticTasks, context);
  }
  return null;
}
function summarizeSemanticTasks(state) {
  return state ? { version: VERSION, tasks: state.tasks.map(task => ({ taskRef: { taskId: task.taskId, itemId: task.itemId, revision: task.revision },
    kind: task.kind, status: task.expired ? 'expired' : task.status, ...(task.proposalId ? { proposalId: task.proposalId } : {}),
    ...(task.bookingPolicy ? { bookingPolicy: task.bookingPolicy } : {}) })) } : null;
}
function resolveSemanticInterpretation(input, context) {
  const interpretation = validateInterpretation(input);
  if (!interpretation) return null;
  const old = readSemanticTasks(context.previousState, { ...context, now: context.sentAt });
  const state = old ? copy(old) : { version: VERSION, userId: String(context.userId), conversationId: context.conversationId, revision: 0, tasks: [] };
  const decisions = [];
  for (const [index, interpreted] of interpretation.tasks.entries()) {
    const path = `interpretation.tasks[${index}]`;
    const previous = interpreted.taskRef && state.tasks.find(task => task.taskId === interpreted.taskRef.taskId && task.itemId === interpreted.taskRef.itemId);
    const candidate = interpreted.kind === 'todo.update' && interpreted.action === 'update_draft'
      && previous?.kind === 'todo.create' && previous.proposalId && !Object.hasOwn(interpreted.fields, 'targetRef')
      ? { ...interpreted, kind: previous.kind } : interpreted;
    if (!context.businessPolicy.actions.includes(candidate.kind)) invalid('semantic.capability', `${path}.kind`);
    const requestSource = sourceEvidence(candidate.requestEvidence, context, 'request', false, `${path}.requestEvidence`);
    // 追加179（S2b）：request 证据指当前轮时 sourceEvidence 已把 quote 锚定为整轮原文，
    // 这里比较重建后的锚定值；轮次指向错误仍由第一分支拦截。
    if (candidate.requestEvidence.sourceTurn !== context.currentTurn || requestSource.quote !== context.userTurns[context.currentTurn]) invalid('semantic.currentRequest', `${path}.requestEvidence`);
    const requestIntent = classifyCurrentTurn(requestSource.text);
    if (['prepare', 'update_draft', 'cancel'].includes(candidate.action)
      && (requestIntent.businessSuppressed || deniedOperation(requestIntent.businessMessage))) invalid('semantic.sourceRole', `${path}.requestEvidence`);
    if (candidate.taskRef) {
      if (!previous || previous.revision !== candidate.taskRef.revision || previous.kind !== candidate.kind || previous.expired
        || ['cancelled', 'completed'].includes(previous.status)) invalid('semantic.taskReference', `${path}.taskRef`);
    }
    const todo = TODO_WRITES.has(candidate.kind);
    if (todo && candidate.action === 'update_draft' && !previous) invalid('semantic.taskReference', `${path}.taskRef`);
    const todoWrite = todo && (candidate.action === 'update_draft' || candidate.action === 'prepare' && !previous?.proposalId || candidate.action === 'clarify');
    const clockNotice = todoWrite && reminderClockNotice(requestIntent.businessMessage, { existingReminder: previous?.fields.needRemind === true });
    if (clockNotice) {
      decisions.push({ action: 'clarify', kind: candidate.kind, task: previous, notice: clockNotice });
      continue;
    }
    const fields = { ...(previous?.fields || {}), ...(candidate.fields || {}) }, fieldSources = { ...(previous?.fieldSources || {}) };
    let needsTodoDate = false;
    for (const [field, value] of Object.entries(candidate.fields || {})) {
      const evidence = candidate.fieldEvidence[field];
      if (value == null) { delete fields[field]; delete fieldSources[field]; continue; }
      // 2026-11-15：缺证据从泛化的 semantic.source 分离为精准规则——模型（实测中连续
      // 漏给 currency/transDate 证据）现在收到「哪个字段缺条目」的直接指引；空串且未表态
      // （无证据条目）视为未提供，不要求证据也不校验，带证据的空串照旧走校验。
      if (!evidence && value !== '') invalid('semantic.evidenceRequired', `${path}.fieldEvidence.${field}`);
      if (value === '' && !evidence) continue;
      // 追加179（S2b）：金额字段的原引用若携带与字段值不同的金额字面，视为挪用伪造，
      // 关闭转述救援，照旧按逐字要求拒绝（防「fake amount source」洗白）。
      const noRepair = ['amount', 'budgetAmount', 'buyPrice'].includes(field) && typeof value === 'string'
        && (() => { const normalized = canonical(value);
          if (!evidence || typeof evidence.quote !== 'string') return false;
          const literals = [...moneyLiterals(evidence.quote)];
          return literals.length > 0 && !literals.includes(normalized); })();
      const source = sourceEvidence(evidence, context, field, noRepair, `${path}.fieldEvidence.${field}`);
      if (todoWrite && field === 'happenDate') {
        if (todoDateEvidence(source) !== value || (previous && previous.fields[field] !== value && source.turnId !== context.requestId)) {
          needsTodoDate = true;
          delete fields[field]; delete fieldSources[field];
        } else fieldSources[field] = source;
        continue;
      }
      // payMethod 是所选账户（accountRef）的服务器属性投影，不是用户原话可引用的字段：
      // 实际支付通道由账户实体决定，草稿卡展示该值供用户核对。仅在无 accountRef 携带时
      // 才要求原话文本支撑。
      const matched = field === 'payMethod' && Object.hasOwn(candidate.fields, 'accountRef')
        || (todo && field === 'eventType' ? matchesTodoEventType(value, source.quote) : fieldMatches(field, value, source.quote, source.sourceDate));
      if (!matched) invalid('semantic.fieldSource', `${path}.fieldEvidence.${field}`);
      fieldSources[field] = source;
    }
    const todoDateNotice = todoWrite && (needsTodoDate || candidate.kind === 'todo.create' && !fields.happenDate)
      ? '这条待办的日期还没确定。你想定在哪一天？' : null;
    if (todoDateNotice && previous?.proposalId) {
      decisions.push({ action: 'clarify', kind: candidate.kind, task: previous, notice: todoDateNotice });
      continue;
    }
    // A named source anchors historical fields. Equal money in an unrelated
    // old purchase is not permission to populate this new task.
    const identity = fields.title || fields.info || fields.content;
    // 守卫本意=具名来源锚定（防「同标题旧任务被挪用」）；identity 为空（transaction 等
    // 无标题 kind）时守卫不适用。原实现在 identity 为 undefined 时退化成 undefined===undefined
    // 恒真：轮内第二笔同 kind 任务必死、跨轮历史任务误杀，交易多笔/续轮 prepare 通道结构性全灭。
    if (identity && !previous && state.tasks.some(task => task.kind === candidate.kind
      && (task.fields.title || task.fields.info || task.fields.content) === identity
      && ['pending', 'needs_input', 'needs_specific_review', 'cancelled', 'completed'].includes(task.status))) invalid('semantic.taskReference', `${path}.taskRef`);
    if (!previous) for (const [field, source] of Object.entries(fieldSources)) {
      if (source.turnId !== context.requestId && identity && !source.text.includes(identity)) invalid('semantic.taskSource', `${path}.fieldEvidence.${field}`);
    }
    const task = { ...(previous || {}), taskId: previous?.taskId || crypto.randomUUID(), itemId: previous?.itemId || crypto.randomUUID(),
      revision: (previous?.revision || 0) + 1, kind: candidate.kind, fields, fieldSources, requestSource,
      createdAt: previous?.createdAt || context.sentAt, expiresAt: previous?.expiresAt || context.sentAt + TTL,
      fieldsDigest: digest(fields), status: todoDateNotice ? 'needs_input' : 'pending', policySources: previous?.policySources || [] };
    const policySources = [], currency = candidate.currency;
    if (!currency && candidate.kind === 'budget.create' && !previous?.bookingPolicy) {
      const quote = fieldSources.budgetAmount ? moneySourceContext(fieldSources.budgetAmount) : null;
      if (Object.entries(currencyNames).some(([code]) => code !== 'CNY' && currencyIn(quote, code)) && !currencyIn(quote, 'CNY')) invalid('semantic.currencySource', `${path}.currency`);
    }
    if (currency) {
      const currencySource = fieldSources.budgetAmount || fieldSources.amount || fieldSources.buyPrice;
      const originalCurrencySource = previous?.originalCurrencySource || previous?.fieldSources?.budgetAmount;
      let sourceForCurrency = currency.source !== 'CNY' && originalCurrencySource
        && currencyIn(evidenceClause(originalCurrencySource), currency.source) ? originalCurrencySource : currencySource;
      if (currency.source !== 'CNY' && !(sourceForCurrency && currencyIn(evidenceClause(sourceForCurrency), currency.source))) {
        // A first-time task may anchor its currency on any of its own validated
        // user sources (e.g. the catalog title line that names HKD), not only
        // the amount clause. The code must still appear verbatim in that quote.
        const anchor = Object.values(fieldSources).find(source => currencyIn(evidenceClause(source), currency.source));
        if (anchor) sourceForCurrency = anchor;
      }
      if (sourceForCurrency) task.originalCurrencySource = sourceForCurrency;
      if (currency.source === 'CNY' && currencySource && Object.entries(currencyNames).some(([code]) => code !== 'CNY' && currencyIn(moneySourceContext(currencySource), code))
        && !currencyIn(moneySourceContext(currencySource), 'CNY')) invalid('semantic.currencySource', `${path}.currency.source`);
      if (currency.source !== 'CNY' && (!sourceForCurrency || !currencyIn(evidenceClause(sourceForCurrency), currency.source))) invalid('semantic.currencySource', `${path}.currency.source`);
      if (candidate.kind !== 'budget.create' && currency.source !== 'CNY' && currency.basis !== 'native') invalid('semantic.policyNotApplicable', `${path}.currency`);
      if (candidate.kind === 'budget.create' && currency.source !== 'CNY') {
        const selected = currency.basis === 'CNY' ? currency.decisionEvidence : candidate.alternatives?.find(item => item.when === 'unsupported_currency' && item.basis === 'CNY')?.evidence;
        const selectedSource = selected ? sourceEvidence(selected, context, null, false, `${path}.currency.decisionEvidence`) : null;
        // 追加180（S5b 修复④）：服务器自问自答——awaiting_selection 状态下的裸肯定答复视为确认。
        const bareConfirm = selectedSource && previous?.bookingPolicy?.decisionStatus === 'awaiting_selection'
          && bareAffirmativeReply(selected.quote);
        if (selectedSource && !bareConfirm && !activeDecisionQuote(selectedSource)) invalid('semantic.policySource', `${path}.currency.decisionEvidence`);
        if (selected && selected.sourceTurn !== context.currentTurn && !previous?.policySources.some(source => source.turnId === selectedSource.turnId && source.quote === selectedSource.quote)) invalid('semantic.policySource', `${path}.currency`);
        if (currency.noteEvidence) policySources.push(sourceEvidence(currency.noteEvidence, context, null, false, `${path}.currency.noteEvidence`));
        if (selectedSource) policySources.push(selectedSource);
        task.status = selectedSource ? 'pending' : 'needs_specific_review';
        const background = `原币种 ${currency.source}；按人民币预算数值登记，未进行汇率换算。`;
        if (selectedSource) task.fields.notes = [task.fields.notes, background].filter(Boolean).join('\n');
        task.fieldsDigest = digest(task.fields);
        task.bookingPolicy = { ruleId: 'budget.numericBasisRestatement', version: 1, id: crypto.randomUUID(),
          originalCurrency: currency.source, bookingBasis: 'CNY', numericAmount: canonical(String(fields.budgetAmount || '')),
          noConversion: true, fieldsDigest: task.fieldsDigest, decisionStatus: selectedSource ? 'selected' : 'awaiting_selection',
          sourceIndices: [...new Set([candidate.requestEvidence.sourceTurn, ...(selected ? [selected.sourceTurn] : [])])], expiresAt: task.expiresAt };
        task.policySources = policySources;
      }
    } else if (previous?.bookingPolicy) {
      // Retain a chosen unchanged policy only for its exact task. Field changes
      // need a fresh semantic decision; do not keep an old approval digest.
      if (Object.keys(candidate.fields || {}).some(field => !['notes'].includes(field) && fields[field] !== previous.fields[field])) {
        task.status = 'needs_specific_review'; task.bookingPolicy = { ...previous.bookingPolicy, decisionStatus: 'awaiting_selection',
          numericAmount: canonical(String(fields.budgetAmount || '')), fieldsDigest: task.fieldsDigest };
      } else {
        task.bookingPolicy = { ...previous.bookingPolicy, fieldsDigest: task.fieldsDigest };
        if (task.bookingPolicy.decisionStatus !== 'selected') task.status = 'needs_specific_review';
      }
    }
    if (previous?.bookingPolicy && currency?.source === 'CNY') {
      const changedFields = Object.keys(candidate.fields || {}).some(field => field !== 'notes' && fields[field] !== previous.fields[field]);
      const selectedSource = currency.decisionEvidence ? sourceEvidence(currency.decisionEvidence, context, null, false, `${path}.currency.decisionEvidence`) : null;
      if (changedFields && (!selectedSource || !activeDecisionQuote(selectedSource) || currency.decisionEvidence.sourceTurn !== context.currentTurn)) {
        task.status = 'needs_specific_review';
        task.bookingPolicy = { ...previous.bookingPolicy, fieldsDigest: task.fieldsDigest,
          numericAmount: canonical(String(fields.budgetAmount || '')), decisionStatus: 'awaiting_selection' };
      } else if (selectedSource) {
        task.policySources = [selectedSource];
        task.bookingPolicy = { ...previous.bookingPolicy, fieldsDigest: task.fieldsDigest,
          numericAmount: canonical(String(fields.budgetAmount || '')), decisionStatus: 'selected' };
      } else if (previous.bookingPolicy.decisionStatus !== 'selected') task.status = 'needs_specific_review';
    }
    if (candidate.action === 'cancel') { task.status = 'cancelled'; if (task.bookingPolicy) task.bookingPolicy.decisionStatus = 'revoked'; }
    const existing = state.tasks.findIndex(item => item.taskId === task.taskId && item.itemId === task.itemId);
    if (existing >= 0) state.tasks[existing] = task; else { if (state.tasks.length >= 12) invalid('semantic.taskLimit'); state.tasks.push(task); }
    const action = todoDateNotice ? 'clarify' : task.status === 'needs_specific_review' ? 'needs_specific_review' : candidate.action === 'cancel' ? 'cancel'
      : candidate.action === 'query' && previous?.proposalId ? 'read_original'
        : ['query', 'clarify'].includes(candidate.action) ? candidate.action : previous?.proposalId ? (candidate.action === 'update_draft' ? 'update_draft' : 'read_original') : 'prepare';
    const amountSource = task.fieldSources.budgetAmount || task.fieldSources.amount || task.fieldSources.buyPrice;
    const amountEvidence = amountSource ? { sourceTurn: context.userTurnIds.indexOf(amountSource.turnId), quote: amountSource.quote } : candidate.requestEvidence;
    if (amountSource && amountEvidence.sourceTurn < 0) invalid('semantic.source', path);
    decisions.push({ action, kind: task.kind, fields: task.fields, evidence: amountEvidence,
      taskIndex: existing >= 0 ? existing : state.tasks.length - 1, task, sourceDigest: digest({ taskId: task.taskId, itemId: task.itemId, fieldsDigest: task.fieldsDigest }), bookingPolicy: task.bookingPolicy,
      ...(todoDateNotice ? { notice: todoDateNotice } : {}) });
  }
  state.revision++;
  return { state, decisions, summary: summarizeSemanticTasks(state) };
}
function bindSemanticProposal(state, taskIndex, proposal) {
  const result = copy(state), task = result.tasks[taskIndex];
  if (!task || proposal.kind !== task.kind || proposal.conversationId !== state.conversationId) invalid('semantic.proposalBinding');
  task.proposalId = proposal.id; task.proposalVersion = proposal.version;
  task.status = proposal.status === 'committed' ? 'completed' : proposal.status === 'discarded' ? 'cancelled' : proposal.missingFields?.length ? 'needs_input' : 'pending';
  return result;
}
// 2026-11-15 F3：semantic.fieldSource 命中 direction 时，把当前轮原话中支撑支出/收入的
// 逐字片段算给模型（S3 amountTurnHints 同构，服务器自有数据）。quote 仍受 sourceEvidence
// 逐字子串约束，这里只指路，不放行。
function directionSourceHints(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const clause = word => {
    const index = text.indexOf(word);
    if (index < 0) return null;
    const before = text.slice(0, index).split(/[。；;！？\n]/).pop();
    const after = text.slice(index + word.length).split(/[。；;！？\n]/)[0];
    return (before + word + after).slice(0, 80);
  };
  const sources = Object.entries(DIRECTION_WORDS).flatMap(([direction, words]) => {
    const word = words.find(item => text.includes(item));
    const quote = word ? clause(word) : null;
    return word && quote ? [{ direction: Number(direction), word, quote }] : [];
  });
  return sources.length ? { directionSources: sources,
    directionEvidenceHint: 'direction 字段证据 quote 引用 directionSources 中对应方向的原话片段（可整句引用）；该提示只指路，quote 仍须逐字来自用户原话。' } : null;
}
module.exports = { POLICY_RULES, digestSemanticFields: digest, readSemanticTasks, loadSemanticTasks, summarizeSemanticTasks,
  resolveSemanticInterpretation, bindSemanticProposal, bareAffirmativeReply, DIRECTION_WORDS, directionSourceHints,
  normalizeInterpretationCurrency, foreignCurrencyIn };
