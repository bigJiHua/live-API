// Explicit offline provider behavior for captured semantic-error replays.
// Production never imports this file. A rejected candidate is replaced only
// after the actual server has sent model-originated validation feedback.
const { assertQueryModelProse, scrubModelProse } = require('../../src/modules/ai/service/orchestration/v3AnswerPresentation');
const { normalizeSavedStateClaims } = require('../../src/modules/ai/service/query/queryCoverageProse');
const { normalizeInstallmentRemainingClaims } = require('../../src/modules/ai/service/claims/queryInstallmentStateClaims');
const { reconcileMemoryClaims } = require('../../src/modules/ai/service/memory/memoryClaims');
const { sanitizeChatNumbers } = require('../../src/modules/ai/service/claims/chatNumericEvidence');

function correctClaims(response, messages) {
  const payloads = messages.filter(message => message.role === 'system' || message.role === 'tool')
    .flatMap(message => { try { return [JSON.parse(message.content)]; } catch { return []; } });
  const feedback = payloads.findLast(payload => payload.recovery === 'AI_REVISE' && payload.origin === 'model'
    && payload.retryAllowed === true && ['AI_QUERY_CLAIM_MISMATCH', 'AI_NUMBER_NOT_GROUNDED', 'AI_MEMORY_CLAIM_MISMATCH'].includes(payload.code));
  if (!feedback || typeof response?.content !== 'string' || response.tool_calls?.length) return response;
  let output;
  try { output = JSON.parse(response.content); } catch {}
  const structured = output && typeof output.answer === 'string';
  let answer = structured ? output.answer : response.content;
  const datasets = [...new Map(payloads.flatMap(payload => payload.datasets || [])
    .map(dataset => [dataset.queryMeta?.queryId || dataset.datasetId, dataset])).values()];
  const receipts = payloads.filter(payload => payload.status === 'saved' || payload.deleted === true || payload.partialDeleted === true);
  const readReceipts = payloads.filter(payload => typeof payload.content === 'string' && payload.path);
  const searchReceipts = payloads.filter(payload => Array.isArray(payload.matches));
  const errors = payloads.filter(payload => payload.status === 'error' && payload.code?.startsWith('AI_MEMORY'));
  if (feedback.code === 'AI_MEMORY_CLAIM_MISMATCH' && receipts.some(receipt => receipt.status === 'saved' && !receipt.partialDeleted))
    answer = '本轮已保存到长期记忆。';
  else answer = reconcileMemoryClaims(answer, { receipts, readReceipts, searchReceipts, errors }).answer;
  if (datasets.length) {
    answer = normalizeInstallmentRemainingClaims(normalizeSavedStateClaims(answer, datasets), datasets);
    if (structured) {
      answer = scrubModelProse(answer, datasets);
      answer = (answer.match(/[^。；;！？\n]+[。；;！？]?|\n+/g) || []).filter(chunk => {
        try { assertQueryModelProse(chunk, datasets); return true; } catch { return false; }
      }).join('').trim();
    } else {
      const input = messages.find(message => message.content?.startsWith('TASK_INPUT:\n'));
      const sourceMessage = input ? JSON.parse(input.content.slice(12)).message || '' : '';
      answer = sanitizeChatNumbers(answer, { datasets, calculations: payloads.filter(payload => payload.value != null), sourceMessage }).answer;
    }
  }
  if (!answer.trim()) answer = '本轮已读取的结果可供核对，暂时无法确认上述结论。';
  return { ...response, content: structured ? JSON.stringify({ ...output, answer }) : answer };
}
module.exports = { correctClaims };
