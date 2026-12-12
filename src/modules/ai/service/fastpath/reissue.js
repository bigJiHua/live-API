// FP-7 过期草稿重新发起（0 模型）：判定 + 唯一选定 + 记账卡组装。
//
// 场景（2026-12-12 实机会话 5cf64a0b）：一张记账卡确认出的 3 份草稿里有 1 份没点入账，
// 15 分钟后过期；用户回来说「豆浆忘记算了 重新算一下」「重新发起一个草稿 把豆浆存进去」。
// 旧链路只能回一段文字——草稿数据其实完整留在 bus_ai_draft（金额/日期/账户/分类/支付方式），
// 只是没有任何入口能把它重新变成可确认的卡。
//
// 本模块把过期未入账草稿的原字段重新装成一张记账卡（captureCard，与 FP-1 同一契约）：
//   · 用户在卡片上点确认 → 既有 /v4/capture/confirm → 新草稿（新的有效期）→ 既有入账链；
//   · 不新增落库面：这里只读草稿、只组装卡片，入账仍要用户逐张确认。
//
// 严格性（与 FP-1/FP-2 同一口径：宁可再问一次，不可填错）：
//   · 必须唯一选定一笔过期草稿——多笔时按 金额 → 备注/分类名/账户别名/尾号 收窄，收窄不到唯一不接管；
//   · 原话带金额且与那笔不一致 → 视为新记账，交 FP-1；
//   · 查询/待补批次/续接/记忆/换题/预算/特殊账务/外币/否定（「不用补录了」）一律不接管。
const crypto = require('crypto');
const { mentionsForeignCurrency } = require('../business/currencyWords');
const { extractTransactionAmounts } = require('../../v4/extract');
const { validateFields } = require('../../v4/validate');
const { sanitizeTaskContext } = require('../conversation/taskContext');

// 「针对一笔已有交易要求重新发起」的说法。故意不含裸「重新算」——「重新算一下 3.8+6+5」是算术，
// 不该被当成补录；漏记的说法用「忘记算了/忘记记了」兜。
const REISSUE_INTENT = /重新发起|重新提交|重新生成|重新补|重新开(?:一|个|张)?|重新入账|重新确认|再发(?:一|过)(?:次|遍)|补录|补记|补上|忘了?[算记]|忘了?入账|忘了?确认/;
// 否定/撤回：这些原话是在取消补录，不是要求补录。
const REISSUE_NEGATION = /不用(?:再)?(?:补|重新|发)|不必|别(?:补|重新|发)|不要(?:补|重新|发)|取消|不补录|不重新/;
// 「补」的其它词义（补贴到账、工资补发…）：说的是一笔收支本身，不是把草稿补上。
const REISSUE_OTHER_MEANING = /补贴|补发|补款|补缴|补货|补课|补票|补觉|补差|补偿|补习|补考|补签|补办/;
// 查账/问法：是在问情况，不是要卡。不能用 isQueryRequestText 整体排除——实机原话
// 「1个过期的不能重新补录了吗？」会被它判成查询，而这句正是在要求补录。
const ANALYSIS_QUERY = /多少|几笔|几[个张条]|哪些|统计|合计|总共|占比|趋势|明细|清单|列表|有没有|是否有|排行|排名|怎么|如何|为什么|是什么|什么意思/;

/**
 * 本轮是否由 FP-7 接管。返回 { id:'reissue' } 或 null。纯函数：不读库、不调模型。
 * 是否真有过期草稿、能否唯一选定，由运行器读库后判定（选不出 → 回落，不写审计）。
 */
function matchReissue({ enabled, task, queryGoals, message, pending, continuation,
  capabilityOnly, intent, specialAccounting } = {}) {
  if (!enabled) return null;
  if (pending || continuation) return null;
  if (capabilityOnly) return null;
  if (typeof message !== 'string' || !message.trim()) return null;
  if (!REISSUE_INTENT.test(message) || REISSUE_NEGATION.test(message) || REISSUE_OTHER_MEANING.test(message)) return null;
  if (ANALYSIS_QUERY.test(message)) return null;
  if (queryGoals?.length || task?.mode === 'query') return null;
  if (/预算/.test(message)) return null;
  if (specialAccounting && specialAccounting.test(message)) return null;
  if (intent?.memoryRequest || intent?.topicReset) return null;
  if (mentionsForeignCurrency(message)) return null;
  return { id: 'reissue' };
}

const normalize = value => String(value ?? '').normalize('NFKC').toLowerCase();
const sameAmount = (left, right) => Number(left) === Number(right);
const amountStrings = amounts => (amounts || [])
  .map(item => (item && typeof item === 'object' ? item.amount : item))
  .filter(value => value != null && value !== '');

/**
 * 从过期未入账草稿里选定要重新发起的那一笔。纯函数。
 * @returns {object|null} 唯一选定的草稿；选不出（没有候选/多义/金额对不上）返回 null → 回落。
 */
function pickExpiredDraft({ drafts, message, choices, amounts } = {}) {
  const list = (drafts || []).filter(draft => draft?.id);
  if (!list.length) return null;
  const mentioned = amountStrings(amounts);
  // 只有一笔：原话提到金额就必须与它一致（说了别的金额 = 新记账，交 FP-1）。
  if (list.length === 1) {
    return mentioned.length && !mentioned.some(value => sameAmount(value, list[0].amount)) ? null : list[0];
  }
  // 多笔：先按金额收窄，再按原话里点到的 备注/分类名/账户别名/尾号 收窄；必须只剩一笔。
  const byAmount = mentioned.length
    ? list.filter(draft => mentioned.some(value => sameAmount(value, draft.amount))) : list;
  if (byAmount.length === 1) return byAmount[0];
  if (!byAmount.length) return null;
  const text = normalize(message);
  const labelsOf = draft => {
    const category = (choices?.categories || []).find(row => row.id === draft.categoryId || row.ref === draft.categoryId);
    const card = (choices?.cards || []).find(row => row.id === draft.accountId || row.ref === draft.accountId);
    return [draft.remark, category?.name, card?.alias, card?.tail].map(normalize).filter(value => value.length >= 2);
  };
  const named = byAmount.filter(draft => labelsOf(draft).some(label => text.includes(label)));
  return named.length === 1 ? named[0] : null;
}

// 同一张过期草稿反复发起 → 同一张卡（captureId 由草稿 id 确定性派生）。确认端按「卡片级请求号 +
// 按笔派生」命中回执重放保护：重复点确认、隔一会儿再说一次「重新发起」，都不会重复出草稿。
function reissueCaptureId(draftId) {
  const hash = crypto.createHash('sha256').update(`ai-reissue:${draftId}`).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-` +
    `${((parseInt(hash.slice(16, 17), 16) & 0x3) | 0x8).toString(16)}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

const findRow = (rows, id) => (rows || []).find(row => row.id === id || row.ref === id) || null;

/**
 * 用过期草稿的原字段装一张记账卡（与 FP-1 的 captureCard 同一结构，不增减键）。
 * 账户/分类按当前候选重新对 id：已被删除或停用的留空，让用户在卡片上重选（不猜）。
 */
function buildReissueCard({ draft, choices, conversationId, requestId, captureId, clock = Date.now } = {}) {
  if (!draft?.id || !captureId) return null;
  const category = findRow(choices?.categories, draft.categoryId);
  const card = findRow(choices?.cards, draft.accountId);
  const fields = { amount: draft.amount, direction: draft.direction, transDate: draft.transDate,
    categoryRef: category ? category.ref : null, accountRef: card ? card.ref : null,
    payMethod: draft.payMethod || null, remark: draft.remark || '',
    categoryHint: category ? category.name : null, accountHint: card ? card.name : null,
    categoryName: category ? category.name : null, accountName: card ? card.name : null };
  const validation = validateFields(fields, choices);
  return { version: 1, captureId, conversationId, turnId: requestId, status: 'open',
    createdAt: new Date(clock()).toISOString(),
    transactions: [{ fields, missing: validation.missing, errors: validation.errors, complete: validation.complete }],
    choices };
}

// 回执话术只陈述服务器实际装出的字段，不承诺入账。
function reissueAnswer(captureCard) {
  const txn = captureCard?.transactions?.[0], fields = txn?.fields || {};
  const direction = fields.direction === 1 ? '收入' : fields.direction === 0 ? '支出' : '方向待确认';
  const line = `1. ${fields.amount ? `${direction} ${fields.amount} 元` : '金额待补充'}` +
    `${fields.transDate ? `，日期 ${fields.transDate}` : ''}${fields.accountName ? `，${fields.accountName}` : ''}`;
  return '已重新发起这笔过期的草稿，请在下方卡片核对后确认入账。\n' +
    (txn?.missing?.length ? `还缺：${txn.missing.join('、')}。请在卡片上补齐。\n` : '') + line;
}

// 重新发起轮落库的任务上下文：与 FP-1 记账轮同形（record / 待用户在卡片上处理）。
function reissueTaskContext() {
  return sanitizeTaskContext({ version: 1, mode: 'record', subject: 'finance', metric: null,
    cardTypes: [], chartRequest: null, comparisonScopes: [] });
}

module.exports = { matchReissue, pickExpiredDraft, buildReissueCard, reissueAnswer, reissueCaptureId,
  reissueTaskContext, REISSUE_INTENT, REISSUE_NEGATION, REISSUE_OTHER_MEANING, ANALYSIS_QUERY, mentionsForeignCurrency };
