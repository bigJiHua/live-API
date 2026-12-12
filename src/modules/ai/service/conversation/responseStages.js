const { AiError } = require('../core/errors');
const { assertV3ProposalIntent } = require('../business/businessIntent');
const { validateOutput } = require('../orchestration/v3Schema');

// Query routing reuses the current task and action gates. A model-declared
// stage never grants permission or changes a business action into a read.
function responseStage({ taskContext, bindings = [], message, actions = [], nativePrepared = false, hasVerifiedRead = false,
  hasPendingTask = false } = {}) {
  const tasks = bindings.length ? bindings.map(binding => binding.taskContext) : [taskContext];
  if (hasPendingTask && taskContext?.mode !== 'query') return 'business';
  if (nativePrepared || tasks.some(task => ['record', 'pending-supplement', 'pending-cancel'].includes(task?.mode))) return 'business';
  if (!hasVerifiedRead && (!tasks.length || tasks.some(task => task?.mode !== 'query' || !task.targetDatasetId))) return 'business';
  for (const kind of actions) {
    try { assertV3ProposalIntent(kind, message); return 'business'; }
    catch (error) { if (!(error instanceof AiError) || !['AI_ACTION_NOT_REQUESTED', 'AI_ACTION_NOT_ALLOWED'].includes(error.code)) throw error; }
  }
  return 'query';
}

const QUERY_JSON_SCHEMA = { type: 'object', properties: {
  answer: { type: 'string', maxLength: 4000 }, chart: require('../orchestration/v3Schema').OUTPUT_JSON_SCHEMA.properties.chart,
}, required: ['answer', 'chart'], additionalProperties: false };
const QUERY_FINALIZE_PROMPT = 'QUERY_FINALIZE：本轮只回答已请求的查询，不准备、修改、取消或执行业务。仅返回一个JSON对象，字段为answer字符串和chart（未请求或不可绘制为null）；不要返回interpretation、taskRef、proposal、proposals、clarification或币种批准证据。依据本轮已获准查询和成功计算回答，保留范围、币种、粒度与完整性限制；历史计划不是当前已保存记录。不要追加未请求的草稿建议或把历史未登记项目写成本轮查得事实。已有草稿当前状态以currentArtifactSnapshot为准，历史生成状态不代表仍待处理。';

function validateQueryOutput(input) {
  // Nullable legacy keys remain readable during migration. Non-null operation
  // packets are rejected rather than silently stripping an attempted action.
  const output = validateOutput(input);
  const readOriginal = output.interpretation?.tasks.every(task => task.action === 'query' && task.taskRef
    && !Object.keys(task.fields || {}).length && !Object.keys(task.fieldEvidence || {}).length
    && !task.currency && !task.alternatives?.length);
  if (['proposal', 'proposals', 'clarification'].some(key => output[key] != null)
    || output.interpretation != null && !readOriginal) {
    const error = new AiError('纯查询答复不能包含业务准备或执行任务', 502, 'AI_ACTION_NOT_REQUESTED');
    Object.defineProperty(error, 'validationDiagnostic', { value: { stage: 'query-output',
      issues: [{ path: 'interpretation', rule: 'intent.exclusive' }] } });
    throw error;
  }
  return { answer: output.answer, chart: output.chart || null, proposal: null, proposals: null, clarification: null,
    interpretation: readOriginal ? output.interpretation : null };
}

module.exports = { responseStage, QUERY_JSON_SCHEMA, QUERY_FINALIZE_PROMPT, validateQueryOutput };
