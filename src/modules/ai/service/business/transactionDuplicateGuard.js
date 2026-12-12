// 2026-11-15（域3 复现修复）：同一句原话里可能有多笔交易。
// 旧判定只比对「原话是否被某张草稿覆盖」，于是「首批三笔已生成 + 用户说把剩下的一起录入」
// 会被整批当成重复交易拒绝。这里把重复落到「同一笔交易」上：
// 同源话术 + 同金额 + 同方向 + 同日期才算重复；同源话术里的其它笔是新交易，可以继续分批准备。
// 老会话读不到交易身份时按重复处理，保持原来的保守口径（宁可少准备，不可重复入账）。
const ACTIVE_DRAFT_STATUS = Object.freeze(['pending', 'reviewed', 'committed']);

function draftIdentity(draft) {
  const identity = draft && typeof draft.identity === 'object' ? draft.identity : null;
  if (!identity || identity.amount == null || identity.direction == null || identity.transDate == null) return null;
  const amount = Number(identity.amount);
  const direction = Number(identity.direction);
  if (!Number.isFinite(amount) || !Number.isFinite(direction)) return null;
  return { amount, direction, transDate: String(identity.transDate).slice(0, 10) };
}

function sameTransaction(draft, proposed) {
  const identity = draftIdentity(draft);
  if (!identity) return false;
  const raw = proposed && proposed.fields ? proposed.fields.amount : null;
  if (raw == null) return false;
  const amount = Number(String(raw));
  if (!Number.isFinite(amount)) return false;
  const fields = proposed.fields || {};
  return identity.amount === amount
    && identity.direction === Number(fields.direction)
    && identity.transDate === String(fields.transDate || '');
}

function sameUtteranceDrafts(drafts, { sourceText, scrub }) {
  if (!sourceText || typeof sourceText !== 'string') return [];
  const text = typeof scrub === 'function' ? scrub(sourceText) : sourceText;
  return (Array.isArray(drafts) ? drafts : []).filter(draft => draft
    && ACTIVE_DRAFT_STATUS.includes(draft.status)
    && draft.sourceText && draft.sourceText.includes(text));
}

// prior：同源话术里第一张有效草稿（用于给出「已有草稿/已有回执」提示）。
// duplicate：本笔是否与同源话术里的某张草稿是同一笔交易。
function duplicateTransaction(drafts, { sourceText, proposed, scrub } = {}) {
  const active = sameUtteranceDrafts(drafts, { sourceText, scrub });
  if (!active.length) return { prior: null, duplicate: false };
  const duplicate = active.some(draft => !draftIdentity(draft) || sameTransaction(draft, proposed));
  return { prior: active[0], duplicate };
}

module.exports = { duplicateTransaction, sameTransaction, sameUtteranceDrafts, draftIdentity, ACTIVE_DRAFT_STATUS };