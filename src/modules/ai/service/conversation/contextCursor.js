// Internal source cursors use the same receipt-time/id order as topicBoundary.
// A boundary is exclusive: its USER source is the first turn retained verbatim.
const { messageSentAt } = require('./topicBoundary');
const sourceId = value => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;
function sanitizeContextCursor(value) {
  if (!value || value.version !== 1 || !sourceId(value.sourceUserMessageId)
    || !Number.isSafeInteger(value.sentAt) || value.sentAt < 0) return null;
  return { version: 1, sentAt: value.sentAt, sourceUserMessageId: sourceId(value.sourceUserMessageId) };
}
function contextCursorForSource(value) {
  const id = sourceId(value?.sourceUserMessageId || (value?.role === 'user' ? value.messageId || value.id : null));
  if (!id) return null;
  const sentAt = Number.isSafeInteger(value.sentAt) && value.sentAt > 0 ? value.sentAt : messageSentAt(value);
  return sanitizeContextCursor({ version: 1, sentAt, sourceUserMessageId: id });
}
function compareContextCursors(left, right) {
  left = sanitizeContextCursor(left); right = sanitizeContextCursor(right);
  if (!left || !right) throw new TypeError('Valid internal context cursors required');
  // Persisted SQL windows order the same (receipt timestamp, USER id) tuple,
  // including zero for legacy rows whose original time is unavailable.
  return left.sentAt - right.sentAt || left.sourceUserMessageId - right.sourceUserMessageId;
}
function isBeforeContextCursor(turn, boundary) {
  const cursor = contextCursorForSource(turn), safe = sanitizeContextCursor(boundary?.cursor || boundary);
  if (safe) return Boolean(cursor && compareContextCursors(cursor, safe) < 0);
  // Compatibility for old callers only. The store resolves persisted numeric
  // watermarks to source cursors; production callers must pass that cursor.
  return typeof boundary === 'number' && sourceId(boundary)
    ? (turn.sourceUserMessageId || turn.messageId || 0) > 0 && (turn.sourceUserMessageId || turn.messageId) < boundary : false;
}
module.exports = { sourceId, sanitizeContextCursor, contextCursorForSource, compareContextCursors, isBeforeContextCursor };
