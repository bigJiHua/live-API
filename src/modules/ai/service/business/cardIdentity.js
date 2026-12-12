// Shared card identity strategy for every AI-facing candidate channel.
//
// 2026-11-22 (owner decision): a card is identified by 银行 / 卡类型 / 尾号 first and
// by the user-defined 别名 only as the last resort. The alias is optional in the
// database and missing on more than half of a real card book (81 valid cards, 48 of
// them without alias), so an alias-first name can never identify a card. The bank and
// the card type are real classification values (bus_category type='bank' for banks,
// card_base.card_type for 借记卡/信用卡), so the candidate rows expose them as
// classified facts.
//
// Every candidate row keeps the database id and the human readable name in separate
// fields; the model speaks names, the server resolves by id.
//
//   ref           card id (server side only, never shown as identity)
//   name          primary display name: 银行·卡类型·尾号
//   bankRef       bus_category id of the bank (type='bank')
//   bankName      bank category name
//   cardType      credit | debit | virtual_cash | virtual_balance | ...
//   cardTypeName  信用卡 / 借记卡 / 现金 ...
//   tail          last digits (1-4 digits only, never a full card number)
//   alias         user alias (optional, last-resort identification)
//   cardOrg       card organization (card_base.card_org, optional narrowing fact)
//
// 2026-12-12 (PLAN_AI_V4_IDENTITY_ACCURACY_20261212): the owner's order stays
// 尾号 > 银行(+卡类型) > 别名, but the earlier waterfall returned as soon as a bank
// was named, so an alias never narrowed inside that bank: on a real book (80 cards,
// 19 bank+type groups with 2-7 cards each) 「工行主刷卡」「浦发Visa」「交行社保卡」 all
// fell through as ambiguous while the bare alias matched. Constraints are now
// intersected: bank → card type → alias → card organization.
const CARD_TYPE_NAMES = Object.freeze({
  credit: '信用卡',
  debit: '借记卡',
  virtual_cash: '现金',
  virtual_balance: '虚拟余额',
  virtual_wechat: '微信',
  virtual_alipay: '支付宝',
});
const TAIL_PATTERN = /^\d{1,4}$/;
// 银行别名口径共享（库里存「中国工商银行」，用户说「工商银行」「工行」都要命中）。
const { bankSurnames, normalizedBankName, statedCardTypes, BANK_ABBREVIATIONS } = require('./candidateSelection');
// 「银行」这个词本身（非「银行卡」）与常见简称都算点名了银行：点名后别名只在该行范围内兜底。
const NAMED_BANK = /银行(?!卡)|工行|农行|建行|中行|交行|招行|浦发|邮储|农信|信用社|农商/;
// 库里存的是带地区的类别全称（「深圳农商银行」「广西农村信用社银行」），口头只说类别简称。
const BANK_TYPE_SPELLINGS = Object.freeze([
  [/邮政储蓄|邮储/, /邮政储蓄|邮储/],
  [/农信社|农信|信用社/, /农村信用社|农信社|信用社/],
  [/农商行|农商银行|农商/, /农商银行|农商行|农商/],
  [/村镇银行|村镇/, /村镇银行/],
]);
// 卡组织：card_base.card_org 存的是银行分类里卡组织那一行的名字，大小写与叫法不统一
// （「Visa」「visa」「大莱」），口头还有英文/全称，统一归一成标准键再比较。
const CARD_ORG_SPELLINGS = Object.freeze([
  ['银联', /银联|union\s?pay/i],
  ['万事达', /万事达|master\s?card|master(?![a-z])/i],
  ['运通', /运通|amex|american\s?express/i],
  ['visa', /visa|维萨/i],
  ['jcb', /jcb/i],
  ['大来', /大[来莱]|diners/i],
  ['discover', /discover|发现卡/i],
]);
const CARD_ORG_KEYS = new Set(CARD_ORG_SPELLINGS.map(([key]) => key));
// 这些「别名」只是卡类型/账户的通称，不能用来在银行范围内挑卡。
const GENERIC_ALIAS = /^(?:卡|银行卡|信用卡|借记卡|储蓄卡|贷记卡|账户|现金|余额|虚拟余额|微信|支付宝)$/;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

// Only a 1-4 digit tail is ever exposed, matching the shared read repositories.
function normalizeTail(value) {
  const tail = text(value);
  return TAIL_PATTERN.test(tail) ? tail : '';
}

function cardTypeName(type) {
  return CARD_TYPE_NAMES[type] || '';
}
function normalizedCardType(value) {
  return Object.hasOwn(CARD_TYPE_NAMES, value) ? value
    : Object.entries(CARD_TYPE_NAMES).find(([, label]) => label === value)?.[0] || value;
}

// Only a real organization is exposed; the app's placeholders ('000') are not facts.
function cardOrgKey(value) {
  const raw = typeof value === 'string' ? value.normalize('NFKC').replace(/\s/g, '').toLowerCase() : '';
  if (!raw || /^(?:0+|-|未知|无|null)$/.test(raw)) return '';
  const known = CARD_ORG_SPELLINGS.find(([, pattern]) => new RegExp(`^(?:${pattern.source})$`).test(raw));
  return known ? known[0] : raw;
}

// Primary display name: bank + card type + tail. The alias never leads; it is only
// used when the card has no bank, no type and no tail at all.
function cardIdentityName({ bankName, cardType, tail, alias } = {}) {
  const parts = [];
  const bank = text(bankName);
  if (bank) parts.push(bank);
  const type = cardTypeName(cardType);
  if (type) parts.push(type);
  const digits = normalizeTail(tail);
  if (digits) parts.push(`尾号${digits}`);
  if (parts.length) return parts.join('·');
  return text(alias) || '未命名账户';
}

// Normalize a database row into the shared candidate row shape. The aliases keep the
// legacy column names working (c.alias / c.card_type / c.last4_no) so both the V4
// capture channel and the V3 list_choices channel can share this one conversion.
function toCardIdentityRow(row = {}) {
  const bankName = text(row.bankName);
  const cardType = normalizedCardType(text(row.cardType) || text(row.card_type) || text(row.type));
  const tail = normalizeTail(row.tail || row.last4_no);
  const alias = text(row.alias);
  // 库里没登记卡组织时该列是应用占位值，按「没有这个事实」处理。
  const cardOrg = cardOrgKey(row.cardOrg ?? row.card_org) ? text(row.cardOrg ?? row.card_org) : '';
  return {
    ref: row.id,
    id: row.id,
    name: row.name || cardIdentityName({ bankName, cardType, tail, alias }),
    bankRef: row.bankRef || row.bank_id || '',
    bankName,
    cardType,
    cardTypeName: cardTypeName(cardType),
    tail,
    alias,
    cardOrg,
    type: cardType,
  };
}

function toCardIdentityRows(rows = []) {
  return (rows || []).map(toCardIdentityRow);
}

// 把一条已有的数据行补上身份字段（name 改为「银行·卡类型·尾号」），
// 其余字段原样保留——只读数据集（卡片清单 / 账户余额）用它与候选通道保持同一口径。
function withCardIdentity(row = {}) {
  const identity = toCardIdentityRow(row);
  return { ...row, name: identity.name, alias: identity.alias, bankRef: identity.bankRef,
    bankName: identity.bankName, cardType: identity.cardType, cardTypeName: identity.cardTypeName,
    cardOrg: identity.cardOrg, tail: identity.tail || row.tail || null };
}

// Every spelling one stored bank may be called by: the stored name, its normalized
// form and every alias that normalizes to the same bank (plus the 中国-stripped form).
function bankSpellings(storedName) {
  const full = normalizedBankName(storedName);
  return [...new Set([...bankSurnames(storedName), ...bankSurnames(full.replace(/^中国(?=.{2,}银行$)/, ''))])].filter(Boolean);
}

// Which banks a spoken text names.
//  ① an explicit 「XX银行」 span wins: every suffix of the run before 银行 (2-6 chars) is
//     compared with the stored names, so 「南粤银行」 finds a stored 「广东南粤银行」;
//     when several banks match, only the longest span counts (「广州南粤银行」 is not
//     stolen by a stored 「广州银行」); banks named by an abbreviation (工行/农行…) stay;
//  ② otherwise the stored name, its aliases (工行/农行…) or its 银行-less short form;
//  ③ a category short form (农商行/农信社/邮储) for region-prefixed stored names.
function namedBanks(bankNames, needle) {
  const banks = new Map();
  for (const name of bankNames || []) {
    const full = normalizedBankName(name);
    if (full && !banks.has(full)) banks.set(full, bankSpellings(name).map(spelling => spelling.toLowerCase()));
  }
  const named = ([full, names]) => names.some(spelling => {
    const short = normalizedBankName(spelling).replace(/银行$/, '');
    return needle.includes(spelling) || short.length >= 2 && short !== '中国' && needle.includes(short);
  }) || BANK_TYPE_SPELLINGS.some(([spoken, stored]) => spoken.test(needle) && stored.test(full));
  const tokens = [];
  for (const run of needle.matchAll(/[\u4e00-\u9fa5]{2,6}(?=银行)/g))
    for (let skip = 0; skip <= run[0].length - 2; skip++) tokens.push(run[0].slice(skip) + '银行');
  const bySpan = [...banks].map(entry => [entry[0], tokens.reduce((longest, token) =>
    entry[1].some(name => name.includes(token)) ? Math.max(longest, token.length) : longest, 0)]);
  if (!bySpan.some(([, length]) => length >= 4)) return new Set([...banks].filter(named).map(([full]) => full));
  const longest = Math.max(...bySpan.map(([, length]) => length));
  // A span names a bank; the loose short form of an unrelated bank must not add to it.
  return new Set([...banks].filter((entry, index) => bySpan[index][1] === longest
    || bySpan[index][1] === 0 && entry[1].some(spelling => BANK_ABBREVIATIONS.has(spelling) && needle.includes(spelling)))
    .map(([full]) => full));
}

// 卡组织口头说法 → 标准键；用户自己建的卡组织名字（不在标准表里）原样说出才算。
function statedCardOrgs(needle, rows = []) {
  const keys = new Set(CARD_ORG_SPELLINGS.filter(([, pattern]) => pattern.test(needle)).map(([key]) => key));
  for (const row of rows) {
    const key = cardOrgKey(row?.cardOrg ?? row?.card_org);
    if (key && !CARD_ORG_KEYS.has(key) && key.length >= 2 && needle.includes(key)) keys.add(key);
  }
  return [...keys];
}

// Match a spoken account hint against candidate rows.
// Priority: 尾号 (exact) > 银行 → 卡类型 → 别名 (last resort) → 卡组织, intersected.
// A bank hint alone is ambiguous when the bank owns several cards, so it only wins
// when exactly one candidate survives every stated constraint.
function cardIdentitySelection(hint, rows = []) {
  const needle = text(hint).toLowerCase();
  if (!needle) return { kind: null, cards: [] };
  const candidates = (rows || []).filter((row, index, list) => !row?.id || list.findIndex(other => other?.id === row.id) === index);
  const banks = namedBanks(candidates.map(row => row?.bankName), needle);
  // A named bank with no matching owner row must not fall through to another
  // bank's identical tail. Generic “银行卡” is not a named-bank constraint.
  const byBank = candidates.filter(row => banks.has(normalizedBankName(row?.bankName)));
  const namedBank = byBank.length > 0 || NAMED_BANK.test(needle);
  const bankTypes = statedCardTypes(needle).filter(type => ['credit', 'debit'].includes(type));
  const orgs = statedCardOrgs(needle, candidates);
  const aliasOf = row => text(row?.alias).toLowerCase();
  // 在已点名的银行范围内，别名自带的银行前缀可以省掉再说：别名「浦发南航联名卡」，
  // 说「浦发 南航联名卡」「浦发银行信用卡 南航联名卡」都算。
  const aliasVariants = row => {
    const alias = text(row?.alias);
    const shorts = bankSpellings(row?.bankName).flatMap(spelling => [spelling, normalizedBankName(spelling).replace(/银行$/, '')])
      .filter(spelling => spelling.length >= 2 && spelling !== '中国' && !spelling.endsWith('银行'))
      .map(spelling => spelling.toLowerCase());
    return [alias.toLowerCase(), ...shorts.filter(short => alias.toLowerCase().startsWith(short) && alias.length - short.length >= 2)
      .map(short => alias.slice(short.length).toLowerCase())];
  };
  // An alias that only repeats the card's own bank name carries nothing extra.
  const narrowsByAlias = row => {
    const alias = aliasOf(row);
    if (!alias || GENERIC_ALIAS.test(text(row?.alias))) return false;
    if (normalizedBankName(row?.bankName).includes(alias) || alias.length >= 2 && bankSpellings(row?.bankName).includes(text(row?.alias))) return false;
    return aliasVariants(row).some(variant => needle.includes(variant));
  };
  // 银行 → 卡类型 → 别名（最后兜底）→ 卡组织。别名优先于卡组织：card_org 没填时应用会给
  // 默认值「银联」，不一定是如实登记的事实，而别名是用户亲手起的名字。
  // 卡组织只在范围内每张卡都登记了卡组织时才用来收窄：数据不全时收窄会把没登记的卡误排除。
  const narrow = cards => {
    const typed = cards.filter(row => (!namedBank || byBank.includes(row))
      && (!bankTypes.length || bankTypes.includes(normalizedCardType(row.cardType || row.card_type || row.type))));
    const byAlias = typed.filter(narrowsByAlias);
    if (byAlias.length) return byAlias;
    return orgs.length && typed.length && typed.every(row => cardOrgKey(row.cardOrg ?? row.card_org))
      ? typed.filter(row => orgs.includes(cardOrgKey(row.cardOrg ?? row.card_org))) : typed;
  };
  // Dates and transaction amounts are not account tails. An explicit tail
  // retains priority even when its value happens to equal an amount.
  const explicitTails = [...needle.matchAll(/(?:尾号|末四位|后四位|卡号)\s*[:：]?\s*(\d{1,4})(?!\d)|(?<!\d)(\d{1,4})\s*的?\s*(?:尾号|末四位|后四位|卡号)/g)]
    .map(match => match[1] || match[2]);
  const withoutAmounts = needle.replace(/20\d{2}(?:[-/.年]\d{1,2}(?:[-/.月]\d{1,2}日?)?|年)/g, ' ')
    .replace(/(?:金额\s*[:：]?\s*)?\d+(?:\.\d+)?\s*(?:元|块|人民币|美元|港币|cny|rmb|hkd|usd)/gi, ' ');
  const tokens = [...new Set(explicitTails.length ? explicitTails : withoutAmounts.match(/(?<!\d)\d{3,4}(?!\d)/g) || [])];
  if (tokens.length) {
    if (tokens.length > 1) return { kind: 'tail', ambiguous: true, cards: [] };
    const tailOf = row => normalizeTail(row.tail || row.last4_no);
    const exact = candidates.filter(row => tailOf(row) === tokens[0]);
    // 说了尾号但少说了前导零（「尾号15」指 0015）：后缀对得上才算；唯一性由调用方在收窄后判定。
    const byTail = exact.length || tokens[0].length < 2 ? exact : candidates.filter(row => tailOf(row).endsWith(tokens[0]));
    return { kind: 'tail', cards: narrow(byTail) };
  }
  if (/尾号|末四位|后四位|卡号/.test(needle)) return { kind: 'tail', cards: [] };
  if (namedBank) return { kind: 'bank', cards: narrow(byBank) };
  const byAlias = narrow(candidates.filter(row => aliasOf(row) && needle.includes(aliasOf(row))));
  return { kind: byAlias.length ? 'alias' : null, cards: byAlias };
}

function matchByIdentity(hint, rows = []) {
  const { cards } = cardIdentitySelection(hint, rows);
  return cards.length === 1 ? cards[0] : null;
}

// 分类线索里去掉银行名：账户说法混进分类线索时，「交通银行手续费」不该因为含「交通」被归到交通。
// 只去掉「XX银行」全称与不带「银行」的简称（工行/农行…）；「现金」「余额」「银联」这类本身也是
// 分类词的名字不做处理，去掉「交通」这种短名也会误伤真正的「交通」分类。
function withoutBankNames(value, banks = []) {
  let result = text(value).toLowerCase();
  for (const bank of banks || []) {
    if (typeof bank !== 'string') continue;
    for (const spelling of bankSpellings(bank)) {
      // 只去「XX银行」全称（至少带一个字）与不带「银行」的简称：库里有银行分类恰好叫「银行」时，
      // 不能把文本里所有「银行」二字都删掉。
      if ((/银行$/.test(spelling) && spelling.length > 2) || BANK_ABBREVIATIONS.has(spelling))
        result = result.split(spelling.toLowerCase()).join(' ');
    }
  }
  return result;
}

module.exports = {
  CARD_TYPE_NAMES,
  cardTypeName,
  normalizeTail,
  cardIdentityName,
  toCardIdentityRow,
  toCardIdentityRows,
  withCardIdentity,
  cardIdentitySelection,
  matchByIdentity,
  withoutBankNames,
};
