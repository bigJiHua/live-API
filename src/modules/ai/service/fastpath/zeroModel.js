// 0 模型工具调用（PLAN_AI_V3_FASTPATH_EXTENSION_20261125 §5 FP-4 / FP-6）。
//
// 思路：不新建一条"读库→成文→持久化"的旁路，而是**代替模型发出本轮唯一的工具调用**：
//   · FP-4 查询 → 一条 query_data（参数由 taskContext 确定性给出）
//   · FP-6 预算 → 一条 prepare_budget（参数由本轮预算 source 的 canonicalFields 给出）
// 之后授权、参数校验、候选口径、成文、claims 校验、持久化全部复用既有链路，
// 结果形状与模型路径逐字节同源。任何前置不满足 → 返回 null（交模型）。
//
// 查询影子模式：mode=shadow 时不接管，但仍算出确定性参数；模型真实调用 query_data 时
// 在工具段比对参数差异并落审计（phase='meta', tool_name='query-zero-shadow'），
// 用于按数据集判断能否安全接管（PLAN §5 FP-4「影子→接管」）。

const { fastPathFlags } = require('./flags');
const { isBudgetOnlyRequest } = require('../business/budgetPrepareTools');
const { uncoveredQueryText, coveredMonthlyFilter } = require('./queryCoverage');

const RULES = Object.freeze({
  // 第一期（PLAN §5 FP-4）：模板已存在、日期范围语义明确的四个数据集。
  'finance-monthly': {},
  'card-monthlyConsumption': {},
  // 明细/日汇总只接管"极值"语境（普通明细行多、正文会退化，交模型组织）。
  'finance-transactions': { metrics: ['transaction-max'] },
  'finance-daily': { metrics: ['daily-max'] },
});

const EXPLAIN = /原因|为什么|建议|分析|怎么看|如何|对比|比较/;

// 开关读取统一走 fastpath/flags（2026-11-25 审计修复：不再各自读 process.env）。
// 语义：默认接管；显式 `off` 关闭，`shadow` 只比对不接管；AI_FASTPATH_ALL=0 时一律 off。
function queryZeroMode() { return fastPathFlags().queryZeroMode; }

// 默认白名单与 RULES 一致；显式写列表时只认已知数据集，写空/全非法则回落默认（避免配置笔误静默关闭）。
const DEFAULT_ZERO_DATASETS = Object.freeze(Object.keys(RULES));

function queryZeroDatasets() {
  const raw = fastPathFlags().queryZeroDatasets;
  if (!raw) return new Set(DEFAULT_ZERO_DATASETS);
  const list = raw.split(',').map(item => item.trim()).filter(item => Object.hasOwn(RULES, item));
  return new Set(list.length ? list : DEFAULT_ZERO_DATASETS);
}

// 影子期候选映射：规则层没钉定数据集时，用主体+指标的唯一默认数据集做比对假设。
// 只用于 shadow（积累"假设与模型选择是否一致"的证据），**不用于接管**。
const FALLBACK = Object.freeze({
  'finance:summary': 'finance-monthly',
  'cards:card-consumption': 'card-monthlyConsumption',
});

/**
 * FP-4：能否由服务器直接发出一条 query_data。
 * @param {boolean} allowFallback 影子期允许用 fallback 映射生成比对假设（接管时必须显式钉定）
 * @returns {{datasetId: string, args: object, explicit: boolean}|null}
 */
function planQueryZero({ task, activeQuery, bindings, message, allowFallback = false } = {}) {
  if (!task || task.mode !== 'query') return null;
  const explicitId = task.targetDatasetId || null;
  const datasetId = explicitId || (allowFallback ? FALLBACK[`${task.subject}:${task.metric}`] : null) || null;
  if (!datasetId) return null;
  const rule = RULES[datasetId];
  if (!rule) return null;
  if (rule.metrics && !rule.metrics.includes(task.metric)) return null;
  if (!task.scope || !task.scope.startDate || !task.scope.endDate) return null;
  if (task.comparisonScopes?.length) return null;
  if (Array.isArray(bindings) && bindings.length) return null;
  if (EXPLAIN.test(String(message || ''))) return null;
  if (!message?.trim() || uncoveredQueryText(message, task)) return null;
  // 有文本筛选（分类/备注）时筛选语义需要模型确认，不接管。
  const filter = activeQuery?.filter || activeQuery?.category || '';
  if (filter) return null;
  const args = { datasetId, startDate: task.scope.startDate, endDate: task.scope.endDate };
  const category = coveredMonthlyFilter(message, task);
  if (category) args.filter = category.filter;
  if (task.querySort) args.sort = task.querySort;
  return { datasetId, args, explicit: Boolean(explicitId) };
}

/**
 * FP-6：单笔预算的正则直通。要求本轮新增且完整解析的预算 source 恰好 1 条。
 * @returns {{args: object, sourceRef: string}|null}
 */
function planBudgetRegex({ message, catalog, currentTurn } = {}) {
  if (!/预算/.test(String(message || ''))) return null;
  const sources = catalog?.sources || [];
  if (!sources.length || !catalog?.map?.get) return null;
  const mine = sources.filter(source => {
    const row = catalog.map.get(source.sourceRef);
    return row && row.sourceTurn === currentTurn;
  });
  if (mine.length !== 1) return null;
  const source = catalog.map.get(mine[0].sourceRef);
  if (!isBudgetOnlyRequest(source.text || message, source)) return null;
  const fields = mine[0].canonicalFields || {};
  if (!fields.title || !fields.budgetType || !fields.amount || !fields.cycle || !fields.date || !fields.originalCurrency) return null;
  // 明显多笔信号 → 交模型（一次 prepare_budget 只能一笔）。
  if (/(以及|还有|另外|同时|和另一个)/.test(String(message || ''))) return null;
  const bookingChoice = /不支持[^。；;]{0,8}就?按人民币|不支持就用人民币/.test(message) ? 'CNY_if_unsupported'
    : /按人民币|不换汇|备注原币/.test(message) ? 'CNY' : 'native';
  return { sourceRef: mine[0].sourceRef, args: { title: fields.title, budgetType: fields.budgetType,
    budgetAmount: fields.amount, cycle: fields.cycle, planDate: fields.date, sourceRef: mine[0].sourceRef,
    originalCurrency: fields.originalCurrency, bookingChoice,
    ...Object.fromEntries(['route', 'notes'].filter(field => source.fields[field] !== undefined)
      .map(field => [field, source.fields[field]])) } };
}

/** 构造与模型同形的工具调用（id 稳定可追溯：fpq_/fpb_ 前缀）。 */
function makeToolCall(kind, args, requestId) {
  const prefix = kind === 'budget' ? 'fpb' : 'fpq';
  const suffix = String(requestId || '').replace(/-/g, '').slice(0, 12) || '0';
  return { id: `${prefix}_${suffix}`, type: 'function',
    function: { name: kind === 'budget' ? 'prepare_budget' : 'query_data', arguments: JSON.stringify(args) } };
}

/** 影子比对：只比较影响取数口径的键（datasetId/日期/方向/排序/分组/筛选）。 */
function diffQueryArgs(modelArgs, plannedArgs) {
  const keys = ['datasetId', 'startDate', 'endDate', 'direction', 'sort', 'groupBy', 'filter'];
  const diff = {};
  for (const key of keys) {
    const model = modelArgs?.[key] === undefined || modelArgs?.[key] === '' ? null : modelArgs[key];
    const planned = plannedArgs?.[key] === undefined || plannedArgs?.[key] === '' ? null : plannedArgs[key];
    if (key === 'filter') {
      // 模型给了纯文本筛选、确定性计划没有 → 视为"模型更窄"，单独标记不算错。
      if (model && !planned) { diff.filter = { model, planned: null, modelOnly: true }; continue; }
    }
    if (model !== planned) diff[key] = { model, planned };
  }
  return { same: Object.keys(diff).length === 0, keys: diff };
}

module.exports = { queryZeroMode, queryZeroDatasets, planQueryZero, planBudgetRegex, makeToolCall, diffQueryArgs, QUERY_ZERO_RULES: Object.keys(RULES) };
