'use strict';
// P3-A（chat-demo 模式⑥规则表化）：轮次失败码资格表的正负例。
// 行为不变式：RESUMABLE_CODES 与原 interruptedTurnRecovery INTERRUPTED 码集逐项一致；
// fail-closed：未知码不可恢复不可重试；表冻结，运行期修改即抛。
const { CONTINUATION_RULES, continuationFor, RESUMABLE_CODES, RETRYABLE_CODES, canContinueTurn } = require('../../src/modules/ai/service/conversation/turnContinuationPolicy');

test('known codes carry their frozen qualification rows', () => {
  expect(continuationFor('AI_TURN_INTERRUPTED')).toEqual({ resumable: true, retryable: true });
  expect(continuationFor('AI_TURN_TIMEOUT')).toEqual({ resumable: true, retryable: true });
  expect(continuationFor('AI_REQUEST_CANCELLED')).toEqual({ resumable: true, retryable: true });
  expect(continuationFor('AI_TOKEN_BUDGET_EXCEEDED')).toEqual({ resumable: false, retryable: true });
  expect(continuationFor('AI_RATE_LIMIT')).toEqual({ resumable: false, retryable: true });
  expect(continuationFor('AI_LOOP_BLOCKED')).toEqual({ resumable: false, retryable: false });
});

test('unknown codes fail closed on both qualification flags', () => {
  expect(continuationFor('AI_SOMETHING_NEW')).toEqual({ resumable: false, retryable: false });
  expect(continuationFor(undefined)).toEqual({ resumable: false, retryable: false });
  expect(continuationFor('')).toEqual({ resumable: false, retryable: false });
});

test('RESUMABLE_CODES matches the original interrupted whitelist behavior', () => {
  expect([...RESUMABLE_CODES].sort()).toEqual(['AI_REQUEST_CANCELLED', 'AI_TURN_INTERRUPTED', 'AI_TURN_TIMEOUT']);
  expect(RETRYABLE_CODES.has('AI_LOOP_BLOCKED')).toBe(false);
  expect(RETRYABLE_CODES.has('AI_TOKEN_BUDGET_EXCEEDED')).toBe(true);
});

test('rule table and rows are frozen; mutation throws and has no effect', () => {
  expect(Object.isFrozen(CONTINUATION_RULES)).toBe(true);
  for (const row of Object.values(CONTINUATION_RULES)) expect(Object.isFrozen(row)).toBe(true);
  expect(() => { CONTINUATION_RULES.AI_TURN_INTERRUPTED = { resumable: false, retryable: false }; }).toThrow(TypeError);
  expect(() => { CONTINUATION_RULES.AI_NEVER_SEEN = { resumable: true }; }).toThrow(TypeError);
  expect(CONTINUATION_RULES.AI_NEVER_SEEN).toBeUndefined();
});

test('canContinueTurn respects the last-message constraint and unknown codes', () => {
  expect(canContinueTurn('AI_TURN_INTERRUPTED')).toBe(true);
  expect(canContinueTurn('AI_TURN_INTERRUPTED', { isLast: true })).toBe(true);
  expect(canContinueTurn('AI_TURN_INTERRUPTED', { isLast: false })).toBe(false);
  expect(canContinueTurn('AI_LOOP_BLOCKED')).toBe(false);
  expect(canContinueTurn('AI_UNHEARD_OF')).toBe(false);
});