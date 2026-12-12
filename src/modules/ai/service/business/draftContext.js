const STATUSES = new Set(['pending', 'reviewed', 'committed', 'discarded']);
async function loadDraftContext({ legacyService, userId, conversation, history = [], scrub = value => value }) {
  const ids = [...new Set([conversation.latestDraftId, ...history.filter(turn => turn.role === 'assistant')
    .slice(-10).reverse().flatMap(turn => [turn.draftId, ...(turn.draftIds || []), ...(turn.business?.draftIds || [])])].filter(Boolean))].slice(0, 3);
  if (!ids.length) return [];
  const read = legacyService.getDraftState || legacyService.getDraft;
  return Promise.all(ids.map(async id => {
    if (typeof read !== 'function') return { status: 'unknown', sourceText: null };
    let draft;
    try { draft = await read.call(legacyService, userId, id); }
    catch (error) { if (![404, 410].includes(error.status)) throw error; return { status: 'unknown', sourceText: null }; }
    if (draft?.conversationId !== conversation.id) return { status: 'unknown', sourceText: null };
    // 2026-11-15（域3 复现）：同一句原话里可能有多笔交易，重复判定需要交易身份；
    // 老会话读不到身份时保持原有返回形状，由调用方按保守口径处理。
    const identity = draft.identity && typeof draft.identity === 'object'
      ? { amount: draft.identity.amount == null ? null : String(draft.identity.amount),
        direction: draft.identity.direction == null ? null : Number(draft.identity.direction),
        transDate: draft.identity.transDate == null ? null : String(draft.identity.transDate).slice(0, 10) }
      : null;
    return { status: STATUSES.has(draft.status) ? draft.status : 'unknown',
      sourceText: draft.originalText ? scrub(String(draft.originalText).slice(0, 1500)) : null,
      ...(identity ? { identity } : {}) };
  }));
}
module.exports = { loadDraftContext };
