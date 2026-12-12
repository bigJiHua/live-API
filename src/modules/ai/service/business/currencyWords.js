// 币种词表的**单一来源**（2026-11-25 第三轮审计 P1-3）。
//
// 此前三处各写一份小词表（`transactionInput` ×2、`financialWorkflow`），只认 6~7 个币种，
// 于是「在泰国花了 500 泰铢」不被拦截 → 按**人民币 500** 入账（路径从 FP-1 换到 V3，缺陷照旧）。
// 聊天入口的 FP-1/FP-2 外币排除也已统一到本模块（见 service/fastpath/capture.js、supplement.js）。
//
// 刻意不含：¥/￥（中文环境常指人民币，误排除会让正常记账无谓降级）、元/块/毛/角、
// 人民币/CNY/RMB（人民币不是外币）。
const FOREIGN_WORDS = ['美元', '美金', '港币', '港元', '香港币', '欧元', '日元', '日币', '英镑',
  '瑞士法郎', '瑞郎', '法郎', '泰铢', '越南盾', '印尼盾', '印度卢比', '卢比', '土耳其里拉', '里拉',
  '新台币', '台币', '韩元', '韩币', '新币', '新加坡元', '澳元', '澳币', '加元', '加币',
  '林吉特', '卢布', '比索'];

const FOREIGN_CODES = ['USD', 'HKD', 'EUR', 'JPY', 'GBP', 'CHF', 'THB', 'VND', 'INR', 'TRY',
  'TWD', 'KRW', 'SGD', 'AUD', 'CAD', 'MYR', 'RUB', 'MXN', 'PHP', 'IDR', 'NZD', 'SEK', 'NOK', 'DKK'];

// 明确的**不支持的外币**（代码或中文词）→ 拒绝入账，不猜汇率、不按人民币折算。
const FOREIGN_CURRENCY = new RegExp(
  `\\b(?:${FOREIGN_CODES.join('|')})\\b|${FOREIGN_WORDS.join('|')}`, 'i');

// 币种**符号**：含义不明（可能是任意币种的写法）→ 走「请澄清」而不是「不支持」。
// 原实现只判了裸 `$`（needs_input），`€£` 完全漏掉；现在统一归到这一类。
const CURRENCY_SYMBOL = /[$€£₩₽₹₺₫]/;

/** 是否命中明确的外币（拒绝入账）。 */
function isForeignCurrency(text) { return FOREIGN_CURRENCY.test(String(text || '')); }

/** 是否命中币种符号（需澄清币种）。 */
function hasCurrencySymbol(text) { return CURRENCY_SYMBOL.test(String(text || '')); }

/** 是否提到任何非人民币币种（FP-1/FP-2 入口排除用：符号也算）。 */
function mentionsForeignCurrency(text) {
  return isForeignCurrency(text) || hasCurrencySymbol(text);
}

module.exports = {
  FOREIGN_CURRENCY, CURRENCY_SYMBOL, FOREIGN_WORDS, FOREIGN_CODES,
  isForeignCurrency, hasCurrencySymbol, mentionsForeignCurrency,
};
