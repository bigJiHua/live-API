// PLAN_AI_V4_CAPTURE_BOUNDARY_HARDENING_20261125：V4 记账三项边界口径的回归。
// 纯函数/装配期断言，不连库、不调模型。
const { createV4Routes } = require('../../src/modules/ai/v4/routes');
const { validateFields, REQUIRED, PAY_METHODS } = require('../../src/modules/ai/v4/validate');
const { listChoiceRows, V4_CHOICE_LIMITS } = require('../../src/modules/ai/v4/choices');
const { V3_CHOICE_LIMITS } = require('../../src/modules/ai/service/query/readRepository');
const { PAY_METHODS: FLOW_PAY_METHODS } = require('../../src/modules/ai/service/business/payMethods');

describe('V4 记账边界收口（PLAN_AI_V4_CAPTURE_BOUNDARY_HARDENING_20261125）', () => {
  test('D1：卡片展示侧与 confirm 接受侧的候选窗口必须一致（防再次漂移）', () => {
    // 账户：两侧都是 100（LIMIT 101 探测）
    expect(V4_CHOICE_LIMITS.cards).toBe(V3_CHOICE_LIMITS.accounts);
    // 分类：两侧都是 501（字典类数据，V4 卡片本来就能展示到 501）
    expect(V4_CHOICE_LIMITS.dictionary).toBe(V3_CHOICE_LIMITS.categories);
    // 且分类窗口必须大于账户窗口：否则用户仍会在卡片上选到接受侧拿不到的分类
    expect(V3_CHOICE_LIMITS.categories).toBeGreaterThan(V3_CHOICE_LIMITS.accounts);
  });

  test('D2：缺少 requireFinanceGrant 时装配期直接抛（fail-closed，不留静默放行）', () => {
    expect(() => createV4Routes({ executor: {}, legacyService: {} })).toThrow(/授权前置/);
    expect(() => createV4Routes({ executor: {}, legacyService: {}, requireFinanceGrant: 'not-a-function' }))
      .toThrow(/授权前置/);
    // 传了函数才允许装配
    expect(() => createV4Routes({ executor: {}, legacyService: {}, requireFinanceGrant: async () => {} })).not.toThrow();
  });

  test('D3：显式非人民币币种被拒绝；省略或 CNY 不受影响', () => {
    const choices = { categories: [{ ref: 'c1' }], cards: [{ ref: 'a1' }] };
    const base = { amount: '10', direction: 0, transDate: '2026-11-25', categoryRef: 'c1', accountRef: 'a1',
      payMethod: '现金' };

    const usd = validateFields({ ...base, currency: 'USD' }, choices);
    expect(usd.complete).toBe(false);
    expect(usd.errors.join('')).toContain('只支持人民币');

    expect(validateFields({ ...base, currency: 'CNY' }, choices).complete).toBe(true);
    expect(validateFields({ ...base }, choices).complete).toBe(true);
  });

  test('N2/P2：卡片侧超限判定也按原始行数——502 原始行（含专项）→ AI_SCOPE_TOO_LARGE', async () => {
    const executor = { execute: jest.fn(async sql => {
      if (sql.includes('FROM card_base')) return [Array.from({ length: 10 }, (_, index) =>
        ({ id: `a${index}`, cardType: 'debit', alias: '', tail: String(index + 1).padStart(4, '0'),
          bankRef: 'b1', bankName: '测试银行' }))];
      // choices.js 有三条 SQL（cards/categories/banks），banks 必须单独返回空，否则 502 条分类
      // 会灌进 bankRows 触发同一个上限（这正是首轮 mock 的失误）。
      if (sql.includes("type = 'bank'")) return [[]];
      const rows = Array.from({ length: 501 }, (_, index) =>
        ({ id: `c${index}`, name: `分类${index}`, type: 'expense' }));
      rows.push({ id: 'move', name: '转账', type: 'expense' });
      return [rows];
    }) };
    await expect(listChoiceRows(executor, 'owner'))
      .rejects.toMatchObject({ code: 'AI_SCOPE_TOO_LARGE' });
  });

  test('N2/P2：501 原始行 → 正常返回（窗口内，两侧口径一致）', async () => {
    const executor = { execute: jest.fn(async sql => {
      if (sql.includes('FROM card_base')) return [Array.from({ length: 10 }, (_, index) =>
        ({ id: `a${index}`, cardType: 'debit', alias: '', tail: String(index + 1).padStart(4, '0'),
          bankRef: 'b1', bankName: '测试银行' }))];
      if (sql.includes("type = 'bank'")) return [[]];
      return [Array.from({ length: 501 }, (_, index) =>
        ({ id: `c${index}`, name: `分类${index}`, type: 'expense' }))];
    }) };
    const result = await listChoiceRows(executor, 'owner');
    expect(result.categories).toHaveLength(501);
    expect(result.cards).toHaveLength(10);
  });

  test('N2：卡片侧 502 条全普通分类 → AI_SCOPE_TOO_LARGE（与接受侧同口径）', async () => {
    const executor = { execute: jest.fn(async sql => {
      if (sql.includes('FROM card_base')) return [];
      if (sql.includes("type = 'bank'")) return [[]];
      return [Array.from({ length: 502 }, (_, index) =>
        ({ id: `c${index}`, name: `分类${index}`, type: 'expense' }))];
    }) };
    await expect(listChoiceRows(executor, 'owner'))
      .rejects.toMatchObject({ code: 'AI_SCOPE_TOO_LARGE' });
  });

  // 2026-11-25 第三轮审计 P1：必填定义曾分裂成三份（后端 validate.js / 前端卡片 / financialWorkflow），
  // 表现为「卡片角标 ✓ 可确认，点确认必 409」。这里用跨端契约把它钉住。
  test('P1：必填字段与支付方式集合三处一致（后端 validate / 前端卡片 / financialWorkflow）', () => {
    const fs = require('fs');
    const nodePath = require('path');
    const vue = fs.readFileSync(nodePath.resolve(__dirname,
      '../../../web/src/components/ai/AiCaptureCard.vue'), 'utf8');
    const parseArray = source => source.split(',').map(item => item.trim().replace(/^'|'$/g, '')).filter(Boolean);
    const frontRequired = parseArray(vue.match(/const REQUIRED = \[([^\]]+)\]/)[1]);
    expect(new Set(frontRequired)).toEqual(new Set(REQUIRED));
    const frontMethods = parseArray(vue.match(/const methods = \[([^\]]+)\]/)[1]);
    expect(new Set(frontMethods)).toEqual(new Set(PAY_METHODS));
    expect(new Set(FLOW_PAY_METHODS)).toEqual(new Set(PAY_METHODS));
  });

  test('P1：卡片判定「可确认」的字段集 ⇒ confirm 的缺项判定为空（不会 409）', () => {
    // 卡片/校验侧用 ref 形状（前端契约），financialWorkflow 用 DB 的 id 形状——两套形状都要满足。
    const cardChoices = { categories: [{ ref: 'c1' }], cards: [{ ref: 'a1' }] };
    const dbChoices = { categories: [{ id: 'c1', type: 'expense' }], accounts: [{ id: 'a1' }] };
    const fields = { amount: '30', direction: 0, transDate: '2026-11-25',
      categoryRef: 'c1', accountRef: 'a1', payMethod: '现金' };
    const validation = validateFields(fields, cardChoices);
    expect(validation.complete).toBe(true);
    expect(validation.missing).toEqual([]);
    // financialWorkflow 的三条缺项判定（同一套口径，ref→id 映射后）
    const flowFields = { ...fields, categoryId: fields.categoryRef, accountId: fields.accountRef };
    const missing = [];
    if (!dbChoices.categories.some(row => row.id === flowFields.categoryId
      && row.type === (flowFields.direction === 0 ? 'expense' : 'income'))) missing.push('分类');
    if (!dbChoices.accounts.some(row => row.id === flowFields.accountId)) missing.push('账户');
    if (!FLOW_PAY_METHODS.includes(flowFields.payMethod)) missing.push('支付方式');
    expect(missing).toEqual([]);
  });

  test('P1：支付方式缺失时既进 missing 又不进 complete（卡片会提示「还缺：支付方式」）', () => {
    const choices = { categories: [{ ref: 'c1', id: 'c1', type: 'expense' }], cards: [{ ref: 'a1', id: 'a1' }] };
    const withoutPay = validateFields({ amount: '30', direction: 0, transDate: '2026-11-25',
      categoryRef: 'c1', accountRef: 'a1' }, choices);
    expect(withoutPay.complete).toBe(false);
    expect(withoutPay.missing).toContain('支付方式');
  });
});
