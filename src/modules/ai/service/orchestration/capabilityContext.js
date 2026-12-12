const { validateOutput } = require('./v3Schema');
const { AiError } = require('../core/errors');
const { BUSINESS_ACTION_KINDS, getBusinessActionContract } = require('../business/businessActionContracts');
const { DATASET_CAPABILITIES } = require('../query/datasetCapabilities');

// Public capability descriptions, never user ledger facts or execution grants.
function capabilityContext(policy) {
  const enabled = new Set(policy?.enabled === false ? [] : policy?.actions || []);
  return { version: 1, actions: BUSINESS_ACTION_KINDS.map(kind => {
    const contract = getBusinessActionContract(kind);
    return { kind, enabled: enabled.has(kind), mode: contract.mode, fields: contract.modelFields,
      required: contract.modelRequired, precision: contract.modelPrecision, safeguards: contract.safeguards,
      formalExecution: contract.formalExecution };
  }), readDatasets: Object.keys(DATASET_CAPABILITIES),
  boundaries: [
    '目录说明支持范围，不证明某笔记录存在、未登记或已完成；能力询问不读取私人数据。',
    '普通操作先准备草稿，再在原卡核对并确认；当前已保存记录的更新须有对应已开放动作。',
    '原生预算有餐饮、购物、出行明细表单。AI预算创建只开放标题、路线、用途、金额、周期、计划日期和备注，尚不支持预算明细结构或更新已保存预算。',
    '登记预算使用额、修改已保存预算、补每日餐饮明细应在原生预算入口处理；实际消费流水与预算计划不是同一记录。',
    '不要因为AI没有接入就声称原生系统没有此功能，也不要建议重复建预算来代替原预算的明细或使用额。',
    // PLAN_AI_CLARIFY_20261121：能力自述准确性——ask_user 是输出通道不是工具，能力询问轮按此口径回答。
    '业务模式答复支持 ask_user 澄清反问：信息缺失或多种理解互斥且用户能补充时，在最终JSON顶层返回一个带2-4个编号选项的问题，应用渲染成选项卡，用户点选后自动续跑原任务；它不是工具调用，不出现在工具清单里，闲聊/分析模式的正文追问也不属于此通道。',
  ] };
}
const CAPABILITY_FINALIZE_PROMPT = 'CAPABILITY_FINALIZE：本轮询问的是支持范围或操作方式，不是账本查询或执行请求。仅依据TASK_INPUT.capabilities回答可以做什么、尚未接入什么、需要哪些信息及原入口如何处理；不能读取、创建、修改、取消记录，不要求用户重复确认已给信息。带日期或名称的能力问题不证明该对象当前存在或金额。原生功能与AI通道支持必须区分；不建议用重复创建来替代明细登记。不得附加“告诉我金额/周期，我帮你新建草稿”的执行邀约；提到日期或已有预算名称的深入登记问题，仅说明在原生入口补该预算明细，绝不建议新建同名预算或重新选择既有币种方案。能力问题无需索取创建参数，也不要邀请用户再执行新动作。仅返回{answer:字符串,chart:null}，不要返回proposal、interpretation、内部引用或账务数字；可用自然短段落说明。';
function validateCapabilityOutput(input) {
  const output = validateOutput(input);
  if (['proposal', 'proposals', 'clarification', 'interpretation', 'chart'].some(key => output[key] != null)) {
    const error = new AiError('能力说明不能包含业务操作或图表', 502, 'AI_ACTION_NOT_REQUESTED');
    Object.defineProperty(error, 'validationDiagnostic', { value: { stage: 'capability-output',
      issues: [{ path: 'proposal', rule: 'intent.exclusive' }] } });
    throw error;
  }
  return { answer: output.answer, proposal: null, proposals: null, clarification: null, interpretation: null, chart: null };
}
module.exports = { capabilityContext, CAPABILITY_FINALIZE_PROMPT, validateCapabilityOutput };
