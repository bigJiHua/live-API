// FP-2 待补补充轮（0 模型）判定与确定性回填。
//
// 场景：待补卡存在时，用户回一句补充（「用工商信用卡6036付的」「分类是购物」「昨天」），
// 原链路要花两次模型调用把这句话翻译成 proposal。本模块用既有确定性能力直接回填：
//   · 选笔   —— resolvePendingItemIndex（前端 pendingItemIndex / 第N笔 / A-B-C / 备注指认）
//   · 账户   —— matchByIdentity（尾号 > 银行+卡类型 > 别名，唯一命中才用）
//   · 分类   —— v4/extract matchUniqueCategory（唯一最高分才用，多义留空）
//   · 金额   —— v4/extract extractTransactionAmounts（唯一金额才用）
//   · 日期   —— v4/extract extractTransactionDate（能明确算出才用，跨月歧义留空）
//
// 严格性（宁可再问一次，不可填错）：
//   · 只填该笔 missingFields 里的字段，已有值永不覆盖（覆盖属更正 → 交 V3）；
//   · 含更正/否定语义（不是/错了/改成/应该/其实是）一律不接管；
//   · 查询意图（isQueryRequestText）不接管（「这个月花了多少」不是补充）；
//   · 外币/特殊账务/预算意图不接管；
//   · 任一步多义 → 该字段不填；一笔都没填上 → 交 V3（结果类型不变）。
const { resolvePendingItemIndex, isPendingTransactionCancellation,
  pinPendingTransactionSupplement, buildPendingTransactionContext } = require('../business/pendingTransactions');
const { extractTransactionAmounts, extractTransactionDate } = require('../../v4/extract');
const { isQueryRequestText } = require('../query/queryContext');

// 更正/否定：这类原话必须走 V3 的更正链（重新核验来源与版本），不能确定性覆盖。
const CORRECTION = /不是|错了|说错|记错|改成|更正|应该|其实是|改为|修正|不对/;
// 外币：单一来源 ../business/currencyWords.js（2026-11-25 复查 N5 / 第三轮审计 P1-3：与 FP-1、V3 落库侧同源）。
const { mentionsForeignCurrency } = require('../business/currencyWords');

/**
 * 本轮是否由 FP-2 接管。返回 { id:'supplement', kind:'cancel'|'fill' } 或 null。
 * 纯函数：不读库、不调模型。
 */
function matchSupplement({ enabled, pending, task, message, continuation, relaxedMode, capabilityOnly, intent, specialAccounting } = {}) {
  if (!enabled) return null;
  if (!pending || pending.status !== 'awaiting_input') return null;
  if (task?.mode !== 'pending-supplement' && task?.mode !== 'pending-cancel') return null;
  if (relaxedMode || capabilityOnly) return null;
  if (continuation) return null;
  if (typeof message !== 'string' || !message.trim()) return null;
  if (/预算/.test(message)) return null;
  if (specialAccounting && specialAccounting.test(message)) return null;
  if (intent?.memoryRequest || intent?.topicReset) return null;
  if (mentionsForeignCurrency(message)) return null;
  // 取消优先：taskContext 已判成 pending-cancel（「算了不记了」「取消这笔」）就不再解析字段，
  // 直接清批次（0 模型回执）；isPendingTransactionCancellation 作为兜底（单独成句的取消）。
  if (task?.mode === 'pending-cancel' || isPendingTransactionCancellation(message)) {
    return { id: 'supplement', kind: 'cancel' };
  }
  if (CORRECTION.test(message)) return null;
  if (isQueryRequestText(message)) return null;
  return { id: 'supplement', kind: 'fill' };
}

/**
 * 确定性回填一笔待补交易。
 * @returns {{ itemIndex:number, fields:object, filled:string[], missingFields:string[], complete:boolean,
 *            amountFilled:boolean, dateFilled:boolean }|null} null = 一笔都没填上（交 V3）；不抛错。
 */
function resolveSupplement({ pending, message, choices, today, pendingItemIndex, exactDateOnly = false } = {}) {
  // cards 只用于"尾号不算金额"的掩码：52% 的用户卡无别名，尾号 3~4 位必须从金额候选里排除。
  const cards = choices?.cards || [];
  const tails = cards.map(card => card.tail).filter(Boolean);
  const items = pending?.items || [];
  // 单笔批次的目标唯一，无需用户指认（resolvePendingItemIndex 只认显式指认/备注）；
  // 多笔批次必须能唯一选出某一笔，否则不接管（交 V3 追问），不按方向/金额去猜。
  const itemIndex = items.length === 1 ? 0 : resolvePendingItemIndex(pending, message, pendingItemIndex);
  if (!Number.isInteger(itemIndex) || !items[itemIndex]) return null;
  const item = pending.items[itemIndex];
  const missing = new Set(item.missingFields || []);
  const fields = { ...item.fields };
  const filled = [];
  const date = missing.has('日期') ? extractTransactionDate(message, { today, wholeText: exactDateOnly }) : null;
  if (exactDateOnly && (!Number.isInteger(pendingItemIndex) || !date)) return null;

  // 金额：唯一金额才填（候选已排除日期数字/卡尾号/余额语境/合计数）。
  if (!exactDateOnly && missing.has('金额')) {
    const amounts = extractTransactionAmounts(message, { tails });
    if (amounts.length === 1 && amounts[0].amount) { fields.amount = amounts[0].amount; filled.push('金额'); }
  }
  // 日期：能明确算出唯一日期才填（「4 号」跨月歧义留空）。
  if (date) { fields.transDate = date; filled.push('日期'); }
  // 账户 / 分类：**不在此回填**。
  // 原因（2026-11-25 审计，既有安全契约）：pendingTask 的 fields 只有 6 个公开键
  // （amount/direction/currency/transDate/remark/payMethod），且测试明确禁止出现任何
  // 可执行 ID/ref（accountRef/categoryRef）。补了也存不下，卡上却显示"已补齐"——
  // 用户点「确认并继续」还要重选，属于"假装成功"的倒退。
  // 因此这两项一律交 V3 语义链（模型选候选 + 用户在核查表单确认）。
  // 仍先做一次唯一性探测：若补充里同时带了可确定性回填的字段（如日期），照常填日期。

  // 分类只用于"方向一致性"判断（不写回），保持与 V3 候选口径一致。
  // 方向：只认明确方向词（「付/花」这类动词不当作方向声明，交卡片）。
  if (!exactDateOnly && missing.has('方向')) {
    const direction = /收入|收到|收了|进账/.test(message) ? 1 : /支出|消费/.test(message) ? 0 : null;
    if (direction != null) { fields.direction = direction; filled.push('方向'); }
  }
  // 支付方式：唯一关键词才填。
  if (!exactDateOnly && missing.has('支付方式')) {
    const hits = ['现金', '微信', '支付宝', '余额', '银行卡'].filter(value => message.includes(value));
    if (hits.length === 1) { fields.payMethod = hits[0]; filled.push('支付方式'); }
  }

  if (!filled.length) return null;
  const missingFields = (item.missingFields || []).filter(field => !filled.includes(field));
  return { itemIndex, fields, filled, missingFields, complete: missingFields.length === 0,
    amountFilled: filled.includes('金额'), dateFilled: filled.includes('日期') };
}

/**
 * 合并成下一版待补上下文（不落库）。
 * 数据流（顺序不可颠倒）：
 *   1) pinPendingTransactionSupplement 把本轮补充原话写进 supplementSources（revision 演进 + 去重）；
 *   2) buildPendingTransactionContext 按 evidence 涉及的轮次**重建 sources 并重新编号**；
 *      readPendingTransactionTask 的 texts 只认 sources，因此日期证据指向本轮是合法的；
 *      continuesPrior 只按**原始交易来源**（transactionSourceTurn ?? sourceTurn）判定，补充轮不改变批次身份。
 * 金额证据：补金额时 sourceTurn/quote 必须指向本轮（validateAmountEvidence 要能在 quote 里找到金额字面），
 *   同时把原始交易轮固定进 transactionSourceTurn/transactionQuote（两者必须成对，否则 sanitizer 拒收）。
 * @returns {object|null} null = 合并后不合法（来源超限/证据不一致）→ 交 V3。
 */
function buildSupplementTask({ pending, remappedItems, resolved, userTurns, userTurnDates, userTurnIds,
  message, sourceDate, turnId, conversationId, now } = {}) {
  if (!pending || !resolved) return null;
  const currentTurn = Array.isArray(userTurns) ? userTurns.length - 1 : null;
  if (!Number.isInteger(currentTurn) || currentTurn < 0) return null;
  const pinned = pinPendingTransactionSupplement(pending, { message, sourceDate, turnId, conversationId, now });
  if (!pinned || pinned.status !== 'awaiting_input') return null;
  const transactions = pending.items.map((item, index) => {
    const evidence = { ...(remappedItems?.[index]?.evidence || item.evidence) };
    if (index !== resolved.itemIndex) {
      return { fields: { ...item.fields, currency: 'CNY' }, evidence,
        missingFields: [...item.missingFields] };
    }
    if (resolved.amountFilled) {
      const originTurn = evidence.transactionSourceTurn ?? evidence.sourceTurn;
      const originQuote = evidence.transactionQuote ?? evidence.quote;
      evidence.sourceTurn = currentTurn;
      evidence.quote = message;
      evidence.transactionSourceTurn = originTurn;
      evidence.transactionQuote = originQuote;
    }
    if (resolved.dateFilled) {
      evidence.dateSourceTurn = currentTurn;
      evidence.dateQuote = message;
    }
    return { fields: { ...resolved.fields, currency: 'CNY' }, evidence, missingFields: [...resolved.missingFields] };
  });
  return buildPendingTransactionContext({ transactions, userTurns, userTurnDates, userTurnIds,
    previous: pinned, status: transactions.some(item => item.missingFields.length) ? 'awaiting_input' : 'awaiting_confirmation',
    conversationId, turnId, now });
}

// 0 模型回执话术：只陈述服务器实际填了什么/还缺什么，不猜、不承诺入账。
function composeSupplementAnswer({ resolved, pending, task } = {}) {
  if (!resolved) return '';
  const item = pending?.items?.[resolved.itemIndex];
  const label = item?.fields?.amount ? `${item.fields.amount} 元` : `第 ${resolved.itemIndex + 1} 笔`;
  if (resolved.complete) {
    return `已补齐${label}的${resolved.filled.join('、')}，请点「确认并继续这笔」核对后生成草稿；本次尚未入账。`;
  }
  return `已补齐${label}的${resolved.filled.join('、')}，还缺：${resolved.missingFields.join('、')}。请继续补充。`;
}

module.exports = { matchSupplement, resolveSupplement, buildSupplementTask, composeSupplementAnswer,
  CORRECTION, mentionsForeignCurrency };
