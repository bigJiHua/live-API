const { randomUUID } = require('crypto');
const { KIND_FIELDS, validateInterpretation, validateOutput, INTERPRETATION_JSON_SCHEMA, OUTPUT_JSON_SCHEMA } = require('../../src/modules/ai/service/orchestration/v3Schema');

const evidence = (quote = '请登记购物预算1500港币，如果没有港币选择就按人民币记录') => ({ sourceTurn: 0, quote });
const task = (extra = {}) => ({ kind: 'budget.create', action: 'prepare', fields: { title: '购物预算', budgetAmount: '1500' },
  requestEvidence: evidence(), fieldEvidence: { title: evidence(), budgetAmount: evidence() }, ...extra });
const interpretation = value => ({ version: 1, tasks: [value || task()] });
const invalid = value => expect(() => validateInterpretation(value)).toThrow(expect.objectContaining({ code: 'AI_INVALID_RESULT', status: 502 }));

function checkStrict(schema) {
  if (!schema || typeof schema !== 'object') return;
  if (schema.type === 'object') {
    expect(schema.additionalProperties).toBe(false);
    expect([...schema.required].sort()).toEqual(Object.keys(schema.properties).sort());
  }
  for (const branch of schema.anyOf || []) checkStrict(branch);
  if (schema.items) checkStrict(schema.items);
  for (const property of Object.values(schema.properties || {})) checkStrict(property);
}
const allowsNull = schema => Array.isArray(schema.type) && schema.type.includes('null') || schema.anyOf?.some(branch => branch.type === 'null');

describe('versioned semantic task schema', () => {
  test('legacy finals keep interpretation optional and nullable', () => {
    expect(validateInterpretation(undefined)).toBeNull();
    expect(validateInterpretation(null)).toBeNull();
    expect(validateOutput({ answer: '旧版回复' })).toEqual({ answer: '旧版回复' });
    expect(validateOutput({ answer: '', interpretation: null })).toEqual({ answer: '', interpretation: null });
    expect(validateOutput({ answer: '', proposal: { kind: 'budget.create', fields: { budgetAmount: '1500' } } }).proposal.fields.budgetAmount).toBe('1500');
  });

  test('accepts the existing kind/action catalogs, with only open fields', () => {
    for (const kind of Object.keys(KIND_FIELDS)) for (const action of ['prepare', 'update_draft', 'cancel', 'query', 'clarify']) {
      const value = interpretation(task({ kind, action, fields: {}, fieldEvidence: {} }));
      expect(validateInterpretation(value)).toEqual(value);
    }
    expect(validateOutput({ answer: '', interpretation: interpretation() }).interpretation).toEqual(interpretation());
  });

  test('provider strict schema requires every nullable optional, with no unknown objects anywhere', () => {
    checkStrict(OUTPUT_JSON_SCHEMA);
    expect(OUTPUT_JSON_SCHEMA.properties.interpretation).toBe(INTERPRETATION_JSON_SCHEMA);
    expect(OUTPUT_JSON_SCHEMA.required).toContain('interpretation');
    expect(allowsNull(INTERPRETATION_JSON_SCHEMA)).toBe(true);
    const root = INTERPRETATION_JSON_SCHEMA.anyOf.find(branch => branch.type === 'object');
    expect(root.properties.tasks).toMatchObject({ minItems: 1, maxItems: 3 });
    for (const branch of root.properties.tasks.items.anyOf) {
      const kind = branch.properties.kind.enum[0];
      expect(Object.keys(branch.properties.fields.properties)).toEqual(KIND_FIELDS[kind]);
      for (const key of ['taskRef', 'currency', 'alternatives']) expect(allowsNull(branch.properties[key])).toBe(true);
      for (const field of KIND_FIELDS[kind]) {
        expect(allowsNull(branch.properties.fields.properties[field])).toBe(true);
        expect(allowsNull(branch.properties.fieldEvidence.properties[field])).toBe(true);
      }
    }
    const asset = root.properties.tasks.items.anyOf.find(branch => branch.properties.kind.enum[0] === 'fixedAsset.create');
    expect(asset.properties.fields.required).toEqual(KIND_FIELDS['fixedAsset.create']);
  });

  test('maps provider null placeholders to absent optional keys rather than field removals', () => {
    const fields = Object.fromEntries(KIND_FIELDS['budget.create'].map(key => [key, null]));
    const fieldEvidence = Object.fromEntries(KIND_FIELDS['budget.create'].map(key => [key, null]));
    const value = interpretation(task({ fields: { ...fields, budgetAmount: '1500' }, fieldEvidence: { ...fieldEvidence, budgetAmount: evidence() },
      taskRef: null, currency: { source: 'HKD', basis: 'CNY', decisionEvidence: null, noteEvidence: null }, alternatives: null }));
    const before = structuredClone(value), normalized = validateInterpretation(value);
    expect(normalized.tasks[0]).toEqual(task({ fields: { budgetAmount: '1500' }, fieldEvidence: { budgetAmount: evidence() }, currency: { source: 'HKD', basis: 'CNY' } }));
    expect(validateOutput({ answer: '', interpretation: value }).interpretation).toEqual(normalized);
    expect(value).toEqual(before);
  });

  test('accepts exact evidence, task refs and conditional currency alternative at the boundaries', () => {
    for (const itemId of [randomUUID(), `st_${'a'.repeat(32)}`]) {
      const value = interpretation(task({ taskRef: { taskId: randomUUID(), revision: Number.MAX_SAFE_INTEGER, itemId },
        requestEvidence: { sourceTurn: 15, quote: 'x'.repeat(1500) },
        currency: { source: 'HKD', basis: 'native', decisionEvidence: evidence(), noteEvidence: evidence() },
        alternatives: [{ when: 'unsupported_currency', basis: 'CNY', evidence: evidence() }] }));
      expect(validateInterpretation(value)).toEqual(value);
    }
    expect(validateInterpretation({ version: 1, tasks: [task(), task(), task()] }).tasks).toHaveLength(3);
  });

  test('rejects all unknown fields and self-asserted grants in new interpretation objects', () => {
    for (const value of [
      { ...interpretation(), approved: true }, interpretation(task({ authorized: true })),
      interpretation(task({ fields: { currency: 'HKD' }, fieldEvidence: {} })),
      interpretation(task({ fieldEvidence: { currency: evidence() } })),
      interpretation(task({ requestEvidence: { ...evidence(), approved: true } })),
      interpretation(task({ fieldEvidence: { title: { ...evidence(), role: 'user' } } })),
      interpretation(task({ taskRef: { taskId: randomUUID(), revision: 1, itemId: randomUUID(), execute: true } })),
      interpretation(task({ currency: { source: 'HKD', basis: 'CNY', rate: '1.0' } })),
      interpretation(task({ currency: { source: 'HKD', basis: 'CNY', decisionEvidence: { ...evidence(), selected: true } } })),
      interpretation(task({ alternatives: [{ when: 'unsupported_currency', basis: 'CNY', evidence: evidence(), approved: true }] })),
      interpretation(task({ kind: 'fund.returnBatch', fields: { entries: [{ date: '2026-11-14', amount: '1', execute: true }] }, fieldEvidence: {} })),
    ]) invalid(value);
    expect(() => validateOutput({ answer: '', proposal: { kind: 'budget.create', fields: {}, bookingPolicy: {} } })).toThrow();
  });

  test('rejects bad versions, task bounds, enums, evidence, refs and field shapes without coercion', () => {
    for (const value of [{ version: 2, tasks: [task()] }, { version: '1', tasks: [task()] }, { version: 1, tasks: [] },
      { version: 1, tasks: [task(), task(), task(), task()] }, interpretation(task({ kind: 'sql.execute' })),
      interpretation(task({ action: 'execute' })), interpretation(task({ fields: null })),
      interpretation(task({ fieldEvidence: null })), interpretation(task({ fieldEvidence: { notes: evidence() } })),
      interpretation(task({ requestEvidence: null })), interpretation(task({ fields: { budgetAmount: 1500 } })),
      interpretation(task({ currency: { source: 'hkd', basis: 'CNY' } })),
      interpretation(task({ currency: { source: 'HKD', basis: 'USD' } })),
      interpretation(task({ alternatives: [{ when: 'anything', basis: 'CNY', evidence: evidence() }] })),
      interpretation(task({ alternatives: [{ when: 'unsupported_currency', basis: 'CNY', evidence: null }] })),
    ]) invalid(value);
    for (const sourceTurn of [-1, 16, 1.5, '0', null]) invalid(interpretation(task({ requestEvidence: { sourceTurn, quote: '来源' } })));
    for (const quote of ['', 'x'.repeat(1501), null]) invalid(interpretation(task({ requestEvidence: { sourceTurn: 0, quote } })));
    for (const revision of [0, 1.5, '1', Number.MAX_SAFE_INTEGER + 1]) invalid(interpretation(task({ taskRef: { taskId: randomUUID(), itemId: randomUUID(), revision } })));
    for (const itemId of ['raw-id', `st_${'A'.repeat(32)}`, `bc_${'a'.repeat(32)}`]) invalid(interpretation(task({ taskRef: { taskId: randomUUID(), itemId, revision: 1 } })));
    invalid(interpretation(task({ taskRef: { taskId: 'private-id', itemId: randomUUID(), revision: 1 } })));
  });

  test('new schema errors keep raw evidence out of public and diagnostic serialization', () => {
    const value = interpretation(task({ requestEvidence: { sourceTurn: 0, quote: 'private-source', token: 'private-secret' } }));
    let caught;
    try { validateInterpretation(value); } catch (error) { caught = error; }
    expect(caught.validationDiagnostic.issues.length).toBeGreaterThan(0);
    expect(JSON.stringify(caught)).not.toContain('private');
    expect(JSON.stringify(caught.validationDiagnostic)).not.toContain('private');
  });

  // 2026-11-22（负责人拍板）：用户没点名币种就一律 CNY，不猜。
  test('普通收支的币种由服务器填成 CNY；用户点名外币时不静默改写', () => {
    const { normalizeInterpretationCurrency } = require('../../src/modules/ai/service/business/semanticTaskPolicy');
    const fields = Object.fromEntries(KIND_FIELDS['transaction.create'].map(key => [key, null]));
    // 只有真正填了的字段才带证据（未填字段的 null 会被 schema 归一掉，两边键集必须一致）
    const fieldEvidence = Object.fromEntries(KIND_FIELDS['transaction.create'].map(key =>
      [key, ['direction', 'amount', 'currency', 'transDate'].includes(key) ? evidence('买菜花了 3.8') : null]));
    const ordinary = (quote, currency) => ({ kind: 'transaction.create', action: 'prepare',
      fields: { ...fields, direction: 0, amount: '3.8', currency: 'CNY', transDate: '2026-11-22' },
      requestEvidence: evidence(quote), fieldEvidence, ...(currency === undefined ? {} : { currency }) });

    // ① 模型把 decisionEvidence 写成字符串（弱模型的典型失败点）→ 服务器填成 CNY + 锚定金额证据
    const normalized = normalizeInterpretationCurrency({ interpretation: { version: 1, tasks: [
      ordinary('买菜花了 3.8', { source: 'CNY', basis: 'CNY', decisionEvidence: '模型瞎写的字符串' })] } });
    expect(normalized.interpretation.tasks[0].currency).toEqual({ source: 'CNY', basis: 'CNY',
      decisionEvidence: { sourceTurn: 0, quote: '买菜花了 3.8' } });
    expect(() => validateInterpretation(normalized.interpretation)).not.toThrow();

    // ② 用户点名外币 → 保留模型的币种决定，交给既有策略判定（不猜、不静默当人民币）
    const kept = normalizeInterpretationCurrency({ interpretation: { version: 1, tasks: [
      ordinary('买了 20 美元的东西', { source: 'USD', basis: 'native', decisionEvidence: null })] } });
    expect(kept.interpretation.tasks[0].currency.source).toBe('USD');

    // ③ 点名外币但模型给的是垃圾 → 交给策略报错，不静默按人民币记账
    const broken = normalizeInterpretationCurrency({ interpretation: { version: 1, tasks: [
      ordinary('买了 20 美元的东西', '美元')] } });
    expect(broken.interpretation.tasks[0].currency).toBeNull();

    // ④ 预算链不动（它有自己的折算策略与外币语义）
    const budget = normalizeInterpretationCurrency({ interpretation: { version: 1, tasks: [
      { ...task({ currency: { source: 'HKD', basis: 'CNY', decisionEvidence: null } }) }] } });
    expect(budget.interpretation.tasks[0].currency.source).toBe('HKD');

    // ⑤ 2026-11-23 审计：用户的**本轮原话**点名外币，但模型证据漏引「美元」→ 也不能静默改 CNY
    const fromMessage = normalizeInterpretationCurrency({ interpretation: { version: 1, tasks: [
      ordinary('20 的东西', { source: 'USD', basis: 'native', decisionEvidence: null })] } }, '买了 20 美元的东西');
    expect(fromMessage.interpretation.tasks[0].currency.source).toBe('USD');
    const brokenFromMessage = normalizeInterpretationCurrency({ interpretation: { version: 1, tasks: [
      ordinary('20 的东西', '美元')] } }, '买了 20 美元的东西');
    expect(brokenFromMessage.interpretation.tasks[0].currency).toBeNull();
  });
});
