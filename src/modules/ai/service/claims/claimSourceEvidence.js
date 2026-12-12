const { canonical, literalNumber } = require('./v3Evidence');

const catalogs = new WeakSet(), snapshots = new WeakMap();
const MAX_SOURCES = 16, MAX_SOURCE_LENGTH = 1500;
const validDate = value => typeof value === 'string' && /^20\d{2}-\d{2}-\d{2}$/.test(value)
  && Number.isFinite(Date.parse(value + 'T00:00:00Z'))
  && new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) === value;

// SERVER-ONLY boundary: supply authenticated loader/root-state user rows, never
// model sources, summaries, assistant history or task field values. This factory
// cannot authenticate its caller. Build a new private catalog for each pipeline.
function createClaimSourceEvidence({ userSources = [] } = {}) {
  if (!Array.isArray(userSources) || userSources.length > MAX_SOURCES) throw new TypeError('Invalid user source catalog');
  const ids = new Map();
  const sources = userSources.map(source => {
    if (!source || source.role != null && source.role !== 'user'
      || typeof source.turnId !== 'string' || !source.turnId.trim() || source.turnId.length > 160
      || typeof source.text !== 'string' || !source.text.trim() || source.text.length > MAX_SOURCE_LENGTH
      || !validDate(source.sourceDate)) throw new TypeError('Invalid user source');
    const previous = ids.get(source.turnId);
    if (previous && (previous.text !== source.text || previous.sourceDate !== source.sourceDate))
      throw new TypeError('Conflicting user source');
    const row = Object.freeze({ text: source.text, sourceDate: source.sourceDate });
    ids.set(source.turnId, row);
    return row;
  });
  const catalog = Object.freeze({});
  catalogs.add(catalog);
  snapshots.set(catalog, Object.freeze(sources));
  return catalog;
}
// Optional diagnostics only; the catalog itself serializes to {}. Never publish
// source text, credentials, internal turn IDs or additional model source markers.
function publicClaimSourceEvidence(catalog) {
  return Object.freeze({ userSourceCount: catalogs.has(catalog) ? snapshots.get(catalog).length : 0 });
}

const NUMERAL = '[负正+-]?(?:\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?(?:[万亿千百])?|[零〇一二两三四五六七八九十百千万亿]+(?:点[零〇一二两三四五六七八九\\d]+)?)';
const UNITS = '(?:元|块|人民币|CNY|USD|EUR|HKD|GBP|JPY|笔|个|次|张|期|条|%|％)';
const numericLiteral = new RegExp('^(' + NUMERAL + ')(?:\\s*' + UNITS + ')?$', 'i');
const numeralBoundary = /[\d.零〇一二两三四五六七八九十百千万亿点]/;
function validToken(text, token) {
  return token && Number.isInteger(token.index) && Number.isInteger(token.end)
    && token.index >= 0 && token.end > token.index && token.end <= text.length
    && typeof token.raw === 'string' && text.slice(token.index, token.end) === token.raw;
}
function literalToken(text, token) {
  if (!validToken(text, token) || typeof token.value !== 'string') return false;
  const match = numericLiteral.exec(token.raw);
  if (!match || numeralBoundary.test(text[token.index - 1] || '') || numeralBoundary.test(text[token.end] || '')) return false;
  const raw = match[1].normalize('NFKC');
  const value = raw.includes(',') ? canonical(raw.replace(/,/g, '')) : literalNumber(raw);
  return value != null && value === token.value;
}

// Attribution is a small, anchored input-quotation grammar, NOT a bag of role
// keywords. No object/currency/ledger predicate is permitted outside the quote.
const chineseAttribution = /^(?:根据)?(?:你|您|用户)(?:的)?(?:之前|此前|先前|以前|曾经|曾|原先)?(?:提供|输入|给出|写下|写道|说|提到)(?:过)?(?:的(?:原话|原文|原始输入|内容|信息))?(?:是|为)?\s*[:：]\s*$/;
const chineseInput = /^(?:根据)?(?:你|您|用户)的(?:之前的|此前的|先前的|原始|原来|历史)?(?:输入|原话|原文|消息)(?:是|为)?\s*[:：]\s*$/;
const englishAttribution = /^(?:you|the user)\s+(?:(?:previously|earlier|originally)\s+)?(?:provided|entered|wrote|said|stated)(?:\s+(?:this|the following|the original input|the following input))?\s*:\s*$/i;
const englishInput = /^(?:according to\s+)?your\s+(?:previous|earlier|original)\s+(?:input|message|words)(?:\s+(?:was|were))?\s*:\s*$/i;
function attributed(prefix, sourceDate) {
  let text = prefix.trimStart();
  const date = /^(?:(?:在|于)\s*|(on)\s+)?(20\d{2}-\d{2}-\d{2})\s*/i.exec(text);
  if (date) {
    if (date[2] !== sourceDate) return false;
    text = text.slice(date[0].length);
  }
  return chineseAttribution.test(text) || chineseInput.test(text) || englishAttribution.test(text) || englishInput.test(text);
}
const quotes = Object.freeze([['“', '”'], ['「', '」'], ['『', '』'], ['"', '"']]);
const terminator = /^[\s。.!！？?]*$/;

// Returns authorized semantic-role spans, never a numeric whitelist or ledger
// truth. Initial scope is ONE exact FULL-source quote with complete attribution;
// free paraphrases, partial quotes, external rebinding and mixed clauses fail
// closed. Quote contents may say “已登记”: that remains only the user's input.
function claimTokenEvidence(sentence, token, catalog) {
  if (typeof sentence !== 'string' || !catalogs.has(catalog) || !literalToken(sentence, token)) return [];
  for (const source of snapshots.get(catalog)) {
    if (/["“”「」『』]/.test(source.text)) continue; // Nested quotation is outside this first scope.
    for (const [open, close] of quotes) {
      const quote = open + source.text + close, start = sentence.indexOf(quote);
      if (start < 0) continue;
      const index = start + open.length, end = index + source.text.length;
      if (token.index < index || token.end > end || !attributed(sentence.slice(0, start), source.sourceDate)
        || !terminator.test(sentence.slice(end + close.length))) continue;
      return [Object.freeze({ role: 'user-source', index, end })];
    }
  }
  return [];
}

// Enumerated hypothetical ACTION, not a generic “if” financial condition. Only
// one pending-review draft is authorized. Any saved/current fact, monetary unit,
// extra predicate or numeric condition is outside these complete templates.
const chineseSuggestion = /^(\s*(?:如果|若|如)(?:你|您)?(?:需要|愿意|有需要|想要)\s*[，,]?\s*(?:可以|可)\s*(?:为(?:你|您))?\s*)(生成|准备)\s*((?:1|一)\s*条)\s*待(?:你)?(?:核对|确认)(?:的)?草稿\s*[。.!！？?]?\s*$/;
const englishSuggestion = /^(\s*if\s+(?:needed|desired|you\s+(?:need|want)(?:\s+it)?)\s*,?\s*(?:(?:I|we|you)\s+)?(?:can|could)\s+)(generate|prepare)\s*((?:1|one))\s+(?:pending[- ]review|unconfirmed)\s+draft\s*[.!?]?\s*$/i;
function suggestionTokenEvidence(sentence, token) {
  if (typeof sentence !== 'string' || !validToken(sentence, token) || token.value !== '1') return [];
  const match = chineseSuggestion.exec(sentence) || englishSuggestion.exec(sentence);
  if (!match) return [];
  const start = match[1].length, count = sentence.indexOf(match[3], start + match[2].length);
  const numeral = /^(?:1|一|one)/i.exec(match[3])[0];
  // Chinese numberTokens may include 条; Arabic/English tokens contain just the numeral.
  if (token.index !== count || token.end !== count + numeral.length && token.end !== count + match[3].length) return [];
  return [Object.freeze({ role: 'suggestion', index: start, end: sentence.trimEnd().replace(/[。.!！？?]$/, '').length })];
}

module.exports = { createClaimSourceEvidence, publicClaimSourceEvidence, claimTokenEvidence, suggestionTokenEvidence };
