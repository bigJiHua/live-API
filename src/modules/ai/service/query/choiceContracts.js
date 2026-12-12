'use strict';
const { AiError } = require('../core/errors');

// Source cardinality and a disclosed page are different contracts. A large
// dictionary remains available in full through explicit byte-sized pages.
const CHOICE_SOURCE_LIMITS = Object.freeze({ cards: 1000, categories: 501, funds: 100, todos: 100, fixedAssets: 100 });
const CHOICE_PREVIEW_LIMITS = Object.freeze({ cards: 200, categories: 501, funds: 100, todos: 100, fixedAssets: 100 });
const CHOICE_WINDOW_BYTES = 12 * 1024;
const REF_SAMPLE = `r_${'0'.repeat(32)}`;
const bytes = value => Buffer.byteLength(JSON.stringify(value));

function projectChoiceRow(group, row, ref, scrub = value => String(value).slice(0, 1500)) {
  const value = { ref, name: scrub(row.name || '') };
  for (const field of ['type', 'status', 'date']) if (row[field] != null) value[field] = scrub(String(row[field]));
  if (group === 'categories' && typeof row.remark === 'string' && row.remark) value.remark = scrub(row.remark);
  if (group === 'cards') {
    for (const field of ['bankName', 'cardType', 'alias']) if (row[field] != null) value[field] = scrub(String(row[field]));
    if (typeof row.tail === 'string' && /^\d{1,4}$/.test(row.tail)) value.tail = row.tail;
  }
  return value;
}

function updateChoiceCoverage(snapshot, offset = 0, byteLimited = false) {
  for (const [group, prior] of Object.entries(snapshot.choiceCoverage || {})) {
    const returned = snapshot.choices[group]?.length || 0;
    const start = Number.isSafeInteger(prior.offset) ? prior.offset : offset;
    const total = Number.isSafeInteger(prior.total) && prior.total >= 0 ? prior.total : null;
    const hasMore = total === null ? prior.truncated === true : start + returned < total;
    snapshot.choiceCoverage[group] = { total, returned, truncated: total === null || start > 0 || returned < total,
      ...(start > 0 || hasMore || byteLimited || prior.byteLimited ? { offset: start, nextOffset: hasMore ? start + returned : null,
        hasMore, ...(byteLimited || prior.byteLimited ? { byteLimited: true } : {}) } : {}) };
  }
  return snapshot;
}

// Run before preview packaging and once more after the exact ref/scrub
// projection. Metadata always resumes after the last row actually published.
function fitChoiceWindow(snapshot, { maxBytes = CHOICE_WINDOW_BYTES, offset = 0, projected = false } = {}) {
  if (!snapshot?.choiceCoverage || !snapshot.choices || snapshot.datasets?.length) return snapshot;
  const measure = () => {
    if (projected) return bytes(snapshot);
    const choices = Object.fromEntries(Object.entries(snapshot.choices).map(([group, rows]) => [group,
      Object.hasOwn(CHOICE_PREVIEW_LIMITS, group) ? rows.map(row => projectChoiceRow(group, row, REF_SAMPLE)) : rows]));
    return Math.max(bytes(snapshot), bytes({ ...snapshot, choices }));
  };
  updateChoiceCoverage(snapshot, offset);
  let trimmed = false;
  while (measure() > maxBytes) {
    const removable = Object.keys(snapshot.choiceCoverage).filter(group => snapshot.choices[group]?.length > 1);
    if (!removable.length) throw new AiError('单条候选或必要说明超过展示容量，请按名称或银行进一步筛选', 400, 'AI_DISCLOSURE_LIMIT');
    const group = removable.sort((left, right) => bytes(snapshot.choices[right]) - bytes(snapshot.choices[left]))[0];
    snapshot.choices[group].pop();
    trimmed = true;
    updateChoiceCoverage(snapshot, offset, true);
  }
  return updateChoiceCoverage(snapshot, offset, trimmed);
}

module.exports = { CHOICE_SOURCE_LIMITS, CHOICE_PREVIEW_LIMITS, CHOICE_WINDOW_BYTES, projectChoiceRow, fitChoiceWindow };
