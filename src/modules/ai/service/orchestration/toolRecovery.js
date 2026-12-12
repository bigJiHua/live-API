const { getDatasetCapability, DATASETS } = require('../query/datasetCapabilities');
const { markInterception, publicInterception } = require('../core/interception');

// Error codes alone are insufficient: only errors produced at a known input
// validation boundary may be returned to a model for budgeted correction.
const parameterErrors = new WeakMap();
const CODES = new Set(['AI_INVALID_INPUT', 'AI_TOOL_ARGUMENT_INVALID', 'AI_SCOPE_INVALID',
  'AI_MEMORY_ARGUMENT_INVALID', 'AI_CALC_ARGUMENT_INVALID', 'AI_WEB_SEARCH_ARGUMENT_INVALID']);
const RESERVED_PATH = /(?:^|\.)(?:sql(?:[_-]?(?:query|statement))?|owner(?:[_-]?Id)?|user(?:[_-]?Id)?|query[_-]?id|database|db|connection(?:[_-]?Id)?|api[_-]?key|authorization|password|token|secret)$/i;
function markToolParameterError(error, issues) {
  if (error && typeof error === 'object' && CODES.has(error.code)) {
    const fields = issues || error.validationDiagnostic?.issues || [{ path: '$', rule: 'arguments.invalid' }];
    if (!fields.some(issue => RESERVED_PATH.test(issue.path))) {
      parameterErrors.set(error, fields);
      markInterception(error, { ruleId: `tool-arguments.${error.code}`, origin: 'model', stage: 'tools',
        recovery: 'AI_REVISE', effects: 'none' });
    }
  }
  return error;
}
function isToolParameterError(error) { return Boolean(error && parameterErrors.has(error)); }
// 2026-11-15（域6 复现）说明：外发预览校验失败（AI_PREVIEW_INVALID 等）不是参数类错误，
// 仓库既有判定要求它保持终止级（tests/unit/aiV3ToolRecoveryReplay.test.js：
// 「a real preview allowlist failure remains terminal instead of requesting parameter recovery」），
// 因此这里不放宽为可纠正回执；改为在 analysisPreviews 侧保证所有真实数据集的列都在外发白名单内
// （tests/unit/aiAnalysisPreviewAllowlistCoverage.test.js 逐域守卫），避免再出现整轮中止。
function containsReservedToolField(input, prefix = '', depth = 0) {
  if (!input || typeof input !== 'object' || depth > 8) return false;
  return Object.keys(input).some(key => {
    const path = prefix ? `${prefix}.${key}` : key;
    return path !== 'chart.queryId' && RESERVED_PATH.test(path) || containsReservedToolField(input[key], path, depth + 1);
  });
}
function checkToolArguments(check, input) {
  try { return check(); }
  catch (error) {
    const reserved = [];
    function visit(value, prefix = '', depth = 0) {
      if (!value || typeof value !== 'object' || depth > 8) return;
      for (const key of Object.keys(value)) {
        const path = prefix ? `${prefix}.${key}` : key;
        if (path !== 'chart.queryId' && RESERVED_PATH.test(path)) reserved.push({ path, rule: 'arguments.forbidden' });
        else visit(value[key], path, depth + 1);
      }
    }
    visit(input);
    if (reserved.length) markInterception(error, { ruleId: 'tool-arguments.forbidden-control', origin: 'model',
      stage: 'tools', recovery: 'BLOCKED', effects: 'none' });
    else markToolParameterError(error);
    throw error;
  }
}
function markToolSelectionError(error, allowedTools) {
  parameterErrors.set(error, [{ path: 'tool', rule: 'tool.allowed', allowedValues: allowedTools }]);
  markInterception(error, { ruleId: 'tool-selection.allowed-directory', origin: 'model', stage: 'tools',
    recovery: 'AI_REVISE', effects: 'none' });
  return error;
}
// A server tool boundary that authored its own validation diagnostic may send
// the failure back for budgeted model correction even under a general result
// code: the diagnostic, not the code, is the trust anchor here. Reserved paths
// and diagnostic-free infrastructure errors never gain revision permission.
function markToolBoundaryFeedback(error) {
  const issues = error?.validationDiagnostic?.issues;
  if (!error || typeof error !== 'object' || !Array.isArray(issues) || !issues.length) return error;
  if (issues.some(issue => RESERVED_PATH.test(String(issue?.path ?? '')))) return error;
  parameterErrors.set(error, issues);
  markInterception(error, { ruleId: `tool-arguments.${error.code}`, origin: 'model', stage: 'tools',
    recovery: 'AI_REVISE', effects: 'none' });
  return error;
}
function hasInvalidUserDates(message) {
  const dates = String(message || '').match(/20\d{2}-\d{2}-\d{2}/g) || [];
  return dates.some(date => !Number.isFinite(Date.parse(`${date}T00:00:00Z`))
    || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date)
    || dates.length === 2 && dates[0] > dates[1];
}
function toolErrorFeedback(error, input, retryAllowed) {
  const capability = getDatasetCapability(input?.datasetId);
  const allowed = { datasetId: Object.keys(DATASETS),
    direction: capability?.acceptedArgs.directions,
    sort: capability?.acceptedArgs.readerSorts,
    groupBy: capability?.acceptedArgs.groupings };
  const misplacedChart = (parameterErrors.get(error) || []).some(issue => issue.path === 'chart' && issue.rule === 'object.unknown');
  const policyFeedback = (parameterErrors.get(error) || []).some(issue => /^(?:semantic|source|intent)\./.test(String(issue?.rule)));
  const message = misplacedChart
    ? 'chart是最终答复JSON字段，不能放在query_data工具参数里。' +
      (retryAllowed ? '移除chart并只纠正查询参数。' : '本轮不能继续取数。') +
      '已有足够获准数据时，直接用该次queryMeta.queryId及columns.key输出最终JSON的chart；不要重复查询来生成图。没有可绘制数据则chart为null。'
    : policyFeedback
      ? '工具输入与本轮用户原话或目录来源不一致，请按标明字段纠正；不能编造用户原话，不能挪用其他条目。'
      : '工具参数不符合该数据集能力，请只纠正标明字段。';
  return { status: 'error', code: error.code, ...(publicInterception(error) || {}),
    message, recoverable: true, retryAllowed,
    issues: (parameterErrors.get(error) || []).slice(0, 8).map(issue => {
      const path = typeof issue.path === 'string' && /^[A-Za-z][A-Za-z0-9_.[\]]{0,80}$/.test(issue.path) ? issue.path : '$';
      const rule = typeof issue.rule === 'string' && /^[A-Za-z][A-Za-z0-9_.]{0,80}$/.test(issue.rule) ? issue.rule : 'arguments.invalid';
      const allowedValues = Array.isArray(issue.allowedValues) && ['dataset.intent.required', 'dataset.readerSort', 'dataset.filter.intent', 'tool.allowed'].includes(rule)
        ? issue.allowedValues.filter(value => typeof value === 'string' && (path !== 'datasetId' || Object.hasOwn(DATASETS, value)))
        : path === 'datasetId' && rule === 'dataset.assetComposition.required' ? ['asset-composition'] : allowed[path];
      return { path, rule, ...(Array.isArray(allowedValues) ? { allowedValues } : {}) };
    }) };
}
module.exports = { markToolParameterError, markToolSelectionError, markToolBoundaryFeedback, checkToolArguments, containsReservedToolField, isToolParameterError, hasInvalidUserDates, toolErrorFeedback };
