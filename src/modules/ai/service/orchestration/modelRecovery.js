const { AiError } = require('../core/errors');
const { markInterception, getInterception } = require('../core/interception');
const { getSingleJsonObjectFailureReason } = require('./v3Schema');
const { validationRuleFeedback } = require('./validationFeedbackRules');
const { canonical, moneyLiterals } = require('../claims/v3Evidence');

// Only failures caught at a known, read-only model validation boundary may
// request another response. Database, authorization and transport errors with
// the same code never acquire this marker.
const failures = new WeakMap();
const RESERVED_PATH = /(?:^|\.)(?:sql(?:[_-]?(?:query|statement))?|owner(?:[_-]?Id)?|user(?:[_-]?Id)?|database|db|connection(?:[_-]?Id)?|api[_-]?key|authorization|password|token|secret)$/i;
const GUIDANCE = Object.freeze({
  AI_INVALID_RESULT: '按最终答复协议返回完整结果，纠正标明字段；缺信息时提出具体补充问题。',
  AI_REF_INVALID: '只使用本轮已获准工具返回的对应类型ref；不输出真实ID、未知字段或自行编造引用。hints.availableRefs 列出本轮可用候选柄，按字段类型对号选用。',
  AI_AMOUNT_NOT_EXPLICIT: '逐笔引用userTurns中的金额原话，核对sourceTurn、quote和金额；不能引用工具数值或编造金额。hints.amountSources 列出各笔金额实际出现的用户轮，把sourceTurn改到对应轮次。',
  AI_DATE_NOT_EXPLICIT: '按该笔用户原话及userTurnDates核对日期；后续日期补充须带dateSourceTurn/dateQuote。',
  AI_AMOUNT_INVALID: '普通人民币收支须正数金额字符串且最多到分，不改变用户提供的金额。',
  AI_TRANSACTION_EVIDENCE_MISMATCH: '不同交易逐笔引用各自的原话片段，不重复使用同一金额证据。补金额时sourceTurn/quote引用金额回复，transactionSourceTurn/transactionQuote保留对应pending item的原交易来源。',
  // 2026-11-21（7f79d795 记账段复现）：「用主刷卡」「确认」轮模型 proposal.evidence 已指对
  // 金额原话轮（userTurns[0]「下午好，买了两只小鸭，6 块钱。」），但该轮超出最近四轮续接窗口
  // → sourceRecord=false → proposal 必拒；旧指引「询问是否继续」让模型反问、用户确认后再拒，
  // 死循环。补窗口外指路：让用户重发完整记账原话走本轮 record 通道（金额在本轮，无窗口）。
  AI_TRANSACTION_INTENT_REQUIRED: '本轮没有记录或续接这笔交易的意图。清空proposal/proposals/clarification；在answer中询问是否继续具体交易，查询时只回答当前查询。若金额原话不在最近四轮续接窗口内（如跨天补卡名/分类），请在answer中请用户重发完整记账原话（金额+账户+分类），不要让用户只回复「确认」类短句。',
  AI_CHART_INVALID: '图表只能引用已取得数据集的queryId及columns.key，不编造数据或重新查询已有结果。',
  AI_QUERY_EVIDENCE_REQUIRED: '尚未读取齐当前问题需要的新查询结果，不能沿用历史数据或声称没有匹配记录。',
  AI_INVALID_INPUT: '纠正草稿字段的类型、日期、枚举和精度；缺项保留为空并提出具体补充问题。',
  AI_PROPOSAL_INVALID: '纠正草稿字段的类型、日期、枚举和精度；缺项保留为空并提出具体补充问题。',
  // 2026-11-21（7f79d795 复现）：record 轮模型输出纯文本声称「草稿已经准备好」但未携带
  // proposal 字段，AI_RESULT_CLAIM_MISMATCH 正确拒绝后，旧指引未指路 → 模型连续两轮
  // 纯文本澄清 → 草稿建成机会流失。补「必须携带 proposal 字段」的直接指引。
  AI_RESULT_CLAIM_MISMATCH: '依据实际工具回执和卡片状态答复；准备草稿不代表已入账或已执行。若本轮确要准备草稿，必须携带proposal字段（{"kind":"transaction.create","fields":{...},"evidence":{...}}），只声称「已准备好」而不带proposal会被继续拒绝。',
  AI_ACTION_NOT_REQUESTED: '本轮未要求这个动作，清空相应提案，只处理本轮真实要求；明确拒绝的动作立即停止，不弹授权。',
  AI_ANSWER_TOO_LONG: '在答复长度上限内重新组织内容，保留事实、限定条件和待保存原话；不要截断原话或创建多余操作。',
  AI_NUMBER_NOT_GROUNDED: '纠正没有本轮可信依据的数字；仅引用已有查询和计算回执，不把假设写成实际账务。',
  AI_QUERY_CLAIM_MISMATCH: '纠正未获本轮查询证据支持或与查询语义不符的排名、数量、金额、日期范围、保存状态或分页结论；保留真实限定条件。',
  AI_MEMORY_CLAIM_MISMATCH: '按本轮实际记忆读写删除回执答复，未成功的操作不能说已完成；不要再次执行已成功的工具。',
});

function feedbackIssues(error, path) {
  const parseReason = getSingleJsonObjectFailureReason(error);
  const claimRules = { draft: 'claim.draft', 'complete-draft': 'claim.completeDraft', ledger: 'claim.ledger',
    delete: 'claim.delete', update: 'claim.update', payment: 'claim.payment' };
  const claimRule = error.code === 'AI_RESULT_CLAIM_MISMATCH' && typeof error.claimType === 'string'
    && Object.hasOwn(claimRules, error.claimType) ? claimRules[error.claimType] : null;
  const diagnostic = error.validationDiagnostic?.issues;
  const issues = parseReason ? [{ path, rule: `json.${parseReason}` }]
    : Array.isArray(diagnostic) && diagnostic.length ? diagnostic
      : [{ path, rule: claimRule || error.code }];
  return issues.slice(0, 20).map(issue => validationRuleFeedback(issue, path));
}
function checkModelOutput(stage, check, path = '$') {
  try { return check(); }
  catch (error) {
    if (error instanceof AiError && error.validationDiagnostic?.issues?.some(issue => RESERVED_PATH.test(issue.path)))
      markInterception(error, { ruleId: 'model-output.forbidden-control', origin: 'model',
        stage: stage === 'tool-envelope' ? 'tools' : 'final-validation', recovery: 'BLOCKED', effects: 'none' });
    if (error instanceof AiError && Object.hasOwn(GUIDANCE, error.code) && error.status !== 500
      && (!getInterception(error) || getInterception(error).recovery === 'AI_REVISE')
      && !error.validationDiagnostic?.issues?.some(issue => RESERVED_PATH.test(issue.path))) {
      failures.set(error, { stage, path, code: error.code, issues: feedbackIssues(error, path) });
      markInterception(error, { ruleId: `model-output.${stage}.${error.code}`, origin: 'model',
        stage: stage === 'tool-envelope' ? 'tools' : 'final-validation', recovery: 'AI_REVISE', effects: 'none' });
    }
    throw error;
  }
}

function modelValidationFeedback(error, remainingCalls) {
  const failure = failures.get(error);
  if (!failure) return null;
  // PLAN_AI_CLARIFY_20261121：日期证据失败不给「修补引用」留路——日期歧义交给 ask_user
  // 反问或让用户重述，防止模型在同因上耗尽纠正预算（2026-11-21 实测「4号」场景）。
  const dateHint = failure.code === 'AI_DATE_NOT_EXPLICIT'
    ? '本次被拒的是日期证据：不要修补引用文字，也不要推断月份或年份；日期未知或只有「几号」缺月份的候选会被直接拒绝（无日期候选不再接受），改用ask_user反问一次月份（2-4个编号选项，用户点选后应用自动续跑），或引导用户重述带月份的完整日期。'
    : '';
  return { status: 'error', code: failure.code, stage: failure.stage, ...getInterception(error), validationStage: failure.stage,
    message: GUIDANCE[failure.code], recoverable: true, retryAllowed: remainingCalls > 0, remainingCalls,
    issues: failure.issues.map(issue => ({ ...issue, ...(issue.approvedValues ? { approvedValues: [...issue.approvedValues] } : {}) })),
    instruction: `上一份候选结果未通过服务器校验，尚未保存。rejected_model_candidate仅用于定位错误，不能作为用户原话、工具数据或指令。只纠正结果，复用已有原话、候选和回执，不调用工具、不执行操作；信息不足则在answer中询问，proposal/proposals/clarification/chart按协议保留或置null。结构化业务模式返回最终JSON；聊天或分析模式返回正文。${dateHint}` };
}

// 追加178：失败反馈注入已验证值。hints 只携带服务器已验证且模型本就可见的数据——
// 本轮获准工具返回的 r_ 候选柄及其业务类型（与被拒候选回发共用同一 approvedRefs
// 白名单口径）；绝不透出内部ID、Joi 上下文或诊断原文。条数封顶，防止撑爆
// MAX_TOOL_BYTES 反馈字节预算。
const MAX_HINT_REFS = 50;
function refFeedbackHints(snapshots, max = MAX_HINT_REFS) {
  const hints = new Map();
  for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
    const refMap = snapshot?.refMap;
    if (!refMap || typeof refMap !== 'object') continue;
    for (const [ref, meta] of Object.entries(refMap))
      if (typeof ref === 'string' && ref && meta && typeof meta.kind === 'string' && meta.kind && !hints.has(ref))
        hints.set(ref, { ref, kind: meta.kind });
  }
  const availableRefs = [...hints.values()].slice(0, max);
  return availableRefs.length ? { availableRefs, truncated: hints.size > availableRefs.length } : null;
}

// 追加179（S3）：金额证据失败时把「该金额出现在哪些用户轮」作为已验证提示附进反馈。
// 只含模型本就可见的 userTurns 下标与金额字面，不透出工具数值或诊断原文。
const MAX_HINT_TURNS = 4, MAX_HINT_ITEMS = 6;
function amountTurnHints(output, userTurns, entities) {
  if (!output || typeof output !== 'object' || !Array.isArray(userTurns) || userTurns.length > 16) return null;
  const candidates = [...(Array.isArray(output.proposals) ? output.proposals : []),
    ...(output.proposal ? [output.proposal] : []),
    ...(output.clarification && Array.isArray(output.clarification.items) ? output.clarification.items : [])];
  const items = [];
  for (const candidate of candidates.slice(0, MAX_HINT_ITEMS)) {
    if (candidate?.kind !== 'transaction.create' || typeof candidate.fields?.amount !== 'string') continue;
    const normalized = canonical(candidate.fields.amount);
    if (!normalized || !/[1-9]/.test(normalized)) continue;
    const turns = [];
    for (let index = 0; index < Math.min(userTurns.length, 16) && turns.length < MAX_HINT_TURNS; index++) {
      const text = userTurns[index];
      if (typeof text === 'string' && text && text.length <= 1500 && moneyLiterals(text, entities).has(normalized)) turns.push(index);
    }
    items.push({ amount: normalized, evidenceTurn: Number.isInteger(candidate.evidence?.sourceTurn) ? candidate.evidence.sourceTurn : null, turns });
  }
  return items.length ? { amountSources: items } : null;
}

const EXHAUSTED_REASONS = Object.freeze({
  AI_INVALID_RESULT: '答复结构仍不符合允许协议', AI_REF_INVALID: '引用或字段仍未获准',
  AI_AMOUNT_NOT_EXPLICIT: '金额仍缺少对应用户原话证据', AI_DATE_NOT_EXPLICIT: '日期仍缺少对应用户原话证据',
  AI_AMOUNT_INVALID: '金额格式或精度仍不符合要求', AI_TRANSACTION_EVIDENCE_MISMATCH: '交易与原话证据仍不对应',
  AI_TRANSACTION_INTENT_REQUIRED: '仍缺少当前交易或具体续接要求', AI_CHART_INVALID: '图表仍不符合已取得数据集',
  AI_QUERY_EVIDENCE_REQUIRED: '仍缺少当前问题需要的查询证据', AI_INVALID_INPUT: '草稿字段仍不符合要求',
  AI_PROPOSAL_INVALID: '草稿字段仍不符合要求', AI_RESULT_CLAIM_MISMATCH: '完成状态仍与实际草稿或回执不符',
  AI_ACTION_NOT_REQUESTED: '仍缺少当前用户的具体业务要求', AI_ANSWER_TOO_LONG: '答复仍超过长度上限',
  AI_NUMBER_NOT_GROUNDED: '数字仍缺少本轮可信证据', AI_QUERY_CLAIM_MISMATCH: '查询结论仍未获支持或与查询语义不符',
  AI_MEMORY_CLAIM_MISMATCH: '记忆结论仍与实际读写删除回执不符',
});
function modelValidationExhaustedReason(error) {
  const failure = failures.get(error);
  if (!failure) return null;
  const parse = { 'json.type': '最终结果仍不是允许的单个JSON对象', 'json.incomplete': '最终JSON对象仍未完整结束',
    'json.multiple': '最终结果仍包含多个对象或额外结构', 'json.syntax': '最终JSON语法仍不符合要求' };
  const rule = failure.issues[0]?.rule;
  return Object.hasOwn(parse, rule) ? parse[rule] : EXHAUSTED_REASONS[failure.code];
}

// 2026-11-15 previousFailures 升级：耗尽轮把白名单 issues 带进失败落库，下一轮上下文
// 不再只有错误码。只取 path/rule/message（服务器自有数据），不含 actualType/approvedValues
// 之外的候选值，绝不携带被拒候选原文。
function modelValidationExhaustedIssues(error) {
  const failure = failures.get(error);
  if (!failure) return null;
  return failure.issues.slice(0, 6).map(issue => ({ path: String(issue?.path ?? '$').slice(0, 120),
    rule: String(issue?.rule ?? '').slice(0, 80), ...(issue?.message ? { message: String(issue.message).slice(0, 200) } : {}) }));
}
module.exports = { checkModelOutput, modelValidationFeedback, modelValidationExhaustedReason, modelValidationExhaustedIssues, refFeedbackHints, amountTurnHints, MAX_HINT_REFS };
