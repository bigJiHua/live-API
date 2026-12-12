'use strict';
// P3-A（chat-demo 模式⑥规则表化，参照 reply.ts canContinueReply 语义收紧）：
// 轮次失败码 → 恢复/重试资格单源表。
// 本项目语境：resumable = 可补读回执/挂回活流（liveTurns.attach、interruptedTurnRecovery），
// 非 chat-demo 的 prefill 续写（真续写需动 v3 编排，另行评审，不在本表范围）。
// fail-closed：不在表内的未知码不可恢复、不可重试（与原 INTERRUPTED 白名单语义一致）；
// 表与行均冻结，运行期修改即抛，负例锁定。
const CONTINUATION_RULES = Object.freeze({
  AI_TURN_INTERRUPTED: Object.freeze({ resumable: true, retryable: true }),
  AI_TURN_TIMEOUT: Object.freeze({ resumable: true, retryable: true }),
  // 现状口径：CANCELLED 保留恢复资格（进程死后补写失败消息的既有行为，行为不变式）。
  AI_REQUEST_CANCELLED: Object.freeze({ resumable: true, retryable: true }),
  AI_TOKEN_BUDGET_EXCEEDED: Object.freeze({ resumable: false, retryable: true }),
  AI_RATE_LIMIT: Object.freeze({ resumable: false, retryable: true }),
  AI_LOOP_BLOCKED: Object.freeze({ resumable: false, retryable: false }),
});

const EMPTY_RULE = Object.freeze({ resumable: false, retryable: false });
const continuationFor = code => CONTINUATION_RULES[code] || EMPTY_RULE;
const RESUMABLE_CODES = Object.freeze(new Set(Object.keys(CONTINUATION_RULES)
  .filter(code => CONTINUATION_RULES[code].resumable)));
const RETRYABLE_CODES = Object.freeze(new Set(Object.keys(CONTINUATION_RULES)
  .filter(code => CONTINUATION_RULES[code].retryable)));
// 资格判定唯一入口：isLast 对齐 chat-demo「仅最后一条消息可续写」的调用方约束。
const canContinueTurn = (errorCode, { isLast = true } = {}) =>
  Boolean(isLast) && continuationFor(errorCode).resumable;

module.exports = { CONTINUATION_RULES, continuationFor, RESUMABLE_CODES, RETRYABLE_CODES, canContinueTurn };