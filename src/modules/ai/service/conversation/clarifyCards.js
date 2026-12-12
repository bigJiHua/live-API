const crypto = require('crypto');
const { AiError } = require('../core/errors');

// 澄清反问卡（PLAN_AI_CLARIFY_20261121）。卡片本体随 assistant 消息 meta.business.askUser
// 持久化，解析状态（resolved/acknowledged/expired）由消息行派生，不落第二份状态存储；
// 模型无法写入 askAnswer 标记，只有 resolve 端点代表的真实用户输入能闭环一张卡（防自答）。
const ASK_USER_TTL_MS = 24 * 60 * 60 * 1000;
const ASK_USER_MAX_SEQUENCE = 3;
const ASK_OPTIONS = Object.freeze(['A', 'B', 'C', 'D']);

function createAskUserCard({ conversationId, turnId, question, options, allowFreeText, sequence, now = Date.now() }) {
  const issuedAt = Number(now());
  return { version: 1, askId: crypto.randomUUID(), conversationId, turnId, sequence,
    status: 'open', question, options: options.map(({ id, label, detail }) => ({ id, label, detail: detail || '' })),
    allowFreeText: allowFreeText === true, createdAt: issuedAt, expiresAt: issuedAt + ASK_USER_TTL_MS };
}

// 供前端/SSE/回执的派生视图。answered=存在带 askAnswer.askId 标记的用户行（端点闭环）；
// replied=卡之后有过任何用户消息（自由文本回复，可能答非所问）。
function summarizeAskUserCard(card, { answered = false, replied = false, now = Date.now } = {}) {
  if (!card || typeof card.askId !== 'string') return null;
  const time = now();
  const status = time > card.expiresAt ? 'expired' : answered ? 'resolved' : replied ? 'acknowledged' : 'open';
  return { version: 1, askId: card.askId, sequence: card.sequence, question: card.question,
    options: card.options.map(({ id, label, detail }) => ({ id, label, ...(detail ? { detail } : {}) })),
    allowFreeText: card.allowFreeText === true, status, expiresAt: card.expiresAt };
}

// 纯形状校验（存在性/已答/过期由调用方结合数据库判定）。
function validateAskResolution(card, { optionId, freeText } = {}) {
  if ((optionId != null) === (freeText != null))
    throw new AiError('请选择一个选项，或填写自定义回答（二者只能其一）。', 400, 'AI_ASK_ANSWER_REQUIRED');
  if (freeText != null) {
    if (card.allowFreeText !== true) throw new AiError('这个问题只能从给出的选项中选择。', 400, 'AI_ASK_TEXT_DISALLOWED');
    const text = String(freeText).trim();
    if (!text) throw new AiError('自定义回答不能为空。', 400, 'AI_ASK_ANSWER_REQUIRED');
    return { freeText: text };
  }
  const option = card.options.find(item => item.id === optionId);
  if (!option) throw new AiError('请选择问题给出的选项之一。', 400, 'AI_ASK_OPTION_INVALID');
  return { optionId: option.id, label: option.label };
}

function composeAskAnswerText(card, answer) {
  return `回答澄清提问：${answer.freeText ?? answer.label}`;
}

// 解析续跑轮使用由（askId, 答案内容）决定的 requestId：并发重复解析会在 requestGuard
// 的同号认领处收敛（运行中→409 处理中；完成后→幂等回放；内容不同→409 冲突），不新增锁。
function deriveDeterministicRequestId(askId, answer) {
  const digest = crypto.createHash('sha256').update(`${askId}|${answer.optionId ?? ''}|${answer.freeText ?? ''}`).digest('hex');
  const variant = '89ab'[parseInt(digest.slice(16, 17), 16) % 4];
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

module.exports = { ASK_USER_TTL_MS, ASK_USER_MAX_SEQUENCE, ASK_OPTIONS,
  createAskUserCard, summarizeAskUserCard, validateAskResolution, composeAskAnswerText, deriveDeterministicRequestId };
