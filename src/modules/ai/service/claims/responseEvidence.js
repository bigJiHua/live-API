const { stripVerifiedClockTokens } = require('../prose/queryTemporalProse');
const { stripProvenDailyConditionCountTokens, dailyConditionIssues, normalizeDailyConditionClaims } = require('./queryDailyConditionClaims');
const { stripVerifiedShortDates, stripVerifiedMonthlyCalendarTokens } = require('../prose/queryDateProse');
const { normalizeSavedTimestampDisplay } = require('../prose/queryTimestampDisplay');
const { financialRankIssues, normalizeFinancialRankClaims } = require('./queryFinancialRankClaims');
const { validCountClaims } = require('./queryCountClaims');
const { validMonthlyTransactionClaims } = require('../prose/queryMonthlyProse');
const { validWindowClaims } = require('./queryWindowClaims');
const { validFundAmountClaims } = require('../prose/queryFundProse');
const { validRepaymentAmountClaims, normalizeNumericTextLabels } = require('../prose/queryRepaymentProse');
const { normalizeInstallmentRemainingClaims } = require('./queryInstallmentStateClaims');
const { normalizeQueryPagination } = require('../query/queryCoverageProse');

// Shared query-semantic floor for strict, chat and analysis. It never trusts
// proposal fields or calculator values; numeric provenance is supplied separately.
function normalizeResponseText(answer, datasets = [], labels = []) {
  return normalizeNumericTextLabels(normalizeSavedTimestampDisplay(String(answer || ''), datasets), labels);
}
function responseSentenceText(sentence, datasets = []) {
  const temporal = stripVerifiedClockTokens(stripProvenDailyConditionCountTokens(sentence, datasets), datasets);
  const dates = stripVerifiedShortDates(temporal.text, datasets);
  const calendar = stripVerifiedMonthlyCalendarTokens(dates.text, datasets);
  return { text: calendar.text, unsupported: temporal.unsupported || dates.unsupported || calendar.unsupported };
}
function responseSemanticIssues(sentence, datasets = [], derivedValues = []) {
  if (!datasets.length) return [];
  const issues = [];
  if (!/借记卡|信用卡|卡片|额度池/.test(sentence) && financialRankIssues(sentence, datasets).length) issues.push('query.rank');
  if (dailyConditionIssues(sentence, datasets).length) issues.push('query.dailyCondition');
  if (!validCountClaims(sentence, datasets, derivedValues) || !validMonthlyTransactionClaims(sentence, datasets)) issues.push('query.count');
  if (!validWindowClaims(sentence, datasets)) issues.push('query.window');
  if (!validFundAmountClaims(sentence, datasets) || !validRepaymentAmountClaims(sentence, datasets)) issues.push('query.amount');
  if (normalizeInstallmentRemainingClaims(sentence, datasets) !== sentence) issues.push('query.installmentState', 'query.remainingPeriods');
  if (normalizeQueryPagination(sentence, datasets) !== sentence) issues.push('query.pagination');
  return [...new Set(issues)];
}
function normalizeResponseAnnotations(answer, datasets = []) {
  return normalizeFinancialRankClaims(normalizeDailyConditionClaims(answer, datasets), datasets);
}
const { normalizedNumber } = require('./scopedAmountEvidence');

// “decreased 12.9%” spells the magnitude of a NEGATIVE published change, not
// permission to flip signs everywhere. Resolve the two explicit months and the
// same published field/filter pair before granting that one token's magnitude.
function directionalNumberEvidence(sentence, token, datasets = []) {
  if (token.value == null || token.value.startsWith('-') || token.value === '0') return false;
  const before = sentence.slice(0, token.index), after = sentence.slice(token.end);
  // 2026-11-21（cb2cc83d 复现）：单字方向动词（「再减 860.12 元」「涨了 3%」）此前不识别，
  // 方向证据从未建立。双字词（减少/降低/下降/下跌/增加/增长）与单字形态并存。
  const downward = /(?:少|减|降|跌|decreas(?:e|ed|ing)|fell|drop(?:ped)?)\s*(?:了|约|by)?\s*$/i.test(before)
    || /(?:降幅|减少额|减额)\s*(?:为|是|达|约)?\s*$/.test(before);
  const upward = /(?:多|增|涨|升|增加|增长|increas(?:e|ed|ing)|rose|grew)\s*(?:了|约|by)?\s*$/i.test(before)
    || /(?:增幅|增长额|增加额)\s*(?:为|是|达|约)?\s*$/.test(before);
  if (!downward && !upward) return false;
  const percent = /^\s*%/.test(after) || /%\s*$/.test(token.raw);
  // 2026-11-21（cb2cc83d 复现）：「5 月至 6 月」等带空格写法此前匹配不到月份对。
  // 单月份形态（环比 + 一处月份）与多月份形态（取最后两处）分别由下面两条路径处理。
  const months = [...before.matchAll(/(?:(20\d{2})年)?(\d{1,2})\s*月|\b(20\d{2})-(\d{2})\b(?!-\d)/g)];
  if (!months.length) return false;
  let direction = /收入|income/i.test(before) ? 'income' : /支出|expense|spending/i.test(before) ? 'expense' : null;
  const valid = datasets.filter(dataset => dataset.datasetId === 'finance-monthly' && dataset.queryMeta?.summaryComplete === true
    && dataset.summary?.currency === 'CNY' && dataset.summary.unpricedCount === 0 && dataset.summary.incomplete !== true && dataset.isEstimated !== true);
  if (!valid.length) return false;
  // 2026-11-21（cb2cc83d 复现）：正文常只写金额不重申口径（「4月 17005.48 元 → 5月 6644.73 元：环比减少」），
  // 口径改由本轮数据集的 direction 过滤唯一确定；口径互相冲突时仍拒绝。
  if (!direction) {
    const orientations = new Set(valid.map(dataset => dataset.queryMeta?.filters?.direction).filter(Boolean));
    if (orientations.size !== 1) return false;
    direction = [...orientations][0];
  }
  const years = new Set(valid.flatMap(dataset => [dataset.queryMeta.effectiveScope?.startDate?.slice(0, 4), dataset.queryMeta.effectiveScope?.endDate?.slice(0, 4)]));
  const resolveMonth = match => {
    const year = match[1] || match[3] || (years.size === 1 ? [...years][0] : null);
    return year ? year + '-' + (match[2] || match[4]).padStart(2, '0') : null;
  };
  const resolved = months.map(resolveMonth);
  let earlierMonth, laterMonth;
  if (months.length === 1) {
    // 2026-11-21（cb2cc83d 复现）：「5月支出环比下降 60.9%」只显式写出后月，参照月是
    // 数据集里该行的前一展示月份（行序兜底），无「环比」字样时参照不明确，仍拒绝。
    if (!/环比/.test(before)) return false;
    laterMonth = resolved[0];
    if (!laterMonth) return false;
  } else {
    const first = resolved.at(-2), second = resolved.at(-1);
    if (!first || !second || first === second) return false;
    // 「A月比B月减少」且 A<B 的比较方向与日历序相反，拒绝；时间线叙述（4月→5月：环比减少）按日历序。
    const between = sentence.slice(months.at(-2).index + months.at(-2)[0].length, months.at(-1).index);
    const comparative = /比/.test(between) && !/环比/.test(between);
    if (comparative && first < second) return false;
    [earlierMonth, laterMonth] = first < second ? [first, second] : [second, first];
  }
  const fullMonth = (dataset, month) => {
    const scope = dataset.queryMeta.effectiveScope;
    const last = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).toISOString().slice(0, 10);
    return scope.startDate === month + '-01' && scope.endDate === last;
  };
  const earlier = earlierMonth ? valid.filter(dataset => fullMonth(dataset, earlierMonth)) : [];
  const later = valid.filter(dataset => fullMonth(dataset, laterMonth));
  const pair = later.filter(dataset => earlier.some(previous => JSON.stringify(previous.queryMeta.filters) === JSON.stringify(dataset.queryMeta.filters)));
  // 2026-11-21（cb2cc83d 复现）：多月区间数据集（4-6 月一条）的变化值在行级 changeAmt/changePct
  // 而非 summary；「前一展示月份」必须正是 earlierMonth（行序上一行），changeAmt 存在时还须与
  // 两行金额差自洽，防止把别月的变化值或模型自算的差值冒充本句证据。
  const expected = (downward ? '-' : '') + token.value;
  const rowPair = valid.filter(dataset => {
    const rows = Array.isArray(dataset.rows) ? dataset.rows : [];
    const laterIndex = rows.findIndex(row => row?.month === laterMonth);
    if (laterIndex <= 0 || earlierMonth != null && rows[laterIndex - 1]?.month !== earlierMonth) return false;
    const cents = value => { const number = Number(value); return Number.isFinite(number) ? Math.round(number * 100) : null; };
    const change = cents(rows[laterIndex].changeAmt);
    if (change != null) {
      const laterAmount = cents(rows[laterIndex][direction === 'income' ? 'income' : 'expense']);
      const earlierAmount = cents(rows[laterIndex - 1][direction === 'income' ? 'income' : 'expense']);
      if (laterAmount != null && earlierAmount != null && change !== laterAmount - earlierAmount) return false;
    }
    return normalizedNumber(rows[laterIndex][percent ? 'changePct' : 'changeAmt']) === expected;
  });
  return [...pair, ...rowPair].some(dataset => (direction === 'expense' || dataset.queryMeta.filters?.direction === 'income'
    || earlierMonth != null && dataset.policy?.includes(laterMonth + '比' + earlierMonth + '收入变化'))
    && (rowPair.includes(dataset) || normalizedNumber(dataset.summary?.[percent ? 'changePct' : 'difference']) === expected));
}

module.exports = { normalizeResponseText, responseSentenceText, responseSemanticIssues, normalizeResponseAnnotations, directionalNumberEvidence };
