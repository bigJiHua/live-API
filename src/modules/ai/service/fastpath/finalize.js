// FP-5 记忆工具即终态：成稿话术（PLAN_AI_V3_FASTPATH_EXTENSION_20261125 §5）。
//
// 只陈述工具回执里**真实发生**的变更：
//   · saved:true + changed!==false + 无 partialDeleted → 已保存
//   · deleted:true → 已删除
//   · partialDeleted:true + saved:true + changed:true → 已删除原内容并保存新内容（两者都说）
// 不推断、不承诺入账、不合并成"全部完成"。回执不满足上述形状时返回空字符串，
// 调用方据此不短路（交 V3 的 memoryFailureNotice / memoryDeleteFailureNotice 处理）。
const { splitMemoryRequest } = require('../conversation/currentTurnIntent');
const pathOf = receipt => (typeof receipt?.path === 'string' && receipt.path ? receipt.path : null);

function memoryFinalizeAnswer(receipts = []) {
  const list = Array.isArray(receipts) ? receipts.filter(item => item && typeof item === 'object') : [];
  const partial = list.filter(r => r.partialDeleted === true && r.saved === true && r.changed === true && pathOf(r));
  const saved = list.filter(r => r.saved === true && r.partialDeleted !== true && r.changed !== false && pathOf(r));
  const deleted = list.filter(r => r.deleted === true && r.partialDeleted !== true && pathOf(r));
  const lines = [];
  if (saved.length) lines.push(`已保存长期记忆：${[...new Set(saved.map(pathOf))].join('、')}。`);
  if (deleted.length) lines.push(`已删除长期记忆：${[...new Set(deleted.map(pathOf))].join('、')}。`);
  if (partial.length) lines.push(`已删除原记忆并保存新内容：${[...new Set(partial.map(pathOf))].join('、')}。`);
  if (!lines.length) return '';
  return `${lines.join('\n')}\n这些变更已生效；本次没有入账任何收支。`;
}

// 「本轮是否只有记忆诉求」的判据（2026-11-25 复查 N4 / 第三轮审计 P1-2）：
// 把记忆表达从句子里剥掉后，**残留必须为空**才允许服务器成稿。
// 否则「记住我住北京，顺便说说北京天气」会被整段吃掉 → 误判为只有记忆诉求 → 吞掉提问。
// 关键点：剥离的字符类必须含「，」——否则一句话被从「记住」一路吃到句末。
const MEMORY_EXPRESSION = /(?:记住|记一下|帮我记(?:住|下)?|帮?我?记录|删除|删掉|撤回|别忘(?:记|了)?|忘了吧)[^。；，,!！?？\n]*/gi;

function memoryOnlyResidue(message) {
  return String(message || '')
    .replace(MEMORY_EXPRESSION, '')
    .replace(/[，,。；;！!？?\s、的]+/g, '');
}

/** true = 本轮只有记忆诉求（可由服务器成稿）；false = 还有其它诉求（交模型一并回答）。 */
function isMemoryOnlyRequest(message) {
  return !splitMemoryRequest(message).rest && memoryOnlyResidue(message) === '';
}

module.exports = { memoryFinalizeAnswer, memoryOnlyResidue, isMemoryOnlyRequest };
