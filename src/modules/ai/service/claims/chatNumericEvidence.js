const { literalNumber } = require('./v3Evidence');
const { evaluateCalc } = require('../query/calcTools');
const { AiError } = require('../core/errors');
const { normalizedNumber, createScopedAmountEvidence, scopedAmountEvidence, scopedTokenEvidence,
  maskScopedPredicates } = require('./scopedAmountEvidence');
const { normalizeResponseText, responseSentenceText, responseSemanticIssues, directionalNumberEvidence } = require('./responseEvidence');
const { claimTokenEvidence, suggestionTokenEvidence } = require('./claimSourceEvidence');
const { stripVerifiedShortDates } = require('../prose/queryDateProse');

// This guard consumes only this turn's published business rows and successful
// calculator receipts. Dates, labels and a user's question never enlarge the
// set of financial values. Pure conversation is kept outside it by the caller.
const NUMERIC_TYPES = new Set(['money', 'decimal', 'number']);
// 2026-11-15（域7 复现）：卡尾号等「标识数字」是本轮读到的卡片事实，
// 但它们是 text 列，既不进数值证据（values）也不进标签（labels），
// 于是「列出银行卡以及卡尾号」「卡维度流水」里的 6001/6002 全部被判无证据，
// 用户连续三次都撞上「数字仍缺少本轮可信证据」。这里把这类标识数字按事实发布。
const IDENTIFIER_NUMBER_KEYS = new Set(['tail', 'last4', 'cardTail', 'cardNo', 'accountNo']);
const TAIL_REFERENCE = /(?:尾号|末四位|末4位|\blast\s*4(?:\s*digits)?\b|\bending(?:\s+in)?\b)\s*[:：]?\s*(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/gi;
const NO_NUMBER_KEY = /(?:^|_)(?:id|ref|date|time|year|month|day|name|title|currency)(?:$|_)/i;
const FINANCIAL = /金额|资产|余额|收入|支出|工资|预算|收益|利润|本金|市值|净值|负债|欠款|还款|消费|总额|合计|比例|占比|amount|asset|balance|income|expense|salary|budget|profit|principal|total|ratio/i;
const CHINESE_NUMBER = '[负正+-]?[零〇一二两三四五六七八九十百千万亿]+(?:点[零〇一二两三四五六七八九0-9]+)?';
const HYPOTHESIS_START = /(?:如果|(?<![该此])假设(?!值|结果)|假如|假定|若|\bif\b|\bassume\b|\bsuppose\b)/gi;
const PARAMETER_NUMBER = `([+-]?\\d+(?:\\.\\d+)?(?:万|亿|千|百)?|${CHINESE_NUMBER})`;
const PARAMETER_UNITS = '(?:小时|天|个月|月|年|次|笔|张|倍|%|元|块|CNY|USD|hours?|days?|months?|years?)';
// 2026-11-16（域7 复现）：中文数字的贪婪匹配会把跨词的连续「一」当成 11 ——「唯一一张」被解析成
// 「一一张」= 11 张。中文里 11 写作「十一」，连续「一」几乎总是跨词（唯一/统一 + 一张/一天）。
// 量词前的数量取紧邻量词的那一段。
function chineseQuantity(raw) {
  const text = String(raw);
  return /^一{2,}$/.test(text) ? literalNumber('一') : literalNumber(text);
}
const TIME_UNITS = '(?:小时|天|个月|月|年|hours?|days?|months?|years?)';

// 2026-11-21（7f79d795 记账段复现）：record 轮用户原话即记账凭证——「登记…支出6元…」的金额
// 来自本轮原话，proposal.evidence 门认可它，数字门却不认可（values 不含用户原话）→ 答复正文
// 写「6 元」被拦，模型穷尽规避（删金额/向用户复要金额/调 calculate 洗白）仍耗尽。原话金额
// 字面（带货币单位，与 hasExplicitTransactionAmount 同口径）在 record 轮是合法证据源；
// 只在 recordMessage 显式传入时启用，查询轮不传、不放大。
const RECORD_AMOUNT = /(\d+(?:\.\d{1,2})?|[零〇一二两三四五六七八九十百千万]+)\s*(?:元(?:人民币)?|块(?:钱)?|毛|角|分|人民币|CNY|RMB)/gi;
// 2026-11-21（7f79d795 13:33-13:44 复现）：「用主刷卡」轮模型把金额证据引用到窗口外的旧凭证轮
//（昨天「6 块钱」），而窗口内明明有 record 金额轮（当天重发的「支出6元」）——模型不知道窗口
// 约束也没有反馈指路。导出 recordAmountLiterals 供 transaction-intent 纠错反馈扫描窗口内
// record 金额轮（只指路，窗口与 record 判定零放宽）。
function recordAmountLiterals(message) {
  const result = [];
  for (const match of String(message || '').matchAll(RECORD_AMOUNT)) {
    const literal = match[1];
    const number = /\d/.test(literal) ? normalizedNumber(literal) : chineseQuantity(literal);
    if (number != null && Number(number) !== 0) result.push({ literal: match[0], value: number });
  }
  return result;
}
function recordMessageAmounts(message) {
  const values = new Set();
  for (const { value } of recordAmountLiterals(message)) values.add(value);
  return values;
}

function publishedEvidence(datasets = [], choices = [], coverage = [], recordMessage = '') {
  const values = new Set(), labels = new Set(), identifiers = new Set();
  const add = value => { const number = normalizedNumber(value); if (number != null) values.add(number); };
  const addIdentifier = value => {
    const text = String(value ?? '').normalize('NFKC');
    if (/^\d{1,4}$/.test(text)) identifiers.add(text);
  };
  const addNamedIdentifiers = value => {
    for (const match of String(value ?? '').normalize('NFKC').matchAll(TAIL_REFERENCE)) addIdentifier(match[1]);
  };
  const summary = (value, key = '', depth = 0) => {
    if (depth > 5 || NO_NUMBER_KEY.test(key) || /(?:Id|Ref|At|Date|Time)$/.test(key)) return;
    if (Array.isArray(value)) value.forEach(item => summary(item, key, depth + 1));
    else if (value && typeof value === 'object') Object.entries(value).forEach(([name, item]) => summary(item, name, depth + 1));
    else add(value);
  };
  for (const value of recordMessageAmounts(recordMessage)) values.add(value);
  for (const dataset of datasets) {
    summary(dataset?.summary);
    for (const key of ['matchedRowCount', 'returnedRowCount', 'sourceRecordCount']) add(dataset?.queryMeta?.[key]);
    const columns = Array.isArray(dataset?.columns) ? dataset.columns : [];
    for (const row of dataset?.rows || []) for (const column of columns) {
      if (NUMERIC_TYPES.has(column.type)) add(row[column.key]);
      else if (column.type === 'text' && IDENTIFIER_NUMBER_KEYS.has(column.key)
        && typeof row[column.key] === 'string' && normalizedNumber(row[column.key]) != null) {
        add(row[column.key]);
        addIdentifier(row[column.key]);
      }
      else if (column.type === 'text' && /^(?:name|title|type|company|bankName|category)$/.test(column.key)
        && typeof row[column.key] === 'string' && row[column.key].length >= 2
        && normalizedNumber(row[column.key]) == null && !/[¥￥$%]|元|\b(?:CNY|USD|HKD|EUR|JPY|GBP)\b/i.test(row[column.key])
        && !(FINANCIAL.test(row[column.key]) && /[\d零〇一二两三四五六七八九十百千万亿]/.test(row[column.key])
          && !(/(?:卡|账户|account|card).*(?:尾号|编号|末尾|ending)/i.test(row[column.key])
            && !/金额|余额|收益|净资产|总额|支出|收入|profit|balance|total|amount/i.test(row[column.key])))) {
        labels.add(row[column.key]);
        if (column.key === 'name' && /(?:卡|账户|account|card)/i.test(row[column.key])) addNamedIdentifiers(row[column.key]);
      }
      if (column.type === 'text' && ['name', 'cardName'].includes(column.key)
        && (dataset.domain === 'card' || dataset.domain === 'account' || /^card-|^account-/.test(dataset.datasetId || '')))
        addNamedIdentifiers(row[column.key]);
    }
  }
  // 2026-11-21（7f79d795 复现）：list_choices 候选是本轮读到的清单事实，此前完全不进证据集——
  // 「共 19 个分类」「卡片候选 81 张（返回 50）」「尾号 6036/6042…」全部被判无证据，模型如实
  // 报告候选内容反而整轮耗尽。发布候选的标识数字（tail，与 dataset 通道 IDENTIFIER_NUMBER_KEYS
  // 同口径）、choiceCoverage 的 total/returned 数量与候选名称标签；候选不含金额，不放大财务数值集。
  for (const group of choices) {
    if (!group || typeof group !== 'object') continue;
    for (const [groupName, rows] of Object.entries(group)) {
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const tail = normalizedNumber(row.tail ?? row.last4);
        if (tail != null) values.add(tail);
        if (groupName === 'cards') {
          addIdentifier(row.tail ?? row.last4);
          addNamedIdentifiers(row.name);
        }
        for (const key of ['name', 'bankName', 'type', 'cardType']) {
          const label = row[key];
          if (typeof label === 'string' && label.length >= 2 && label.length <= 60
            && normalizedNumber(label) == null && !/[¥￥$%]|元|\b(?:CNY|USD|HKD|EUR|JPY|GBP)\b/i.test(label)) labels.add(label);
        }
      }
    }
  }
  for (const item of coverage) {
    if (!item || typeof item !== 'object') continue;
    for (const stat of Object.values(item)) {
      if (!stat || typeof stat !== 'object') continue;
      for (const key of ['total', 'returned']) add(stat[key]);
    }
  }
  return { values, labels, identifiers };
}

function hypothesisInputs(sourceMessage = '') {
  // A quoted example/preference is not an active hypothetical request.
  const text = String(sourceMessage).normalize('NFKC')
    .replace(/```[\s\S]*?```|`[^`]*`|“[^”]*”|「[^」]*」|"[^"]*"/g, ' ')
    .replace(/(?<![\d,])([+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?)(?![\d,])/g, value => value.replace(/,/g, ''));
  const inputs = new Set();
  const quantity = new RegExp(PARAMETER_NUMBER + '\\s*' + PARAMETER_UNITS, 'i');
  const timePrefix = new RegExp('^\\s*' + PARAMETER_NUMBER + '\\s*' + TIME_UNITS, 'i');
  const add = match => {
    if (!match) return;
    const number = literalNumber(match[1].replace(/−/g, '-'));
    if (number != null) inputs.add(number);
  };
  for (const start of text.matchAll(HYPOTHESIS_START)) {
    const body = text.slice(start.index + start[0].length).split(/[。！？;；\n]/, 1)[0].slice(0, 160);
    const [condition, ...following] = body.split(/[，,]/);
    const first = quantity.exec(condition);
    // The condition's first explicit quantity is a parameter. Do not scan its
    // remaining predicates for predicted amounts, and never cross an equation
    // to turn a RHS result into an input. Following comma clauses may contribute
    // only an initial time quantity ("three months"), never their result money.
    if (first && !/[=＝×*/+^%→]|(?:\d|[零〇一二两三四五六七八九十百千万亿])\s*-/.test(condition.slice(0, first.index))) add(first);
    for (const clause of following) add(timePrefix.exec(clause));
  }
  return inputs;
}

function expressionInputs(expression) {
  const inputs = [], tokens = expression.match(/\d+(?:\.\d+)?|pi|e|[()+*\/%^\-]/g) || [];
  let expectedOperand = true, negative = false;
  for (const token of tokens) {
    if (token === '(') { expectedOperand = true; negative = false; }
    else if (token === ')') { expectedOperand = false; negative = false; }
    else if (token === '+' || token === '-') {
      if (expectedOperand) { if (token === '-') negative = !negative; }
      else { expectedOperand = true; negative = false; }
    } else if (/^[*\/%^]$/.test(token)) { expectedOperand = true; negative = false; }
    else {
      const literal = /^\d/.test(token) ? token : token === 'pi' ? '3.141592653589793' : '2.718281828459045';
      inputs.push(normalizedNumber((negative ? '-' : '') + literal));
      expectedOperand = false; negative = false;
    }
  }
  return inputs;
}

function displayVariants(value) {
  // 2026-11-16（域7 复现）：calculate 的 number 模式回执是未舍入原值
  // （3832.94/6051.08*100 = 63.3430726416），正文按显示精度写「63.3%」「63.34%」。
  // 逐值相等判定会把这种同一事实的不同呈现判成无证据，模型反复纠正直到耗尽。
  // 这里把高精度回执的 1~2 位小数舍入值一并发布为证据（只处理确实发生了舍入的高精度值）。
  const variants = new Set();
  const text = String(value);
  if (!/^-?\d+\.\d{3,}$/.test(text)) return variants;
  const numeric = Number(text);
  if (!Number.isFinite(numeric)) return variants;
  for (const digits of [1, 2]) {
    const rounded = numeric.toFixed(digits);
    if (Number.isFinite(Number(rounded))) {
      const normalized = normalizedNumber(rounded);
      if (normalized != null && normalized !== text) variants.add(normalized);
    }
  }
  return variants;
}

// 2026-11-21（7f79d795 复现）：「符合条件的有一张 ——」「准备一笔 6 元支出草稿」的「一张/一笔」
// 是候选筛选与叙述量词，token 化成 1 后数字门必判无证据；「张/笔」并入非账务量词表，
// 紧跟账务名词的「一笔支出」「一张卡」仍保留待语义门校验。
const NON_LEDGER_QUANTIFIER = /(?:条|个|次|位|种|项|款|套|张|笔)$/;
// 2026-11-21（7f79d795 复现）：「一张，尾号 6001」的「一张」是卡片数量断言——尾号/编号开头的
// tail 仍是账务上下文，数量必须受校验（既有用例「目前有借记卡一张，尾号 6001」钉住）。
const LEDGER_QUANTIFIER_NOUN = /^(?:交易|流水|记录|明细|账单|收支|支出|收入|消费|记账|款项|条目|账户|卡|卡片|尾号|编号)/;
function isNonLedgerQuantity(token, text) {
  // 2026-11-16（域7 复现）：「可行路径只有两条」里的「两条」是方案数量，不是账务记录数。
  // 归一化成「2 条」会凭空造出一个数量断言（数字门与语义门同时失败），整轮被拦死。
  // 非账务语境的中文数量保持中文形态，不参与数量断言。
  const raw = String(token.raw || '');
  if (!/[零〇一二两三四五六七八九十百千万亿点]/.test(raw)) return false;
  if (!NON_LEDGER_QUANTIFIER.test(raw)) return false;
  const tail = String(text || '').slice(token.end).replace(/^[\s的，,、：:]+/, '');
  return !LEDGER_QUANTIFIER_NOUN.test(tail);
}

function calculationValues(calculations, published, sourceMessage, suppliedInputs = [], scenarioMessage = '') {
  const result = new Set(), scenarioValues = new Set(), provenInputs = new Set(published), proposals = new Map();
  const hypotheses = hypothesisInputs(sourceMessage);
  hypothesisInputs(scenarioMessage).forEach(value => hypotheses.add(value));
  for (const item of suppliedInputs) {
    if (!proposals.has(item.value)) proposals.set(item.value, []);
    proposals.get(item.value).push(item);
  }
  const neutral = new Set(['0', '1', '100']);
  for (const receipt of calculations || []) {
    if (!receipt || receipt.status === 'error' || !['money', 'number'].includes(receipt.mode)
      || typeof receipt.expression !== 'string' || normalizedNumber(receipt.value) == null) continue;
    // Literals/neutral-only receipts do not derive a fact; neither does an
    // arbitrary operand passed through x*1+0. Every non-neutral input needs a source.
    if (!/[+*/%^]|\d\s*-/.test(receipt.expression)) continue;
    const inputs = expressionInputs(receipt.expression);
    const sourceInput = input => provenInputs.has(input);
    const scenarioInput = input => scenarioValues.has(input) || hypotheses.has(input);
    const proposalInput = input => proposals.has(input);
    if (!inputs.length || !inputs.some(input => !neutral.has(input) && (sourceInput(input) || scenarioInput(input) || proposalInput(input)))
      || inputs.some(input => !sourceInput(input) && !scenarioInput(input) && !proposalInput(input) && !neutral.has(input))) continue;
    try {
      const actual = evaluateCalc({ expression: receipt.expression, mode: receipt.mode });
      if (normalizedNumber(actual.value) !== normalizedNumber(receipt.value)) continue;
    } catch (_) { continue; }
    const value = normalizedNumber(receipt.value);
    if (inputs.some(input => !sourceInput(input) && scenarioInput(input))) scenarioValues.add(value);
    else if (inputs.some(input => !sourceInput(input) && proposalInput(input))) {
      const origins = inputs.filter(input => !sourceInput(input) && proposalInput(input)).flatMap(input => proposals.get(input));
      proposals.set(value, [...(proposals.get(value) || []), ...origins.map(item => ({ ...item, value }))]);
    } else { result.add(value); provenInputs.add(value); for (const variant of displayVariants(value)) result.add(variant); }
  }
  return { values: result, scenarios: new Set([...scenarioValues, ...hypotheses]), inputs: hypotheses, proposals };
}

const responseSnapshots = new WeakMap();
function createResponseEvidence(options = {}) {
  const datasets = structuredClone(options.datasets || []);
  const { values, labels, identifiers } = publishedEvidence(datasets, options.choices, options.choiceCoverage, options.recordMessage);
  const scopedInputs = scopedAmountEvidence(options);
  const calculations = calculationValues(options.calculations, values, options.sourceMessage, scopedInputs, options.scenarioMessage);
  const derivedValues = new Set([...calculations.values].filter(value => !values.has(value)));
  calculations.values.forEach(value => values.add(value));
  const snapshot = Object.freeze({});
  responseSnapshots.set(snapshot, { datasets, values, labels, identifiers, derivedValues, scopedInputs: [...calculations.proposals.values()].flat(),
    claimSources: options.claimSources, scenarios: calculations.scenarios, scenarioInputs: calculations.inputs });
  return snapshot;
}
function evidence(options = {}) {
  return responseSnapshots.get(options.evidence) || responseSnapshots.get(createResponseEvidence(options));
}
function responseEvidenceDatasets(options = {}, fallback = []) {
  const sources = responseSnapshots.get(options.evidence);
  return sources ? structuredClone(sources.datasets) : fallback;
}

function maskDates(text) {
  // Keep offsets stable: a date/URL never becomes an amount allowance.
  return text.replace(/https?:\/\/[^\s<>]+/g, value => ' '.repeat(value.length))
    // 2026-11-15（域7 复现）：中文「11 月 1—15 日」这类区间此前不被遮蔽，
    // 区间端点 1/15 被当成金额 → 「数字仍缺少本轮可信证据」。月+日范围按日历量遮蔽。
    .replace(/(?<!\d)(\d{1,2})\s*月\s*(\d{1,2})\s*[—–~～至到-]\s*(\d{1,2})\s*日/g, value => ' '.repeat(value.length))
    // 2026-11-16（域7 复现）：月-日短日期（11-12、11-16）里的 11、12 是日历量，不是金额。
    // 它们被当成金额后，逐笔明细整页被判无证据（「11-14 与 11-16 没有记录」也是同类）。
    // 按日历量遮蔽；后面紧跟货币单位时不遮蔽，避免误伤「10-20 元」这类金额区间。
    // 短日期是否与本轮数据对得上，仍由 stripVerifiedShortDates 的行级唯一匹配负责（既有契约保持）。
    // 2026-11-21（cb2cc83d 复现）：「4–6月」的 en-dash（含 em-dash/波浪线）不在 [-/] 里，
    // 「6月」被按月份遮蔽后「4」落单被当成金额；匹配核心的 dash 字符集扩展到这些排版变体。
    // 边界断言仍用 ASCII 集合：「2026-11-01～11-16」里「～11-16」的短日期要继续被遮蔽（既有用例）。
    .replace(/(?<![\d.\-/])(\d{1,2})[-/–—~～](\d{1,2})(?![-\d.\/])(?!\s*(?:元|块|CNY|USD|人民币))/g,
      (value, month, day) => (Number(month) <= 12 && Number(day) <= 31 && Number(day) >= 1
        ? ' '.repeat(value.length) : value))
    // 2026-11-21（cb2cc83d 复现）：「比 5、6月都少」里「6月」被按月份遮蔽后「5」落单被当成金额。
    // 顿号/逗号并列的月份序列（1、2、3月）整段按日历量遮蔽；单独「N月」仍由后面的月份遮蔽负责。
    // 首项不能是 ISO/短日期的残段（「2026-06-30，6月2日」的「30，6月」），结尾「月」后不能跟数字。
    .replace(/(?<![\d\-/.])(?:\d{1,2}\s*[、,，]\s*)+\d{1,2}\s*月(?!\s*\d)/g, value => ' '.repeat(value.length))
    .replace(/(?<!\d)20\d{2}[-/.年](?:0?[1-9]|1[0-2])[-/.月](?:0?[1-9]|[12]\d|3[01])日?(?!\d|\s*(?:元|块|CNY))/g, value => ' '.repeat(value.length))
    .replace(/(?<!\d)20\d{2}[-/]\d{2}(?![-/\d]|\s*(?:元|块|CNY))|20\d{2}\s*年|\d{1,2}\s*月\s*\d{1,2}\s*日|\d{1,2}\s*月(?:初|中|底)?|\d{1,2}:\d{2}(?::\d{2})?/g, value => ' '.repeat(value.length))
    .replace(/(?<!\d)(?:0?[1-9]|1[0-2])[-/](?:0?[1-9]|[12]\d|3[01])\s*(?:至|到|—|~|～)\s*(?:0?[1-9]|1[0-2])[-/](?:0?[1-9]|[12]\d|3[01])(?!\d|\s*(?:元|块|CNY|=))/g, value => ' '.repeat(value.length))
    .replace(/(?:今天|日期|截至|截止|登记日|发生于)[（(:：\s]*\d{1,2}[-/]\d{1,2}[）)]?/g, value => ' '.repeat(value.length))
    // 2026-11-21（87ec3c37 实测）：「这个月28号」/「4号」的日-号模式不被遮蔽，「28」落单被
    // 当成金额；日-号是日历量，按日期遮蔽（号 suffix 在中文财务语境里几乎只表示日期）。
    .replace(/(?<!\d)(?:0?[1-9]|[12]\d|3[01])\s*号(?!\s*(?:元|块|CNY|人民币))/g, value => ' '.repeat(value.length));
}

function numberTokens(input, labels = [], { diagram = false } = {}) {
  let text = String(input).normalize('NFKC').replace(/−/g, '-').replace(/负(?=\d)/g, '-').replace(/正(?=\d)/g, '+')
    .replace(/([+-])([¥￥$])/g, '$2$1');
  // Identifier provenance is independent of money, dates and model hypotheses.
  // Keep leading zeroes, and tokenize before label/calendar masking can hide it.
  const numbers = [];
  text = text.replace(TAIL_REFERENCE, (raw, identifier, index) => {
    const offset = raw.lastIndexOf(identifier), start = index + offset;
    numbers.push({ raw: identifier, value: normalizedNumber(identifier), identifier,
      index: start, end: start + identifier.length, kind: 'identifier' });
    // Keep the identity noun: "两张，尾号..." is still a card-count claim.
    // Only the digits are nonfinancial, including the fixed 4 in "末4位".
    return raw.slice(0, offset).replace(/\d/g, ' ') + ' '.repeat(identifier.length);
  });
  text = maskDates(text);
  for (const label of [...labels].sort((a, b) => b.length - a.length)) {
    const escaped = label.normalize('NFKC').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(escaped + (/\d$/.test(label) ? '(?![\\d.]|[eE][+-]?\\d)' : ''), 'g'), value => ' '.repeat(value.length));
  }
  text = text.replace(/^\s*(?:\d+[.．)）、](?!\d)|[（(]\d+[）)])\s*/gm, value => ' '.repeat(value.length));
  if (diagram) text = text.replace(/^\s*(?:y-axis|x-axis)\b[^\n]*$/gmi, line => {
    const quoted = [...line.matchAll(/"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'/g)];
    if (quoted.length) {
      let masked = ' '.repeat(line.length);
      for (const match of quoted) {
        const label = match[1] ?? match[2];
        if (FINANCIAL.test(label) || /(?:元|CNY|USD|%|％)/.test(label))
          masked = masked.slice(0, match.index) + match[0] + masked.slice(match.index + match[0].length);
      }
      return masked;
    }
    const label = line.replace(/\s+[+-]?\d+(?:\.\d+)?\s*(?:-->|to)\s*[+-]?\d+(?:\.\d+)?\s*$/i, value => ' '.repeat(value.length));
    return FINANCIAL.test(label) || /(?:元|CNY|USD|%|％)/.test(label) ? label : ' '.repeat(line.length);
  });
  // Currency codes are lexical prefixes/suffixes, not identifier characters.
  // Blank only the code (same offsets), so HKD1500 cannot hide its literal.
  text = text.replace(/(?:CNY|USD|EUR|HKD|GBP|JPY|AUD|CAD|CHF|SGD|NZD)(?=[+-]?(?:\d|\.|[零〇一二两三四五六七八九十百千万亿]))|(?<=\d)(?:CNY|USD|EUR|HKD|GBP|JPY|AUD|CAD|CHF|SGD|NZD)(?![A-Za-z])/gi,
    value => ' '.repeat(value.length));
  const take = (raw, value, index) => {
    numbers.push({ raw, value, index, end: index + raw.length });
    return ' '.repeat(raw.length);
  };
  text = text.replace(/百分之([负正+-]?[零〇一二两三四五六七八九十百千万亿\d]+(?:点[零〇一二两三四五六七八九\d]+|\.\d+)?)/g,
    (raw, number, index) => take(raw, literalNumber(number), index));
  text = text.replace(/(?<![\dA-Za-z._])([+-]?\d+(?:\.\d+)?)(万|亿|千|百)(?![\dA-Za-z])/g,
    (raw, number, unit, index) => take(raw, literalNumber(number + unit), index));
  text = text.replace(new RegExp(`(${CHINESE_NUMBER})\\s*(元|块|人民币|CNY|USD|EUR|HKD|GBP|JPY|倍|小时|天|个月|笔|个|次|张|期|条|%|％)`, 'gi'),
    (raw, number, unit, index) => {
      // 2026-11-15（域7 复现）：「任何一笔收入」「每一笔」里的中文数字是泛指，不是数量断言。
      // 之前它会被换成阿拉伯数字（「任何1笔」），凭空造出一个数量断言 → 语义门与数字门同时失败，
      // 整轮耗尽。泛指形态不产出数字 token，也不参与中文数字归一化。
      const before = text.slice(0, index);
      if (/(?:任何|每一|每|某|多|几|各|另)\s*$/.test(before)) return raw;
      // 2026-11-21（cb2cc83d 复现）：「一个值得注意的地方」的「一个」是叙述泛指，token 化成 1 后
      // 数字门必判无证据（本会话笔数最低 130）。非账务量词的中文数量不进数字门，与语义门
      // isNonLedgerQuantity 同口径；「一个账户」等账务计数仍产出 token，语义门照常校验。
      if (NON_LEDGER_QUANTIFIER.test(unit)) {
        const tail = text.slice(index + raw.length).replace(/^[\s的，,、：:]+/, '');
        if (!LEDGER_QUANTIFIER_NOUN.test(tail)) return raw;
      }
      return take(raw, chineseQuantity(number), index);
    });
  // Standalone Chinese monetary cells/field values have no suffix (tables,
  // “收益负二百”). Do not parse Chinese date/ordinal prose as money.
  text = text.replace(new RegExp(`(${CHINESE_NUMBER})(?=\\s*(?:[，,。；;！？|]|$))`, 'g'),
    (raw, number, index) => {
      const before = text.slice(0, index).split(/[，,。；;！？\n]/).at(-1);
      return /[|:=：]|金额|资产|余额|收入|支出|收益|利润|本金|市值|净值|预算|购买价|为|是/.test(before)
        ? take(raw, chineseQuantity(number), index) : raw;
    });
  if (diagram) text = text.replace(/^(\s*(?:bar|line)\s*\[)([^\]\n]*)(\])/gmi,
    (_, before, values, after) => before + values.replace(/,/g, ' ') + after);
  for (const match of text.matchAll(/(?<![\dA-Za-z._])[+-]?(?:\d(?:[\d,]*\d)?(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?(?![\dA-Za-z._])/g)) {
    // 2026-11-16（域7 复现）：正文里的百分比换算算式「3832.94 / 6051.08 × 100 ≈ 63.34%」
    // 里的 100 是百分比系数，不是账务数字 → 不该要求本轮证据（只豁免乘号后、值为 100、
    // 且同段出现 % 的情形）。
    const prefix = text.slice(0, match.index);
    if (/[×*]\s*$/.test(prefix) && Number(match[0]) === 100 && /%/.test(text)) continue;
    numbers.push({ raw: match[0], value: normalizedNumber(match[0].replace(/^([+-]?)\./, '$10.')), index: match.index, end: match.index + match[0].length });
  }
  return numbers.sort((a, b) => a.index - b.index);
}

function blocks(answer) {
  const output = [];
  const regex = /(^|\n)([ \t]*)(`{3,}|~{3,})([^\n]*)\n[\s\S]*?\n\2\3[ \t]*(?=\n|$)/g;
  let start = 0;
  for (const match of answer.matchAll(regex)) {
    if (match.index > start) output.push({ text: answer.slice(start, match.index), kind: 'prose' });
    const lang = match[4].trim().toLowerCase();
    output.push({ text: match[0], kind: lang === 'mermaid' ? 'mermaid' : 'code', lang });
    start = match.index + match[0].length;
  }
  if (start < answer.length) output.push({ text: answer.slice(start), kind: 'prose' });
  return output;
}

function diagramClaimText(text) {
  if (/^\s*(?:pie|xychart(?:-beta)?)\b/m.test(text)) return { text, numeric: true };
  // Structure IDs, styling numbers and arrows are syntax. Human labels that
  // assert financial figures are still evidence-bearing and cannot bypass it.
  const labels = [];
  for (const line of text.split('\n')) {
    if (/^\s*(?:classDef|style|linkStyle|click|%%)\b/.test(line)) continue;
    const participant = /^\s*(?:participant|actor)\s+\S+\s+as\s+(.+)$/.exec(line);
    if (participant) labels.push(participant[1]);
    for (const match of line.matchAll(/\[([^\]]*)\]|\(([^()]*)\)|\{([^}]*)\}|"([^"]*)"|\|([^|]*)\|/g))
      labels.push(match.slice(1).find(value => value != null));
    const message = /(?:--?>[>]?|--?x|--?\))[^:]*:\s*(.*)/.exec(line);
    if (message) labels.push(message[1]);
  }
  const humanText = labels.join('\n');
  return { text: FINANCIAL.test(humanText) || /(?:元|块|CNY|USD|%|％)/i.test(humanText) ? humanText : '', numeric: false };
}

function codeHasFinancialContext(block, precedingProse) {
  if (FINANCIAL.test(block.text) || /(?:元|CNY|USD|¥|￥)/.test(block.text)) return true;
  const body = block.text.replace(/^\n?[ \t]*(?:`{3,}|~{3,})[^\n]*\n/, '')
    .replace(/\n[ \t]*(?:`{3,}|~{3,})[ \t]*$/, '').trim();
  const bareData = /^[\s\d,.+\-*/%^=()[\]{}:;"'eE]+$/.test(body);
  if (bareData && FINANCIAL.test(String(precedingProse).slice(-160))) return true;
  return /^(?:|text|plaintext|plain|json|yaml|yml|csv|tsv|xml)$/.test(block.lang || '')
    && FINANCIAL.test(String(precedingProse).slice(-160));
}

const HYPOTHETICAL_TEXT = /假设|假如|假定|如果|按该假设|情景|在该条件|scenario|hypothetical|assum(?:e|ing|ption)|\bif\b/i;
// A hypothetical balance is allowed as a scenario; proposal inputs still use
// the stricter ACTUAL_TEXT (including balance) in scopedAmountEvidence.
const ACTUAL_QUERY_TEXT = /已保存|已登记|已记录|已入账|已提交|已执行|已完成|当前|实际|真实|账本|到账|本月实得|saved|current|actual|recorded|ledger|committed|executed/i;
function scenarioHeading(text) {
  return HYPOTHETICAL_TEXT.test(text) && !ACTUAL_QUERY_TEXT.test(text) && /(?:[:：]\s*$|^\s*#{1,6}\s)/.test(text);
}
function proseChunks(text) {
  let scenario = false;
  return (text.match(/[^。；;！？\n]+[。；;！？]?|\n+/g) || []).map(chunk => {
    if (scenarioHeading(chunk)) scenario = true;
    else if (/^\s*#{1,6}\s/.test(chunk) || ACTUAL_QUERY_TEXT.test(chunk)) scenario = false;
    return { text: chunk, scenario: scenario && /^\s*(?:\||[-*]\s)/.test(chunk) };
  });
}
function precedingScenario(text) {
  const last = String(text).split('\n').filter(line => line.trim()).at(-1) || '';
  return scenarioHeading(last);
}
function checkSentence(text, sources, options = {}) {
  const normalized = normalizeResponseText(text, sources.datasets, sources.labels);
  const lexical = normalized.normalize('NFKC').replace(/−/g, '-').replace(/负(?=\d)/g, '-').replace(/正(?=\d)/g, '+')
    .replace(/([+-])([¥￥$])/g, '$2$1');
  const prepared = responseSentenceText(lexical, sources.datasets);
  const tokens = numberTokens(prepared.text, sources.labels, options);
  const matches = tokens.map(token => ({ token, items: scopedTokenEvidence(prepared.text, token, sources.scopedInputs),
    roles: [...claimTokenEvidence(prepared.text, token, sources.claimSources), ...suggestionTokenEvidence(prepared.text, token)] }));
  const scenario = (HYPOTHETICAL_TEXT.test(prepared.text) || options.scenario) && !ACTUAL_QUERY_TEXT.test(prepared.text);
  const lexicalTokens = numberTokens(lexical, sources.labels, options);
  const directional = lexicalTokens.filter(token => directionalNumberEvidence(lexical, token, sources.datasets));
  const unknown = matches.filter(({ token, items, roles }) => token.kind === 'identifier'
    ? !sources.identifiers.has(token.identifier) : token.value == null
    || !sources.values.has(token.value) && !items.length && !roles.length
      && !directional.some(proven => proven.value === token.value && token.index === (responseSentenceText(lexical.slice(0, proven.index), sources.datasets).text.length))
      && !(scenario && sources.scenarios.has(token.value))).map(item => item.token);
  const inputMatches = numberTokens(lexical, sources.labels, options)
    .map(token => ({ token, items: scopedTokenEvidence(lexical, token, sources.scopedInputs) })).filter(item => item.items.length);
  let semanticText = lexical;
  const roleSpans = lexicalTokens.flatMap(token => [...claimTokenEvidence(lexical, token, sources.claimSources),
    ...suggestionTokenEvidence(lexical, token)]);
  for (const span of roleSpans.sort((a, b) => b.index - a.index))
    semanticText = semanticText.slice(0, span.index) + ' '.repeat(span.end - span.index) + semanticText.slice(span.end);
  if (scenario) {
    // Remove only proven scenario literals, not a whole sentence. Rankings,
    // universal attributes, currency and neighbouring real assertions still run.
    for (const token of numberTokens(lexical, sources.labels, options).reverse()) if (sources.scenarios.has(token.value) && !sources.values.has(token.value))
      semanticText = semanticText.slice(0, token.index) + ' '.repeat(token.end - token.index) + semanticText.slice(token.end);
  }
  semanticText = maskScopedPredicates(semanticText, inputMatches).replace(/¥(?=[+-]?\d)/g, 'CNY ');
  // Business helpers consume Arabic quantities. Chinese/scaled renderings must
  // not turn a wrong row/field/count claim into an unparsed semantic exemption.
  for (const token of numberTokens(semanticText, sources.labels, options).reverse()) {
    if (token.value == null || !/[零〇一二两三四五六七八九十百千万亿点]/.test(token.raw)) continue;
    if (isNonLedgerQuantity(token, semanticText)) continue;
    const replacement = token.raw.startsWith('百分之') ? token.value + '%'
      : token.raw.replace(new RegExp(`^(?:${CHINESE_NUMBER}|[+-]?\\d+(?:\\.\\d+)?[万亿千百])`), token.value);
    semanticText = semanticText.slice(0, token.index) + replacement + semanticText.slice(token.end);
  }
  const rules = [...(unknown.length || prepared.unsupported ? ['query.number'] : []), ...responseSemanticIssues(semanticText, sources.datasets, sources.derivedValues)];
  // Display expands only dates whose own query/row evidence was verified;
  // numeric-only clock/calendar masking must never be returned to the user.
  const display = stripVerifiedShortDates(normalized, sources.datasets);
  return { text: display.text, unknown, rules: [...new Set(rules)],
    calculationEvidence: lexicalTokens.some(token => sources.derivedValues.has(token.value)),
    scopeIndexes: [...new Set(inputMatches.flatMap(item => item.items.map(input => input.scopeIndex)))] };
}
function unsupported(text, sources, options = {}) {
  return checkSentence(text, sources, options).unknown;
}

function stripPseudoToolProtocol(text) {
  // These strings are provider prose, not native tool_calls. Never interpret
  // their arguments or manufacture a calculator receipt from their payload.
  // Fenced examples are handled separately and do not pass through this path.
  return String(text)
    .replace(/<(?:tool_call|function_call|arg_key|arg_value)\b[^>]*\/\s*>/gi, '')
    .replace(/<(tool_call|function_call)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<(arg_key|arg_value)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<(?:tool_call|function_call|arg_key|arg_value)\b[^>]*>[\s\S]*$/gi, '')
    .replace(/<\/?(?:tool_call|function_call|arg_key|arg_value)\b[^>]*\/?\s*>/gi, '');
}

function verifyChatNumbers(answer, options = {}) {
  const sources = evidence(options), unknown = [], issues = [];
  let precedingProse = '', sentenceIndex = 0;
  const check = (text, settings = {}) => {
    const result = checkSentence(text, sources, settings);
    unknown.push(...result.unknown);
    for (const rule of result.rules) issues.push({ rule, sentenceIndex,
      ...(rule === 'query.number' ? { numbers: [...new Set(result.unknown.map(token => token.value).filter(value => value != null && value.length <= 48))].slice(0, 8) } : {}),
      ...(result.scopeIndexes.length ? { scopeIndexes: result.scopeIndexes.slice(0, 8) } : {}) });
    sentenceIndex++;
  };
  for (const block of blocks(String(answer || ''))) {
    if (block.kind === 'code' && !codeHasFinancialContext(block, precedingProse)) continue;
    if (block.kind === 'mermaid') {
      const claim = diagramClaimText(block.text);
      check(claim.text, { diagram: claim.numeric, scenario: precedingScenario(precedingProse) });
    } else {
      for (const chunk of proseChunks(block.text)) if (chunk.text.trim()) check(chunk.text, { scenario: chunk.scenario });
      if (block.kind === 'prose' && block.text.trim()) precedingProse = block.text;
    }
  }
  return { valid: issues.length === 0,
    unsupportedNumbers: [...new Set(unknown.map(token => token.value ?? token.raw))], issues: issues.slice(0, 32),
    scenarioInputs: [...sources.scenarioInputs] };
}
function scopedResponseProse(answer, options = {}) {
  const sources = evidence(options);
  return blocks(String(answer || '')).filter(block => block.kind === 'prose')
    .flatMap(block => proseChunks(stripPseudoToolProtocol(block.text))).map(chunk => checkSentence(chunk.text, sources, { scenario: chunk.scenario }))
    .filter(result => !result.rules.length && (result.scopeIndexes.length || result.calculationEvidence)).map(result => result.text.trim()).filter(Boolean);
}
function assertResponseEvidence(answer, options = {}) {
  const result = verifyChatNumbers(answer, options);
  if (!result.valid) {
    const error = new AiError('答复中的数字、排名、数量或范围尚未得到本轮证据支持，请纠正对应结论。', 502, 'AI_QUERY_CLAIM_MISMATCH');
    // No raw sentence, field label, quote, expression or dynamic error text.
    error.validationDiagnostic = { issues: result.issues };
    throw error;
  }
  const sources = evidence(options);
  return blocks(String(answer || '')).map(block => block.kind === 'prose'
    ? normalizeResponseText(block.text, sources.datasets, sources.labels) : block.text).join('');
}

function sanitizeChatNumbers(answer, options = {}) {
  const original = String(answer || ''), sources = evidence(options), kept = [];
  let precedingProse = '';
  for (const block of blocks(original)) {
    if (block.kind === 'code') {
      if (!codeHasFinancialContext(block, precedingProse) || !checkSentence(block.text, sources).rules.length) kept.push(block.text);
      continue;
    }
    if (block.kind === 'mermaid') {
      const claim = diagramClaimText(block.text);
      if (!checkSentence(claim.text, sources, { diagram: claim.numeric, scenario: precedingScenario(precedingProse) }).rules.length) kept.push(block.text);
      continue;
    }
    // Preserve valid rows and sentences instead of deleting an entire answer.
    const prose = stripPseudoToolProtocol(block.text);
    kept.push(proseChunks(prose).map(chunk => {
      if (!chunk.text.trim()) return chunk.text;
      const result = checkSentence(chunk.text, sources, { scenario: chunk.scenario });
      return result.rules.length ? '' : result.text;
    }).join(''));
    if (prose.trim()) precedingProse = prose;
  }
  let text = kept.join('').replace(/\n{3,}/g, '\n\n').trim();
  // A table whose body was rejected must not leave a misleading empty header.
  text = text.replace(/(^|\n)(\|[^\n]+\|\n\|[\s:|\-]+\|)(?=\n(?:\n|[^|])|$)/g, '$1');
  return { answer: text, changed: text !== original.trim(), ...verifyChatNumbers(text, options) };
}

function buildPublishedNumberFacts(datasets = [], { language = 'zh' } = {}) {
  const english = language === 'en', parts = [];
  const sources = evidence({ datasets });
  const safeText = (text, fallback = '') => unsupported(String(text), sources).length ? fallback : String(text);
  const displayLabel = column => safeText(english ? String(column.key).replace(/([a-z])([A-Z])/g, '$1 $2') : column.label || column.key,
    english ? 'value' : '保存数值');
  for (const dataset of datasets.slice(0, 4)) {
    const columns = (dataset.columns || []).filter(column => NUMERIC_TYPES.has(column.type));
    const identities = (dataset.columns || []).filter(column => ['text', 'date'].includes(column.type));
    const rows = [];
    for (const row of (dataset.rows || []).slice(0, 4)) {
      const fields = columns.filter(column => normalizedNumber(row[column.key]) != null)
        .sort((a, b) => Number(normalizedNumber(row[a.key]) === '0') - Number(normalizedNumber(row[b.key]) === '0'))
        .slice(0, 6).map(column => `${displayLabel(column)} ${row[column.key]}`);
      if (!fields.length) continue;
      const identity = identities.map(column => row[column.key]).filter(value => typeof value === 'string' && value.length <= 100
        && (!english || !/[\u4e00-\u9fff]/.test(value))).slice(0, 2).join(' · ');
      const safeIdentity = safeText(identity);
      rows.push(`${safeIdentity ? safeIdentity + '：' : ''}${fields.join(english ? ', ' : '，')}`);
    }
    if (!rows.length) continue;
    const title = english ? 'Published figures' : safeText(dataset.title || '已保存记录', '已保存记录');
    parts.push(`${title}：${rows.join(english ? '; ' : '；')}。`);
  }
  return parts.join('\n\n');
}

module.exports = { verifyChatNumbers, sanitizeChatNumbers, buildPublishedNumberFacts, normalizedNumber,
  assertResponseEvidence, verifyResponseEvidence: verifyChatNumbers, sanitizeResponseEvidence: sanitizeChatNumbers,
  createResponseEvidence, createScopedAmountEvidence, publishedEvidence, numberTokens, responseEvidenceDatasets, scopedResponseProse,
  recordAmountLiterals };
