// V4 确定性提取层（2026-11-25）：金额 / 日期 / 分类的服务器权威判定。
//
// 原则（负责人要求：必须准确，但不能太严格控制 AI）：
//   · 原话有明确线索（数字/中文数字/日期词/分类名）→ 服务器 100% 按原话填；
//   · 原话没有线索、或存在多义（「4 号」「周五」跨周、同名分类）→ 留空让卡片问，不猜；
//   · 模型仍然负责「听懂」，服务器只纠正/补全可被原话验证的字段，不封杀模型输出。
//
// 本文件不依赖 v4/split.js，避免循环依赖；split.js 反向复用这里的金额提取。
const { todayShanghai } = require('../service/business/validation');

const DAY_MS = 86400000;
const CN_DIGITS = Object.freeze({ 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 });
const CN_UNITS = Object.freeze({ 十: 10, 百: 100, 千: 1000, 万: 10000 });
const CN_NUM = '[零〇一二两三四五六七八九十百千万]+';
// 中文量级倍率（2026-11-25 第三轮审计 P0）：「2万」=20000。
const MAGNITUDE = Object.freeze({ 亿: 100000000, 万: 10000, 千: 1000 });
const CN_DIGIT = '[零〇一二两三四五六七八九]';
// 角/分位数字：中文单字或 1-2 位阿拉伯数字（「五角」「5角」「05分」）。
const UNIT_NUM = `(?:${CN_DIGIT}|\\d{1,2})`;
// 金额语境：中文数字省略单位时，只有落在这些动词附近才当金额（避免「三十八个鸡蛋」「千万别」）。
const MONEY_CONTEXT = /花了|花费|花掉|付了|支付|付款|买|购|消费|充值|缴|交|收到|收了|赚了|进账|到账|返现|报销|领到|工资|一共|总共|记账|记一笔|记一下|记录|登记|录入/;
const NON_TRANSACTION_WORDS = /余额|额度|总额|上限|预算|剩余|还剩|总共有/;
// 非金额量词/时间单位：数字后面跟这些词时不是金额。
const NON_MONEY_SUFFIX = /^[\s]*(?:%|折|倍|岁|个|只|斤|件|张|杯|份|人|次|天|年|月|日|号|点|分|秒|笔|单|套|盒|包|瓶|箱|台|部|辆|间|晚|楼|层)/;
// 金额前的否定/折扣/门槛语境：这些数字不是本笔实付。
const NON_AMOUNT_BEFORE = /(?:不是|不要|不用|别|非|除了|不含|不包括|不买|不花|不付|不记|原价|优惠|满减|折扣|立减|节省|便宜|省了|满|减|送|赠)(?:了|掉|去)?\s*$/;
// 汇总必须有明确话术和位置。"买衣服一共50"是这笔实付；"买菜20，打车30，合计50"才是汇总。
const SUMMARY_PREFIX = /^(?:(?:以上|这些|这几笔|这[两三四五]笔|[两三四五]笔|全部|所有)(?:收支|支出|收入|消费)?\s*)?(?:合计|总计|累计|总共|一共|共|加起来|总额|总价)(?:金额)?(?:是|为|有|了|花了|花费|支出|收入|消费)?\s*[:：]?\s*$/;
const GROUP_COMMA = '\uE000';

// 千分位逗号是数字内部字符，不是切笔分隔符。用等长标记保护，保留原话小句/日期的定位。
function protectGroupedCommas(value) {
  return String(value || '').replace(/(?<![\d.,，])\d{1,3}(?:[,，]\d{3})+(?:\.\d{1,2})?(?![\d.]|[,，]\d)/g,
    match => match.replace(/[,，]/g, GROUP_COMMA));
}
const restoreGroupedCommas = value => String(value || '').replaceAll(GROUP_COMMA, ',');

function text(value) {
  return typeof value === 'string' ? value.normalize('NFKC') : '';
}

function cnToNumber(token) {
  const source = text(token);
  if (!source) return null;
  let total = 0, section = 0, number = 0, lastUnit = 0, sawDigit = false;
  for (const char of source) {
    if (Object.hasOwn(CN_DIGITS, char)) { number = CN_DIGITS[char]; sawDigit = true; continue; }
    const unit = CN_UNITS[char];
    if (!unit) return null;
    sawDigit = true;
    // 2026-11-25 第三轮审计 P0：孤立量级字不是数字序列（「千」→ 1000 曾把「花了3千」变成 31000）。
    // 中文省略前导 1 只对「十」成立（十元=10）；「百/千/万」没有前导数字即非法。
    if (number === 0 && unit !== 10) return null;
    if (unit === 10000) {
      section = (section + number) * 10000;
      total += section;
      section = 0;
    } else {
      section += (number || 1) * unit;
    }
    number = 0;
    lastUnit = unit;
  }
  if (!sawDigit) return null;
  if (number && lastUnit >= 100) {
    // 「一百二」=120、「三千五」=3500、「一万二」=12000；「一百零五」=105。
    section += source.includes('零') || source.includes('〇') ? number : number * (lastUnit / 10);
  } else {
    section += number;
  }
  return total + section;
}

function formatAmount(value) {
  const number = Math.round(Number(value) * 100) / 100;
  return Number.isFinite(number) && number > 0 ? String(number) : null;
}

// 中文小数（三十八点五）只有落在金额语境、且后面不是「分/半/钟/时/秒」时才按小数处理；
// 否则是时间（三点八分），下面会被掩码掉，不能留一个孤零零的数字当金额。
function normalizeChineseDecimals(value) {
  return String(value || '').split(/([；;，,。\n\r]+)/).map(part => {
    if (!MONEY_CONTEXT.test(part)) return part;
    return part.replace(new RegExp(`(${CN_NUM})点(${CN_DIGIT})(?!\\s*(?:分|半|钟|时|秒))`, 'g'),
      (matched, whole, decimal) => {
        const integer = cnToNumber(whole), fraction = cnToNumber(decimal);
        return integer == null || fraction == null ? matched : `${integer}.${fraction}`;
      });
  }).join('');
}

// 非金额数字掩码（保持长度不变，索引仍可对回原文）：ISO/月日日期、时间、卡号/账号、中文日期/星期。
function maskNonAmountDigits(value) {
  return String(value || '')
    .replace(/(?:买|购)\s*\d+\s*[送赠]\s*\d+/g, match => ' '.repeat(match.length))
    .replace(/(?:买|购)\s*[零〇一二两三四五六七八九十百千万]+\s*[送赠]\s*[零〇一二两三四五六七八九十百千万]+/g, match => ' '.repeat(match.length))
    .replace(/\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/g, match => ' '.repeat(match.length))
    .replace(/\d{1,2}[-/]\d{1,2}(?![-/\d])/g, match => ' '.repeat(match.length))
    .replace(/\d{1,2}:\d{2}(?::\d{2})?/g, match => ' '.repeat(match.length))
    .replace(/\d{1,2}[点时]\d{1,2}(?:分)?/g, match => ' '.repeat(match.length))
    .replace(/(?:\d{4}[\s-]){3}\d{4}/g, match => ' '.repeat(match.length))
    .replace(/\d{12,}/g, match => ' '.repeat(match.length))
    .replace(new RegExp(`${CN_NUM}\\s*月\\s*${CN_NUM}\\s*[日号]`, 'g'), match => ' '.repeat(match.length))
    .replace(new RegExp(`${CN_NUM}\\s*[日号]`, 'g'), match => ' '.repeat(match.length))
    .replace(new RegExp(`${CN_NUM}\\s*[点时]\\s*(?:${CN_NUM})?`, 'g'), match => ' '.repeat(match.length))
    .replace(/(?:星期|周|礼拜)[一二三四五六日天]/g, match => ' '.repeat(match.length));
}

// 把中文金额（三十八块 / 三块八 / 八毛五）与「3块8」统一成阿拉伯数字，再交给通用金额正则。
// 数字片段：纯阿拉伯取 Number，其余按中文数字解析。
function numericAmount(token) {
  if (token == null) return null;
  const raw = String(token);
  return /^[\d.]+$/.test(raw) ? Number(raw) : cnToNumber(raw);
}

function normalizeMoneyDigits(value) {
  const source = String(value || '');
  let normalized = source
    // 「三块八十五」=3.85（两位按分）；先于单位数正则处理，避免把「十五」留成第二笔。
    .replace(new RegExp(`(${CN_NUM})\\s*(?:元|块)\\s*(${CN_DIGIT})十(${CN_DIGIT})?\\s*分?`, 'g'),
      (matched, whole, jiao, fen) => {
        const integer = cnToNumber(whole);
        const amount = integer == null ? null : integer + ((cnToNumber(jiao) || 0) * 10 + (cnToNumber(fen) || 0)) / 100;
        return formatAmount(amount) || matched;
      })
    // 元/块 后接角分：中文与阿拉伯任意混用（「三元5角」「3元五角八分」「3块85」「三元半」）。
    // 统一一条规则，避免「中文整数 + 阿拉伯角」被拆成 3 和 5 两笔（曾解析成 35）。
    .replace(new RegExp(`(${CN_NUM}|\\d+(?:\\.\\d{1,2})?)\\s*(?:元|块)\\s*(?:(${UNIT_NUM})\\s*(?:毛|角)?\\s*(${UNIT_NUM})?\\s*分?|半)`, 'g'),
      (matched, integerText, first, second) => {
        const integer = numericAmount(integerText);
        if (integer == null) return matched;
        if (/半/.test(matched)) return formatAmount(integer + 0.5) || matched;
        const jiao = numericAmount(first);
        if (jiao == null) return matched;
        const fen = second == null ? 0 : (numericAmount(second) || 0);
        // 「3元8」=3.8（一位按角）；「3元85」「3元15分」「3元八分」=3.85/3.15/3.08（按分）。
        const byFen = !/毛|角/.test(matched) && second == null && (String(first).length === 2 || /分/.test(matched));
        return formatAmount(integer + (byFen ? jiao / 100 : jiao / 10) + fen / 100) || matched;
      })
    .replace(new RegExp(`(${CN_NUM})\\s*(?:元|块|人民币)`, 'g'), (matched, whole) => formatAmount(cnToNumber(whole)) || matched)
    .replace(new RegExp(`(${CN_DIGIT})\\s*(?:毛|角)\\s*(${CN_DIGIT})?\\s*分?`, 'g'),
      (matched, jiao, fen) => formatAmount((cnToNumber(jiao) || 0) / 10 + (cnToNumber(fen) || 0) / 100) || matched);
  // 省略单位的中文金额：只在有金额动词的小句里、且位于小句末尾时认（「花了三十八」）。
  // 2026-11-25 第三轮审计 P0：**纯量级字不是金额**——「花了3千」里的「千」会被当独立数字
  // （cnToNumber('千') 曾返回 1000），拼成「31000」。只有含数字的词组（「三千」「两万」）才算。
  return normalized.split(/([；;，,。\n\r]+)/).map(part => {
    if (!MONEY_CONTEXT.test(part)) return part;
    return part.replace(new RegExp(`(${CN_NUM})\\s*$`), (matched, whole) => {
      if (!/[零〇一二两三四五六七八九]/.test(whole)) return matched;
      return formatAmount(cnToNumber(whole)) || matched;
    });
  }).join('');
}

// 金额所在原始小句（按字符索引定位，避免同额/子串命中错小句）。
// 关键：索引来自掩码/数字归一化后的文本，但返回**原话**小句——日期/分类词不能被掩码吃掉，
// 否则「11月22号买菜38，11月23号打车20」这类多日期原话会拿不到各自日期。
function clauseAt(value, index) {
  const source = protectGroupedCommas(value);
  let start = 0;
  const delimiter = /[；;，,。\n\r]+/g;
  let match;
  while ((match = delimiter.exec(source))) {
    const end = match.index;
    if (index >= start && index < end) return restoreGroupedCommas(source.slice(start, end)).trim();
    start = end + match[0].length;
  }
  return restoreGroupedCommas(source.slice(start)).trim();
}

function clauseIndexAt(value, index) {
  const source = String(value || '');
  let start = 0, count = 0;
  const delimiter = /[；;，,。\n\r]+/g;
  let match;
  while ((match = delimiter.exec(source))) {
    const end = match.index;
    if (index >= start && index < end) return count;
    start = end + match[0].length;
    count++;
  }
  return count;
}

function splitClauses(value) {
  return protectGroupedCommas(value).split(/[；;，,。\n\r]+/).map(part => restoreGroupedCommas(part).trim());
}

function analyzeTransactionAmounts(message, options = {}) {
  const notes = [];
  const source = String(message || '');
  const noteMarker = '\uE001';
  const original = options.captureRemarks && !source.includes(noteMarker)
    ? source.replace(/(?<=[，,])\s*备注\s*[:：]?\s*(?:「([^」\r\n]*)」|“([^”\r\n]*)”)(?=\s*(?:[，,；;。\r\n]|$))/g,
      (_match, cornerNote, curlyNote) => {
        notes.push((cornerNote ?? curlyNote).trim());
        return noteMarker;
      }) : source;
  const protectedText = protectGroupedCommas(original.normalize('NFKC'));
  const normalized = normalizeMoneyDigits(maskNonAmountDigits(normalizeChineseDecimals(protectedText)));
  const originalClauses = splitClauses(original);
  const clauseStarts = [0];
  for (const delimiter of normalized.matchAll(/[；;，,。\n\r]+/g)) clauseStarts.push(delimiter.index + delimiter[0].length);
  const tails = new Set((options.tails || []).map(tail => String(tail || '')).filter(Boolean));
  const found = [];
  // 2026-11-25 第三轮审计 P0：阿拉伯数字后的中文量级（「2万」「1.5万」「2万元」「2万块」「3千」）。
  // 原正则的单位组只有「元/块/人民币/CNY/RMB」，「2万」只取到 2（少 10000 倍），
  // 而「花了3千」的「千」又被当独立数字 → 31000。
  for (const match of normalized.matchAll(/(\d+(?:\uE000\d{3})*(?:\.\d{1,2})?)\s*(亿|万|千)?\s*(元|块|人民币|CNY|RMB)?/g)) {
    const base = Number(match[1].replaceAll(GROUP_COMMA, ''));
    const magnitude = match[2] ? MAGNITUDE[match[2]] : 1;
    const amount = formatAmount(base * magnitude);
    if (!amount) continue;
    const start = match.index ?? 0;
    const after = normalized.slice(start + match[0].length, start + match[0].length + 12);
    const before = normalized.slice(Math.max(0, start - 10), start);
    // 量词排除只在**没有货币单位字**时生效：「2万元」是金额，「2万个苹果」不是。
    if (NON_MONEY_SUFFIX.test(after) && !match[3]) continue;      // 38个 / 5% / 2026年 / 3点 / 2万个
    if (NON_AMOUNT_BEFORE.test(before)) continue;                  // 不是38 / 原价100 / 优惠20 / 满减20
    // 尾号按原话位置认，不按数值相等认。"花了6036元"不能因本人有尾号6036的卡而消失。
    const accountBefore = normalized.slice(Math.max(0, start - 16), start);
    if (!match[2] && !match[3] && (/(?:尾号|卡号|末四位|后四位|信用卡|贷记卡|借记卡|储蓄卡|银行卡)(?:是|为|的|[:：])?\s*$/.test(accountBefore)
      || tails.has(amount) && /用(?:的|了)?\s*$/.test(accountBefore) && /^(?:付|支付|付款|刷|扣|的(?:卡|账户))/.test(after))) continue;
    const clauseIndex = clauseIndexAt(normalized, start);
    const clause = originalClauses[clauseIndex] || '';
    if (NON_TRANSACTION_WORDS.test(clause) && !MONEY_CONTEXT.test(clause)) continue;
    const prefix = normalized.slice(0, start).split(/[；;，,。\n\r]+/).at(-1);
    const previous = found.at(-1);
    // 分段终点落在金额（含量级/单位）末尾：不带后面被正则吃掉的空白。
    const end = start + match[0].trimEnd().length;
    const summaryPrefix = previous?.clauseIndex === clauseIndex ? normalized.slice(previous.end, start) : prefix;
    found.push({ amount, index: start, clause, clauseIndex, end,
      segmentStart: previous?.clauseIndex === clauseIndex ? previous.end : clauseStarts[clauseIndex] ?? 0,
      summary: SUMMARY_PREFIX.test(prefix) || SUMMARY_PREFIX.test(summaryPrefix) });
  }
  // 只有明确的汇总才不是交易。没有明细的"一共花了50"仍是一笔，重复同额明细也完整保留。
  const detail = found.filter(candidate => !candidate.summary);
  const transactions = detail.length ? detail : found;
  // 每笔的分类线索只看「自己那一段」。小句按标点切，用户不打标点时（「买菜花了3.8 吃午饭花了6块」）
  // 整句是一个小句：若仍按小句取线索，第一笔的「买菜」会贴给后面的每一笔（2026-12-12 实机：
  // 午饭、豆浆两笔都被预填成买菜并确认入账）。同一小句里有多笔时，一段 = 上一笔金额之后到本笔金额为止；
  // 小句里只有这一笔时整句都算（「花了38买了个小鸡」这种名词在金额后面的说法）。
  const perClause = new Map();
  for (const entry of transactions) perClause.set(entry.clauseIndex, (perClause.get(entry.clauseIndex) || 0) + 1);
  const scoped = transactions.map(entry => ({ ...entry, segment: perClause.get(entry.clauseIndex) === 1 ? entry.clause
    : normalized.slice(entry.segmentStart, entry.end) }));
  const remarksByClause = new Map();
  let noteIndex = 0;
  for (const [clauseIndex, clause] of originalClauses.entries()) {
    if (clause !== noteMarker || noteIndex >= notes.length) continue;
    const remark = notes[noteIndex++];
    const previousClause = clauseIndex - 1;
    if (remark.length <= 255 && originalClauses[clauseIndex + 1] !== noteMarker &&
        found.filter(candidate => candidate.clauseIndex === previousClause).length === 1) {
      remarksByClause.set(previousClause, remark);
    }
  }
  const sum = transactions.reduce((total, candidate) => total + Math.round(Number(candidate.amount) * 100), 0);
  const summaryConflicts = detail.length ? found.filter(candidate => candidate.summary
    && Math.round(Number(candidate.amount) * 100) !== sum).map(candidate => ({ statedAmount: candidate.amount,
      calculatedAmount: String(sum / 100) })) : [];
  return { amounts: scoped.map(({ amount, index, clause, segment }) => ({ amount, index, clause, segment })), summaryConflicts,
    ...(options.captureRemarks ? { remarks: transactions.map(({ clauseIndex }) => remarksByClause.get(clauseIndex) || '') } : {}),
    // "1,20"既可能是分组写错，也可能是两笔，不能强制按1元+20元接管。
    ambiguousNumericGrouping: [...normalized.matchAll(/\d[,，](\d+(?:\.\d{1,2})?)/g)]
      .some(match => !NON_MONEY_SUFFIX.test(normalized.slice(match.index + match[0].length))) };
}

function extractTransactionAmounts(message, options = {}) {
  const analysis = analyzeTransactionAmounts(message, options);
  return analysis.ambiguousNumericGrouping ? [] : analysis.amounts;
}

// ---------- 日期 ----------

function utcDate(value) { return new Date(`${value}T00:00:00Z`); }
function dateString(date) { return date.toISOString().slice(0, 10); }
function addDays(date, days) { return new Date(date.getTime() + days * DAY_MS); }
function validDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? dateString(date) : null;
}
function monthDay(year, month, day, today) {
  const value = validDate(year, month, day);
  return value && value <= today ? value : null;
}
function weekdayIndex(char) {
  return ({ 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 })[char] || null;
}

// 原话里是否出现了「日期表达」（哪怕它被判定为未来/歧义）。用于阻止：
// 「昨天买菜38，明天打车20」把昨天的 sharedDate 错误补到「明天」那一笔上。
const DATE_EXPRESSION = /今天|今日|昨天|昨日|前天|大前天|明天|明日|后天|大后天|刚才|刚刚|\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/]\d{1,2}(?![-/\d])|\d{4}年|\d{1,2}天前|\d{1,2}[日号]|\d{1,2}月|星期|礼拜|周[一二三四五六日天]|上周|本周|这周|下周|上个月|这个?月|本月|今年|明年|去年|前年|周末|月底|月初|年末/;
const NON_DATE_BEFORE = /(?:不是|不要|不用|别|非|除了|不含|不包括)\s*$/;
function hasDateExpression(value) {
  return DATE_EXPRESSION.test(String(value || ''));
}

// 只认原话明确写出的日期；未来日期（普通记账不支持）与歧义（只写「4号」）一律返回 null。
function extractDates(message, options = {}) {
  const input = String(message || '');
  const text = options.wholeText ? input.trim().replace(/[。.!！]+$/, '').trimEnd() : input;
  const today = options.today || todayShanghai();
  const todayDate = utcDate(today);
  const [todayYear, todayMonth] = today.split('-').map(Number);
  const found = [];
  const push = (date, match) => {
    const index = match.index ?? 0;
    if (options.wholeText && (index !== 0 || match[0].length !== text.length)) return;
    // 否定语境：「不是昨天，是前天」只认前天。
    if (NON_DATE_BEFORE.test(text.slice(Math.max(0, index - 6), index))) return;
    if (!date) return;
    const clause = clauseAt(text, index);
    if (!found.some(item => item.index === index)) found.push({ date, index, clause });
  };
  for (const match of text.matchAll(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/g)) {
    push(monthDay(Number(match[1]), Number(match[2]), Number(match[3]), today), match);
  }
  // 「2026年11月22号」必须用原话里的年份，不能被下面的「11月22」按今年覆盖。
  for (const match of text.matchAll(/(\d{4})年(\d{1,2})月(\d{1,2})[日号]?/g)) {
    push(monthDay(Number(match[1]), Number(match[2]), Number(match[3]), today), match);
  }
  for (const match of text.matchAll(/(?<!\d)(?<!\d{4}年)(今年|去年|前年)?\s*(\d{1,2})月(\d{1,2})[日号]?/g)) {
    const year = match[1] === '去年' ? todayYear - 1 : match[1] === '前年' ? todayYear - 2 : todayYear;
    push(monthDay(year, Number(match[2]), Number(match[3]), today), match);
  }
  for (const match of text.matchAll(/(这个?月|本月|上个月|上月)\s*(\d{1,2})[日号]/g)) {
    const previous = match[1] === '上个月' || match[1] === '上月';
    const month = previous ? (todayMonth === 1 ? 12 : todayMonth - 1) : todayMonth;
    const year = previous && todayMonth === 1 ? todayYear - 1 : todayYear;
    push(monthDay(year, month, Number(match[2]), today), match);
  }
  for (const match of text.matchAll(/今天|今日|刚才|刚刚/g)) push(today, match);
  for (const match of text.matchAll(/昨天|昨日|前天|大前天/g)) {
    const offset = match[0] === '昨天' || match[0] === '昨日' ? 1 : match[0] === '前天' ? 2 : 3;
    push(dateString(addDays(todayDate, -offset)), match);
  }
  for (const match of text.matchAll(/(\d{1,2})天前/g)) {
    const days = Number(match[1]);
    if (days > 0) push(dateString(addDays(todayDate, -days)), match);
  }
  // 本周一 = 当前周的周一；只接受不晚于今天的日期（未来日期交给卡片）。
  const mondayOffset = (todayDate.getUTCDay() + 6) % 7;
  const thisMonday = addDays(todayDate, -mondayOffset);
  const resolveWeekday = (prefix, char) => {
    const index = weekdayIndex(char);
    if (!index || prefix === '下') return null;
    const offset = prefix === '上' ? -1 : prefix === '上上' ? -2 : 0;
    let date = addDays(thisMonday, offset * 7 + index - 1);
    // 光说「周五」：取最近一个已经过去的周五，不指未来。
    if (!prefix && dateString(date) > today) date = addDays(date, -7);
    return dateValue(date, today);
  };
  for (const match of text.matchAll(/(?<!每)(上上|上|本|这|下)?个?周([一二三四五六日天])/g)) {
    push(resolveWeekday(match[1], match[2]), match);
  }
  for (const match of text.matchAll(/(?<!每)(上上|上|本|这|下)?个?(?:星期|礼拜)([一二三四五六日天])/g)) {
    push(resolveWeekday(match[1], match[2]), match);
  }
  // 只有「N号/日」没有月份：可能是本月也可能是上月 → 不猜，交给卡片问。
  return found.sort((left, right) => left.index - right.index);
}

function dateValue(date, today) {
  const value = dateString(date);
  return value <= today ? value : null;
}

function uniqueDate(dates) {
  const values = [...new Set((dates || []).map(item => item.date).filter(Boolean))];
  return values.length === 1 ? values[0] : null;
}

function extractTransactionDate(value, options = {}) {
  return uniqueDate(extractDates(value, options));
}

function extractSharedDate(message, options = {}) {
  return uniqueDate(extractDates(message, options));
}

// ---------- 分类 ----------

function normalized(value) { return text(value).trim().toLowerCase(); }

function negatedAt(value, index) {
  return /(?:不是|不要|不用|别|非|除了|不含|不包括|不选)\s*$/.test(value.slice(Math.max(0, index - 6), index));
}

// 备注里的关键词：用户习惯写成「早中晚餐」「房租/房贷/物业」，按分隔符拆开逐个比。
// 整串比时「交房租」对不上「房租/房贷/物业」，原话里明明有线索却匹配不到。
function remarkKeywords(remark) {
  return remark.split(/[/、,，;；|｜\s]+/).filter(keyword => keyword.length >= 2);
}

// 泛称落在多个分类名里（hint「收入」同时是「其他收入」「立减金收入」的一部分）：不按名字
// 长短乱选，只认「其他X」这类兜底桶；没有兜底桶就留给用户选。
function genericBucket(name, needle) {
  return /^(?:其他|其它|类|支出|收入|费|用|款|项|杂)*$/.test(name.replace(needle, ''));
}

function categoryScore(category, value, hint) {
  const needle = normalized(value);
  if (!needle) return 0;
  const name = normalized(category?.name);
  if (name && needle === name) return 100;
  if (name.length >= 2 && needle.length >= 2) {
    // 名称完整出现在原话里，比「原话只是名称的一部分」更可信；长名称在同分时优先。
    if (needle.includes(name)) {
      return negatedAt(needle, needle.indexOf(name)) ? 0 : (hint ? 80 : 60) + Math.min(name.length, 6);
    }
    if (name.includes(needle)) return hint ? 70 : 50;
  }
  let best = 0;
  for (const keyword of remarkKeywords(normalized(category?.remark))) {
    if (needle.includes(keyword)) {
      if (!negatedAt(needle, needle.indexOf(keyword))) best = Math.max(best, (hint ? 50 : 30) + Math.min(keyword.length, 4));
    } else if (keyword.includes(needle)) best = Math.max(best, (hint ? 40 : 20) + Math.min(keyword.length, 4));
  }
  return best;
}

// 口头说法 → 同名分类。分类名与备注关键词都对不上时的最后一层兜底（模型没给 hint、给了表外
// 说法，或模型输出不可解析时仍能归对类）。只对分类名与这里的标准名完全一致的分类生效，
// 一段话里命中多个分类就不填；关键词全部 ≥2 字，避免单字误伤。
const CATEGORY_SYNONYMS = Object.freeze(Object.fromEntries(Object.entries({
  餐饮: '早饭 早餐 午饭 午餐 晚饭 晚餐 吃饭 外卖 夜宵 宵夜 早点 喝茶 早茶 下午茶 奶茶 咖啡 豆浆 火锅 烧烤 小吃 聚餐 饭钱 伙食 食堂 餐费',
  交通: '打车 出租车 滴滴 地铁 公交 高铁 火车票 机票 加油 油费 停车 过路费 高速费 网约车 车费 动车 洗车',
  购物: '淘宝 京东 拼多多 网购 衣服 鞋子 日用品 化妆品 家具 电器',
  通讯: '话费 手机费 流量 宽带 网费',
  水电煤: '水费 电费 燃气 煤气 水电费 水电',
  住房: '房租 房贷 租金 物业费 物业',
  医疗: '药店 买药 药费 看病 挂号 医院 体检 诊所 牙医',
  教育: '学费 培训 书本 教材 课程 报名费 网课 书店 买书',
  娱乐: '电影 游戏 旅游 门票 景点 游乐园 演唱会 密室',
  买菜: '菜市场 蔬菜 生鲜 买个菜',
  快递: '运费 邮费 邮寄 寄件',
  工资: '薪资 薪水 月薪 发工资',
  奖金: '年终奖 全勤奖 绩效奖',
  投资收益: '理财 基金 股票 分红 收益',
  兼职: '外快 副业',
  宠物: '猫粮 狗粮 宠物',
  保险: '保费 保险',
}).map(([name, words]) => [name, Object.freeze(words.split(' '))])));

function bySynonym(rows, value) {
  const needle = normalized(value);
  if (!needle) return null;
  const hits = rows.filter(row => (CATEGORY_SYNONYMS[normalized(row?.name)] || []).some(keyword => needle.includes(keyword)));
  return hits.length === 1 ? hits[0] : null;
}

// 分类匹配：模型 hint 优先；hint 不唯一时再看本笔那一段原话；最后按口头说法兜底。
// 只有唯一最高分才填，否则留空让用户选。
function matchUniqueCategory({ hint, text: sourceText, categories, directionType } = {}) {
  const rows = (categories || []).filter(row => !directionType || !row.type || row.type === directionType);
  const uniqueTop = (scores, value) => {
    const max = Math.max(0, ...scores.map(item => item.score));
    if (!max) return null;
    const winners = scores.filter(item => item.score === max);
    if (winners.length === 1) return winners[0].row;
    const buckets = winners.filter(item => { const name = normalized(item.row?.name); return name.includes(value) && genericBucket(name, value); });
    return buckets.length === 1 ? buckets[0].row : null;
  };
  const byHint = uniqueTop(rows.map(row => ({ row, score: categoryScore(row, hint, true) })), normalized(hint));
  if (byHint) return byHint;
  const byText = uniqueTop(rows.map(row => ({ row, score: categoryScore(row, sourceText, false) })), normalized(sourceText));
  if (byText) return byText;
  return bySynonym(rows, hint) || bySynonym(rows, sourceText);
}

module.exports = {
  protectGroupedCommas,
  maskNonAmountDigits,
  normalizeMoneyDigits,
  clauseAt,
  extractTransactionAmounts,
  analyzeTransactionAmounts,
  extractDates,
  extractTransactionDate,
  extractSharedDate,
  hasDateExpression,
  matchUniqueCategory,
  CATEGORY_SYNONYMS,
  cnToNumber,
};
