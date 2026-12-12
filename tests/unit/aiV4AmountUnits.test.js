// 金额量级语义回归（2026-11-25 第三轮审计 P0）。
// 缺陷：「今天买家具花了2万」被提取成 2（少 10000 倍）、「花了3千」被拼成 31000，
// 而服务器金额无条件覆盖模型金额、字段校验只查「正数+两位小数」→ 卡片显示「支出 2 元」
// 并按 2 元入账，几乎不可能被察觉。
const { extractTransactionAmounts, cnToNumber } = require('../../src/modules/ai/v4/extract');
const { magnitudeMismatch, serverMissedMagnitude } = require('../../src/modules/ai/v4/chatCapture');

describe('金额量级语义（万/千/亿）', () => {
  const amountOf = text => extractTransactionAmounts(text).map(item => item.amount);

  test('阿拉伯数字 + 中文量级：按倍率换算', () => {
    expect(amountOf('今天买家具花了2万')).toEqual(['20000']);
    expect(amountOf('花了1.5万')).toEqual(['15000']);
    expect(amountOf('花了2万元')).toEqual(['20000']);
    expect(amountOf('花了2万块')).toEqual(['20000']);
    expect(amountOf('花了3千')).toEqual(['3000']);
    expect(amountOf('花了2亿')).toEqual(['200000000']);
  });

  test('中文数字量级不受影响（原本就正确）', () => {
    expect(amountOf('买家具花了两万')).toEqual(['20000']);
    expect(amountOf('花了三千')).toEqual(['3000']);
    expect(amountOf('花了三十八')).toEqual(['38']);
  });

  test('普通金额与量词不被误伤', () => {
    expect(amountOf('花了30块买菜')).toEqual(['30']);
    expect(amountOf('花了 3000')).toEqual(['3000']);
    expect(amountOf('买了2万个苹果')).toEqual([]);
    expect(amountOf('2万元')).toEqual(['20000']);
  });

  test('孤立量级字不是数字（cnToNumber 返回 null，不再用 number||1 兜底）', () => {
    expect(cnToNumber('千')).toBeNull();
    expect(cnToNumber('万')).toBeNull();
    expect(cnToNumber('百')).toBeNull();
    expect(cnToNumber('十')).toBe(10);   // 中文省略前导 1：「十元」=10
    expect(cnToNumber('三千')).toBe(3000);
    expect(cnToNumber('两万')).toBe(20000);
  });

  test('量级分歧判定：差 10/100/1000/10000 倍即判定冲突', () => {
    expect(magnitudeMismatch(20000, 2)).toBe(true);
    expect(magnitudeMismatch(2, 20000)).toBe(true);
    expect(magnitudeMismatch(3000, 30000)).toBe(true);
    expect(magnitudeMismatch(30, 30)).toBe(false);
    expect(magnitudeMismatch(38.5, 20000)).toBe(false);
    expect(magnitudeMismatch(0, 20000)).toBe(false);
    expect(magnitudeMismatch(NaN, 20000)).toBe(false);
  });

  test('兜底方向：只对「服务器漏掉原话音级」留空，模型错不牵连', () => {
    // 服务器漏量级（「花了2万」被解析成 2）→ 金额不可信 → 留空让用户填
    expect(serverMissedMagnitude('今天买家具花了2万', '2')).toBe(true);
    expect(serverMissedMagnitude('花了1.5万', '1.5')).toBe(true);
    expect(serverMissedMagnitude('花了3千', '3')).toBe(true);
    // 服务器已换算正确 → 不留空
    expect(serverMissedMagnitude('今天买家具花了2万', '20000')).toBe(false);
    expect(serverMissedMagnitude('午饭花了三十八', '38')).toBe(false);
    // 模型错（380）但服务器对（38）→ 服务器为准，不留空
    expect(serverMissedMagnitude('午饭花了三十八', '38')).toBe(false);
  });

  test('量级字必须紧跟数字才算单位（2026-12-12）：「万事达」不再把金额清空', () => {
    // 「万事达」是卡组织，也是常见别名用词；旧口径小句里只要出现「万」就把 88 元清成空金额
    expect(serverMissedMagnitude('昨天招行万事达借记卡花了 88', '88')).toBe(false);
    expect(serverMissedMagnitude('用建行万事龘信用卡花了 38', '38')).toBe(false);
    // 真正的单位照旧（含中文数字与全角数字）
    expect(serverMissedMagnitude('花了两万', '2')).toBe(true);
    expect(serverMissedMagnitude('花了１０万', '10')).toBe(true);
    expect(serverMissedMagnitude('花了２００００', '20000')).toBe(false);
  });
});

// 2026-11-25 第三轮审计 P1-3：外币词表只认 6~7 个币种时，「在泰国花了 500 泰铢」
// 会绕过聊天入口的外币排除、走 V3 落库并按**人民币 500** 入账。现词表单一来源且补齐。
describe('币种口径（单一来源 + 落库侧同源）', () => {
  const { isForeignCurrency, hasCurrencySymbol, mentionsForeignCurrency } =
    require('../../src/modules/ai/service/business/currencyWords');

  test('明确外币（代码/中文词）被识别，含此前漏掉的币种', () => {
    expect(isForeignCurrency('在泰国花了 500 泰铢')).toBe(true);
    expect(isForeignCurrency('代购花了 300 瑞士法郎')).toBe(true);
    expect(isForeignCurrency('花了 100 越南盾')).toBe(true);
    expect(isForeignCurrency('paid 20 USD')).toBe(true);
    expect(isForeignCurrency('在香港花了 100 港币')).toBe(true);
  });

  test('人民币语境不误伤（¥/元/块/人民币都不是外币）', () => {
    expect(isForeignCurrency('花了 30 块买菜')).toBe(false);
    expect(isForeignCurrency('花了 100 元')).toBe(false);
    expect(isForeignCurrency('花了 ¥100')).toBe(false);
    expect(isForeignCurrency('花了 100 人民币')).toBe(false);
    expect(mentionsForeignCurrency('花了 ¥100')).toBe(false);
  });

  test('币种符号单独归「含义不明」（needs_input），入口排除也算命中', () => {
    expect(hasCurrencySymbol('$100')).toBe(true);
    expect(hasCurrencySymbol('花了 €50')).toBe(true);
    expect(isForeignCurrency('$100')).toBe(false);
    expect(mentionsForeignCurrency('$100')).toBe(true);
  });
});
