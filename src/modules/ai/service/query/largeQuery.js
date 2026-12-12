'use strict';

const crypto = require('crypto');
const { AiError } = require('../core/errors');
const { resolveSecret } = require('../../../../common/utils/secretGuard');

const MAX_RANGE_DAYS = 3653;
const MAX_CURSOR_OFFSET = 100000;
const CURSOR_TTL_MS = 15 * 60 * 1000;
const RESOLUTIONS = Object.freeze(['auto', 'detail', 'month', 'year']);
const TEMPORAL_DATASETS = Object.freeze(['finance-monthly', 'finance-daily', 'card-monthlyConsumption',
  'card-repayments', 'card-bills', 'budget-plans', 'todo-events', 'work-salary', 'asset-snapshots', 'asset-registers', 'fund-history']);
let signingKey;
const key = () => signingKey || (signingKey = crypto.createHash('sha256').update(resolveSecret('SHARE_TOKEN_SECRET', { fallbackTo: 'JWT_SECRET' })).digest());
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hmac = value => crypto.createHmac('sha256', key()).update(value).digest('hex');
// Per-read IDs, display size and prose are not effective SQL parameters. All
// remaining arguments (including future selectors and the resolved cardId) are
// bound, not just the historical direction/text subset. The caller must pass
// server-resolved selectors; an utterance/cardRef alone cannot prove a card.
const NON_QUERY_ARGS = new Set(['queryId', 'cursor', 'limit', 'limitExplicit', 'filterExplicit', 'message', 'queryNotice', 'cardRef',
  // Validated routing aliases are already represented by datasetId/scope. They
  // disappear in finance reader preparation and reappear in fitQueryWindow.
  'domain', 'domains', 'startDate', 'endDate', 'cursorApplied']);
function canonical(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(canonical);
  // structuredClone/provider projections can create records in another realm
  // (notably Jest's VM). Their Object.prototype is not === this realm's one.
  // Accept plain JSON records by prototype shape, including null-prototype
  // records; keep class instances, dates and other non-JSON values rejected.
  if (value && typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    if (prototype === null || Object.getPrototypeOf(prototype) === null && prototype.constructor?.name === 'Object')
      return Object.fromEntries(Object.keys(value).sort().filter(name => value[name] !== undefined)
        .map(name => [name, canonical(value[name])]));
  }
  throw new TypeError('Query bindings must contain JSON values');
}
function effectiveQueryBinding(input, resolution) {
  const args = Object.fromEntries(Object.entries(input).filter(([name, value]) => !NON_QUERY_ARGS.has(name) && value !== undefined));
  return digest(canonical({ ...args, datasetId: input.datasetId, scope: input.scope,
    requestedScope: input.requestedScope || { startDate: input.scope.startDate, endDate: input.scope.endDate },
    resolution, direction: input.direction || 'both', filter: input.filter || '', sort: input.sort || 'dateDesc',
    groupBy: input.groupBy || null, cardId: input.cardId || null, cardTypes: [...(input.cardTypes || [])].sort() }));
}
// Keep the original binding byte-for-byte for stateless v1 cursor compatibility.
function legacyBinding(input, resolution) {
  return digest({ datasetId: input.datasetId, scope: input.scope,
    requestedScope: input.requestedScope || null, resolution, direction: input.direction || 'both',
    filter: input.filter || '', sort: input.sort || 'dateDesc', groupBy: input.groupBy || null,
    cardTypes: [...(input.cardTypes || [])].sort() });
}
function decodeCursor(cursor, timestamp) {
  if (typeof cursor !== 'string' || cursor.length > 2048) throw invalid();
  const parts = cursor.split('.');
  if (parts.length !== 3 || parts[0] !== 'lq1' || !/^[A-Za-z0-9_-]+$/.test(parts[1]) || !/^[A-Za-z0-9_-]{43}$/.test(parts[2])) throw invalid();
  const expected = crypto.createHmac('sha256', key()).update(parts[0] + '.' + parts[1]).digest();
  const signature = Buffer.from(parts[2], 'base64url');
  if (signature.length !== expected.length || signature.toString('base64url') !== parts[2] || !crypto.timingSafeEqual(signature, expected)) throw invalid();
  let data;
  try { data = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')); } catch (_) { throw invalid(); }
  const fields = data?.v === 1 ? 'binding,expiresAt,offset,owner,v' : 'binding,expiresAt,generation,issuedAt,offset,owner,v';
  if (!data || Object.keys(data).sort().join(',') !== fields || ![1, 2].includes(data.v)
    || !/^[a-f0-9]{64}$/.test(data.owner) || !/^[a-f0-9]{64}$/.test(data.binding)
    || !Number.isSafeInteger(data.offset) || data.offset < 1 || data.offset > MAX_CURSOR_OFFSET
    || !Number.isSafeInteger(data.expiresAt)
    || timestamp != null && (data.expiresAt <= timestamp || data.expiresAt > timestamp + CURSOR_TTL_MS)
    || data.v === 2 && (!/^[a-f0-9]{32}$/.test(data.generation) || !Number.isSafeInteger(data.issuedAt)
      || data.issuedAt < 0 || data.expiresAt !== data.issuedAt + CURSOR_TTL_MS
      || timestamp != null && data.issuedAt > timestamp)) throw invalid();
  return data;
}
const invalid = () => new AiError('查询续查凭据无效、已过期或范围已改变，请重新查询第一页', 400, 'AI_QUERY_CURSOR_INVALID');
const stamp = now => new Date(now == null ? Date.now() : now).getTime();
const isNextPageRequest = text => /^(?:请|继续|接着)?\s*(?:查看|看|读取)?\s*(?:下一页|next\s+page)[\s?？。!！]*$/i.test(String(text || '').trim());

function resolveResolution(input) {
  const wanted = input.resolution == null ? 'auto' : input.resolution;
  if (!RESOLUTIONS.includes(wanted)) throw new AiError('查询粒度必须是auto/detail/month/year', 400, 'AI_TOOL_ARGUMENT_INVALID');
  const temporal = TEMPORAL_DATASETS.includes(input.datasetId);
  if (!temporal && ['month', 'year'].includes(wanted)) throw new AiError('此数据集不支持时间聚合，请使用明细查询', 400, 'AI_TOOL_ARGUMENT_INVALID');
  if (input.datasetId === 'finance-monthly' && wanted === 'detail') return 'month';
  if (wanted !== 'auto') return wanted;
  if (input.datasetId === 'finance-monthly') return monthCount(input.scope) > 50 ? 'year' : 'month';
  const large = rangeDays(input.scope) >= 366;
  const rankedDays = input.datasetId === 'finance-daily' && ['incomeDesc', 'expenseDesc'].includes(input.sort);
  if (temporal && large && !rankedDays && !(input.datasetId === 'card-monthlyConsumption' && input.groupBy === 'card'))
    return monthCount(input.scope) > 50 ? 'year' : 'month';
  return 'detail';
}
function rangeDays(scope) {
  return (Date.parse(scope?.endDate) - Date.parse(scope?.startDate)) / 86400000;
}
function monthCount(scope) {
  if (!scope) return 0;
  const [sy, sm] = scope.startDate.split('-').map(Number);
  const [ey, em] = scope.endDate.split('-').map(Number);
  return (ey - sy) * 12 + em - sm + 1;
}
function planQuery(input, userId, now = new Date()) {
  const validDate = text => typeof text === 'string' && /^20\d{2}-\d{2}-\d{2}$/.test(text)
    && Number.isFinite(Date.parse(text)) && new Date(text + 'T00:00:00Z').toISOString().slice(0, 10) === text;
  if (!userId || !input?.scope || !validDate(input.scope.startDate) || !validDate(input.scope.endDate)
    || !Number.isFinite(rangeDays(input.scope)) || rangeDays(input.scope) < 0 || rangeDays(input.scope) > MAX_RANGE_DAYS)
    throw new AiError('查询日期须真实有效，单次完整范围最多十年', 400, 'AI_SCOPE_INVALID');
  const resolution = resolveResolution(input);
  const explicitLimit = input.limitExplicit == null ? Object.hasOwn(input, 'limit') && input.limit != null : input.limitExplicit;
  // 2026-11-17（上下文压缩）：**逐笔明细类**数据集的默认展示条数 20 → 100（一次取全）。
  // 原来 63 笔流水要分 4 页读，回执在上下文里累积到 ~29KB，还多 3 次往返；
  // 一次取全（≤100 行 ≈ 25KB）字节更少、往返更少，且每行的行级证据都还在。
  // 聚合类（分类/日/月汇总）保持 20 不变——它们的「行」是分组，不是逐笔。
  // 模型**显式**传 limit 时仍按 1~50 校验（工具契约不变），只有「不传 limit」走默认全量。
  const DETAIL_DEFAULT_LIMIT = 100;
  const DETAIL_ROW_DATASETS = new Set(['finance-transactions', 'card-transactions']);
  const limit = explicitLimit ? input.limit : resolution !== 'detail' ? 50
    : DETAIL_ROW_DATASETS.has(input.datasetId) ? DETAIL_DEFAULT_LIMIT : input.limit || 20;
  if (!Number.isInteger(limit) || limit < 1 || (explicitLimit && limit > 50) || (!explicitLimit && limit > DETAIL_DEFAULT_LIMIT))
    throw new AiError('查询展示条数须为1至50', 400, 'AI_TOOL_ARGUMENT_INVALID');
  // A cursor authorizes no new scope. Page size can change; the whole effective
  // query cannot. A random first-read generation prevents equal initial reads
  // (even at the same clock instant) becoming one compaction sequence.
  let binding;
  try { binding = effectiveQueryBinding(input, resolution); } catch (_) { throw invalid(); }
  const owner = hmac(String(userId));
  const timestamp = stamp(now);
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw invalid();
  let offset = 0, expiresAt = timestamp + CURSOR_TTL_MS, cursorVersion = 2;
  let generation = crypto.randomBytes(16).toString('hex'), issuedAt = timestamp;
  if (input.cursor != null) {
    const data = decodeCursor(input.cursor, timestamp);
    if (data.owner !== owner || data.binding !== (data.v === 1 ? legacyBinding(input, resolution) : binding)) throw invalid();
    offset = data.offset; expiresAt = data.expiresAt; cursorVersion = data.v;
    binding = data.binding;
    generation = data.v === 2 ? data.generation : null;
    issuedAt = data.v === 2 ? data.issuedAt : null;
  }
  return { resolution, offset, limit, binding, owner, expiresAt, cursorVersion, generation, issuedAt,
    isLargeRange: rangeDays(input.scope) >= 366 };
}
function pageInfo(plan, matchedRowCount, returnedRowCount, asOf) {
  if (!Number.isSafeInteger(plan?.offset) || plan.offset < 0 || plan.offset > MAX_CURSOR_OFFSET
    || !Number.isSafeInteger(plan.limit) || plan.limit < 1 || plan.limit > 100)
    throw new AiError('查询分页数量无效，请重新查询', 503, 'AI_READ_INVALID_COUNT');
  if (matchedRowCount === null && Number.isSafeInteger(returnedRowCount) && returnedRowCount >= 0 && returnedRowCount <= plan.limit)
    return { offset: plan.offset, limit: plan.limit, hasMore: false, nextCursor: null };
  if (!Number.isSafeInteger(matchedRowCount) || matchedRowCount < 0 || !Number.isSafeInteger(returnedRowCount)
    || returnedRowCount < 0 || returnedRowCount > plan.limit || plan.offset > matchedRowCount
    || plan.offset + returnedRowCount > matchedRowCount)
    throw new AiError('查询分页数量无效，请重新查询', 503, 'AI_READ_INVALID_COUNT');
  const nextOffset = plan.offset + returnedRowCount;
  const hasMore = nextOffset < matchedRowCount;
  let nextCursor = null;
  if (hasMore) {
    if (!returnedRowCount || nextOffset > MAX_CURSOR_OFFSET) throw new AiError('明细续查超过受控容量，请使用时间聚合或进一步筛选', 400, 'AI_QUERY_PAGE_LIMIT');
    const data = { v: plan.cursorVersion || 1, owner: plan.owner, binding: plan.binding,
      offset: nextOffset, expiresAt: plan.expiresAt,
      ...(plan.cursorVersion === 2 ? { generation: plan.generation, issuedAt: plan.issuedAt } : {}) };
    const content = Buffer.from(JSON.stringify(data)).toString('base64url');
    const signature = crypto.createHmac('sha256', key()).update('lq1.' + content).digest('base64url');
    nextCursor = 'lq1.' + content + '.' + signature;
  }
  return { offset: plan.offset, limit: plan.limit, hasMore, nextCursor };
}

// Outbound-only sidecar. Do not add it to the strict persisted queryMeta/page
// contract. Main calls after effective reader args and actual selectors are
// known, and attaches the result to a cloned dataset.compactionIdentity.
// No cursor/generation proof means no fold (including stateless legacy v1).
function pageCompactionIdentity(effectiveInput, userId, { queryMeta, conversationId, bindings = null, now = new Date() } = {}) {
  try {
    const meta = queryMeta, page = meta?.page;
    if (!userId || typeof conversationId !== 'string' || !conversationId || !meta || meta.version !== 1
      || meta.datasetId !== effectiveInput?.datasetId || !meta.filters || typeof meta.filters.text !== 'string'
      || typeof meta.filters.direction !== 'string' || typeof meta.sort !== 'string'
      || !['detail', 'month', 'year'].includes(meta.resolution)
      || !meta.requestedScope || !meta.effectiveScope || !effectiveInput.scope
      || meta.effectiveScope.startDate !== effectiveInput.scope.startDate || meta.effectiveScope.endDate !== effectiveInput.scope.endDate
      || meta.sort !== (effectiveInput.sort || 'dateDesc') || meta.filters.text !== (effectiveInput.filter || '')
      || meta.filters.direction !== (effectiveInput.direction || 'both')
      || (meta.groupBy || null) !== (effectiveInput.groupBy || null)
      || digest(canonical([...(meta.filters.cardTypes || [])].sort())) !== digest(canonical([...(effectiveInput.cardTypes || [])].sort()))
      || !page || !Number.isSafeInteger(page.offset) || page.offset < 0 || page.offset > MAX_CURSOR_OFFSET
      || !Number.isSafeInteger(page.limit) || page.limit < 1 || page.limit > 100
      || !Number.isSafeInteger(meta.returnedRowCount) || meta.returnedRowCount < 1 || meta.returnedRowCount > page.limit
      || !Number.isSafeInteger(meta.matchedRowCount) || page.offset + meta.returnedRowCount > meta.matchedRowCount
      || typeof page.hasMore !== 'boolean' || page.hasMore !== (page.offset + meta.returnedRowCount < meta.matchedRowCount)
      || page.hasMore !== (typeof page.nextCursor === 'string') || !page.hasMore && page.nextCursor !== null
      || effectiveInput.datasetId.startsWith('card-') && (!Object.hasOwn(effectiveInput, 'cardId')
        || effectiveInput.cardId !== null && (typeof effectiveInput.cardId !== 'string' || !effectiveInput.cardId))) return null;
    const requested = effectiveInput.requestedScope || { startDate: effectiveInput.scope.startDate, endDate: effectiveInput.scope.endDate };
    if (meta.requestedScope.startDate !== requested.startDate || meta.requestedScope.endDate !== requested.endDate) return null;
    const timestamp = stamp(now);
    if (!Number.isSafeInteger(timestamp)) return null;
    const proof = decodeCursor(page.offset === 0 ? page.nextCursor : effectiveInput.cursor, timestamp);
    const binding = effectiveQueryBinding(effectiveInput, meta.resolution);
    const owner = hmac(String(userId));
    if (proof.v !== 2 || proof.owner !== owner || proof.binding !== binding
      || proof.offset !== (page.offset === 0 ? meta.returnedRowCount : page.offset)) return null;
    if (page.hasMore) {
      const next = decodeCursor(page.nextCursor, timestamp);
      if (next.v !== 2 || next.owner !== owner || next.binding !== binding || next.generation !== proof.generation
        || next.issuedAt !== proof.issuedAt || next.expiresAt !== proof.expiresAt
        || next.offset !== page.offset + meta.returnedRowCount) return null;
    }
    const sequenceId = 'lqs2_' + hmac(JSON.stringify(canonical({ binding, owner, conversationId, bindings,
      generation: proof.generation, issuedAt: proof.issuedAt })));
    const identity = { version: 2, sequenceId, offset: page.offset, returnedRowCount: meta.returnedRowCount,
      metadataFingerprint: digest(canonical(meta)) };
    return { ...identity, signature: hmac(JSON.stringify(identity)) };
  } catch (_) { return null; }
}

function verifyPageCompactionIdentity(identity, queryMeta) {
  try {
    if (!identity || Object.keys(identity).sort().join(',') !== 'metadataFingerprint,offset,returnedRowCount,sequenceId,signature,version'
      || identity.version !== 2 || !/^lqs2_[a-f0-9]{64}$/.test(identity.sequenceId)
      || !/^[a-f0-9]{64}$/.test(identity.signature)
      || identity.offset !== queryMeta?.page?.offset || identity.returnedRowCount !== queryMeta?.returnedRowCount
      || identity.metadataFingerprint !== digest(canonical(queryMeta))) return false;
    const { signature, ...unsigned } = identity;
    // Reconstruct canonical field order, not the caller's property insertion order.
    const expected = hmac(JSON.stringify({ version: unsigned.version, sequenceId: unsigned.sequenceId,
      offset: unsigned.offset, returnedRowCount: unsigned.returnedRowCount, metadataFingerprint: unsigned.metadataFingerprint }));
    return crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'));
  } catch (_) { return false; }
}

module.exports = { MAX_RANGE_DAYS, MAX_CURSOR_OFFSET, CURSOR_TTL_MS, RESOLUTIONS, TEMPORAL_DATASETS,
  rangeDays, monthCount, resolveResolution, planQuery, pageInfo, isNextPageRequest,
  pageCompactionIdentity, verifyPageCompactionIdentity };
