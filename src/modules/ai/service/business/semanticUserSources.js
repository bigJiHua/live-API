const { AiError } = require('../core/errors');

const MAX_USER_SOURCES = 16;
const validDate = value => typeof value === 'string' && /^20\d{2}-\d{2}-\d{2}$/.test(value)
  && Number.isFinite(Date.parse(`${value}T00:00:00Z`))
  && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
const validId = value => typeof value === 'string' && value.trim().length > 0;
function conflict() {
  throw new AiError('语义任务的原始用户来源已变化，请重新读取任务。', 409, 'AI_SEMANTIC_SOURCE_CONFLICT');
}
function sourceRow(source, required = false) {
  // The caller supplies actual user history and loader-verified semantic state.
  // Never recurse into summaries, assistant prose, field values or model output.
  if (!source || source.role != null && source.role !== 'user') {
    if (required) conflict();
    return null;
  }
  if (typeof source.text !== 'string' || !source.text.trim()
    || required && (!validId(source.turnId) || !validDate(source.sourceDate)
      || typeof source.quote !== 'string' || !source.quote.trim() || !source.text.includes(source.quote))) {
    if (required) conflict();
    return null;
  }
  const row = { text: source.text, turnId: validId(source.turnId) ? source.turnId : null,
    sourceDate: source.sourceDate ?? null };
  if (Number.isFinite(source.sentAt)) row.sentAt = source.sentAt;
  return row;
}
const sourceKey = source => source.turnId || JSON.stringify([source.text, source.sourceDate]);

// Run BEFORE carryPendingTransactionSources. It remains responsible for mapping
// its own pending evidence indices; this helper never edits pending state.
// `sentAt`, when present, is the original timestamp returned by the source loader,
// not task.createdAt or the current request time. Legacy date-only sources keep
// stable source order and are conservatively placed before recent same-day prose.
function pinSemanticUserSources({ sources = [], semanticTasks, current } = {}) {
  if (!current || !validId(current.id) || !validDate(current.date)
    || typeof current.text !== 'string' || !current.text.trim()) conflict();
  const currentRow = { text: current.text, turnId: current.id, sourceDate: current.date };
  const rows = new Map(), required = new Set([sourceKey(currentRow)]);
  let order = 0;
  const add = (row, pinned = false) => {
    const key = sourceKey(row), previous = rows.get(key);
    if (previous && (previous.row.text !== row.text || previous.row.sourceDate !== row.sourceDate
      || Number.isFinite(previous.row.sentAt) && Number.isFinite(row.sentAt) && previous.row.sentAt !== row.sentAt)) conflict();
    if (!previous) rows.set(key, { row, order: order++, pinnedOnly: pinned });
    else if (row.sentAt != null && previous.row.sentAt == null) previous.row = { ...previous.row, sentAt: row.sentAt };
    if (pinned) required.add(key);
  };
  // Only these persisted source slots can pin omitted user turns. Iterate original
  // fields before their later policy/request sources for old date-only markers.
  for (const source of Array.isArray(sources) ? sources : []) {
    const row = sourceRow(source);
    if (row) add(row);
  }
  for (const task of Array.isArray(semanticTasks?.tasks) ? semanticTasks.tasks : []) {
    const references = [...Object.values(task?.fieldSources || {}), ...(task?.originalCurrencySource ? [task.originalCurrencySource] : []),
      ...(Array.isArray(task?.policySources) ? task.policySources : []), ...(task?.requestSource ? [task.requestSource] : [])];
    for (const source of references) add(sourceRow(source, true), true);
  }
  add(currentRow, true);
  if (required.size > MAX_USER_SOURCES) {
    throw new AiError('语义任务的原始用户来源超过本轮引用上限，请先明确单项任务。', 409, 'AI_SEMANTIC_SOURCE_LIMIT');
  }
  const chronology = [...rows.entries()].filter(([key]) => key !== sourceKey(currentRow)).sort(([, left], [, right]) => {
    const dateOrder = String(left.row.sourceDate || '').localeCompare(String(right.row.sourceDate || ''));
    if (dateOrder) return dateOrder;
    const leftTimed = Number.isFinite(left.row.sentAt), rightTimed = Number.isFinite(right.row.sentAt);
    if (leftTimed !== rightTimed) return leftTimed ? 1 : -1;
    if (leftTimed && left.row.sentAt !== right.row.sentAt) return left.row.sentAt - right.row.sentAt;
    if (left.pinnedOnly !== right.pinnedOnly) return left.pinnedOnly ? -1 : 1;
    return left.order - right.order;
  });
  // Keep every pinned origin and the current turn, then the most recent history
  // that fits sourceTurn 0..15. Overflow must not silently lose a task reference.
  for (let index = chronology.length - 1; index >= 0 && required.size < MAX_USER_SOURCES; index--)
    required.add(chronology[index][0]);
  return [...chronology.filter(([key]) => required.has(key)).map(([, entry]) => ({ ...entry.row })), { ...currentRow }];
}

module.exports = { pinSemanticUserSources };
