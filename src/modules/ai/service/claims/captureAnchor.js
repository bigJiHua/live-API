const { moneyLiteralOccurrences, validateDateEvidence, canonical } = require('./v3Evidence');
const { DIRECTION_WORDS } = require('../business/semanticTaskPolicy');
const { classifyCurrentTurn } = require('../conversation/currentTurnIntent');

// 记忆正文轮（memoryRequest+businessSuppressed）不得作证据来源——与 semantic.sourceRole 同口径。
const memorySuppressed = text => { const c = classifyCurrentTurn(text); return c.memoryRequest && c.businessSuppressed; };

// 交易登记证据服务器锚定（PLAN_AI_CAPTURE_SERVER_ANCHOR_20261121）。
// 模型只给字段语义值；服务器用与门完全相同的校验函数在 userTurns 里逐轮扫描锚定，
// 锚定结果构造 evidence（sourceTurn/quote/transactionSourceTurn…）。防伪造强度不降：
// 锚定跑的就是现行逐字校验，只是执行者从「会数错下标的模型」换成拥有全部上下文的服务器。
// 扫描方向：最新原话优先（优先理解最新原话），锚定到下标即停。

const anchorable = (context, turn) => {
  const text = context.userTurns[turn];
  return typeof text === 'string' && !memorySuppressed(text) && (!context.allowedTurns || context.allowedTurns.has(turn));
};

function anchorAmount(value, context) {
  if (value == null) return { turn: null, ambiguous: false };
  const target = canonical(String(value));
  for (let turn = context.userTurns.length - 1; turn >= 0; turn--) {
    if (!anchorable(context, turn)) continue;
    const source = (context.amountSources || context.userTurns)[turn];
    if (!source) continue;
    const occurrences = moneyLiteralOccurrences(source, context.entities).filter(amount => amount === target).length;
    if (occurrences === 1) return { turn, ambiguous: false };
    if (occurrences > 1) return { turn: null, ambiguous: true };
  }
  return { turn: null, ambiguous: false };
}

function anchorDate(value, context, today) {
  if (value == null) return null;
  for (let turn = context.userTurns.length - 1; turn >= 0; turn--) {
    if (!anchorable(context, turn)) continue;
    if (context.dateTurns && !context.dateTurns.has(turn)) continue;
    const sourceDate = context.userTurnDates[turn];
    try { validateDateEvidence(value, context.userTurns[turn], sourceDate, today); return turn; }
    catch (_) { continue; }
  }
  return null;
}

function anchorDirection(value, context, preferTurn) {
  if (![0, 1].includes(value)) return null;
  const words = DIRECTION_WORDS[value] || [];
  if (preferTurn != null && anchorable(context, preferTurn) && words.some(word => context.userTurns[preferTurn].includes(word))) return preferTurn;
  for (let turn = context.userTurns.length - 1; turn >= 0; turn--) {
    if (!anchorable(context, turn)) continue;
    if (words.some(word => context.userTurns[turn].includes(word))) return turn;
  }
  return null;
}

// 返回 { turns: {amount, date, direction, narration}, missing: [...] }。
// narration = 全部锚定轮中最早的一轮（原交易叙述起点）。锚不上的字段进 missing。
function anchorTransactionFields(fields, context, missingLabels) {
  const { turn: amountTurn, ambiguous: amountAmbiguous } = anchorAmount(fields.amount, context);
  const dateTurn = anchorDate(fields.transDate, context, context.today);
  const directionTurn = anchorDirection(fields.direction, context, amountTurn ?? dateTurn);
  const turns = { amount: amountTurn, date: dateTurn, direction: directionTurn };
  const missing = [];
  if (fields.amount != null && amountTurn == null) missing.push(missingLabels.amount);
  if (fields.transDate != null && dateTurn == null) missing.push(missingLabels.date);
  if ([0, 1].includes(fields.direction) && directionTurn == null) missing.push(missingLabels.direction);
  const anchoredTurns = Object.values(turns).filter(turn => turn != null);
  const narration = anchoredTurns.length ? Math.min(...anchoredTurns) : null;
  return { turns, narration, missing, anchored: anchoredTurns.length > 0, amountAmbiguous };
}

// 由锚定结果构造 pending/proposal 证据对象（口径与 pendingTransactions 读校验一致：
// sourceTurn=金额轮；narration!==sourceTurn 时另带 transactionSourceTurn/Quote；
// dateSourceTurn >= narration）。
function buildAnchoredEvidence(turns, narration, context) {
  const { userTurns } = context;
  const amountTurn = turns.amount ?? narration;
  if (amountTurn == null) return null;
  const evidence = { sourceTurn: amountTurn, quote: userTurns[amountTurn] };
  if (narration != null && narration !== amountTurn) {
    evidence.transactionSourceTurn = narration;
    evidence.transactionQuote = userTurns[narration];
  }
  if (turns.date != null) {
    evidence.dateSourceTurn = turns.date;
    evidence.dateQuote = userTurns[turns.date];
  }
  return evidence;
}

module.exports = { anchorTransactionFields, buildAnchoredEvidence };
