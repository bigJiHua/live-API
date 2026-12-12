// FP-1 记账短路（V4）判定模块。
//
// 把原先内联在 v3Service 里的 10 项布尔条件抽成纯函数，便于穷举单测与可达性核对；
// 判定语义与 2026-11-22 实机验收过的行为逐条一致，只有第 11 项是 2026-11-25 新增。
//
// 第 11 项（审计补丁 D4）：原判定没有外币排除，而 v4/validate.js 的 validateFields
// 不校验币种、v4/routes.js 的 confirm 端点写死 currency:'CNY' —— 「在香港花了 100 港币」
// 会命中 record + 金额 100 被接管，出「支出 100 元」卡，用户确认后按人民币入账。
// 补外币排除后，这类原话落回 V3 的外币策略（明确提示，不猜汇率、不按 CNY 记账）。
//
// 其余条件与顺序不变：预算优先于记账、待补批次优先、特殊账务拒绝、分析/闲聊不接管。

// 外币信号：单一来源见 ../business/currencyWords.js（2026-11-25 复查 N5 / 第三轮审计 P1-3：
// 词表补齐并与 V3 落库侧同源，勿在此复制）。
const { mentionsForeignCurrency } = require('../business/currencyWords');

/**
 * 判定本轮是否由 FP-1 接管（不接管返回 null，接管返回 { id: 'capture' }）。
 * 纯函数：无 IO、无时间依赖、不读数据库；所有输入由调用方以服务器快照传入。
 */
function matchCapture({
  enabled,
  task,
  intent,
  queryGoals,
  message,
  pending,
  continuation,
  openMode,
  relaxedMode,
  capabilityOnly,
  mode,
  specialAccounting,
  hasAmount,
} = {}) {
  if (!enabled) return null;
  // 1. 意图必须是「新建交易陈述」。
  if (task?.mode !== 'record') return null;
  if (queryGoals?.length) return null;
  // 2-4. 有未完成待补批次 / 预算续接任务时不接管（续接必须走各自确定性通道或 V3）。
  if (pending) return null;
  if (continuation) return null;
  // 5. 预算意图优先（「购物预算 1500」含「购」+ 金额，会被 isNewTransactionStatement 误判 record）。
  if (typeof message !== 'string' || /预算/.test(message)) return null;
  // 6. 特殊账务（转账/还款/退款/分期/购汇/结汇/提现/余额调整/证券买卖）不接管：
  //    V3 原链会按 AI_ACTION_NOT_ALLOWED 明确拒绝普通收支草稿，V4 接走会被包装成普通支出。
  if (specialAccounting && specialAccounting.test(message)) return null;
  // 7-8. 纯闲聊/分析不接管；open 模式下只有 operate 是记账入口。
  if (relaxedMode || capabilityOnly) return null;
  if (openMode && mode !== 'operate') return null;
  // 9. 记忆操作与显式换题不接管。
  if (intent?.memoryRequest || intent?.topicReset) return null;
  // 10. 必须能从原话确定性地抽到金额候选（服务器解析，不依赖「数字+单位」正则）。
  if (typeof hasAmount !== 'function' || !hasAmount(message)) return null;
  // 11. 外币原话不接管（2026-11-25 D4）。
  if (mentionsForeignCurrency(message)) return null;
  return { id: 'capture' };
}

module.exports = { matchCapture, mentionsForeignCurrency };
