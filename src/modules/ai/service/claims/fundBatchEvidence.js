const { AiError } = require('../core/errors');
const { canonical, moneyLiterals } = require('./v3Evidence');
const { classifyCurrentTurn } = require('../conversation/currentTurnIntent');
const { hasUnsupportedBusinessCurrency } = require('../business/businessCurrencyEvidence');

function invalid(rule, index = null) {
  const error = new AiError('基金收益须逐项对应本轮的基金、日期和金额；歧义时请补充明确原话。', 400, 'AI_AMOUNT_NOT_EXPLICIT');
  Object.defineProperty(error, 'validationDiagnostic', { value: { stage: 'fund-evidence', issues: [{
    path: index == null ? 'proposal.fields.entries' : `proposal.fields.entries[${index}]`, rule,
  }] } });
  throw error;
}

function fundSourcePairs(message, entities = []) {
  if (typeof message !== 'string' || !message.trim() || message.length > 1500) invalid('fund.sourceScope');
  const dates = [...message.matchAll(/20\d{2}-\d{2}-\d{2}/g)];
  if (!dates.length || dates.length > 31) invalid('fund.sourcePair');
  const pairs = [], seen = new Set();
  for (const [index, match] of dates.entries()) {
    const date = match[0], instant = new Date(`${date}T00:00:00Z`);
    if (!Number.isFinite(instant.getTime()) || instant.toISOString().slice(0, 10) !== date || seen.has(date)) invalid('fund.sourcePair', index);
    seen.add(date);
    const start = match.index + date.length;
    const end = dates[index + 1]?.index ?? message.length;
    const suffix = message.slice(start, end).replace(/[\s,，;；|]+$/, '').trim();
    // A date and one monetary literal form an entry. Do not choose between a
    // principal and a return, or between two amounts on the same dated segment.
    if (hasUnsupportedBusinessCurrency(suffix) || /本金|买入|申购|余额|总额|合计|如果|假设|例如|示例|(?:不要|别|取消)登记/.test(suffix)) invalid('fund.sourcePair', index);
    const tokens = [...moneyLiterals(suffix, entities)];
    if (tokens.length !== 1) invalid('fund.sourcePair', index);
    const amount = tokens[0];
    // A set alone cannot prove uniqueness when equal amounts appear twice.
    const occurrences = suffix.replace(/\d[\d,]*(?:\.\d+)?|[零〇一二两三四五六七八九十百千万亿]+(?:点[零〇一二两三四五六七八九]+)?/g, '§').match(/§/g) || [];
    if (occurrences.length !== 1) invalid('fund.sourcePair', index);
    pairs.push({ date, amount, quote: message.slice(match.index, end).trim() });
  }
  return pairs;
}

function validateFundBatchSource(entries, { message, sourceTurn, userTurns, entities = [], fundId = null, funds = [] } = {}) {
  if (!Number.isInteger(sourceTurn) || typeof userTurns?.[sourceTurn] !== 'string' || typeof message !== 'string'
    || classifyCurrentTurn(userTurns[sourceTurn]).businessMessage !== message) invalid('fund.sourceScope');
  if (!Array.isArray(entries) || !entries.length || entries.length > 31) invalid('fund.batchCoverage');
  const named = funds.filter(fund => typeof fund?.name === 'string' && fund.name.length > 1 && message.includes(fund.name));
  if (fundId != null && (named.length !== 1 && funds.length > 1 || named.length === 1 && named[0].id !== fundId)) invalid('fund.sourceScope');
  const pairs = fundSourcePairs(message, entities);
  if (entries.length !== pairs.length) invalid('fund.batchCoverage');
  const seen = new Set();
  return entries.map((entry, index) => {
    if (!entry || typeof entry.date !== 'string' || typeof entry.amount !== 'string' || !/^[+-]?\d+(?:\.\d{1,4})?$/.test(entry.amount)
      || seen.has(entry.date)) invalid('fund.sourcePair', index);
    seen.add(entry.date);
    const pair = pairs.find(item => item.date === entry.date);
    if (!pair || canonical(entry.amount) !== pair.amount) invalid('fund.sourcePair', index);
    return { date: entry.date, amount: entry.amount, evidence: { sourceTurn, quote: pair.quote } };
  });
}

module.exports = { fundSourcePairs, validateFundBatchSource };
