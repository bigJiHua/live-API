const { explicitPeriod, extractComparisonScopes, isComparisonRequest, isAccountSupplementText,
  isQueryRequestText, hasExplicitTransactionAmount, isNewTransactionStatement, isBusinessFollowupText, stripQueryPresentationText } = require('../query/queryContext');

const { accountCompositionRequested, resolveAssetCompositionMetric } = require('../query/assetCompositionIntent');
const { DATASETS, SORTS } = require('../query/datasetCapabilities');
const { semanticMessage, subjectFor, buildDatasetIntent } = require('../query/queryDatasetIntent');
const { classifyCurrentTurn } = require('./currentTurnIntent');
const { extractMoneyTokens, normalizeTransactionAmount, containsSpecialFinancialIntent } = require('../business/transactionInput');

const MODES = new Set(['query', 'record', 'pending-supplement', 'pending-cancel', 'chat']);
const SUBJECTS = new Set(['finance', 'cards', 'account', 'todo', 'diary', 'budget', 'fund', 'fixedAsset', 'work', 'asset', 'installment']);
const METRICS = new Set(['summary', 'transactions', 'transaction-max', 'daily-max', 'category-summary', 'card-count', 'card-consumption', 'card-list', 'card-bills', 'card-repayments', 'card-pools', 'card-transactions', 'asset-composition']);
const STATUSES = new Set(['pending', 'succeeded', 'failed', 'awaiting_input']);
const validDate = value => typeof value === 'string' && /^20\d{2}-\d{2}-\d{2}$/.test(value)
  && Number.isFinite(Date.parse(value + 'T00:00:00Z')) && new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) === value;
const scope = value => value && validDate(value.startDate) && validDate(value.endDate) && value.startDate <= value.endDate
  ? { startDate: value.startDate, endDate: value.endDate } : null;
// 2026-11-15（域6 复现）：主体推断原来只做关键词命中、不看否定，
// 「我说错了，不是固定资产，是资产走势，看一下我的资产流水」仍被判成 fixedAsset，
// 于是资产快照/登记被 dataset.intent.required 钉死拒绝（AI_TOOL_ARGUMENT_INVALID），
// 用户拿不到资产流水与走势。同时资产主体词汇缺「走势/趋势/流水/总览/概览/历史/曲线」，
// 「我的资产总览」也落不到 asset 主体。
// 「分别」不是否定：用与既有 affirmed() 相同的负向后顾，避免把「分别查询」当成「别查询」。
const NEGATED_SUBJECT = /(?:不是|并非|不叫|(?<!分)别|不要|不用|无需|不需要|不查|不看|不按|搞错|说错|错了|更正|改成|改为)[^，,；;。！？!?\n]{0,12}$/;
function subjectMatch(text, pattern) {
  for (const match of text.matchAll(new RegExp(pattern.source, 'gu'))) {
    const prefix = text.slice(0, match.index).split(/[，,；;。！？!?\n]|但是|而是|只看|只查/).at(-1) || '';
    if (!NEGATED_SUBJECT.test(prefix)) return true;
  }
  return false;
}
const SUBJECT_PATTERNS = {
  fixedAsset: /固定资产/,
  asset: /流动资产|净资产|资产负债|资产快照|资产登记|手工资产|资产构成|资产组成|资产走势|资产趋势|资产流水|资产总览|资产概览|资产历史|资产曲线|系统保存净值|系统保存资产|系统(?:计算|保存)(?:的)?资产|手工[^。！？;；\n]{0,12}系统[^。！？;；\n]{0,12}资产|资产[^。！？;；\n]{0,12}(?:快照|净值|走势|趋势|流水|总览|概览|历史|曲线|登记|构成|组成)/,
  work: /工资|薪资|薪酬|工作规则|已登记工资/,
  installment: /分期|期次/,
  account: /账户余额|余额快照|保存余额/,
  // 2026-11-18（负债查询误路由）：「负债/欠款/待还」是卡维度债务口径，此前不在任何 subject 词表里
  // → subject=null 落到 finance/summary，模型只能猜，曾误调单卡明细并要求指定卡片（AI_TOOL_ARGUMENT_INVALID）。
  // 「信用负债/资产负债」是资产组成口径（asset），不能被这里的 cards 抢走（C18 等既有契约）。
  cards: /借记卡|储蓄卡|信用卡|贷记卡|卡片|银行卡|共享池|共享额度/,
  todo: /待办|日程|提醒/,
  diary: /日记/,
  budget: /预算/,
  fund: /基金|收益/,
  finance: /收支|支出|收入|消费|流水|账单|账本|花费|花[的了]?|买了|买菜|购买|支付|付了|收到|收了|购汇|结汇|单笔|一笔|明细/,
};
function inferTaskSubject(message) {
  if (typeof message !== 'string') return null;
  message = semanticMessage(classifyCurrentTurn(message).businessMessage);
  for (const [subject, pattern] of Object.entries(SUBJECT_PATTERNS)) if (subjectMatch(message, pattern)) return subject;
  return null;
}
function isTaskFollowupText(message) {
  return isBusinessFollowupText(message);
}
function cardTypeSelection(text) {
  const selected = new Map();
  let negated = false;
  for (const match of text.matchAll(/借记卡|储蓄卡|信用卡/g)) {
    const before = text.slice(0, match.index).split(/[，,。；;！？!?]/).at(-1);
    const after = text.slice(match.index + match[0].length).split(/[，,。；;！？!?]/)[0];
    const excluded = /(?:不是|不要|不用|不看|不查|不统计|不包括|不含|排除|除去|去掉)\s*(?:把\s*)?(?:(?:借记卡|储蓄卡|信用卡)\s*(?:和|与|及|或|、)\s*)*$/.test(before)
      || /^\s*(?:不要|不用|不看|不查|不统计|排除|除去|去掉)/.test(after);
    negated ||= excluded;
    selected.set(match[0] === '信用卡' ? 'credit' : 'debit', !excluded);
  }
  return { mentioned: selected.size > 0, negated, types: ['debit', 'credit'].filter(type => selected.get(type) === true),
    excluded: ['debit', 'credit'].filter(type => selected.get(type) === false) };
}
function sanitizeTaskContext(value) {
  if (!value || value.version !== 1 || !MODES.has(value.mode)) return null;
  const result = { version: 1, mode: value.mode, subject: SUBJECTS.has(value.subject) ? value.subject : null,
    metric: METRICS.has(value.metric) ? value.metric : null,
    cardTypes: Array.isArray(value.cardTypes) ? [...new Set(value.cardTypes.filter(type => ['debit', 'credit'].includes(type)))] : [],
    chartRequest: value.chartRequest && ['pie', 'bar', 'line'].includes(value.chartRequest.type)
      && ['count', 'amount'].includes(value.chartRequest.metric) ? { type: value.chartRequest.type, metric: value.chartRequest.metric } : null,
    comparisonScopes: Array.isArray(value.comparisonScopes) ? value.comparisonScopes.map(scope).filter(Boolean).slice(0, 4) : [],
    status: STATUSES.has(value.status) ? value.status : 'pending' };
  // Only an explicitly unrestricted card task may carry this optional intent.
  if (value.allCardTypes === true && result.subject === 'cards' && !result.cardTypes.length) result.allCardTypes = true;
  if (result.mode === 'query' && Object.hasOwn(DATASETS, value.targetDatasetId || '')
    && subjectFor(value.targetDatasetId) === result.subject) {
    result.targetDatasetId = value.targetDatasetId;
    if (SORTS.includes(value.querySort)) result.querySort = value.querySort;
    if (value.requireFreshQuery === true) result.requireFreshQuery = true;
  }
  const ownScope = scope(value.scope);
  if (ownScope) result.scope = ownScope;
  if (typeof value.turnId === 'string' && /^[\w-]{1,64}$/.test(value.turnId)) result.turnId = value.turnId;
  if (typeof value.errorCode === 'string' && /^[A-Z0-9_]{1,80}$/.test(value.errorCode)) result.errorCode = value.errorCode;
  return result;
}
function isAdjacentAmountDetail(text, today, newRecord) {
  const amounts = extractMoneyTokens(text);
  if (amounts.length !== 1 || amounts[0].index !== 0 || !normalizeTransactionAmount(amounts[0].amount)
    || !/(?:元|块)$/.test(amounts[0].text)) return false;
  const detail = text.slice(amounts[0].text.length);
  if (newRecord && !/^[\s]*[，,。；;\n]/.test(detail)) return false;
  const subject = inferTaskSubject(detail);
  return (!subject || ['finance', 'cards', 'account'].includes(subject))
    && !isNewTransactionStatement(detail) && !containsSpecialFinancialIntent(detail) && !explicitPeriod(detail, today);
}
function buildTaskContext({ message, today, previous, pendingContext, queryContext, pendingItemIndex, adjacentPendingTask } = {}) {
  if (typeof message !== 'string' || !validDate(today)) return null;
  const intent = classifyCurrentTurn(message);
  const text = semanticMessage(intent.businessMessage).trim();
  if (intent.businessSuppressed) return sanitizeTaskContext({ version: 1, mode: 'chat', status: 'pending' });
  const prior = intent.topicReset ? null : sanitizeTaskContext(previous);
  const pending = pendingContext?.status === 'awaiting_input';
  const cardSelection = cardTypeSelection(text);
  const accountOnly = isAccountSupplementText(text) && !cardSelection.negated;
  if (accountOnly && !pending && !isNewTransactionStatement(text)) return sanitizeTaskContext({ ...(prior || {}), version: 1, mode: 'chat', status: 'pending' });
  const hasQuery = isQueryRequestText(text) || accountCompositionRequested(text);
  const pendingCancel = pending && /取消|不记了|不用记|别记|不录入|不入账/.test(text)
    && !/待办|提醒|日程|预算|图表|查询/.test(text);
  const newRecord = isNewTransactionStatement(text);
  const missingAmount = pending && pendingContext.items?.some(item => item.fields?.amount == null && item.missingFields?.includes('金额'));
  const amountRemainder = text.replace(/^(?:这笔|那笔|刚才那笔)?\s*(?:金额(?:是|为)?|是|一共|总共)?\s*/, '')
    .replace(/(?:\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百千万]+)\s*(?:元|块|毛|角|分|人民币|CNY|RMB)?/gi, '')
    .replace(/[，,。.!！\s]/g, '');
  const amountReply = missingAmount && !hasQuery && !/又|另外|新的一笔|买了|买菜|购买|花了|花费|收到|收了|收入|支出|消费|记一笔/.test(text)
    && (hasExplicitTransactionAmount(text) || /^(?:金额(?:是|为)?\s*)?\d+(?:\.\d{1,2})?(?:\s*[，,。]|\s*$)/.test(text))
    && (!amountRemainder || isAccountSupplementText(amountRemainder) || /^(?:用|付的|支付|现金|微信|支付宝|余额)+$/.test(amountRemainder));
  const contextualAmountReply = adjacentPendingTask && !intent.topicReset && missingAmount && pendingContext.items.length === 1
    && !hasQuery && isAdjacentAmountDetail(text, today, newRecord);
  const supplement = pending && !hasQuery && (amountReply || contextualAmountReply || !newRecord && Number.isInteger(pendingItemIndex) || !newRecord && !hasExplicitTransactionAmount(text) && (isAccountSupplementText(text)
    || /^(?:都是|全部|这几笔|这三笔|这两笔)?\s*(?:用|付|记为|归到|分类|现金|微信|支付宝|余额)/.test(text)));
  const correction = /我说|不是|而是|改成|更正|应该|按.*(?:数量|张数)/.test(text) || cardSelection.negated;
  const followup = isTaskFollowupText(text);
  const explicitCardTypes = cardSelection.types;
  const hasSpecificCardType = cardSelection.mentioned || /(?:现金|微信|支付宝|虚拟余额|余额账户)/.test(text);
  const allCardsRequested = !hasSpecificCardType
    && /(?:全部|所有|全类型)(?:的)?(?:卡片|银行卡)|(?:卡片|银行卡)(?:都|全)(?:要|算|包括)/.test(text);
  const cardWords = cardSelection.mentioned || /卡片|银行卡/.test(text);
  const notConsumption = /不是\s*(?:收支|消费|支出|金额)|不(?:看|按|要)\s*(?:收支|消费|支出|金额)/.test(text);
  const consumption = !notConsumption && /消费|收支|支出|花费|金额/.test(text);
  const quantity = /数量|张数|几张|多少张/.test(stripQueryPresentationText(text)) || notConsumption;
  const chartReference = /图表|饼图|折线|曲线|走势|趋势|柱状|画.*图/.test(text);
  let subject = pendingCancel || supplement || newRecord ? 'finance' : cardWords ? 'cards'
    : inferTaskSubject(text) || (followup || chartReference ? prior?.subject || null : null)
      || (queryContext?.activeQuery || chartReference ? 'finance' : null);
  // 2026-11-18（会话 a2ecfbca）：「负债」此前不在任何主体词表 → 落 finance/summary，
  // 模型只能猜，曾误调要求指定卡片的 card-transactions（AI_TOOL_ARGUMENT_INVALID）。
  // 放在主体推断**之后**做窄特判：不扩 SUBJECT_PATTERNS（那会抢走 C18 的「信用负债/资产组成」）。
  // 负债口径 = 账单待还(card-bills) + 分期未还(installment-plans) + 资产快照信用负债(asset-composition)。
  const debtRequest = /负债|债务|欠款|待还|未还|应还/.test(text)
    && !/信用负债|资产负债|资产(?:组成|构成|快照|登记|净值|走势|趋势)/.test(text);
  if (debtRequest && !pendingCancel && !supplement && !newRecord && subject !== 'asset' && subject !== 'installment'
    && subject !== 'fixedAsset' && subject !== 'todo' && subject !== 'diary' && subject !== 'budget')
    subject = 'cards';
  const mode = pendingCancel ? 'pending-cancel' : supplement ? 'pending-supplement' : newRecord ? 'record'
    : (hasQuery || followup || correction) && subject ? 'query' : 'chat';
  if (mode === 'chat' && prior) return sanitizeTaskContext({ ...prior, mode, status: 'pending' });
  const financeContext = subject === 'finance' ? queryContext?.activeQuery : null;
  let metric = subject === 'cards' ? quantity || !consumption && /比例|占比|饼图/.test(text) ? 'card-count'
    : consumption ? 'card-consumption' : /清单|有哪些|列出/.test(text) ? 'card-list'
      : prior?.subject === 'cards' ? prior.metric : 'card-count'
    : financeContext?.metric || (subject === prior?.subject && followup ? prior.metric : 'summary');
  // 2026-11-18：负债口径优先于「占比/饼图→卡片数量」与「明细→单卡流水」——
  // 负债=账单待还(card-bills)+分期未还(installment-plans)+资产快照信用负债(asset-composition)，
  // 不是卡片数量，也不是单卡逐笔明细（后者还要求指定卡片，曾直接把这类问题报成参数错误）。
  if (subject === 'cards' && /负债|债务|欠款|待还|未还|应还/.test(text)) metric = 'card-bills';
  else if (subject === 'cards' && /共享池|共享额度/.test(text)) metric = 'card-pools';
  else if (subject === 'cards' && /还款历史|还款记录|还款明细/.test(text)) metric = 'card-repayments';
  else if (subject === 'cards' && /账单(?!\s*日)/.test(text) && !/消费/.test(text)) metric = 'card-bills';
  // 2026-11-16（能力开放）：单卡逐笔流水明细。读侧新增 card-transactions（底层 account.card_id
  // 一直存在，此前读侧只有按卡聚合与不带卡的全账本明细）。点名某张卡的「明细/逐笔/每一笔/单笔」
  // 都归到逐笔；账单与还款明细仍归各自数据集，卡片消费统计（聚合）仍是 card-consumption，
  // 三者口径一致（逐笔已定价合计 = 按卡区间消费统计）。
  else if (subject === 'cards' && /明细|逐笔|每一笔|单笔/.test(text)
    && !/账单|还款|负债|债务|欠款|待还/.test(text)) metric = 'card-transactions';
  if (subject === 'asset') metric = resolveAssetCompositionMetric(text, metric);
  if (mode === 'record' || mode.startsWith('pending-')) metric = null;
  const sameTask = prior?.subject === subject && (followup || correction || chartReference
    || subject === 'cards' && cardSelection.mentioned && /呢[?？。!！]*$/.test(text) || /还是|回到|继续|接着/.test(text));
  const allCardTypes = subject === 'cards' && (allCardsRequested || !hasSpecificCardType && sameTask && prior?.allCardTypes === true);
  const cardTypes = subject === 'cards' ? allCardTypes ? [] : cardSelection.mentioned
    ? explicitCardTypes.length ? explicitCardTypes : (prior?.cardTypes?.length ? prior.cardTypes : ['debit', 'credit'])
      .filter(type => !cardSelection.excluded.includes(type))
    : sameTask ? prior.cardTypes : [] : [];
  const chartType = /饼图/.test(text) ? 'pie' : /折线|曲线|走势|趋势/.test(text) ? 'line' : /柱状/.test(text) ? 'bar'
    : /图表|画.*图/.test(text) ? sameTask && prior?.chartRequest?.type || 'bar' : null;
  const cancelChart = /不(?:要|用)(?!\s*(?:再\s*)?(?:改|修改|更改|调整|换)).*(?:图|饼)|不画.*(?:图|饼)/.test(text);
  const chartRequest = cancelChart ? null : chartType
    ? { type: chartType, metric: metric === 'card-count' ? 'count' : 'amount' }
    : sameTask && prior.chartRequest ? { ...prior.chartRequest, metric: metric === 'card-count' ? 'count' : 'amount' } : null;
  const comparisonScopes = extractComparisonScopes(text, today, prior?.scope || queryContext?.activeQuery);
  const ownScope = subject === 'cards' && metric === 'card-count' ? null
    : explicitPeriod(text, today, prior?.subject === subject ? prior?.scope : financeContext)
      || (sameTask ? prior?.scope : null) || financeContext;
  const datasetIntent = buildDatasetIntent({ message: text, subject, metric, mode, previous: prior, followup, sameTask });
  return sanitizeTaskContext({ version: 1, mode, subject, metric, ...datasetIntent, cardTypes, ...(allCardTypes ? { allCardTypes: true } : {}), chartRequest,
    comparisonScopes: comparisonScopes.length ? comparisonScopes : sameTask && !isComparisonRequest(text) ? prior.comparisonScopes : [],
    ...(ownScope ? { scope: ownScope } : {}), status: 'pending' });
}
function finalizeTaskContext(context, { status, turnId, errorCode } = {}) {
  const safe = sanitizeTaskContext(context);
  if (!safe) return null;
  if (STATUSES.has(status)) safe.status = status;
  if (typeof turnId === 'string') safe.turnId = turnId;
  if (status === 'failed' && errorCode) safe.errorCode = errorCode;
  else delete safe.errorCode;
  return sanitizeTaskContext(safe);
}
module.exports = { buildTaskContext, sanitizeTaskContext, finalizeTaskContext, inferTaskSubject, isTaskFollowupText };
