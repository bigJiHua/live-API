const { validateQueryOutput } = require('../conversation/responseStages');
const { createResponseEvidence, sanitizeChatNumbers, verifyChatNumbers, buildPublishedNumberFacts } = require('../claims/chatNumericEvidence');

// No model packet can activate this fallback. The caller supplies only admitted
// query results and deterministic calculation receipts, never historical rows.
// choices/choiceCoverage（list_choices 候选）与 datasets 同为已获准回执，一并进入证据。
function buildVerifiedQueryFallback({ content, datasets, calculations = [], claimSources, sourceMessage,
  scenarioMessage = '', language = 'zh', scrub = text => text, choices = [], choiceCoverage = [] } = {}) {
  if (!Array.isArray(datasets) || !datasets.length) return null;
  const evidence = createResponseEvidence({ datasets, calculations, claimSources, sourceMessage, scenarioMessage, choices, choiceCoverage });
  let candidate = '';
  try {
    const parsed = require('./v3Schema').parseSingleJsonObject(content);
    // An invalid operation packet is not reusable query prose.
    candidate = validateQueryOutput(parsed).answer;
  } catch (_) {}
  const scrubCompletionClaims = require('../claims/v3Claims').assertResultClaims;
  try { scrubCompletionClaims(scrub(candidate), { artifacts: [], currentReceipts: [], scope: 'business' }); }
  catch (_) { return null; }
  const safe = sanitizeChatNumbers(scrub(candidate), { evidence, datasets, calculations }).answer;
  const preserved = safe;
  const facts = buildPublishedNumberFacts(datasets, { language });
  const answer = [...new Set([preserved, facts].filter(Boolean))].join('\n\n');
  if (!answer || !verifyChatNumbers(answer, { evidence, datasets, calculations }).valid) return null;
  return { answer, chart: null, interpretation: null, proposal: null, proposals: null, clarification: null };
}
module.exports = { buildVerifiedQueryFallback };
