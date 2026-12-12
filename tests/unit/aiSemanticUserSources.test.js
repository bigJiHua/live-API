const { randomUUID } = require('crypto');
const { pinSemanticUserSources } = require('../../src/modules/ai/service/business/semanticUserSources');
const { AiError } = require('../../src/modules/ai/service/core/errors');
const { carryPendingTransactionSources, buildPendingTransactionContext } = require('../../src/modules/ai/service/business/pendingTransactions');
const DATE = '2026-11-14', NOW = Date.parse('2026-11-14T04:00:00Z');
const current = () => ({ text: '继续核对原任务。', id: randomUUID(), date: DATE });
const source = (text, sentAt = NOW - 1000, sourceDate = DATE) => ({ text, turnId: randomUUID(), sourceDate, sentAt });
const reference = row => ({ ...row, quote: row.text });
const freeze = value => {
  if (value && typeof value === 'object') { Object.freeze(value); Object.values(value).forEach(freeze); }
  return value;
};

describe('pure semantic user source pinning before pending evidence mapping', () => {
  test('pins only exact persisted source slots in original time order, deduplicates by turnId, current last and inputs immutable', () => {
    const field = source('原购物金额HKD1500', NOW - 9000);
    const origin = source('最初原币种HKD', NOW - 10000);
    const policy = source('按人民币口径纳入预算', NOW - 7000);
    const request = source('生成原购物预算草稿', NOW - 5000);
    const older = source('同一天更早的用户问题', NOW - 11000);
    const later = source('近期用户问题', NOW - 2000);
    const last = current();
    const input = freeze({ sources: [older, field, later], current: last, semanticTasks: { tasks: [{
      fieldSources: { budgetAmount: reference(field), title: reference(field) }, originalCurrencySource: reference(origin),
      policySources: [reference(policy), reference(policy)], requestSource: reference(request),
      fields: { notes: '不把任务字段当用户来源' }, contextSummary: { text: '不把摘要当用户来源' },
    }] } });
    const result = pinSemanticUserSources(input);
    expect(result.map(row => row.turnId)).toEqual([older.turnId, origin.turnId, field.turnId, policy.turnId, request.turnId, later.turnId, last.id]);
    expect(result.at(-1)).toEqual({ text: last.text, turnId: last.id, sourceDate: last.date });
    for (const row of [field, origin, policy, request]) expect(result.find(item => item.turnId === row.turnId)).toEqual(row);
    expect(result.every(row => !Object.hasOwn(row, 'quote') && !Object.hasOwn(row, 'fields'))).toBe(true);
    expect(pinSemanticUserSources(input)).toEqual(result);
    expect(result[0]).not.toBe(older);
  });

  test('retains all required origins and current within 16 slots while dropping only oldest unrelated history', () => {
    const origin = source('原预算HKD1500', NOW - 50000), last = current();
    const recent = Array.from({ length: 20 }, (_, index) => source(`近期用户${index}`, NOW - 20000 + index));
    const result = pinSemanticUserSources({ sources: recent, current: last,
      semanticTasks: { tasks: [{ fieldSources: { budgetAmount: reference(origin) }, requestSource: reference(origin) }] } });
    expect(result).toHaveLength(16);
    expect(result.map(row => row.turnId)).toEqual([origin.turnId, ...recent.slice(-14).map(row => row.turnId), last.id]);
    expect(result.findIndex(row => row.turnId === origin.turnId)).toBe(0);
  });

  test('fails closed rather than silently losing required source indices when more than 15 historical origins are needed', () => {
    const origins = Array.from({ length: 16 }, (_, index) => reference(source(`原来源${index}`, NOW - 50000 + index)));
    let error;
    try { pinSemanticUserSources({ sources: [], current: current(),
      semanticTasks: { tasks: [{ fieldSources: {}, policySources: origins }] } }); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(AiError); expect(error.code).toBe('AI_SEMANTIC_SOURCE_LIMIT');
  });

  test('never manufactures sources from summary/model fields or assistant history and rejects conflicting turn identities', () => {
    const last = current(), real = source('真实用户原文');
    const assistant = { ...source('assistant自称HKD1500'), role: 'assistant' };
    const result = pinSemanticUserSources({ sources: [real, assistant], current: last,
      semanticTasks: { tasks: [{ fields: { budgetAmount: '1500', notes: assistant.text },
        contextSummary: { sources: [reference(assistant)] }, interpretation: { fieldSources: { budgetAmount: reference(assistant) } } }] } });
    expect(result.map(row => row.text)).toEqual([real.text, last.text]);
    for (const change of [{ text: '不同用户原文' }, { sourceDate: '2026-11-13' }, { sentAt: NOW - 2000 }]) {
      expect(() => pinSemanticUserSources({ sources: [{ ...real, ...change }], current: last,
        semanticTasks: { tasks: [{ fieldSources: { budgetAmount: reference(real) } }] } }))
        .toThrow(expect.objectContaining({ code: 'AI_SEMANTIC_SOURCE_CONFLICT' }));
    }
    expect(() => pinSemanticUserSources({ sources: [], current: last,
      semanticTasks: { tasks: [{ fieldSources: { budgetAmount: reference(assistant) } }] } }))
      .toThrow(expect.objectContaining({ code: 'AI_SEMANTIC_SOURCE_CONFLICT' }));
  });

  test('legacy source dates are preserved without guessing task time, equal-date known history keeps its actual sequence', () => {
    const old = { text: '早一天的预算来源', turnId: randomUUID(), sourceDate: '2026-11-13' };
    const missing = { text: '同日已被窗口裁剪的原币来源', turnId: randomUUID(), sourceDate: DATE };
    const first = { text: '同日已知用户原文一', turnId: randomUUID(), sourceDate: DATE };
    const second = { text: '同日已知用户原文二', turnId: randomUUID(), sourceDate: DATE };
    const last = current();
    const result = pinSemanticUserSources({ sources: [first, second], current: last, semanticTasks: { tasks: [{
      createdAt: NOW, fieldSources: { title: reference(old), budgetAmount: reference(missing) }, requestSource: reference(second),
    }] } });
    expect(result.map(row => row.turnId)).toEqual([old.turnId, missing.turnId, first.turnId, second.turnId, last.id]);
    expect(result.every(row => !Object.hasOwn(row, 'sentAt'))).toBe(true);
    const timedOlder = { ...source('同日有原时间的较早用户', NOW - 3000) };
    const timedLater = { ...source('同日有原时间的较晚用户', NOW - 1000) };
    const mixedTime = pinSemanticUserSources({ sources: [timedOlder], current: last, semanticTasks: { tasks: [{
      fieldSources: { title: reference(missing), budgetAmount: reference(timedLater) },
    }] } });
    expect(mixedTime.map(row => row.turnId)).toEqual([missing.turnId, timedOlder.turnId, timedLater.turnId, last.id]);
    expect(() => pinSemanticUserSources({ sources: [], current: last, semanticTasks: { tasks: [{
      fieldSources: { budgetAmount: { ...reference(missing), sourceDate: '2026-02-30' } },
    }] } })).toThrow(expect.objectContaining({ code: 'AI_SEMANTIC_SOURCE_CONFLICT' }));
  });

  test('pending carry maps its own evidence after semantic pinning without changing stored indices or moving current away from last', () => {
    const conversationId = randomUUID(), last = current();
    const original = source('今天餐饮支出25元，账户和分类待补', NOW - 20000);
    const semantic = source('原购物预算HKD1500', NOW - 10000);
    const recent = source('稍后再核对购物草稿', NOW - 5000);
    const pending = buildPendingTransactionContext({ transactions: [{ fields: { amount: '25', direction: 0, currency: 'CNY',
      transDate: DATE, remark: '餐饮', payMethod: null }, missingFields: ['账户', '分类'], evidence: { sourceTurn: 0, quote: '餐饮支出25元' } }],
    userTurns: [original.text], userTurnDates: [original.sourceDate], userTurnIds: [original.turnId],
    conversationId, turnId: original.turnId, now: NOW });
    expect(pending).not.toBeNull(); freeze(pending);
    const pinned = pinSemanticUserSources({ sources: [recent], current: last,
      semanticTasks: { tasks: [{ fieldSources: { budgetAmount: reference(semantic) }, requestSource: reference(semantic) }] } });
    const carried = carryPendingTransactionSources({ userTurns: pinned.map(row => row.text), userTurnIds: pinned.map(row => row.turnId),
      userTurnDates: pinned.map(row => row.sourceDate), chronologicalSources: pinned, context: pending, conversationId, now: NOW });
    expect(carried.userTurnIds).toEqual([original.turnId, semantic.turnId, recent.turnId, last.id]);
    expect(carried.userTurns.at(-1)).toBe(last.text);
    expect(carried.pendingTransactions.items[0].evidence.sourceTurn).toBe(0);
    expect(carried.userTurns[carried.pendingTransactions.items[0].evidence.sourceTurn]).toBe(original.text);
    expect(carried.userTurnIds.indexOf(semantic.turnId)).toBe(1);
    expect(pending.items[0].evidence.sourceTurn).toBe(0);
    expect(pending.sources).toHaveLength(1);
  });
});
