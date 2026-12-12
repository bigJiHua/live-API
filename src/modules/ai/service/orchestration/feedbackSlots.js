// 2026-11-16（域7 复现）：同一轮内反复纠正时，纠正提示曾不断追加，请求体随之膨胀
// （会话 211445c4 的一次请求达 37 条消息，其中 25 条是纠正提示），在长会话里撞上传输层
// 请求体上限 → ERR_BAD_REQUEST / AI_PROVIDER_FAILED（用户看到「AI 提供方暂时不可用」）。
// 纠正提示改为「替换上一条同类反馈」：最新一次纠正覆盖前一次即可，消息条数不再随轮次增长。
//
// 索引记录在数组的自定义属性上：数组的自定义属性不参与 JSON 序列化，不会被外发给供应商。
// 替换前会校验目标消息确实还是同一条反馈（用内容前缀做标记），避免覆盖掉无关消息。
function slotsOf(messages) {
  return messages.feedbackSlots || (messages.feedbackSlots = new Map());
}

function pushFeedbackMessage(messages, slot, message) {
  const slots = slotsOf(messages);
  const existing = slots.get(slot);
  if (existing && messages[existing.index]
    && String(messages[existing.index].content || '').startsWith(existing.marker)) {
    messages[existing.index] = message;
    return messages.length;
  }
  messages.push(message);
  slots.set(slot, { index: messages.length - 1, marker: String(message.content || '').slice(0, 24) });
  return messages.length;
}

module.exports = { pushFeedbackMessage };
