// FP-3 查询免生成扩展（PLAN_AI_V3_FASTPATH_EXTENSION_20261125 §5）。
//
// 背景：查询的数字/表格/图本来就由服务器从查询回执重建（buildQueryAnswer 会重写模型正文），
// 既有 groundedDataset 只在 3 类场景免掉那次生成调用。本模块把判定扩成"白名单 + 完整性旗标"，
// 只扩**已有专用模板**的数据集，不新增模板、不改成文逻辑。
//
// 严格性（宁可少接管，不可出错稿）：
//   · 单数据集：多数据集/多主体交给模型组织；
//   · 无图表：图表场景仍由 v3Service 既有的 completeMonthly/completeFinance 处理；
//   · 无解释诉求：原因/为什么/建议/分析/对比 一律走模型；
//   · 文本筛选必须能被原话字面证明（与既有 completeMonthly 同口径）；
//   · 完整性旗标必须是 true（rowsComplete / summaryComplete / rankingComplete 由读侧 SQL 层计算）。
//
// 第二批（finance-categories、card-* 明细/账单/还款、asset-composition、installment-plans、
// budget/todo/fund/work）需要先补正文模板或确认 saved-state 完整性语义，见 PLAN §5 FP-3。
const RULES = {
  // 第一批（专用正文模板，见 v3AnswerPresentation.buildQueryAnswerBody）。
  // 月度汇总：收入/支出/净/笔数 + 分类分段。
  'finance-monthly': meta => meta?.summaryComplete === true,
  // 卡月度消费：按月网格/汇总；行必须完整，否则网格会漏月。
  'card-monthlyConsumption': meta => meta?.rowsComplete === true && meta?.summaryComplete === true,
  // 收支明细：只接管极值排名；普通明细行数可能超过表格窗口，正文会退化成一句话。
  'finance-transactions': meta => meta?.rankingComplete === true,
  // 日汇总 / 日极值：走 summary 模板。
  'finance-daily': meta => meta?.summaryComplete === true,
  // 第二批（2026-11-25）：没有专用正文模板，用「通用条数句 + 数据卡」兜底。
  // 判定只需要 matchedRowCount 准确（读侧 COUNT(*) 全量计数），不依赖明细完整性旗标，
  // 因此正文只陈述"共 N 条 / 展示 M 条 / 范围"，不陈述金额与结论。
  'finance-categories': meta => countSafe(meta),
  'card-bills': meta => countSafe(meta),
  'card-repayments': meta => countSafe(meta),
  'card-pools': meta => countSafe(meta),
  'card-cards': meta => countSafe(meta),
  'card-transactions': meta => countSafe(meta),
  'installment-plans': meta => countSafe(meta),
  'asset-composition': meta => countSafe(meta),
  'work-salary': meta => countSafe(meta),
  'budget-plans': meta => countSafe(meta),
  'todo-events': meta => countSafe(meta),
};

function countSafe(meta) {
  return Number.isSafeInteger(meta?.matchedRowCount) && meta.matchedRowCount >= 0;
}

const SECOND_BATCH = new Set(['finance-categories', 'card-bills', 'card-repayments', 'card-pools', 'card-cards',
  'card-transactions', 'installment-plans', 'asset-composition', 'work-salary', 'budget-plans', 'todo-events']);

/**
 * 第二批通用正文：只陈述回执里的条数与范围，金额/结论一律留给数据卡。
 * 目的不是替代模型分析，而是让"0 生成"路径也有可读的一句话，且不可能说错数字。
 */
function groundedSecondBatchAnswer(dataset) {
  const meta = dataset?.queryMeta || {};
  const scope = meta.effectiveScope || {};
  const range = scope.startDate && scope.endDate ? `（${scope.startDate} 至 ${scope.endDate}）` : '';
  const title = typeof dataset?.title === 'string' && dataset.title ? dataset.title : '查询结果';
  const matched = Number.isSafeInteger(meta.matchedRowCount) ? meta.matchedRowCount : null;
  const returned = Number.isSafeInteger(meta.returnedRowCount) ? meta.returnedRowCount : null;
  if (matched === 0) return `${title}${range}：没有匹配记录。`;
  const total = matched == null ? '查询完成' : `共 ${matched} 条记录`;
  const shown = matched != null && returned != null && returned < matched ? `，本次展示 ${returned} 条` : '';
  return `${title}${range}：${total}${shown}。完整明细与合计见下方数据卡。`;
}

/**
 * 判断本轮查询能否由服务器直接成文（免掉"最终化"那次生成调用）。
 * @returns {object|null} 命中返回该 dataset（用于 chart/声明），否则 null。
 */
function completeGroundedSimple({ datasets, message } = {}) {
  const list = Array.isArray(datasets) ? datasets.filter(Boolean) : [];
  if (list.length !== 1) return null;
  const dataset = list[0];
  const rule = RULES[dataset?.datasetId];
  if (!rule) return null;
  const meta = dataset.queryMeta;
  if (!meta || rule(meta) !== true) return null;
  // 文本筛选必须能被原话字面证明（读侧带 filter 时必须出现在用户原话里）。
  if (meta.filters?.text && !String(message || '').includes(meta.filters.text)) return null;
  return dataset;
}

module.exports = { completeGroundedSimple, groundedSecondBatchAnswer, isSecondBatch: id => SECOND_BATCH.has(id),
  GROUNDED_SIMPLE_DATASETS: Object.keys(RULES), GROUNDED_SECOND_BATCH: [...SECOND_BATCH] };
