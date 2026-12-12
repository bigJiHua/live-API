'use strict';

const { verifyPageCompactionIdentity, MAX_CURSOR_OFFSET } = require('../query/largeQuery');

// 2026-11-19：删除死常量 PLACEHOLDER_PREFIX——折叠实际改用 dataset.compaction.note
// 的结构化说明（见 compactToolReceipts），该常量全仓无引用。
// Soft compaction target, not a provider transport limit. Main measures the
// fully adapted request (tools, thinking fields, etc.) and enforces its hard cap.
const REQUEST_BYTE_BUDGET = 96 * 1024;
const record = value => value && typeof value === 'object' && !Array.isArray(value);
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (record(value)) return Object.fromEntries(Object.keys(value).sort().map(name => [name, canonical(value[name])]));
  return value;
}
const fingerprint = value => JSON.stringify(canonical(value));
const validDate = value => typeof value === 'string' && /^20\d{2}-\d{2}-\d{2}$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) === value;
const validRange = value => record(value) && validDate(value.startDate) && validDate(value.endDate)
  && value.startDate <= value.endDate;
// A paged row window is not an error/partial envelope. Failed or partially
// completed tool executions, however, cannot participate in a sequence fold.
function failed(value) {
  return !record(value) || value.status != null && !['ok', 'success'].includes(value.status)
    || value.error != null || value.errors != null || value.partial === true || value.incomplete === true
    || value.ok === false || value.success === false;
}
function parseReceipt(message) {
  if (message?.role !== 'tool' || typeof message.content !== 'string') return null;
  try { return JSON.parse(message.content); } catch (_) { return null; }
}
function readReceipt(message, parsed) {
  if (failed(parsed) || !Array.isArray(parsed.datasets) || parsed.datasets.length !== 1) return null;
  const dataset = parsed.datasets[0], meta = dataset?.queryMeta, page = meta?.page;
  if (failed(dataset) || !record(meta) || !record(page) || meta.version !== 1
    || typeof dataset.datasetId !== 'string' || dataset.datasetId !== meta.datasetId
    || !/^q_[a-f0-9]{24}$/.test(meta.queryId || '')
    || !validRange(meta.effectiveScope) || !validRange(meta.requestedScope)
    || !record(meta.filters) || typeof meta.filters.direction !== 'string' || typeof meta.filters.text !== 'string'
    || typeof meta.sort !== 'string' || !meta.sort || !['detail', 'month', 'year'].includes(meta.resolution)
    || typeof meta.asOf !== 'string' || !Number.isFinite(Date.parse(meta.asOf))
    || meta.summaryComplete !== true || typeof meta.rankingComplete !== 'boolean' || meta.rowsComplete !== false
    || !Number.isSafeInteger(meta.matchedRowCount) || meta.matchedRowCount < 0
    || !Number.isSafeInteger(meta.returnedRowCount) || meta.returnedRowCount < 1
    || !Number.isSafeInteger(page.offset) || page.offset < 0 || page.offset > MAX_CURSOR_OFFSET
    || !Number.isSafeInteger(page.limit) || page.limit < 1 || page.limit > 100 || meta.returnedRowCount > page.limit
    || page.offset + meta.returnedRowCount > meta.matchedRowCount
    || typeof page.hasMore !== 'boolean' || page.hasMore !== (page.offset + meta.returnedRowCount < meta.matchedRowCount)
    || page.hasMore !== (typeof page.nextCursor === 'string') || !page.hasMore && page.nextCursor !== null
    || !verifyPageCompactionIdentity(dataset.compactionIdentity, meta)) return null;
  if (dataset.compacted === true) {
    if (Object.hasOwn(dataset, 'rows') || dataset.compaction?.version !== 1
      || dataset.compaction.rowsAvailability !== 'omitted' || dataset.compaction.rowsOmitted !== true
      || dataset.compaction.omittedRowCount !== meta.returnedRowCount) return null;
  } else if (dataset.compaction != null || !Array.isArray(dataset.rows) || dataset.rows.length !== meta.returnedRowCount) return null;
  const { queryId, asOf, returnedRowCount, returnedDateRange, page: ignoredPage,
    rowsComplete, rankingComplete, ...stableMeta } = meta;
  return { parsed, dataset, meta, offset: page.offset, rows: meta.returnedRowCount,
    sequenceKey: dataset.compactionIdentity.sequenceId, stableMeta: fingerprint(stableMeta) };
}

// Only complete, unique, contiguous observed pages starting with a proven
// first page may fold. Any duplicate, malformed, composite or failed receipt
// bearing the same sequence invalidates the entire group; no "dedup by offset".
function sequences(messages) {
  const groups = new Map(), blocked = new Set();
  for (let index = 0; index < messages.length; index += 1) {
    const parsed = parseReceipt(messages[index]);
    const identities = Array.isArray(parsed?.datasets) ? parsed.datasets.map(dataset => dataset?.compactionIdentity?.sequenceId)
      .filter(id => typeof id === 'string') : [];
    const receipt = readReceipt(messages[index], parsed);
    if (!receipt) { for (const id of identities) blocked.add(id); continue; }
    if (!groups.has(receipt.sequenceKey)) groups.set(receipt.sequenceKey, []);
    groups.get(receipt.sequenceKey).push({ index, ...receipt });
  }
  const valid = [];
  for (const [id, group] of groups) {
    if (blocked.has(id) || group.length < 3) continue;
    const sorted = [...group].sort((a, b) => a.offset - b.offset);
    if (sorted[0].offset !== 0 || new Set(sorted.map(item => item.offset)).size !== sorted.length
      || sorted.some(item => item.stableMeta !== sorted[0].stableMeta)) continue;
    if (sorted.slice(0, -1).some((item, i) => !item.meta.page.hasMore
      || item.offset + item.rows !== sorted[i + 1].offset)) continue;
    valid.push(sorted);
  }
  return valid;
}

// View-only omission. Keep original tool_call_id/name/provider extensions and
// every receipt/dataset/queryMeta field. In particular never replace rows with
// [] (which would falsely claim an empty read), change status, or zero counts.
// Main retains raw readDatasets/evidence. Calculations requiring omitted rows
// still need a raw-data re-read or a server calculation; summaries are no new
// server evidence and are not a substitute for arbitrary row-level arithmetic.
function foldMessages(messages, receipts, reason) {
  let out = messages;
  for (const receipt of receipts) {
    if (receipt.dataset.compacted === true) continue;
    const { rows, ...dataset } = receipt.dataset;
    const folded = { ...dataset, compacted: true, compaction: { version: 1, rowsOmitted: true,
      rowsAvailability: 'omitted', omittedRowCount: rows.length, reason,
      note: '该页明细已折叠以节省上下文，并非空数据；原查询元数据和服务端汇总保留。若计算或引用需要本页原始行，请重新读取原始明细或请求服务端计算，不能把未展示的行当作零。' } };
    const replacement = { ...messages[receipt.index], content: JSON.stringify({ ...receipt.parsed, datasets: [folded] }) };
    if (Buffer.byteLength(JSON.stringify(replacement)) >= Buffer.byteLength(JSON.stringify(messages[receipt.index]))) continue;
    if (out === messages) out = [...messages];
    out[receipt.index] = replacement;
  }
  return out;
}

function compactToolReceipts(messages) {
  if (!Array.isArray(messages) || messages.length < 3) return messages;
  return foldMessages(messages, sequences(messages).flatMap(group => group.slice(1, -1)), 'middle-pages');
}

// Backward-compatible exports, now count the full serialized message envelope
// by default. A synchronous measure(messages) callback must measure the actual
// adapted full provider body; computeBody(messages) can return that body instead.
function compactedBytes(messages, options = {}) {
  if (typeof options === 'function') options = { measure: options };
  let bytes;
  if (typeof options.measure === 'function') bytes = options.measure(messages);
  else bytes = Buffer.byteLength(JSON.stringify(typeof options.computeBody === 'function' ? options.computeBody(messages) : messages || []));
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new TypeError('Request measurement must return a nonnegative byte count');
  return bytes;
}
function compactToBudget(messages, budget = REQUEST_BYTE_BUDGET, options = {}) {
  if (record(budget)) { options = budget; budget = options.budget ?? REQUEST_BYTE_BUDGET; }
  if (!Number.isSafeInteger(budget) || budget < 0) throw new TypeError('Request byte budget must be a nonnegative integer');
  if (!Array.isArray(messages)) return messages;
  let out = compactToolReceipts(messages);
  // Provider adapters can duplicate/transform content: only accept reductions
  // according to the caller's full-body measurement, not a content-only guess.
  if (out !== messages && compactedBytes(out, options) >= compactedBytes(messages, options)) out = messages;
  if (compactedBytes(out, options) <= budget) return out;
  const candidate = foldMessages(out, sequences(out).flatMap(group => group.slice(0, -1)), 'earlier-pages');
  if (candidate !== out && compactedBytes(candidate, options) < compactedBytes(out, options)) out = candidate;
  // No blanket fold of nonpaged/error/tool receipts. Staying over the soft
  // target is possible; main/deepseek must enforce the actual adapted hard cap.
  return out;
}

module.exports = { compactToolReceipts, compactedBytes, compactToBudget, REQUEST_BYTE_BUDGET };
