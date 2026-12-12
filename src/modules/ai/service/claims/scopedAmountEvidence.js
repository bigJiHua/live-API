const { canonical } = require('./v3Evidence');

// Only the server may call this factory, AFTER intent/source/date/field preflight.
// JSON/model fields and persisted TASK_INPUT cannot recreate the private brand.
const scopedArrays = new WeakSet();
const FIELD_ALIASES = Object.freeze({
  amount: /金额|交易|支出|收入|消费|amount|expense|income/i,
  budgetAmount: /预算|budget/i,
  buyPrice: /购买价|购入价|买入价|purchase\s*price|buy\s*price/i,
  'entries.amount': /收益|利润|增持|本金增量|profit|capital\s*delta/i,
});
const INPUT_TEXT = /你提出|你提供|你给出|待(?:你)?核对|待确认|拟(?:填|录入|登记)|草稿|购买价|购入价|买入价|proposed|you (?:proposed|provided)|pending (?:review|confirmation)|draft|purchase\s*price/i;
const ACTUAL_TEXT = /已保存|已登记|已记录|已入账|已提交|已执行|已完成|当前|实际|真实|账本|余额|到账|本月实得|saved|current|actual|recorded|ledger|balance|committed|executed/i;

function normalizedNumber(raw) {
  if (!['string', 'number', 'bigint'].includes(typeof raw)) return null;
  const text = String(raw).normalize('NFKC').replace(/−/g, '-').trim();
  if (text.includes(',')) {
    if (!/^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(text)) return null;
    return canonical(text.replace(/,/g, ''));
  }
  return canonical(text);
}
function createScopedAmountEvidence(precheckedItems = []) {
  if (!Array.isArray(precheckedItems)) throw new TypeError('Prechecked evidence must be an array');
  const items = precheckedItems.map(item => {
    if (!item || typeof item.kind !== 'string' || !Object.hasOwn(FIELD_ALIASES, item.field)
      || normalizedNumber(item.value) == null || !Number.isSafeInteger(item.scopeIndex) || item.scopeIndex < 0
      || item.currency != null && (typeof item.currency !== 'string' || !/^[A-Z]{3}$/.test(item.currency))
      || item.label != null && (typeof item.label !== 'string' || !item.label.trim() || item.label.length > 160)
      || item.date != null && (typeof item.date !== 'string' || !/^20\d{2}-\d{2}-\d{2}$/.test(item.date)
        || !Number.isFinite(Date.parse(item.date + 'T00:00:00Z')) || new Date(item.date + 'T00:00:00Z').toISOString().slice(0, 10) !== item.date))
      throw new TypeError('Invalid prechecked evidence item');
    return Object.freeze({ kind: item.kind, field: item.field, value: normalizedNumber(item.value), scopeIndex: item.scopeIndex,
      ...(item.currency ? { currency: item.currency } : {}),
      ...(item.label ? { label: item.label.normalize('NFKC').trim() } : {}), ...(item.date ? { date: item.date } : {}) });
  });
  Object.freeze(items);
  scopedArrays.add(items);
  return items;
}
function scopedAmountEvidence(options = {}) {
  return [options.validatedInputs, options.proposalEvidence].flatMap(items => scopedArrays.has(items) ? items : []);
}
function clauseBounds(text, index, end) {
  let start = 0, stop = text.length;
  const separators = /[，。；;！？\n]|(?<!\d),(?!\d)|但是|然而|但|\b(?:but|however)\b/gi;
  for (const match of text.matchAll(separators)) {
    if (match.index + match[0].length <= index) start = match.index + match[0].length;
    else if (match.index >= end) { stop = match.index; break; }
  }
  return { start, end: stop, text: text.slice(start, stop) };
}
const CURRENCIES = 'CNY|USD|EUR|HKD|GBP|JPY|AUD|CAD|CHF|SGD|NZD|人民币|美元|欧元|港元|港币|英镑|日元|¥|￥|\\$';
function scopedTokenCurrency(text, token) {
  const before = text.slice(0, token.index), after = text.slice(token.end);
  const prefix = new RegExp('(' + CURRENCIES + ')\\s*$', 'i').exec(before)?.[1];
  const suffix = new RegExp('^\\s*(' + CURRENCIES + '|元|块)(?![A-Za-z])', 'i').exec(after)?.[1]
    || new RegExp('(' + CURRENCIES + '|元|块)\\s*$', 'i').exec(token.raw)?.[1];
  const normalize = value => /^(?:人民币|元|块|¥|￥)$/i.test(value) ? 'CNY'
    : /^(?:美元|\\$)$/i.test(value) ? 'USD' : /^(?:港元|港币)$/i.test(value) ? 'HKD'
      : value === '欧元' ? 'EUR' : value === '英镑' ? 'GBP' : value === '日元' ? 'JPY' : value.toUpperCase();
  return [...new Set([prefix, suffix].filter(Boolean).map(normalize))];
}
function scopedCurrencyMatches(item, currencies) {
  const expected = item.currency || (item.field === 'entries.amount' ? null : 'CNY');
  return !currencies.length || currencies.every(currency => currency === expected
    // Legacy fund inputs carry no verified currency. Keep existing 元 display,
    // but an explicit foreign denomination never follows from a naked amount.
    || expected == null && currency === 'CNY');
}
function scopedTokenEvidence(text, token, items = []) {
  if (token.value == null || !Number.isInteger(token.index)) return [];
  const clause = clauseBounds(text, token.index, token.end);
  if (ACTUAL_TEXT.test(clause.text)) return [];
  const before = text.slice(clause.start, token.index);
  if (!INPUT_TEXT.test(before)) return [];
  // The qualifier must precede this predicate; a later 'draft' cannot qualify
  // a previous ledger assertion. Only the corresponding field's literal is exempt.
  const after = text.slice(token.end, clause.end);
  if (/^\s*(?:笔|条|张|期|行|组|次|个|%|％)/.test(after) || /(?:笔|条|张|期|行|组|次|个|%|％)\s*$/.test(token.raw)) return [];
  return items.filter(item => {
    const fields = [...before.matchAll(new RegExp(FIELD_ALIASES[item.field].source, 'gi'))];
    const field = fields.at(-1);
    const connector = field && before.slice(field.index + field[0].length);
    return item.value === token.value && field && scopedCurrencyMatches(item, scopedTokenCurrency(text, token))
      && /^[\s:：=为是的金额总计合草稿拟填待核对确认购买价登记录入CNYUSDEURHKDGBPJPYAUDCADCHFSGDNZD人民币美元欧元港币港元英镑日元¥￥$]*$/i.test(connector)
      && (!item.label || clause.text.includes(item.label))
      && (!item.date || !/20\d{2}[-/年]\d{1,2}[-/月]\d{1,2}/.test(clause.text)
        || clause.text.includes(item.date) || clause.text.includes(item.date.replace(/-/g, '/')));
  });
}
function maskScopedPredicates(text, matches = []) {
  const spans = matches.map(({ token, items }) => {
    const clause = clauseBounds(text, token.index, token.end);
    const before = text.slice(clause.start, token.index);
    const fields = items.flatMap(item => [...before.matchAll(new RegExp(FIELD_ALIASES[item.field].source, 'gi'))]);
    const last = fields.sort((a, b) => b.index - a.index)[0];
    const suffix = /^\s*(?:元|块|人民币|CNY|USD|EUR|HKD|GBP|JPY)?/i.exec(text.slice(token.end))[0];
    return { start: clause.start + (last?.index ?? before.length), end: token.end + suffix.length };
  }).sort((a, b) => b.start - a.start);
  let result = text;
  for (const span of spans) result = result.slice(0, span.start) + '待核对值' + result.slice(span.end);
  return result;
}

module.exports = { normalizedNumber, createScopedAmountEvidence, scopedAmountEvidence, scopedTokenEvidence,
  maskScopedPredicates, INPUT_TEXT, ACTUAL_TEXT };
