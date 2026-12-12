// 2026-11-22 负责人数据策略（PLAN_AI_CARD_IDENTITY_STRATEGY_20261122）：
// 卡的识别主键 = 银行 / 卡类型 / 尾号，别名只作最后兜底；候选行把「分类 ID」与「实际名称」
// 分开；LIMIT 白名单只给字典类数据（银行分类 / 卡类型 / 收支分类）。
const { cardIdentityName, toCardIdentityRow, toCardIdentityRows, matchByIdentity, cardIdentitySelection, cardTypeName } = require('../../src/modules/ai/service/business/cardIdentity');
const { bankSurnames, bankNameVariants } = require('../../src/modules/ai/service/business/candidateSelection');

const ROWS = toCardIdentityRows([
  { id: 'C1', alias: '超惠真金', card_type: 'credit', last4_no: '6036', bank_id: 'B1', bankName: '中国工商银行' },
  { id: 'C2', alias: '常青卡', card_type: 'debit', last4_no: '563', bank_id: 'B1', bankName: '中国工商银行' },
  { id: 'C3', alias: '招行卡', card_type: 'debit', last4_no: '9999', bank_id: 'B2', bankName: '中国招商银行' },
]);

test('身份名：银行·卡类型·尾号；别名不主显，缺项逐级降级', () => {
  expect(cardIdentityName({ bankName: '中国工商银行', cardType: 'credit', tail: '6036', alias: '超惠真金' }))
    .toBe('中国工商银行·信用卡·尾号6036');
  expect(cardIdentityName({ bankName: '中国工商银行', cardType: 'debit', tail: '', alias: '常青卡' }))
    .toBe('中国工商银行·借记卡');
  expect(cardIdentityName({ bankName: '', cardType: 'credit', tail: '', alias: '' })).toBe('信用卡');
  expect(cardIdentityName({ bankName: '', cardType: '', tail: '', alias: '只有别名' })).toBe('只有别名');
  expect(cardIdentityName({})).toBe('未命名账户');
  expect(cardTypeName('credit')).toBe('信用卡');
  expect(cardTypeName('debit')).toBe('借记卡');
  expect(cardTypeName('virtual_cash')).toBe('现金');
  expect(cardTypeName('unknown')).toBe('');
});

test('候选行转换：ID(ref) 与名称(name) 分列，银行分类 ID 与卡类型随行给出', () => {
  expect(ROWS[0]).toMatchObject({ ref: 'C1', id: 'C1', name: '中国工商银行·信用卡·尾号6036',
    bankRef: 'B1', bankName: '中国工商银行', cardType: 'credit', cardTypeName: '信用卡',
    tail: '6036', alias: '超惠真金', type: 'credit' });
  // 尾号只暴露 1~4 位，绝不出现完整卡号
  expect(toCardIdentityRows([{ id: 'X', last4_no: '123456789' }])[0].tail).toBe('');
});

test('匹配优先级：尾号 > 银行(+卡类型) > 别名（最后兜底）', () => {
  expect(matchByIdentity('工商银行信用卡 6036', ROWS)?.id).toBe('C1');
  expect(matchByIdentity('工商银行借记卡 563', ROWS)?.id).toBe('C2');
  // 银行 + 卡类型唯一 → 直接命中
  expect(matchByIdentity('中国招商银行的借记卡', ROWS)?.id).toBe('C3');
  // 银行不唯一 → 不猜（工商银行有信用卡也有借记卡）
  expect(matchByIdentity('工商银行的卡', ROWS)).toBeNull();
  // 别名是最后兜底
  expect(matchByIdentity('用超惠真金付的', ROWS)?.id).toBe('C1');
  expect(matchByIdentity('招行卡', ROWS)?.id).toBe('C3');
  expect(matchByIdentity('完全无关的话', ROWS)).toBeNull();
  // 一次说了两个尾号 = 指认了两张卡，不猜其中一张（上层按「多张卡」要求澄清）
  expect(matchByIdentity('尾号 6036、尾号 9999', ROWS)).toBeNull();
});

test('银行别名口径：库里存「中国工商银行」，用户说「工商银行」「工行」都要命中', () => {
  expect(bankSurnames('中国工商银行')).toEqual(expect.arrayContaining(['中国工商银行', '工商银行', '工行']));
  expect(bankSurnames('农业银行')).toEqual(expect.arrayContaining(['农业银行', '农行']));
  expect(bankSurnames('中国银行')).toEqual(expect.arrayContaining(['中国银行', '中行']));
  expect(bankSurnames('')).toEqual([]);
  // 用户说「工行」→ 命中工商银行的两张卡（不唯一 → 不猜）
  expect(matchByIdentity('工行的卡', ROWS)).toBeNull();
  expect(matchByIdentity('工行信用卡 6036', ROWS)?.id).toBe('C1');
});

test('LIMIT 白名单：字典类数据（银行分类 / 卡类型 / 收支分类）不受 101 行窗口限制', async () => {
  const { listChoiceRows } = require('../../src/modules/ai/v4/choices');
  const seen = [];
  const executor = { execute: jest.fn(async sql => { seen.push(sql); return [[]]; }) };
  await listChoiceRows(executor, 'owner');
  const cardSql = seen.find(sql => sql.includes('FROM card_base'));
  const categorySql = seen.find(sql => sql.includes('FROM bus_category') && sql.includes("type IN ('expense', 'income')"));
  const bankSql = seen.find(sql => sql.includes('FROM bus_category') && sql.includes("AND type = 'bank'"));
  // 卡明细仍是事实类：保留窗口与护栏（LIMIT 101 才能看见第 101 张）
  expect(cardSql).toMatch(/LIMIT 101/i);
  // 字典类：窗口放宽到 501，SQL 取 502 才能发现「第 502 条」→ 超限报错（而非静默截断）
  expect(categorySql).toMatch(/LIMIT 502/i);
  expect(bankSql).toMatch(/LIMIT 502/i);
});

test('V4 候选：银行分类与卡类型成组给出，分类 ID 与名称分开', async () => {
  const { listChoiceRows } = require('../../src/modules/ai/v4/choices');
  const executor = { execute: jest.fn(async sql => {
    if (sql.includes('FROM card_base')) return [[{ id: 'C1', alias: '超惠真金', card_type: 'credit', last4_no: '6036', bank_id: 'B1', bankName: '中国工商银行' }]];
    if (sql.includes("type = 'bank'")) return [[{ id: 'B1', name: '中国工商银行' }]];
    if (sql.includes('FROM bus_category')) return [[{ id: 'K1', name: '买菜', type: 'expense', remark: '日常采买' }]];
    return [[]];
  }) };
  const choices = await listChoiceRows(executor, 'owner');
  expect(choices.banks).toEqual([{ ref: 'B1', id: 'B1', name: '中国工商银行', type: 'bank' }]);
  expect(choices.cardTypes).toEqual([{ ref: 'credit', id: 'credit', name: '信用卡', type: 'credit' }]);
  expect(choices.categories[0]).toMatchObject({ ref: 'K1', name: '买菜', remark: '日常采买' });
  expect(choices.cards[0]).toMatchObject({ ref: 'C1', bankRef: 'B1', bankName: '中国工商银行', cardTypeName: '信用卡', tail: '6036' });
});

// ---------------------------------------------------------------------------
// 2026-12-12 识别准确度（PLAN_AI_V4_IDENTITY_ACCURACY_20261212）。
// 取证：真实账本 80 张卡里 19 个「银行+卡类型」多卡组，命中银行即返回，「工行主刷卡」
// 「浦发Visa」「交行社保卡」等 17 种说法全部落空，而单说别名反而能中。
// ---------------------------------------------------------------------------
describe('识别约束交集：尾号 > 银行 → 卡类型 → 别名 → 卡组织', () => {
  const BOOK = toCardIdentityRows([
    { id: 'icbc-main', alias: '主刷卡', card_type: 'debit', last4_no: '6042', bankName: '中国工商银行', card_org: '银联' },
    { id: 'icbc-mc', alias: '万事达', card_type: 'debit', last4_no: '6236', bankName: '中国工商银行', card_org: '万事达' },
    { id: 'icbc-mc2', alias: '牡丹国际借记卡', card_type: 'debit', last4_no: '6050', bankName: '中国工商银行', card_org: '万事达' },
    { id: 'icbc-plain', alias: '', card_type: 'debit', last4_no: '0750', bankName: '中国工商银行', card_org: '银联' },
    { id: 'icbc-credit', alias: '超惠真金', card_type: 'credit', last4_no: '6036', bankName: '中国工商银行', card_org: '银联' },
    { id: 'cmb-mc', alias: '', card_type: 'debit', last4_no: '2746', bankName: '中国招商银行', card_org: '万事达' },
    { id: 'cmb-pokemon', alias: '宝可梦', card_type: 'debit', last4_no: '0567', bankName: '中国招商银行', card_org: '银联' },
    // 别名里的卡组织与登记的 card_org 不一致（card_org 没填时应用给默认值「银联」）
    { id: 'cmb-visa', alias: '招行Visa', card_type: 'credit', last4_no: '9098', bankName: '中国招商银行', card_org: '银联' },
    { id: 'ny', alias: '', card_type: 'debit', last4_no: '4181', bankName: '广东南粤银行', card_org: '银联' },
    { id: 'srcb', alias: '', card_type: 'debit', last4_no: '4717', bankName: '深圳农商银行', card_org: '银联' },
    { id: 'psbc-mc', alias: '', card_type: 'debit', last4_no: '1095', bankName: '中国邮政储蓄银行', card_org: '万事达' },
    { id: 'psbc-union', alias: '', card_type: 'debit', last4_no: '8455', bankName: '中国邮政储蓄银行', card_org: '银联' },
  ]);
  const ids = hint => cardIdentitySelection(hint, BOOK).cards.map(card => card.id);

  test('银行 + 别名：别名在该行范围内继续收窄', () => {
    expect(matchByIdentity('工行主刷卡', BOOK)?.id).toBe('icbc-main');
    expect(matchByIdentity('工商银行借记卡主刷卡', BOOK)?.id).toBe('icbc-main');
    expect(matchByIdentity('招行宝可梦', BOOK)?.id).toBe('cmb-pokemon');
    expect(matchByIdentity('工行超惠真金', BOOK)?.id).toBe('icbc-credit');
    // 别名自带的银行前缀可以省掉再说（中间隔空格也算）
    expect(matchByIdentity('工商银行 牡丹国际借记卡', BOOK)?.id).toBe('icbc-mc2');
    // 一句话点了同一行的两张卡 → 不猜
    expect(matchByIdentity('工行主刷卡和万事达', BOOK)).toBeNull();
  });

  test('卡组织：别名对不上时按卡组织收窄；别名优先于卡组织', () => {
    expect(matchByIdentity('招行万事达', BOOK)?.id).toBe('cmb-mc');
    expect(matchByIdentity('招行银联借记卡', BOOK)?.id).toBe('cmb-pokemon');
    expect(matchByIdentity('邮储银行万事达', BOOK)?.id).toBe('psbc-mc');
    // 两张万事达：别名「万事达」指其中一张
    expect(matchByIdentity('工行万事达', BOOK)?.id).toBe('icbc-mc');
    // 别名里的卡组织与登记值不一致时以别名为准
    expect(matchByIdentity('招行visa信用卡', BOOK)?.id).toBe('cmb-visa');
    // 对不出唯一一张就不猜
    expect(ids('工行银联借记卡')).toEqual(['icbc-main', 'icbc-plain']);
    expect(ids('工行运通借记卡')).toEqual([]);
  });

  test('卡组织数据不全时不用来收窄（会把没登记的卡误排除）', () => {
    const partial = toCardIdentityRows([
      { id: 'a', card_type: 'debit', last4_no: '1111', bankName: '中国工商银行', card_org: 'Visa' },
      { id: 'b', card_type: 'debit', last4_no: '2222', bankName: '中国工商银行' }]);
    // b 没带 card_org：说「visa」不能直接认定是 a
    expect(cardIdentitySelection('工行visa借记卡', partial).cards).toEqual([partial[0], partial[1]]);
    // 应用占位值「000」不算登记了卡组织
    expect(toCardIdentityRow({ id: 'x', card_org: '000' }).cardOrg).toBe('');
    expect(toCardIdentityRow({ id: 'y', card_org: 'Visa' }).cardOrg).toBe('Visa');
  });

  test('通称别名不参与收窄：别名就叫「信用卡」「储蓄卡」时不能凭它在行内挑卡', () => {
    const generic = toCardIdentityRows([
      { id: 'a', alias: '信用卡', card_type: 'credit', last4_no: '1111', bankName: '中国工商银行' },
      { id: 'b', alias: '储蓄卡', card_type: 'credit', last4_no: '2222', bankName: '中国工商银行' }]);
    expect(matchByIdentity('工商银行信用卡', generic)).toBeNull();
    // 别名只是银行名的一部分，也不算额外线索
    const bankNamed = toCardIdentityRows([
      { id: 'a', alias: '工商', card_type: 'credit', last4_no: '1111', bankName: '中国工商银行' },
      { id: 'b', alias: '', card_type: 'credit', last4_no: '2222', bankName: '中国工商银行' }]);
    expect(matchByIdentity('工商银行信用卡', bankNamed)).toBeNull();
    // 没点名银行时别名照旧直接选卡（既有口径）
    expect(matchByIdentity('用超惠真金付的', BOOK)?.id).toBe('icbc-credit');
  });

  test('银行简称与带地区的库内全称', () => {
    expect(matchByIdentity('南粤银行', BOOK)?.id).toBe('ny');
    expect(matchByIdentity('农商行', BOOK)?.id).toBe('srcb');
    expect(matchByIdentity('邮储尾号1095', BOOK)?.id).toBe('psbc-mc');
    // 同类银行有两张 → 不猜
    expect(ids('邮储')).toEqual(['psbc-mc', 'psbc-union']);
    // 库里存「中国交通银行」：口头说「交通银行」「交行」都要能落到同一家
    expect(bankSurnames('中国交通银行')).toEqual(expect.arrayContaining(['交通银行', '交行']));
    expect(bankNameVariants('交通银行')).toEqual(expect.arrayContaining(['交通银行', '交行', '中国交通银行']));
    expect(bankNameVariants('交行')).toEqual(expect.arrayContaining(['中国交通银行']));
  });

  test('尾号少说前导零：后缀对得上且唯一才算', () => {
    const tails = toCardIdentityRows([
      { id: 'a', card_type: 'credit', last4_no: '0015', bankName: '浦发银行' },
      { id: 'b', card_type: 'debit', last4_no: '6036', bankName: '中国工商银行' },
      { id: 'c', card_type: 'debit', last4_no: '6236', bankName: '中国工商银行' }]);
    expect(matchByIdentity('尾号15', tails)?.id).toBe('a');
    // 「尾号36」同时是 6036 和 6236 的后缀 → 不猜
    expect(matchByIdentity('尾号36', tails)).toBeNull();
    // 4 位尾号说错不按后缀兜
    expect(matchByIdentity('尾号9999', tails)).toBeNull();
    // 重复尾号照旧先按银行/卡类型收窄再判唯一
    expect(matchByIdentity('工商银行信用卡尾号15', tails)).toBeNull();
  });

  test('分类线索去银行名：只去全称与简称，不动「现金」「余额」和「交通」短名', () => {
    const { withoutBankNames } = require('../../src/modules/ai/service/business/cardIdentity');
    const banks = ['中国交通银行', '中国工商银行', '现金', '余额', '银联', 'visa'];
    expect(withoutBankNames('交通银行手续费', banks).trim()).toBe('手续费');
    expect(withoutBankNames('工行信用卡年费', banks).replace(/\s+/g, '')).toBe('信用卡年费');
    expect(withoutBankNames('交通', banks)).toBe('交通');
    expect(withoutBankNames('现金', banks)).toBe('现金');
    expect(withoutBankNames('银联', banks)).toBe('银联');
  });
});
