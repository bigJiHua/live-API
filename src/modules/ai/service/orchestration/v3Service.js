const crypto = require('crypto');
const Joi = require('joi');
const db = require('../../../../common/config/db');
const { AiError } = require('../core/errors');
const { validate, todayShanghai, validateTool: validateTransactionTool } = require('../business/validation');
const { normalizeBusinessFields } = require('../../../../common/services/aiBusinessActions');
const { createBusinessReadRepository } = require('../business/businessRead');
const { createPreviewStore } = require('../query/analysisPreviews');
const { createBusinessProposalStore } = require('../business/businessProposals');
const { createBusinessService } = require('../business/businessService');
const { assertV3ProposalIntent } = require('../business/businessIntent');
const { planTodoReminderDraft } = require('../business/todoReminderDraft');
const { TODO_WRITES, reminderClockNotice } = require('../business/todoConversationEvidence');
const { validateFundBatchSource } = require('../claims/fundBatchEvidence');
const { hasUnsupportedBusinessCurrency } = require('../business/businessCurrencyEvidence');
const { mentionsForeignCurrency } = require('../business/currencyWords');
const { buildBusinessContinuation, readBusinessContinuation, loadBusinessContinuation, selectBusinessContinuation,
  updateBusinessContinuation, clearBusinessContinuation, summarizeBusinessContinuation, parseBudgetContinuationSource } = require('../business/businessContinuation');
const { buildOperationOutcome } = require('./operationOutcome');
const { POLICY_RULES, resolveSemanticInterpretation, readSemanticTasks, loadSemanticTasks, summarizeSemanticTasks,
  bindSemanticProposal, directionSourceHints, normalizeInterpretationCurrency } = require('../business/semanticTaskPolicy');
const { pinSemanticUserSources } = require('../business/semanticUserSources');
const { createBudgetSourceCatalog, prepareBudgetInput, validateBudgetPrepareTool, hasBudgetAuxiliaryRequest } = require('../business/budgetPrepareTools');
const { createDataGrantStore } = require('../business/dataGrant');
const { createCallLogStore } = require('../core/callLog');
const { createEgressPolicy } = require('../core/egressPolicy');
const { createResponseValidation } = require('./responseValidation');
// 2026-11-11：v3 provider 切流式客户端（deepseekChatStream 聚合结果与非流式完全一致），
// 正文完整聚合；思考只在事务成功后按同一证据范围核验并发布。
const { deepseekChatStream } = require('../core/deepseek');
const { prepareChatRequest } = require('../core/providerRequestBody');
const { logProviderReasoning, logModelValidationFailure, logToolValidationFailure } = require('../core/diagnostics');
const { validateTool, selectSnapshot, choiceCoverage, requestedCardType } = require('./v3Tools');
const { validateMemoryTool, isMemoryTool } = require('../memory/memoryTools');
const { isMemoryDeleteTool, validateMemoryDeleteTool, validateMemoryDeleteEvidence } = require('../memory/memoryDeleteTools');
const { memoryDeleteFailureNotice } = require('../memory/memoryDeleteClaims');
const { validateHistoryTool, isHistoryTool } = require('../conversation/historyTools');
const { validateCalcTool, isCalcTool, evaluateCalc } = require('../query/calcTools');
const { validateWebSearchTool, createWebSearchTools } = require('../search/webSearchTools');
const { createWebSearchBudget } = require('../search/webSearchBudget');
const { scrubWithCitations } = require('../search/webSearchCitations');
const { verifyChatNumbers, createScopedAmountEvidence, createResponseEvidence, recordAmountLiterals } = require('../claims/chatNumericEvidence');
const { assertResultClaims, assertPreparedResultClaims } = require('../claims/v3Claims');
const { reconcileMemoryClaims } = require('../memory/memoryClaims');
const { normalizeSavedStateClaims } = require('../query/queryCoverageProse');
const { OPEN_DEFINITIONS, CAPABILITY_CATALOG, OPEN_SYSTEM_PROMPT, OPEN_FINALIZE_PROMPT } = require('../conversation/openConversation');
const { createMemoryStore } = require('../memory/memoryStore');
const { PERSONALIZATION_PROMPT, buildPersonalizationContext, resolvePersonalizedLanguage } = require('../memory/personalizationContext');
const { memoryReadPage } = require('../memory/memoryTextEvidence');
const { scopeMemoryWrite, memoryFailureNotice } = require('../memory/memoryEvidence');
const { createHistoryReader } = require('../conversation/historyReader');
const { sanitizeTaskContexts, upsertTaskContext, attachQueryCoverage, selectTaskContext, sanitizeQueryCoverage } = require('../conversation/contextState');
const { selectBudgetedHistory, buildContextSummary, redactContextData, historyTokenBudget } = require('./modelContext');
const { validateOutput, OUTPUT_JSON_SCHEMA, parseSingleJsonObject } = require('./v3Schema');
const { responseStage, QUERY_JSON_SCHEMA, QUERY_FINALIZE_PROMPT, validateQueryOutput } = require('../conversation/responseStages');
const { createRecoveryController } = require('./recoveryController');
const { buildVerifiedQueryFallback } = require('./queryRecoveryResult');
const { createTurnGoals } = require('../conversation/turnGoals');
const { createClaimSourceEvidence } = require('../claims/claimSourceEvidence');
const { capabilityContext, CAPABILITY_FINALIZE_PROMPT, validateCapabilityOutput } = require('./capabilityContext');
const { SYSTEM_PROMPT, FINALIZE_PROMPT, PROMPT_VERSION, PROMPT_DIGEST, WEB_SEARCH_PROMPT } = require('./v3Prompt');
const { recoverMissingAmountEvidence, repairScopedAmountEvidence, repairTransactionAmountEvidence, repairTransactionDateEvidence,
  validateAmountEvidence, validateDateEvidence } = require('../claims/v3Evidence');
const { buildQueryContext, resolveQueryArgs, finalizeQueryContext, bindQuerySubject, explicitPeriod, stripQueryPresentationText, isAccountSupplementText } = require('../query/queryContext');
const { SORTS } = require('../query/queryMetadata');
const { getDatasetCapability } = require('../query/datasetCapabilities');
const { datasetReadContracts } = require('../query/datasetReadContracts');
const { businessOutputSchema } = require('../business/businessOutputSchema');
const { queryEffectiveArgs } = require('../query/queryEffectiveArgs');
const { fitQueryWindow, resumePageInput } = require('../query/queryWindow');
const { createReasoningLifecycle } = require('../conversation/thinkingLifecycle');
const { createLiveReasoning } = require('../conversation/liveReasoning');
const { toolRegistry, validateAuthorization } = require('./toolRegistry');
const { resolveResponseLanguage, languageInstruction, responseLanguageMismatch } = require('../conversation/responseLanguage');
const { explicitMemorySearchGoal, memorySearchCompletion } = require('../memory/memorySearchCompletion');
const { requiresAssetCompositionDataset } = require('../query/assetCompositionIntent');
const { markToolParameterError, markToolSelectionError, markToolBoundaryFeedback, checkToolArguments, containsReservedToolField, isToolParameterError, hasInvalidUserDates, toolErrorFeedback } = require('./toolRecovery');
const { checkModelOutput, modelValidationExhaustedReason, modelValidationExhaustedIssues, refFeedbackHints, amountTurnHints } = require('./modelRecovery');
const { markInterception, getInterception, publicInterception, stopAtBoundary } = require('../core/interception');
const { digestInput } = require('../core/requestGuard');
const { buildQueryTaskBindings, selectQueryTaskBinding } = require('../query/queryTaskBindings');
const { readerSortIssue, targetDatasetIssue, pinDatasetSort, filterBasisIssue } = require('../query/queryDatasetIntent');
const { pinCardBillChartAxis } = require('../prose/queryCardBillChartIntent');
const { queryGoals, missingFreshGoals, explicitQueriesComplete, freshQueryFeedback, effectiveGoalScope, knownFinanceChart } = require('../claims/queryEvidenceGate');
const { duplicateTransaction } = require('../business/transactionDuplicateGuard');
// 2026-11-16（域7 复现）：纠正提示改为「替换上一条同类反馈」，避免同一轮内反复纠正时
// 消息条数与请求体不断膨胀（曾撞上传输层请求体上限 → ERR_BAD_REQUEST / AI_PROVIDER_FAILED）。
const { pushFeedbackMessage } = require('./feedbackSlots');

// 2026-11-18（月度趋势图表反复拦死）：此前纠正只列「哪些数字无据」，模型反复换正文写法仍失败，
// 因为它不知道根因——「12 行减去当前月=11」这类自己心算的月数/笔数/行数不是本轮来源，
// 一旦作为 calculate 的算式输入，会连带使整条计算回执失效（8024.49/15071.14 也跟着无据）。
// 这里把根因和可执行改法写进纠正反馈，不放宽任何证据口径。
const NUMERIC_FEEDBACK_GUIDANCE = '仅使用已发布账本数值和真实calculate回执；需要派生数字时调用calculate，'
  + '算式输入也必须有本轮回执来源，不能把待证明的数直接作为算式。'
  + '特别注意：像「12个月减去当月=11」这类自己心算的月数/笔数/行数不算来源；'
  + '它作为算式输入会连带使整个calculate回执无效。请先用calculate算出这个输入并拿到回执，或改写文字不写它。'
  + '图表内外的金额都要逐字复制回执值，不能截断小数（如 7371.62 不能写成 7371）。'
  + '不要再查账或写记忆；无法核验时省略该结论，保留已确认事实。';
// 2026-11-17：请求体上下文规模与本轮 token 消耗的可观测性补充。
const { mergeRequestStats } = require('../core/requestBodyStats');
const { accumulateProviderUsage, auditProviderUsage: providerUsage } = require('../core/providerUsage');
const { createContextSummaryService } = require('../conversation/contextSummaryService');
const { pageCompactionIdentity } = require('../query/largeQuery');
const { futureFinanceQueryNotice } = require('../prose/futureFinanceQueryNotice');
const { knownAssetCompositionPie, clearCompletedAssetPieRetry } = require('../prose/queryAssetCompositionChartIntent');
const { extractExplicitQueryConstraints, pinExplicitQueryConstraints } = require('../prose/explicitQueryConstraints');
const { buildTaskContext, finalizeTaskContext } = require('../conversation/taskContext');
const { selectHistoryTurns, buildHistoryContext, historySinceTopicBoundary } = require('../conversation/historyContext');
const { classifyCurrentTurn, operationCapabilityQuestion, splitMemoryRequest } = require('../conversation/currentTurnIntent');
const { enrichAnalysisDatasets } = require('../query/analysisFacts');
const { loadDraftContext } = require('../business/draftContext');
const { asksConversationArtifactState, loadConversationArtifactState } = require('../conversation/conversationArtifacts');
const { projectSemanticArtifacts, semanticArtifactTaskKey } = require('./artifactProjection');
const { explicitUniqueAccountSelection, accountSelectionUtterances, completeCardCandidates, isRejectedAccountSelection } = require('../business/candidateSelection');
const { uniqueBusinessTarget } = require('../business/businessTargetSelection');
const { buildPendingTransactionContext, sanitizePendingTransactionContext, clearPendingTransactionContext,
  carryPendingTransactionSources, pinPendingTransactionSupplement, isExplicitSelectedAccount, bindPendingTransaction, resolvePendingItemIndex, isPendingTransactionCancellation, summarizePendingTransactionTask } = require('../business/pendingTransactions');
const { extractTransactionDate, extractTransactionAmounts } = require('../../v4/extract');

const isContextMemoryTool = name => isMemoryTool(name) || isMemoryDeleteTool(name);
const isMemoryMutation = name => ['memory_write', 'memory_delete'].includes(name);
const definitions = toolRegistry.definitions();

// Defaults are only for older runtime fixtures; admitted requests use their frozen config.
const DEFAULT_PROVIDER_CALLS = 5, DEFAULT_TOOL_CALLS = 8, MAX_TOOL_BYTES = 16 * 1024, MAX_DISCLOSURE_BYTES = 64 * 1024;
const { turnTimeoutMs } = require('../core/config');
const MAX_USAGE_TOKENS = 30000;
const SPECIAL_ACCOUNTING = /转账|还款|退款|冲正|分期|购汇|结汇|提现|初始化|余额调整|证券买卖|\b(?:transfer|repayment|refund|reversal|installment|withdrawal)\b/i;
const requestSchema = Joi.object({ requestId: Joi.string().guid({ version: 'uuidv4' }).required(),
  message: Joi.alternatives().conditional('askAnswer', { is: Joi.object().required(),
    then: Joi.string().allow('').max(1500), otherwise: Joi.string().trim().min(1).max(1500).required() }),
  conversationId: Joi.string().guid({ version: 'uuidv4' }),
  retryOf: Joi.string().guid({ version: 'uuidv4' }),
  mode: Joi.string().valid('chat', 'analysis', 'operate'),
  continuation: Joi.object({ taskId: Joi.string().guid({ version: 'uuidv4' }).required(),
    revision: Joi.number().integer().min(1).required(), itemId: Joi.string().pattern(/^bc_[a-f0-9]{32}$/).required() }).unknown(false),
  askAnswer: Joi.object({ askId: Joi.string().guid({ version: 'uuidv4' }).required(),
    optionId: Joi.string().pattern(/^[ABCD]$/), freeText: Joi.string().max(300) })
    .xor('optionId', 'freeText').unknown(false),
  // 2026-11-22（负责人指示"补充必须绑定到指定的那一笔"）：前端在待补齐卡上点了哪一笔，
  // 下一轮聊天就带着这个序号——服务器据此把本轮补充并进那一笔，不再按方向/金额去猜。
  pendingItemIndex: Joi.number().integer().min(0).max(2).allow(null),
  pendingSelection: Joi.object({ taskId: Joi.string().guid({ version: 'uuidv4' }).required(),
    revision: Joi.number().integer().min(1).required(), itemIndex: Joi.number().integer().min(0).max(2).required() }).unknown(false),
  consent: Joi.boolean().valid(true).required() }).with('retryOf', 'conversationId').with('continuation', 'conversationId')
  .with('askAnswer', 'conversationId').with('pendingSelection', 'conversationId').unknown(false);
const KIND_DOMAIN = { transaction: 'finance', budget: 'budget', todo: 'todo', card: 'card', fixedAsset: 'fixedAsset', fund: 'fund' };
const fingerprint = config => crypto.createHash('sha256').update(JSON.stringify([config.baseUrl, config.model, config.apiKey])).digest('hex');
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const DOMAIN_OUTPUT_SCHEMA = businessOutputSchema();
const CONTRACT_DIGEST = hash({ definitions, output: DOMAIN_OUTPUT_SCHEMA, queryMetadataVersion: 1, sorts: SORTS });
// 追加168：答复呈现/校验纯函数群移至 ./v3AnswerPresentation（纯移动，零逻辑变化）。
const { buildFinalizationMessages, validateChart, buildQueryAnswer, withScopePolicy, redactSelectedText, assertQueryModelProse } = require('./v3AnswerPresentation');
const { assembleTurnResult } = require('./v3ResultAssembly');
const { createReasoningRound, verifiedReasoningEvents } = require('../conversation/verifiedReasoning');
// 澄清反问（PLAN_AI_CLARIFY_20261121）：ask_user 通道的卡片构建/派生状态/闭环工具群。
const { ASK_USER_MAX_SEQUENCE, createAskUserCard, validateAskResolution, composeAskAnswerText,
  deriveDeterministicRequestId } = require('../conversation/clarifyCards');
// 交易登记证据服务器锚定（PLAN_AI_CAPTURE_SERVER_ANCHOR_20261121）：模型只给字段语义值，
// evidence 由服务器用与门同套校验在 userTurns 里扫描锚定。
const { anchorTransactionFields, buildAnchoredEvidence } = require('../claims/captureAnchor');
// V4 对话内记账短路（PLAN_AI_V4_CHAT_CAPTURE_20261122）：新建交易陈述轮跳过模型证据循环，
// 走 V4 确定性管道（一次模型调用提取语义值 → 服务器校验+候选 → 卡片确认 → confirm 端点出草稿）。
const { createChatCaptureBridge, CAPTURE_PROMPT_VERSION, hasAmountCandidate } = require('../../v4/chatCapture');
// 确定性快路径短路器注册表（PLAN_AI_V3_FASTPATH_EXTENSION_20261125）：
// 判定纯函数在 service/fastpath/*，主编排只保留一个 tryRun 调用点。
const { createFastPathRegistry } = require('../fastpath/registry');
const { completeGroundedSimple, groundedSecondBatchAnswer, isSecondBatch } = require('../fastpath/queryGrounded');
const { uncoveredQueryText, hasQueryRemainder } = require('../fastpath/queryCoverage');
// FP-2 待补补充轮（PLAN_AI_V3_FASTPATH_EXTENSION_20261125 §5）：确定性回填，0 模型。
const { resolveSupplement, buildSupplementTask, composeSupplementAnswer } = require('../fastpath/supplement');
// FP-7 过期草稿重新发起（PLAN_AI_EXPIRED_DRAFT_REISSUE_20261212）：0 模型，把过期未入账草稿的原字段
// 重新装成一张记账卡；确认/入账仍走 FP-1 既有链。
const { pickExpiredDraft, buildReissueCard, reissueAnswer, reissueCaptureId, reissueTaskContext } = require('../fastpath/reissue');
const { memoryFinalizeAnswer, isMemoryOnlyRequest } = require('../fastpath/finalize');
// FP-4 / FP-6（0 模型工具调用）：服务器代替模型发出本轮唯一的 query_data / prepare_budget。
const { queryZeroMode, queryZeroDatasets, planQueryZero, planBudgetRegex, makeToolCall, diffQueryArgs } = require('../fastpath/zeroModel');
// 快路径开关单点读取（2026-11-25 审计修复：原判定散落 4 处 process.env）。
const { fastPathFlags, zeroModelMarker } = require('../fastpath/flags');
const { listChoiceRows } = require('../../v4/choices');

const PAYMENT_ONLY_REPLY = /^(?:(?:我\s*)?(?:是\s*)?(?:用|改用|刷)\s*)?(?:信用卡|借记卡|储蓄卡|银行卡|微信(?:余额|零钱)?|支付宝(?:余额)?|现金|尾号\s*\d{4}\s*(?:的\s*)?(?:信用卡|借记卡|储蓄卡|银行卡|卡))\s*(?:支付|付款|付的)[。！!]?$/;

// The model may choose which columns to chart, but never the title or the
// figures in the answer. Both are rebuilt from the approved server dataset.
// A chart request is a server-side fact derived from the user's own utterance,
// not from the model's JSON. When the model correctly returns chart:null for a
// zero-row request, the explanation must still come from the server.
const CHART_INTENT = /图表|走势|趋势|曲线|折线|柱状|饼图|画[个张幅]?图|chart/i;
const AUXILIARY_WAIT_MS = 1000;
// Preparing a sync activity precedes guard admission. It still shares the turn
// budget and disconnect signal, and late completion never starts provider work.
function prepareWithinDeadline(work, { signal, timeoutMs, requestId, onLate }) {
  const controller = new AbortController();
  const failure = (message, status, code) => Object.assign(new AiError(message, status, code), { requestId, providerCalls: 0,
    ...(['AI_PREPARATION_TIMEOUT', 'AI_PREPARATION_CANCELLED'].includes(code) ? { notAdmitted: true } : {}) });
  if (signal != null && (typeof signal.aborted !== 'boolean' || typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function'))
    return Promise.reject(failure('AI 请求中止信号无效', 400, 'AI_REQUEST_INVALID'));
  return new Promise((resolve, reject) => {
    let settled = false, timer;
    const finish = () => { settled = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };
    const stop = error => { if (settled) return; controller.abort(error); finish(); reject(error); };
    const onAbort = () => stop(failure('本次连接已关闭，已取消准备；没有调用 AI，可重新发送', 499, 'AI_PREPARATION_CANCELLED'));
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => stop(failure('本轮准备已超时，没有调用 AI，请稍后重试', 504, 'AI_PREPARATION_TIMEOUT')), timeoutMs);
    timer.unref?.();
    Promise.resolve().then(() => {
      if (controller.signal.aborted) throw controller.signal.reason;
      return work(controller.signal);
    }).then(value => {
      if (settled) { try { onLate?.(value, controller.signal.reason); } catch (_) {} return; }
      finish(); resolve(value);
    }, error => { if (!settled) { finish(); reject(error); } });
  });
}
// Auxiliary writes retain their original promise, but a stalled SQL statement
// cannot hold delivery of an already durable terminal receipt indefinitely.
function settleAuxiliary(work, signal) {
  const pending = Promise.resolve(work).catch(() => {});
  if (signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    let timer, settled = false;
    const finish = () => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', finish); resolve(); };
    signal?.addEventListener('abort', finish, { once: true });
    timer = setTimeout(finish, AUXILIARY_WAIT_MS); timer.unref?.();
    pending.then(finish);
  });
}
function createV3Service({ legacyService, businessService, executor = db, repository,
  previews = createPreviewStore({ executor }), proposals = createBusinessProposalStore({ executor }),
  provider = deepseekChatStream, grants = createDataGrantStore({ executor }), callLog = createCallLogStore({ executor }),
  now = () => new Date(), memoryStore = createMemoryStore({ now }), historyReader = createHistoryReader({ executor }),
  personalizationStore = null, profileGeneration = null, memoryDeletion = null, contextSummaryService = null,
  webSearchTools = createWebSearchTools({ now }), searchBudget = createWebSearchBudget({ executor, now: () => now().getTime() }) } = {}) {
  if (!legacyService?.getRuntime) throw new Error('V3 requires the shared financial runtime');
  let summaryService = contextSummaryService;
  const ensureSummaryService = () => summaryService ||= createContextSummaryService({ executor,
    getRuntime: userId => { legacyService.assertGenerationAllowed?.(userId); return runtime(userId); },
    provider, grants, callLog, now });
  const summaryTargets = turns => (turns || []).filter(turn => turn.assistantMessageId && !turn.turnDigest)
    .map(turn => ({ assistantMessageId: turn.assistantMessageId, sourceUserMessageId: turn.sourceUserMessageId,
      originRequestId: turn.originRequestId || turn.turnId || turn.requestId }));

  const COMPACT_KEEP_RECENT_TURNS = 3;
  async function compactConversation(userId, conversationId, { keepRecentTurns = COMPACT_KEEP_RECENT_TURNS } = {}) {
    if (!userId || typeof userId !== 'string') throw new AiError('登录身份无效', 401);
    if (!Number.isSafeInteger(keepRecentTurns) || keepRecentTurns < 1 || keepRecentTurns > 12)
      throw new AiError('保留轮数无效', 400, 'AI_REQUEST_INVALID');
    legacyService.assertGenerationAllowed?.(userId);
    const state = runtime(userId), store = state.conversationStore;
    if (typeof store.prepareCompaction !== 'function' || typeof store.setCompaction !== 'function')
      throw new AiError('当前服务暂不支持可靠压缩，请更新服务后重试', 503, 'AI_COMPACT_UNAVAILABLE');
    const assertInactive = async (conn = executor) => {
      if (!state.conversationSyncStore) return;
      const [active] = await conn.execute(`SELECT a.request_id FROM ai_chat_activity a
        LEFT JOIN ai_request_run r ON r.user_id=a.user_id AND r.id=a.request_id
        WHERE a.user_id=? AND a.conversation_id=? AND a.status IN ('queued','running')
          AND ((r.status='running' AND r.deadline_at>?) OR (r.id IS NULL AND a.deadline_at>?)) LIMIT 1`,
      [userId, conversationId, now().getTime(), now().getTime()]);
      if (active.length) throw new AiError('当前会话正在处理，请等本轮结束后再压缩', 409, 'AI_REQUEST_BUSY');
    };
    await assertInactive();
    const plan = await store.prepareCompaction(userId, conversationId, { keepRecentTurns });
    if (!plan.compacted) return { compacted: false,
      reason: `会话只有 ${plan.totalTurns} 轮，无需压缩`, keptRecentTurns: keepRecentTurns };
    const egress = createEgressPolicy({ userId, knownIds: [conversationId], extraSecrets: [state.config.apiKey] });
    const saved = await store.setCompaction(userId, conversationId, plan.cursor, {
      assertInactive, scrub: text => egress.scrub(text) });
    let digestQueued = 0;
    if (state.config.contextSummaryModelEnabled === true) {
      const admitted = await ensureSummaryService().enqueue(userId, conversationId, summaryTargets(saved.pendingDigestTargets));
      digestQueued = typeof admitted === 'number' ? admitted : admitted?.queued || admitted?.accepted || 0;
    }
    return { compacted: true, alreadyCompacted: saved.alreadyCompacted === true,
      watermarkMessageId: saved.messageId, compactedTurns: plan.compactedTurns,
      keptRecentTurns: keepRecentTurns, digestQueued, coverage: saved.coverage };
  }
  const shared = businessService || createBusinessService({ legacyService, executor, previews, proposals, grants, callLog, now });
  let liveRepository;
  const host = config => new URL(config.baseUrl).host;
  const runtime = userId => {
    const state = legacyService.getRuntime(userId);
    if (state.config.mode !== 'deepseek' || state.config.dataSource !== 'user-readonly' || state.businessPolicy?.enabled === false) throw new AiError('AI 助手需要真实模型和独立只读连接', 503, 'AI_BUSINESS_DISABLED');
    return state;
  };
  const record = entry => { try { callLog.record(entry); } catch (_) { /* Audit cannot disclose secrets via fallback logging. */ } };
  const chatCaptureBridge = createChatCaptureBridge({ provider, executor, now });
  const fastpaths = createFastPathRegistry();
  async function chat(userId, input, emit, options = {}) {
    legacyService.assertGenerationAllowed?.(userId);
    let request;
    try { request = validate(requestSchema, input); }
    catch (error) { throw markInterception(error, { ruleId: 'v3-chat.request-schema', origin: 'user', stage: 'input', recovery: 'USER_INPUT', effects: 'none' }); }
    const initial = runtime(userId);
    const maxProviderCalls = initial.config.maxProviderCalls ?? DEFAULT_PROVIDER_CALLS;
    const maxToolCalls = initial.config.maxToolCalls ?? DEFAULT_TOOL_CALLS;
    const privateSecrets = [initial.config.apiKey, ...(initial.config.searchApiKey ? [initial.config.searchApiKey] : [])];
    // 澄清反问经普通轮闭环（PLAN_AI_CLARIFY_20261121）：body 带 askAnswer 时先对开卡校验，
    // 再把消息覆写为服务端合成文本（客户端文本不落库）。requestId 保持客户端权威——
    // 与 resolve 端点路径的确定性 requestId 分别认领，互不冲突；并发双发由 UI 禁点+卡片
    // answered 校验（append 落标记后）收敛。
    if (request.askAnswer) {
      const stored = typeof initial.conversationStore.loadAskUserContext === 'function'
        ? await initial.conversationStore.loadAskUserContext(userId, request.conversationId) : null;
      if (!stored || stored.askId !== request.askAnswer.askId)
        throw new AiError('没有这份澄清问题，或它已被替换；请基于最新回复继续。', 404, 'AI_ASK_NOT_FOUND');
      if (new Date(stored.expiresAt).getTime() <= now().getTime())
        throw new AiError('这份澄清问题已过期，请重新说明你的任务。', 409, 'AI_ASK_ENDED');
      if (stored.answered)
        throw new AiError('这个问题已经回答过了，请基于最新回复继续。', 409, 'AI_ASK_ENDED');
      const answer = validateAskResolution(stored, request.askAnswer);
      request = { ...request, message: composeAskAnswerText(stored, answer) };
      options = { ...options, askAnswer: { askId: stored.askId,
        ...(answer.optionId ? { optionId: answer.optionId, label: answer.label } : {}),
        ...(answer.freeText != null ? { freeText: answer.freeText } : {}) } };
    }
    // Presentation belongs to request arrival, not to when its terminal
    // history write eventually finishes after later turns have succeeded.
    const sentAt = new Date(now()).getTime();
    const currentTurnIntent = classifyCurrentTurn(request.message);
    const businessMessage = currentTurnIntent.businessMessage;
    const capabilityOnly = operationCapabilityQuestion(request.message) && currentTurnIntent.businessSuppressed
      && !currentTurnIntent.memoryOperation;
    const topicBoundary = currentTurnIntent.topicReset
      ? { version: 1, kind: 'explicit-reset', turnId: request.requestId } : null;
    const syncStore = initial.conversationSyncStore;
    const turnLimit = initial.turnTimeoutMs ?? turnTimeoutMs(), preparationStarted = Date.now();
    let activity = null, activityWrites = Promise.resolve(), activityRunning = false, activityTerminal = false;
    const queueActivity = (status, stage) => {
      activityWrites = activityWrites.then(() => {
        if (!activityTerminal) return settleAuxiliary(Promise.resolve().then(() => syncStore.update(activity, status, stage)), options.signal);
      }).catch(() => {});
    };
    const terminalActivity = (status, failure) => {
      activityTerminal = true;
      if (!activity) return Promise.resolve();
      // Independent of the progress queue. The store's token and terminal CAS
      // keep late progress writes from overwriting this terminal status.
      return Promise.resolve().then(() => syncStore.update(activity, status, status, failure)).catch(() => {});
    };
    if (syncStore) {
      // Open SSE headers/heartbeats before potentially slow SQL preparation.
      if (typeof emit === 'function') emit('status', { stage: 'queued' });
      const prepared = await prepareWithinDeadline(async signal => {
        const syncConversation = request.conversationId || (await initial.conversationStore.session(userId, 'default')).id;
        if (signal.aborted) throw signal.reason;
        const handle = await syncStore.begin(userId, syncConversation, request.requestId, request.message,
          turnLimit + (legacyService.getCapabilities?.(userId)?.requestPolicy?.queueWaitMs || 0), { signal });
        return { syncConversation, handle };
      }, { signal: options.signal, timeoutMs: turnLimit, requestId: request.requestId,
        onLate: ({ handle }, error) => { void settleAuxiliary(Promise.resolve().then(() => syncStore.update(handle, 'failed', 'failed',
          { code: error.code, message: error.message }))); } });
      const { syncConversation, handle } = prepared;
      activity = handle;
      // Resolve the default conversation once, including requests crossing midnight.
      request.conversationId = syncConversation;
      // begin 已确认会话归属，默认会话也可靠；router 用此元帧补齐本次 live 句柄。
      if (typeof emit === 'function') emit('turn', { contractVersion: 1, requestId: request.requestId,
        conversationId: syncConversation });
      const forward = emit;
      emit = (event, data) => {
        if (event === 'status' && typeof data?.stage === 'string') {
          const status = activityRunning ? 'running' : 'queued';
          queueActivity(status, data.stage);
        }
        if (typeof forward === 'function') forward(event, data);
      };
    }
    const openMode = Boolean(request.mode), relaxedMode = openMode && request.mode !== 'operate';
    // §3b（2026-12-12 负责人调整：三种对话模式合并为一种，联网是独立开关、不受模式影响）：
    // 开放模式（chat / analysis / operate）下用户开了联网开关即可用；不带 mode 的业务链（旧版 APP）仍不联网。
    // 操作口径下联网沿用的既有兜底：每次搜索仍要 web_search 付费子授权；草稿/入账类说法仍过严格的真实性门；
    // 混读了账本的轮次里网页数字不进账本结论。
    const searchEnabled = openMode && initial.config.searchEnabled === true;
    const systemPrompt = (relaxedMode ? OPEN_SYSTEM_PROMPT : SYSTEM_PROMPT + (openMode
      ? '\n本轮为操作模式。所有业务能力均在能力目录中；未授权时先调用request_authorization请求会话或限时授权。操作授权只允许准备待确认草稿和保存用户要求的记忆，不能直接执行入库。' : '')) + (openMode
      ? '\n草稿或提案的保存数量和当前状态以TASK_INPUT.actualArtifacts的本会话存档统计为准，包含记账草稿及日记等业务提案。actualDrafts只是近期交易草稿窗口，空列表或未提供统计不表示没有创建过。过期表示曾生成但目前不能提交，不得说成当时只有说明文字或从未保存。' : '') + (searchEnabled ? WEB_SEARCH_PROMPT : '');
    const promptVersion = openMode ? relaxedMode ? 'life-assistant-open-v1' : PROMPT_VERSION + '-auth-v1' : PROMPT_VERSION;
    const personalSystemPrompt = personalizationStore ? systemPrompt + '\n' + PERSONALIZATION_PROMPT : systemPrompt;
    const promptDigest = personalizationStore || openMode
      ? hash({ systemPrompt: personalSystemPrompt, final: capabilityOnly ? CAPABILITY_FINALIZE_PROMPT
        : relaxedMode ? OPEN_FINALIZE_PROMPT : FINALIZE_PROMPT }) : PROMPT_DIGEST;
    const openDefinitions = searchEnabled ? toolRegistry.definitions({ open: true, searchEnabled: true }) : OPEN_DEFINITIONS;
    const contractDigest = openMode ? hash({ definitions: openDefinitions, catalog: CAPABILITY_CATALOG, mode: request.mode }) : CONTRACT_DIGEST;
    const initialFingerprint = fingerprint(initial.config), initialConnection = initial.connectionId;
    let conversationRef = null, queryContext = null, taskContext = null, retryClaimed = false;
    let storedTaskContexts = sanitizeTaskContexts(null), storedCoverage = sanitizeQueryCoverage(null), contextSummary = null;
    let lastModelContent = null, lastProviderRound = null, validationStage = 'provider-envelope', validationLogged = false;
    const memoryReceipts = [], memoryReadReceipts = [], memorySearchReceipts = [];
    const reasoningRounds = [];
    let liveReasoningChars = 0;
    const responseValidation = createResponseValidation(request.mode);
    let finalResponseValidation = null, finalMemoryClaims = null, finalReasoningScrub = null;
    let summaryDigestTargets = [];
    const run = initial.requestGuard.run(userId, { requestId: request.requestId, lane: 'v3-chat', input: request,
      maxProviderCalls, maxToolCalls, timeoutMs: Math.max(1, turnLimit - (Date.now() - preparationStarted)), dailyProviderLimit: initial.config.dailyProviderLimit, signal: options.signal,
      onWait: data => { if (typeof emit === 'function') emit('status', data); },
      failureNotice: () => [memoryFailureNotice(memoryReceipts), memoryDeleteFailureNotice(memoryReceipts)].filter(Boolean).join('\n') }, async budget => {
      if (activity) { activityRunning = true; queueActivity('running', 'thinking'); }
      const conversation = request.conversationId ? await initial.conversationStore.open(userId, request.conversationId, { historyLimit: 12 })
        : await initial.conversationStore.open(userId, (await initial.conversationStore.session(userId, 'default')).id, { historyLimit: 12 });
      budget.check();
      if (!syncStore && typeof emit === 'function') emit('turn', { contractVersion: 1, requestId: request.requestId,
        conversationId: conversation.id });
      if (request.retryOf) {
        if (typeof initial.conversationStore.claimRetry !== 'function')
          throw new AiError('重试关系暂时无法确认，请重新打开聊天', 503, 'AI_RETRY_UNAVAILABLE');
        await initial.conversationStore.claimRetry(userId, conversation.id, {
          retryOf: request.retryOf, requestId: request.requestId, message: request.message,
        });
        retryClaimed = true;
      }
      conversationRef = conversation;
      budget.check();
      const egress = createEgressPolicy({ userId, knownIds: [conversation.id, conversation.latestDraftId],
        extraSecrets: privateSecrets });
      const scrubConversationText = text => openMode ? egress.scrubText(text) : egress.scrub(text);
      const history = currentTurnIntent.topicReset ? [] : historySinceTopicBoundary(conversation.history || []);
      // Legacy resets have no persisted SQL cutoff. Rebuild only from the
      // bounded history instead of allowing separate loaders to resurrect it.
      const legacyTopicBoundary = !conversation.topicBoundary && history[0]?.role === 'user'
        && classifyCurrentTurn(history[0].content).topicReset;
      const loadStoredContext = !currentTurnIntent.topicReset && !legacyTopicBoundary && !capabilityOnly;
      const continuationOptions = { userId, conversationId: conversation.id, now: () => now().getTime() };
      const storedBusinessContinuation = capabilityOnly ? null : typeof initial.conversationStore.loadBusinessContinuation === 'function'
        ? await initial.conversationStore.loadBusinessContinuation(userId, conversation.id)
        : loadBusinessContinuation(conversation.history || [], continuationOptions);
      const parsedBudgetBatch = !currentTurnIntent.businessSuppressed
        ? parseBudgetContinuationSource({ message: businessMessage, sourceDate: todayShanghai(new Date(sentAt)) }) : null;
      let businessContinuation = currentTurnIntent.topicReset && storedBusinessContinuation
        ? clearBusinessContinuation(storedBusinessContinuation, { taskId: storedBusinessContinuation.taskId,
          revision: storedBusinessContinuation.revision, reason: 'topic_changed' }, continuationOptions)
        : parsedBudgetBatch?.ok && !storedBusinessContinuation?.items.some(item => item.status === 'prepared')
          ? buildBusinessContinuation({ ...continuationOptions, now: sentAt, originTurnId: request.requestId,
            message: businessMessage, sourceDate: todayShanghai(new Date(sentAt)), previous: storedBusinessContinuation }) : storedBusinessContinuation;
      let semanticTasks = loadStoredContext && typeof initial.conversationStore.loadSemanticTasks === 'function'
        ? await initial.conversationStore.loadSemanticTasks(userId, conversation.id)
        : loadStoredContext ? loadSemanticTasks(history, { userId, conversationId: conversation.id, now: sentAt }) : null;
      const initialSemanticTasks = semanticTasks;
      let projectedSemanticState = semanticTasks, currentArtifactSnapshot = null;
      if (semanticTasks?.tasks.some(task => task.proposalId)) {
        const domains = [...new Set(semanticTasks.tasks.filter(task => task.proposalId)
          .map(task => KIND_DOMAIN[task.kind.split('.')[0]]).filter(Boolean))];
        await grants.requireCoverage(userId, domains, host(initial.config), openMode
          ? { conversationId: conversation.id, access: 'read', reason: '同步当前相关草稿和提案的真实状态' } : {});
        budget.check();
        const projection = await projectSemanticArtifacts({ state: semanticTasks, executor, userId,
          conversationId: conversation.id, now: sentAt });
        projectedSemanticState = projection.state;
        semanticTasks = projection.state;
        currentArtifactSnapshot = projection.snapshot;
      }
      let semanticResolution = null, semanticEndedTask = false;
      let storedQueryContext = capabilityOnly || currentTurnIntent.topicReset ? null : loadStoredContext && typeof initial.conversationStore.loadQueryContext === 'function'
        ? await initial.conversationStore.loadQueryContext(userId, conversation.id)
        : history.findLast(item => item.queryContext)?.queryContext || null;
      if (!storedQueryContext && !capabilityOnly) for (const turn of history.filter(item => item.role === 'user')) {
        storedQueryContext = buildQueryContext({ message: turn.content, today: turn.sourceDate || todayShanghai(now()), previous: storedQueryContext }) || storedQueryContext;
      }
      queryContext = buildQueryContext({ message: businessMessage, today: todayShanghai(now()), previous: storedQueryContext });
      // §10：历史预算按当前模型解析（ai_config/history_tokens > env > contextWindow/3 > 3500）。
      // 2026-11-17：会话压缩水位线——「立即压缩」之前的轮次不占原文预算，只以摘要出现。
      const compaction = capabilityOnly ? null
        : await initial.conversationStore.getCompaction?.(userId, conversation.id) || null;
      const historySelection = selectBudgetedHistory(capabilityOnly ? [] : history, {
        budget: historyTokenBudget(initial.config), compactedBefore: compaction?.cursor || compaction?.messageId || null });
      const priorUserTurns = historySelection.turns;
      if (loadStoredContext && typeof initial.conversationStore.advanceContextSummary === 'function') {
        const coverage = await initial.conversationStore.advanceContextSummary(userId, conversation.id, {
          history, omitted: historySelection.omitted, scrub: text => egress.scrub(text) });
        contextSummary = coverage.summary;
        summaryDigestTargets = summaryTargets(coverage.pendingDigestTargets);
      } else {
        contextSummary = capabilityOnly || currentTurnIntent.topicReset ? null : buildContextSummary(loadStoredContext && typeof initial.conversationStore.loadContextSummary === 'function'
          ? await initial.conversationStore.loadContextSummary(userId, conversation.id)
          : history.findLast(item => item.contextSummary)?.contextSummary, historySelection.omitted, text => egress.scrub(text));
        summaryDigestTargets = summaryTargets(historySelection.omitted);
      }
      const storedPendingTransactions = capabilityOnly || currentTurnIntent.topicReset ? null : loadStoredContext && typeof initial.conversationStore.loadPendingTransactionContext === 'function'
        ? await initial.conversationStore.loadPendingTransactionContext(userId, conversation.id)
        : history.findLast(item => item.pendingTransactions || item.business?.pendingTransactions)?.pendingTransactions
          || history.findLast(item => item.business?.pendingTransactions)?.business.pendingTransactions || null;
      const pendingContext = relaxedMode ? null : sanitizePendingTransactionContext(storedPendingTransactions, { conversationId: conversation.id, now });
      if (request.pendingSelection && (pendingContext?.taskId !== request.pendingSelection.taskId ||
          pendingContext.revision !== request.pendingSelection.revision || !pendingContext.items[request.pendingSelection.itemIndex]))
        throw new AiError('待补卡已变化，请在最新待补卡重新选择笔次。', 409, 'AI_PENDING_CONFLICT');
      const selectedPendingIndex = request.pendingSelection?.itemIndex;
      async function assertCurrentPendingTask(connection) {
        if (!pendingContext || typeof initial.conversationStore.loadPendingTransactionTask !== 'function') return;
        const [owned] = await connection.execute('SELECT id FROM ai_conversation WHERE id=? AND user_id=? FOR UPDATE', [conversation.id, userId]);
        if (!owned.length) throw new AiError('原聊天已删除。', 404, 'AI_CONVERSATION_NOT_FOUND');
        const latest = await initial.conversationStore.loadPendingTransactionTask(userId, conversation.id, connection);
        if (latest?.taskId !== pendingContext.taskId || latest.revision !== pendingContext.revision || latest.status !== pendingContext.status)
          throw new AiError('待补状态已变化，请重新打开原卡。', 409, 'AI_PENDING_CONFLICT');
      }
      // 澄清反问卡：显式换题后不再注入；store 缺失时退化为近期历史投影（mapMessageRow 已透传 business.askUser）。
      const storedAskUser = capabilityOnly || currentTurnIntent.topicReset ? null
        : typeof initial.conversationStore.loadAskUserContext === 'function'
          ? await initial.conversationStore.loadAskUserContext(userId, conversation.id)
          : history.findLast(item => item.business?.askUser)?.business.askUser || null;
      const answeringStoredAsk = storedAskUser && !storedAskUser.answered && new Date(storedAskUser.expiresAt).getTime() > now().getTime() &&
        (options.askAnswer?.askId === storedAskUser.askId || (!storedAskUser.replied && request.message.startsWith('回答澄清提问：') &&
          priorUserTurns.at(-1)?.turnId === storedAskUser.turnId));
      const askUserContext = storedAskUser ? {
        // askId 不进模型上下文（外发纪律：uuid 级标识会被清洗为[历史标识]，且模型无用途）。
        version: 1, sequence: storedAskUser.sequence,
        status: storedAskUser.answered ? 'answered' : 'open', repliedEarlier: storedAskUser.replied === true,
        question: storedAskUser.question,
        options: (storedAskUser.options || []).map(option => ({ id: option.id, label: option.label,
          ...(option.detail ? { detail: option.detail } : {}) })),
        allowFreeText: storedAskUser.allowFreeText === true,
        currentTurnMayAnswer: !storedAskUser.answered,
      } : null;
      const historicalBudgetSources = !relaxedMode && !currentTurnIntent.businessSuppressed && /预算/.test(businessMessage)
        && typeof initial.conversationStore.loadBudgetUserSources === 'function'
        ? await initial.conversationStore.loadBudgetUserSources(userId, conversation.id) : [];
      const budgetPins = historicalBudgetSources.length ? { tasks: [{ fieldSources: Object.fromEntries(historicalBudgetSources.map((source, index) => [index, { ...source, quote: source.text }])) }] } : null;
      const sourcesToPin = semanticTasks || budgetPins ? { tasks: [...(semanticTasks?.tasks || []), ...(budgetPins?.tasks || [])] } : null;
      const pinnedSemanticSources = sourcesToPin ? pinSemanticUserSources({
        sources: priorUserTurns.map(item => ({ text: item.user, turnId: item.turnId || null, sourceDate: item.sourceDate || null })),
        semanticTasks: sourcesToPin, current: { text: request.message, id: request.requestId, date: todayShanghai(new Date(sentAt)) },
      }) : null;
      const { userTurns, userTurnDates, userTurnIds, pendingTransactions } = carryPendingTransactionSources({
        userTurns: pinnedSemanticSources?.map(source => source.text) || [...priorUserTurns.map(item => item.user), request.message],
        userTurnDates: pinnedSemanticSources?.map(source => source.sourceDate) || [...priorUserTurns.map(item => item.sourceDate || null), todayShanghai(now())],
        userTurnIds: pinnedSemanticSources?.map(source => source.turnId) || [...priorUserTurns.map(item => item.turnId || null), request.requestId],
        chronologicalSources: pinnedSemanticSources || [...selectHistoryTurns(history, { limit: 16 }).map(item => ({ text: item.user,
          sourceDate: item.sourceDate || null, turnId: item.turnId || null })),
        { text: request.message, sourceDate: todayShanghai(now()), turnId: request.requestId }],
        context: pendingContext, conversationId: conversation.id, now });
      const askOrigin = answeringStoredAsk ? userTurnIds.indexOf(storedAskUser.turnId) : -1;
      if (pinnedSemanticSources && userTurnIds.at(-1) !== request.requestId) throw new AiError('任务来源顺序失效，请重新读取。', 409, 'AI_SEMANTIC_SOURCE_CONFLICT');
      if (pinnedSemanticSources && semanticTasks?.tasks.some(task => Object.values(task.fieldSources).some(source => !userTurnIds.includes(source.turnId))))
        throw new AiError('本轮来源容量不足，无法安全承接任务；请明确单项任务。', 409, 'AI_SEMANTIC_SOURCE_LIMIT');
      // priorAnswers：最近三轮 assistant 上屏正文（落库前已过清洗/对账/claims 校验），
      // 供模型做指代消解（如「花的最多的地方」→ 上一轮谈的月份/主体）。失败占位轮次
      // 无衔接价值不纳入；截掉落库时拼接的 evidence 后缀（以「\n[」开头）与超长尾部。
      const claimSources = createClaimSourceEvidence({ userSources: userTurns.map((text, index) => ({ text,
        turnId: userTurnIds[index], sourceDate: userTurnDates[index], role: 'user' }))
        .filter(source => typeof source.turnId === 'string' && source.turnId && typeof source.sourceDate === 'string') });
      const historyContext = buildHistoryContext({ history: capabilityOnly ? [] : history, userTurns, userTurnDates, userTurnIds, scrub: scrubConversationText });
      let storedTaskContext = capabilityOnly || currentTurnIntent.topicReset ? null : loadStoredContext && typeof initial.conversationStore.loadTaskContext === 'function'
        ? await initial.conversationStore.loadTaskContext(userId, conversation.id) : history.findLast(item => item.taskContext)?.taskContext || null;
      // Conversations predating structured task memory still carry user intent.
      if (!storedTaskContext) for (const turn of priorUserTurns) storedTaskContext = buildTaskContext({
        message: turn.user, today: turn.sourceDate || todayShanghai(now()), previous: storedTaskContext }) || storedTaskContext;
      storedTaskContexts = sanitizeTaskContexts(capabilityOnly || currentTurnIntent.topicReset ? null : loadStoredContext && typeof initial.conversationStore.loadTaskContexts === 'function'
        ? await initial.conversationStore.loadTaskContexts(userId, conversation.id)
        : history.findLast(item => item.taskContexts)?.taskContexts || [storedTaskContext]);
      storedCoverage = sanitizeQueryCoverage(capabilityOnly || currentTurnIntent.topicReset ? null : loadStoredContext && typeof initial.conversationStore.loadQueryCoverage === 'function'
        ? await initial.conversationStore.loadQueryCoverage(userId, conversation.id)
        : history.findLast(item => item.queryCoverage)?.queryCoverage || storedQueryContext?.lastResults);
      storedTaskContext = currentTurnIntent.businessSuppressed ? null
        : selectTaskContext(storedTaskContexts, { message: businessMessage, previous: storedTaskContext });
      if (storedTaskContext?.subject === 'cards' && storedTaskContext.metric === 'card-consumption' && !storedTaskContext.scope) {
        const priorCardQuery = storedCoverage.results.findLast(result => result.datasetId === 'card-monthlyConsumption'
          && (!storedTaskContext.cardTypes.length || storedTaskContext.cardTypes.every(type => result.filters.cardTypes?.includes(type))));
        if (priorCardQuery) storedTaskContext = { ...storedTaskContext, scope: priorCardQuery.effectiveScope };
      }
      const taskContextInput = { message: request.message, today: todayShanghai(now()), previous: storedTaskContext,
        pendingContext, queryContext };
      taskContext = buildTaskContext(taskContextInput);
      const adjacentPendingTask = Boolean(pendingContext && pendingContext.turnId === priorUserTurns.at(-1)?.turnId);
      const primaryMode = taskContext?.mode;
      if (primaryMode !== 'pending-supplement' && (adjacentPendingTask || selectedPendingIndex != null))
        taskContext = buildTaskContext({ ...taskContextInput, adjacentPendingTask, pendingItemIndex: selectedPendingIndex });
      const contextualOnlySupplement = primaryMode !== 'pending-supplement' && taskContext?.mode === 'pending-supplement';
      const queryTaskBindings = relaxedMode ? [] : buildQueryTaskBindings({ message: businessMessage, today: todayShanghai(now()), tasks: storedTaskContexts });
      const currentBindings = queryTaskBindings.filter(binding => binding.taskContext.subject === taskContext?.subject);
      if (currentBindings.length === 1) taskContext = currentBindings[0].taskContext;
      const financeBindings = queryTaskBindings.filter(binding => binding.taskContext.subject === 'finance');
      if (financeBindings.length === 1) queryContext = financeBindings[0].queryContext;
      // The scalar query cursor belongs to finance. A named non-finance
      // subtask carries its own task scope and coverage, and must not persist
      // its dates or inherited finance metric into that separate cursor.
      if (taskContext?.mode === 'query' && taskContext.subject !== 'finance' && taskContext.targetDatasetId
        && queryTaskBindings.length <= 1 && !financeBindings.length) queryContext = null;
      // Final query routing follows an actual authorized read, not a lexical
      // query hint that may also describe an original-card continuation.
      let queryStage = false;
      const asksDraftStatus = /(?:草稿|这笔|刚才|之前|上一笔).*(?:入账|记好|状态|确认|核对)|(?:入账|记好).*(?:了吗|没有|没|是否)/.test(request.message);
      const historicalContinuationReply = !pendingTransactions && taskContext?.mode === 'chat' &&
        /银行|卡|账户|支付|现金|微信|支付宝|余额|金额|\d+\s*(?:元|块|毛|角|分)|^\s*\d+(?:\.\d{1,2})?\s*[，,。]?\s*$/.test(businessMessage);
      const draftStateNeeded = !capabilityOnly && conversation.latestDraftId && (asksDraftStatus || /核对|修改|草稿/.test(request.message)
        || historicalContinuationReply || ['record', 'pending-supplement'].includes(taskContext?.mode));
      const conversationArtifactStateNeeded = !capabilityOnly && openMode && asksConversationArtifactState(request.message);
      const draftStateAllowed = !openMode && draftStateNeeded && initial.businessPolicy?.domains.includes('finance');
      if (draftStateAllowed || conversationArtifactStateNeeded) {
        await grants.requireCoverage(userId, openMode ? [] : ['finance'], host(initial.config), openMode
          ? { conversationId: conversation.id, access: 'read', reason: '核对这段聊天实际生成的草稿和提案状态' } : {});
        budget.check();
      }
      let actualArtifacts = conversationArtifactStateNeeded
        ? await loadConversationArtifactState({ executor, userId, conversationId: conversation.id, now }) : null;
      const actualDrafts = draftStateAllowed
        ? await loadDraftContext({ legacyService, userId, conversation, history, scrub: text => egress.scrub(text) })
        : actualArtifacts ? actualArtifacts.groups.filter(group => group.type === 'draft')
          .map(group => ({ status: group.status, sourceText: null, count: group.count })) : [];
      budget.check();
      let memoryIndex;
      const personalState = !capabilityOnly && personalizationStore ? await personalizationStore.get(userId) : null;
      const personalContext = personalState ? buildPersonalizationContext(personalState, text => egress.scrub(text)) : null;
      const existingPersonalGrant = openMode && personalState && typeof grants.get === 'function'
        ? await grants.get(userId, conversation.id) : null;
      const mayUsePrivatePersonalization = !openMode || existingPersonalGrant?.granted === true
        && existingPersonalGrant.providerHost === host(initial.config);
      // Explicit response rules do not change the existing business authorization flow.
      if (personalContext && !mayUsePrivatePersonalization) { personalContext.profile = []; personalContext.profileEnabled = false; }
      const personalInformationUsed = personalContext?.profile.length > 0;
      const memorySecrets = [initial.config.apiKey, userId, conversation.id, conversation.latestDraftId]
        .filter(value => typeof value === 'string' && value.length >= 4);
      const safeMemoryPath = path => typeof path === 'string' && !memorySecrets.some(secret => path.includes(secret));
      const memoryMetadata = item => ({ path: item.path, title: egress.scrub(item.title), type: item.type,
        created: item.created, updated: item.updated, revision: item.revision, bytes: item.bytes });
      try {
        // Keep the existing session authorization behavior for private memory indexes.
        const mayLoadIndex = !capabilityOnly && (!openMode || personalState && mayUsePrivatePersonalization);
        const index = mayLoadIndex ? await memoryStore.list(userId) : { files: [], warnings: [] };
        const visible = index.files.filter(item => safeMemoryPath(item.path));
        memoryIndex = { files: visible.slice(0, 20).map(item => {
          const { created, revision, ...entry } = memoryMetadata(item); return entry;
        }), count: visible.length, truncated: index.truncated === true || visible.length > 20,
        warnings: redactContextData(index.warnings?.slice(0, 3) || [], text => egress.scrub(text)), untrusted: true };
      } catch (_) { memoryIndex = { files: [], count: null, unavailable: true, untrusted: true }; }
      budget.check();
      const responseLanguage = resolvePersonalizedLanguage(request.message, personalState, resolveResponseLanguage(request.message));
      const activeGrant = openMode && typeof grants.get === 'function' ? await grants.get(userId, conversation.id) : null;
      const budgetSourceCatalog = userTurnIds.every(id => typeof id === 'string' && id.length) && userTurnDates.every(date => typeof date === 'string')
        ? createBudgetSourceCatalog({ userTurns, userTurnIds, userTurnDates }) : null;
      let nativeBudgetPrepared = null;
      const budgetHasAuxiliaryRequest = hasBudgetAuxiliaryRequest(request.message, budgetSourceCatalog, userTurns.length - 1);
      // FP-5（PLAN_AI_V3_FASTPATH_EXTENSION_20261125 §5）：记忆写/删工具完成后由服务器直接成稿。
      let memoryFinalize = false;
      // FP-4 / FP-6（PLAN §5）：0 模型工具调用计划。命中时本轮不调供应商，直接以
      // 「模型已发起一次工具调用」的形态进入既有授权/校验/成文/持久化链路（结果同源）。
      // FP-6 优先于 FP-4（「购物预算 1500」会被判 record，预算必须先接）。
      // 开关快照：一轮只读一次，避免同一轮内多处判定看到不同的环境变量值。
      // 循环内的 FP-3/FP-5 判定也读这份快照（不再各自 process.env）。
      const fpFlags = fastPathFlags();
      const queryNeedsComposition = taskContext?.mode === 'query' && hasQueryRemainder(request.message, taskContext);
      const memoryScope = currentTurnIntent.memoryOperation === 'write' ? splitMemoryRequest(request.message) : null;
      const memoryRemainder = memoryScope?.rest || '';
      let zeroCall = null, zeroKind = null, zeroShadow = null;
      {
        const budgetPlan = fpFlags.budgetRegex
          && !relaxedMode && !capabilityOnly && !pendingContext && !businessContinuation
          ? planBudgetRegex({ message: businessMessage, catalog: budgetSourceCatalog, currentTurn: userTurns.length - 1 })
          : null;
        if (budgetPlan) {
          zeroCall = makeToolCall('budget', budgetPlan.args, request.requestId);
          zeroKind = 'budget';
        } else {
          const zeroMode = fpFlags.queryZeroMode;
          // 影子期允许 fallback 假设（用于比对"规则默认数据集"与模型选择是否一致）；
          // 接管必须显式钉定数据集（planned.explicit），不拿假设去查账。
          const planned = zeroMode !== 'off' && !relaxedMode && !capabilityOnly && !pendingContext && !businessContinuation
            ? planQueryZero({ task: taskContext, activeQuery: queryContext?.activeQuery,
              bindings: queryTaskBindings, message: request.message, allowFallback: zeroMode === 'shadow' })
            : null;
          if (planned && zeroMode === 'on' && planned.explicit && queryZeroDatasets().has(planned.datasetId)) {
            zeroCall = makeToolCall('query', planned.args, request.requestId);
            zeroKind = 'query';
          } else if (planned) {
            // 影子：不接管，但记下确定性参数，等模型真实调用时比对。
            zeroShadow = planned;
          }
        }
      }
      const messages = [{ role: 'system', content: personalSystemPrompt }, { role: 'user', content: `TASK_INPUT:\n${JSON.stringify({
        ...(openMode ? { mode: request.mode, capabilityCatalog: CAPABILITY_CATALOG,
          responsePolicy: { routing: 'choose-tools-from-scene-and-request', validation: 'server-observed-tools-and-artifacts',
            plainText: 'preserve-markdown', dataAccess: 'requires-authorization' },
          authorization: { granted: activeGrant?.granted === true && activeGrant.providerHost === host(initial.config),
            access: activeGrant?.access || null, lifetime: activeGrant?.lifetime || null, expiresAt: activeGrant?.expiresAt ?? null } } : {}),
        budgetSources: { sources: (budgetSourceCatalog?.sources || []).map(source => ({ ...source,
          text: scrubConversationText(source.text) })), version: 1 },
        requestBudget: { maxProviderCalls, maxToolCalls },
        semanticTasks: semanticTasks ? { version: 1, tasks: semanticTasks.tasks.map(task => ({
          taskRef: { taskId: task.taskId, itemId: task.itemId, revision: task.revision }, kind: task.kind,
          fields: redactContextData(task.fields, text => egress.scrub(text)),
          status: currentArtifactSnapshot?.tasks.find(entry => entry.taskKey === semanticArtifactTaskKey(task))?.status || task.status,
          ...(currentArtifactSnapshot?.tasks.find(entry => entry.taskKey === semanticArtifactTaskKey(task))?.observedVersion != null
            ? { observedVersion: currentArtifactSnapshot.tasks.find(entry => entry.taskKey === semanticArtifactTaskKey(task)).observedVersion } : {}),
          fieldSources: Object.fromEntries(Object.entries(task.fieldSources).map(([field, source]) => [field, {
            sourceTurn: userTurnIds.indexOf(source.turnId), quote: scrubConversationText(source.quote),
          }])), bookingPolicy: task.bookingPolicy ? { ruleId: task.bookingPolicy.ruleId,
            originalCurrency: task.bookingPolicy.originalCurrency, bookingBasis: task.bookingPolicy.bookingBasis,
            decisionStatus: task.bookingPolicy.decisionStatus, noConversion: true } : null,
        })) } : null,
        policyCatalog: POLICY_RULES,
        ...(currentTurnIntent.capabilityQuestion ? { capabilities: capabilityContext(initial.businessPolicy) } : {}),
        today: todayShanghai(now()), businessTimeZone: 'Asia/Shanghai', timestampTimeZone: 'UTC', responseLanguage, userTurns: userTurns.map(scrubConversationText),
        priorAnswers: historyContext.priorAnswers, userTurnDates, currentTurn: userTurns.length - 1,
        ...(memoryRemainder ? { memoryWriteSource: { quote: scrubConversationText(memoryScope.source),
          instruction: 'memory_write 只逐字保存此片段，其他诉求不写入记忆。' } } : {}),
        actualDrafts, hasPriorDraft: actualArtifacts ? actualArtifacts.awaitingConfirmationCount > 0
          : actualDrafts.some(draft => ['pending', 'reviewed'].includes(draft.status))
            || currentArtifactSnapshot?.artifacts.some(artifact => artifact.available && ['pending', 'reviewed'].includes(artifact.status)) === true,
        ...(actualArtifacts ? { actualArtifacts } : {}),
        ...(currentArtifactSnapshot ? { currentArtifactSnapshot } : {}),
        responseStage: capabilityOnly ? 'capability' : queryStage ? 'query' : 'business',
        taskContext: redactContextData(taskContext, text => egress.scrub(text)),
        currentTasks: queryTaskBindings.map(binding => redactContextData(binding.taskContext, text => egress.scrub(text))),
        taskContexts: redactContextData(currentTurnIntent.businessSuppressed ? sanitizeTaskContexts(null) : storedTaskContexts, text => egress.scrub(text)),
        currentTurnIntent: redactContextData(currentTurnIntent, text => egress.scrub(text)),
        pendingTransactions: redactContextData(pendingTransactions, text => egress.scrub(text)),
        ...(askUserContext ? { askUser: redactContextData(askUserContext, text => egress.scrub(text)) } : {}),
        contextSummary, memoryIndex, ...(personalContext ? { personalization: personalContext } : {}),
        historyBudget: { budget: historySelection.budget, estimatedTokens: historySelection.estimatedTokens,
          omittedTurns: historySelection.omitted.length, truncated: historySelection.truncated },
        turns: historyContext.turns.map(({ turnId, ...turn }) => turn),
        activeQuery: queryContext?.activeQuery ? { ...queryContext.activeQuery, category: queryContext.activeQuery.category ? egress.scrub(queryContext.activeQuery.category) : null } : null,
        previousQueryCoverage: redactContextData(storedCoverage.results, text => egress.scrub(text)),
        previousFailures: historyContext.previousFailures,
        availableDomains: initial.businessPolicy?.domains || [], availableActions: initial.businessPolicy?.actions || [],
      })}` }];
      // seen：同一参数只真正查询一次；模型重复调用时回放已取结果，不再额外读库或中断整轮。
      const projectionDomains = currentArtifactSnapshot ? [...new Set(projectedSemanticState?.tasks.filter(task => task.proposalId)
        .map(task => KIND_DOMAIN[task.kind.split('.')[0]]).filter(Boolean))] : [];
      const disclosed = new Set([...(draftStateAllowed ? ['finance'] : []), ...projectionDomains]), snapshots = [], datasets = new Map(), toolTrace = [], seen = new Map(), requiredActions = new Set();
      // 2026-11-21（7f79d795 复现）：list_choices 候选（含 choiceCoverage）是本轮读到的清单事实，
      // 数字证据校验必须拿到它们，否则「共 19 个分类」「尾号 6036」全部被判无证据。
      const choiceEvidences = () => {
        const choices = snapshots.flatMap(snapshot => snapshot.snapshot?.choices || []);
        return choices.length ? { choices, choiceCoverage: snapshots.flatMap(snapshot => snapshot.choiceCoverage || []) } : {};
      };
      const historyRefs = new Map(), queryInputs = new Map(), memoryErrors = [], memorySearchEvidence = [], calculations = [], scenarioContexts = [];
      let contextDisclosed = openMode && Boolean(draftStateAllowed || actualArtifacts || currentArtifactSnapshot || personalInformationUsed);
      let operationRequired = false;
      let memoryEpoch = 0;
      let toolAttempts = 0, numericRecoveryUsed = false;
      const failedTools = new Map();
      let disclosureBytes = 0, totalTokens = 0, usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cached_tokens: 0, reasoning_tokens: 0 }, output, finalizing = capabilityOnly;
      // 2026-11-17：本轮请求体上下文规模（取本轮最大一次），与 usage（各轮累加=供应商真实计费口径）并列。
      let contextStats = null;
      const status = data => { if (typeof emit === 'function') emit('status', data); };
      async function authorize(domains = [...disclosed], connection, access = 'read', reason) {
        access = operationRequired ? 'operate' : access;
        budget.check();
        const current = runtime(userId);
        if (current.connectionId !== initialConnection || fingerprint(current.config) !== initialFingerprint) throw new AiError('AI 连接已变化，本轮已停止，请重新发送', 409, 'AI_CONNECTION_EXPIRED');
        if (domains.some(domain => !current.businessPolicy?.domains.includes(domain))) throw new AiError('请求能力尚未开放', 403, 'AI_SCOPE_DENIED');
        if ([...requiredActions].some(action => !current.businessPolicy?.actions.includes(action))) throw new AiError('本次提案能力已关闭，未保存结果', 403, 'AI_ACTION_NOT_ALLOWED');
        try {
          await grants.requireCoverage(userId, domains, host(current.config), {
            ...(connection ? { executor: connection, lock: true } : {}),
            ...(openMode && (domains.length || contextDisclosed || access === 'operate')
              ? { conversationId: conversation.id, access, ...(reason ? { reason: egress.scrub(reason).slice(0, 200) } : {}) } : {}),
          });
          if (openMode && access === 'operate' && request.mode !== 'operate') {
            const error = new AiError('需要切换操作模式后才能准备草稿或保存记忆', 403, 'AI_GRANT_REQUIRED');
            error.authorizationRequest = { version: 1, conversationId: conversation.id, providerHost: host(current.config),
              access: 'operate', reason: egress.scrub(reason || '准备待确认的操作草稿或保存记忆').slice(0, 200),
              expiresAt: new Date(now()).getTime() + 600000 };
            throw error;
          }
          if (openMode && access === 'operate') operationRequired = true;
        }
        catch (error) {
          record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat', phase: 'gate',
            providerHost: host(current.config), model: current.config.model, status: 'error', errorCode: error.code,
            request: { domains }, response: { missingDomains: error.missingDomains || [], message: error.message } });
          throw error;
        }
        budget.check();
      }
      const continuationFollowup = /^(?:继续(?:[，,]\s*还有(?:一|两|二|三|\d+)笔)?|还有(?:一|两|二|三|\d+)笔|两个都提交|都提交)[，,。.!！?？\s]*$/.test(businessMessage.trim())
        || /^(?:继续|接着)(?:处理|准备|登记|创建)?(?:这组|本组|剩余|刚才的?)?预算[，,。.!！?？\s]*$/.test(businessMessage.trim())
        || /^取消(?:这组|本组|全部|所有)?预算[，,。.!！?？\s]*$/.test(businessMessage.trim());
      if ((request.continuation || parsedBudgetBatch?.ok || businessContinuation?.inputBinding &&
        /^\s*(?:人民币\s*)?\d[\d,]*(?:\.\d+)?\s*(?:元|圆|CNY)?\s*$/i.test(businessMessage) ||
        businessContinuation && (currentTurnIntent.topicReset && currentTurnIntent.businessSuppressed || continuationFollowup))
        && !currentTurnIntent.memoryRequest) return handleBusinessContinuation();
      async function handleBusinessContinuation() {
        if (request.continuation && (relaxedMode || currentTurnIntent.businessSuppressed || currentTurnIntent.topicReset))
          throw new AiError('请在操作模式选择当前有效的预算项目。', 409, 'AI_CONTINUATION_CONFLICT');
        if (request.continuation && (request.continuation.taskId !== storedBusinessContinuation?.taskId
          || request.continuation.revision !== storedBusinessContinuation?.revision
          || !storedBusinessContinuation?.items.some(item => item.itemId === request.continuation.itemId)))
          throw new AiError('预算选择版本或项目已变化，请重新读取。', 409, 'AI_CONTINUATION_CONFLICT');
        const domains = ['budget'];
        contextDisclosed = true;
        await authorize(domains, null, 'read', '读取本聊天的预算分项选择');
        if (!initial.businessPolicy?.actions.includes('budget.create')) throw new AiError('预算草稿能力尚未开放。', 403, 'AI_ACTION_NOT_ALLOWED');
        if (typeof executor.getConnection !== 'function') throw new AiError('预算续接必须支持事务。', 503, 'AI_TRANSACTION_REQUIRED');
        const conn = await executor.getConnection();
        try {
          await conn.beginTransaction();
          await authorize(domains, conn);
          if (typeof initial.conversationStore.loadBusinessContinuation === 'function') {
            const [owned] = await conn.execute('SELECT id FROM ai_conversation WHERE id=? AND user_id=? FOR UPDATE', [conversation.id, userId]);
            if (owned.length !== 1) throw new AiError('对话不存在或不属于当前用户。', 404, 'AI_CONVERSATION_EXPIRED');
            const current = await initial.conversationStore.loadBusinessContinuation(userId, conversation.id, conn);
            if (current?.taskId !== storedBusinessContinuation?.taskId || current?.revision !== storedBusinessContinuation?.revision)
              throw new AiError('预算分项状态已变化，请重新读取后选择。', 409, 'AI_CONTINUATION_CONFLICT');
          }
          let artifacts = [], answer = '请选择具体预算项目，再准备一张待核对草稿；本次没有登记预算。';
          const prepared = businessContinuation?.items.find(item => item.status === 'prepared');
          if (prepared && !currentTurnIntent.topicReset) {
            let proposal;
            try { proposal = await proposals.get(userId, prepared.proposalId, conn); }
            catch (error) {
              if (error.code !== 'AI_PROPOSAL_EXPIRED') throw error;
              businessContinuation = clearBusinessContinuation(businessContinuation, { taskId: businessContinuation.taskId,
                revision: businessContinuation.revision, reason: 'replaced' }, continuationOptions);
              answer = '原预算草稿已过期，这组续接已停止；请重新提供明确分项，不会自动重复创建。';
            }
            if (proposal) {
              if (proposal.conversationId !== conversation.id || proposal.kind !== 'budget.create'
                || proposal.sourceDigest !== hash({ taskId: businessContinuation.taskId, itemId: prepared.itemId, fieldsDigest: prepared.fieldsDigest }))
                throw new AiError('原预算草稿与本聊天的具体来源不匹配。', 409, 'AI_CONTINUATION_CONFLICT');
              if (['committed', 'discarded'].includes(proposal.status)) businessContinuation = updateBusinessContinuation(businessContinuation,
                { taskId: businessContinuation.taskId, revision: businessContinuation.revision, itemId: prepared.itemId,
                  action: proposal.status === 'committed' ? 'completed' : 'cancelled', proposalId: proposal.id }, continuationOptions);
              else { artifacts = [{ proposal }]; answer = '请先在原预算卡核对、修改或取消；本次没有重复创建草稿。'; }
            }
          }
          const cancelled = /取消(?:这组|本组|全部|所有|.*预算)|不再继续.*预算/.test(businessMessage);
          if (cancelled && businessContinuation && !['cleared', 'completed'].includes(businessContinuation.status)) {
            businessContinuation = clearBusinessContinuation(businessContinuation, { taskId: businessContinuation.taskId,
              revision: businessContinuation.revision, reason: 'cancelled' }, continuationOptions);
            answer = '已停止这组未处理的预算续接；已有草稿仍在原卡，本次没有执行或取消正式预算。';
          } else if (request.continuation && !artifacts.length && businessContinuation?.status !== 'cleared') {
            // A receipt refresh may advance the state while preserving the user's
            // concrete selection. Never guess a different item after a conflict.
            const selectionInput = { ...request.continuation, revision: businessContinuation.revision };
            if (request.continuation.taskId !== businessContinuation.taskId || request.continuation.revision !== storedBusinessContinuation?.revision)
              throw new AiError('预算选择版本已变化，请重新读取。', 409, 'AI_CONTINUATION_CONFLICT');
            const selection = selectBusinessContinuation(businessContinuation, selectionInput, continuationOptions);
            if (selection.action === 'clarify') {
              businessContinuation = updateBusinessContinuation(businessContinuation, { ...selectionInput, action: 'bind_input' }, continuationOptions);
              answer = '已定位这一条预算，请补充其金额；这不是正式登记或执行批准。';
            } else if (selection.action === 'prepare_proposal') {
              await authorize(domains, conn, 'operate', '准备你选择的这一条预算草稿');
              requiredActions.add('budget.create');
              const normalized = normalizeBusinessFields('budget.create', selection.fields, { now: now().getTime() });
              if (normalized.missingFields.length) throw new AiError('请在原预算入口补齐必填项。', 400, 'AI_PROPOSAL_INCOMPLETE');
              const proposal = await proposals.create(userId, { kind: 'budget.create', fields: normalized.fields, source: 'user-readonly',
                conversationId: conversation.id, sourceDigest: hash({ taskId: selection.taskId, itemId: selection.itemId,
                  fieldsDigest: selection.fieldsDigest }), check: connection => authorize(domains, connection, 'operate') }, conn);
              businessContinuation = updateBusinessContinuation(businessContinuation, { ...selectionInput, action: 'prepared', proposalId: proposal.id }, continuationOptions);
              artifacts = [{ proposal }]; answer = '已准备你选择的预算草稿，请在原卡核对后确认；尚未正式登记。';
            }
          } else if (!artifacts.length && businessContinuation?.inputBinding && /^\s*(?:人民币\s*)?\d[\d,]*(?:\.\d+)?\s*(?:元|圆|CNY)?\s*$/i.test(businessMessage)) {
            businessContinuation = updateBusinessContinuation(businessContinuation, { taskId: businessContinuation.taskId,
              revision: businessContinuation.revision, itemId: businessContinuation.inputBinding.itemId, action: 'supplement',
              message: businessMessage, sourceDate: todayShanghai(new Date(sentAt)), turnId: request.requestId }, continuationOptions);
            answer = '已补齐这条预算的金额，请选择该项目准备待核对草稿；本次尚未登记预算。';
          }
          if (currentTurnIntent.topicReset) answer = '已切换话题，之前的预算续接不再自动承接。';
          const summary = summarizeBusinessContinuation(businessContinuation, continuationOptions);
          const result = { contractVersion: 3, answer, conversationId: conversation.id, datasets: [], chart: null,
            businessContinuation: summary, ...(openMode ? { mode: request.mode } : {}), ...artifacts[0],
            operationOutcome: buildOperationOutcome(artifacts), toolTrace: [], promptVersion, promptDigest, contractDigest, disclosureBytes: 0,
            request: { requestId: request.requestId, providerCalls: 0, maxProviderCalls, maxToolCalls, toolCalls: 0,
              usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, ...(request.retryOf ? { retryOf: request.retryOf } : {}) } };
          const business = { ...result, businessContinuation, ...(artifacts[0]?.proposal ? { proposal: artifacts[0].proposal } : {}) };
          delete business.answer; delete business.conversationId;
          await initial.conversationStore.append(userId, conversation.id, { message: request.message, answer, business, sentAt,
            requestId: request.requestId, ...(topicBoundary ? { topicBoundary } : {}) }, conn);
          await initial.requestGuard.saveV3Recovery(conn, userId, request.requestId, result);
          await authorize(domains, conn); budget.check(); await conn.commit();
          return result;
        } catch (error) {
          await conn.rollback().catch(() => {});
          if (error instanceof AiError) throw error;
          if (['AI_CONTINUATION_CONFLICT', 'AI_CONTINUATION_ENDED'].includes(error.code))
            throw new AiError('这组预算的来源、项目或版本已变化，请重新读取后选择。', error.status || 409, error.code);
          throw error;
        } finally { conn.release(); }
      }
      const currentQueryGoals = queryGoals({ bindings: queryTaskBindings, taskContext, queryContext, message: businessMessage,
        previousTasks: storedTaskContexts, previousTask: storedTaskContext, coverage: storedCoverage });
      const turnGoals = createTurnGoals({ queryGoals: currentQueryGoals, memoryOperation: currentTurnIntent.memoryOperation,
        actions: initial.businessPolicy?.actions || [], message: businessMessage,
        taskContext: currentQueryGoals.length ? taskContext : null });
      const memorySearchContext = { message: request.message, taskContext, currentQueryGoals,
        hasBusinessTask: queryTaskBindings.length > 0 };
      const memorySearchGoal = explicitMemorySearchGoal(memorySearchContext);
      let requireQueryTool = false, freshQueryRecoveryUsed = false, languageRecoveryUsed = false, memoryTaskRecoveryUsed = false, failedMemoryTool = false, queryRecoveryOnly = false;
      let permittedToolNames = [], uncertainMemoryEffect = false;
      const missingQueryEvidence = () => relaxedMode ? [] : missingFreshGoals(currentQueryGoals, [...datasets.values()], queryInputs, todayShanghai(now()));
      const memoryTaskAttempted = () => !currentTurnIntent.memoryOperation || failedMemoryTool || toolTrace.some(item =>
        ({ write: ['memory_write'], delete: ['memory_delete', 'memory_write'], read: ['memory_read'], search: ['memory_search'], list: ['memory_list'] })[currentTurnIntent.memoryOperation]?.includes(item.tool));
      const targetedQueriesComplete = () => memoryTaskAttempted() && explicitQueriesComplete({ goals: currentQueryGoals, bindings: queryTaskBindings, taskContext,
        message: businessMessage, datasets: [...datasets.values()], queryInputs, today: todayShanghai(now()) });
      const dispatchTool = toolRegistry.dispatcher({ business: runBusinessTool, context: runContextTool,
        calculate: runCalcTool, 'budget-prepare': runBudgetPrepareTool, search: runSearchTool, authorization: runAuthorizationTool }, { open: openMode, searchEnabled });
      async function runTool(call) {
        checkModelOutput('tool-envelope', () => {
          if (!call || call.type !== 'function' || typeof call.id !== 'string' || !call.id || call.id.length > 128 ||
            !call.function || typeof call.function.arguments !== 'string' || call.function.arguments.length > (isContextMemoryTool(call.function.name) ? 18000 : 4000)) throw new AiError('模型工具调用格式无效', 502, 'AI_INVALID_RESULT');
        });
        let candidateArgs;
        try { candidateArgs = JSON.parse(call.function.arguments); } catch { /* JSON errors follow the marked validator. */ }
        if (containsReservedToolField(candidateArgs)) throw new AiError('工具参数不能控制身份、SQL、连接或凭据。', 403,
          permittedToolNames.includes(call.function.name) ? 'AI_INVALID_INPUT' : 'AI_TOOL_DENIED',
          { ruleId: 'tool-selection.forbidden-control', origin: 'model', stage: 'tools', recovery: 'BLOCKED', effects: 'none' });
        if (!permittedToolNames.includes(call.function.name))
          throw markToolSelectionError(new AiError('本轮未开放该工具', 403, 'AI_TOOL_DENIED'), permittedToolNames);
        // Latch attempts before authorization/SQL, including rejected or failed
        // tools. A later model answer cannot turn evidence checks back off.
        let registeredTool;
        try { registeredTool = toolRegistry.resolve(call.function.name, { open: openMode, searchEnabled }); }
        catch (error) { throw markToolSelectionError(error, definitions.filter(definition =>
          !queryRecoveryOnly || ['query_data', 'list_choices'].includes(definition.function.name)).map(definition => definition.function.name)); }
        responseValidation.recordTool(call.function.name);
        if (queryRecoveryOnly && !['query_data', 'list_choices'].includes(call.function.name))
          throw new AiError('查询补证阶段只允许只读业务查询，不能执行其他工具', 403, 'AI_TOOL_DENIED');
        if (numericRecoveryUsed && !isCalcTool(call.function.name))
          throw new AiError('数字核验纠正只允许确定性计算', 403, 'AI_TOOL_DENIED');
        let inputArgs;
        try { inputArgs = JSON.parse(call.function.arguments); } catch (_) {
          if (['calculate', 'search', 'context'].includes(registeredTool.family)) return dispatchTool(call.function.name, null, call);
          const error = new AiError('模型工具参数不是有效JSON', 502, 'AI_TOOL_ARGUMENT_INVALID');
          logToolValidationFailure(error, { requestId: request.requestId, conversationId: conversation.id, model: initial.config.model,
            round: lastProviderRound, tool: call.function.name, content: call.function.arguments }, privateSecrets);
          validationLogged = true;
          throw markToolParameterError(error, [{ path: '$', rule: 'json.invalid' }]);
        }
        return dispatchTool(call.function.name, inputArgs, call);
      }
      async function runBudgetPrepareTool(name, inputArgs) {
        let args;
        try { args = checkToolArguments(() => validateBudgetPrepareTool(name, inputArgs), inputArgs); }
        catch (error) {
          if (error.code === 'AI_BUDGET_PREPARE_INVALID') { error.code = 'AI_TOOL_ARGUMENT_INVALID'; markToolParameterError(error); }
          throw error;
        }
        const cacheKey = digestInput({ name, args });
        if (seen.has(cacheKey)) return seen.get(cacheKey);
        if (nativeBudgetPrepared) throw new AiError('已有预算准备输入，请先处理原卡，不重复准备另一项。', 409, 'AI_PROPOSAL_CONFLICT');
        if (toolAttempts >= maxToolCalls) throw new AiError('模型超过受控工具预算', 502, 'AI_LOOP_BLOCKED');
        toolAttempts++; budget.tool?.(name, args);
        requiredActions.add('budget.create'); contextDisclosed = true;
        await authorize(['budget'], null, 'operate', '准备你要求的这一笔预算草稿');
        const source = budgetSourceCatalog?.sources.find(item => item.sourceRef === args.sourceRef);
        const matchedTasks = initialSemanticTasks?.tasks.filter(task => task.kind === 'budget.create'
          && task.fields.title === source?.canonicalFields?.title) || [];
        const blocked = currentArtifactSnapshot?.tasks.find(entry => entry.blocked
          && matchedTasks.some(task => semanticArtifactTaskKey(task) === entry.taskKey));
        if (blocked) throw new AiError('相关原卡状态或版本尚未核实，请先读取原卡；本次不重复准备。', 409, 'AI_PROPOSAL_CONFLICT');
        try { nativeBudgetPrepared = prepareBudgetInput(args, {
          catalog: budgetSourceCatalog, currentTurn: userTurns.length - 1, userTurns, userTurnIds, userTurnDates,
          userId, conversationId: conversation.id, requestId: request.requestId, sentAt,
          previousState: projectedSemanticState, businessPolicy: initial.businessPolicy,
        }); } catch (error) {
          logToolValidationFailure(error, { requestId: request.requestId, conversationId: conversation.id,
            model: initial.config.model, round: lastProviderRound, tool: name, content: JSON.stringify(args) }, privateSecrets);
          record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat', phase: 'tool',
            providerHost: host(initial.config), model: initial.config.model, toolName: name, status: 'error', errorCode: error.code,
            request: { args, sourceCatalogDigest: hash(budgetSourceCatalog?.sources || []) },
            response: { issues: error.validationDiagnostic?.issues?.map(({ path, rule }) => ({ path, rule })) || [] } });
          // 负责人铁律：工具边界对模型产出的否决回流给模型在预算内纠正，
          // 不允许带模型指令原文的校验错误直接杀死轮次透给用户。
          throw markToolBoundaryFeedback(error);
        }
        const result = nativeBudgetPrepared.receipt;
        const bytes = Buffer.byteLength(JSON.stringify(result));
        if (bytes > MAX_TOOL_BYTES || disclosureBytes + bytes > MAX_DISCLOSURE_BYTES) throw new AiError('预算准备回执超过外发上限。', 400, 'AI_DISCLOSURE_LIMIT');
        disclosureBytes += bytes;
        const trace = { tool: name, domain: 'budget', records: 1, bytes, digest: hash(result) };
        toolTrace.push(trace); responseValidation.recordTool('query_data');
        record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat', phase: 'tool',
          providerHost: host(initial.config), model: initial.config.model, toolName: name, status: 'ok',
          request: { args, sourceCatalogDigest: hash(budgetSourceCatalog.sources.map(source => ({ ref: source.sourceRef, sourceDate: source.sourceDate }))) },
          response: result });
        if (typeof emit === 'function') emit('tool', trace);
        seen.set(cacheKey, result);
        return result;
      }
      async function runAuthorizationTool(name, inputArgs) {
        checkToolArguments(() => validateAuthorization(name, inputArgs), inputArgs);
        if (toolAttempts >= maxToolCalls) throw new AiError('模型超过受控工具预算', 502, 'AI_LOOP_BLOCKED',
    { ruleId: 'v3-request.tool-budget', origin: 'infrastructure', stage: 'tools', recovery: 'LIMIT_STOP', effects: 'none' });
        toolAttempts++; budget.tool?.(name, inputArgs);
        contextDisclosed = true;
        await authorize([], null, inputArgs.access, inputArgs.reason);
        return { authorized: true, access: inputArgs.access, lifetime: '由当前会话授权有效期决定' };
      }
      async function runBusinessTool(name, inputArgs, call) {
        if (currentTurnIntent.businessSuppressed && ['query_data', 'list_choices'].includes(call.function.name)) {
          throw new AiError('本轮只要求记忆处理或能力说明，没有要求重新读取业务数据', 403, 'AI_TOOL_DENIED');
        }
        const binding = call.function.name === 'query_data' ? selectQueryTaskBinding(queryTaskBindings, inputArgs?.datasetId) : null;
        const ownTask = relaxedMode ? null : queryTaskBindings.length ? binding?.taskContext : taskContext;
        const ownMessage = binding?.text || businessMessage;
        const ownQuery = relaxedMode ? null : queryTaskBindings.length ? binding?.queryContext : queryContext;
        const explicitQueryConstraints = !relaxedMode && call.function.name === 'query_data' ? extractExplicitQueryConstraints(ownMessage) : null;
        let queryInput = inputArgs;
        const queryDomain = getDatasetCapability(inputArgs?.datasetId)?.domain;
        if (call.function.name === 'query_data' && ownTask?.mode === 'query' && ownTask.scope
          && !['finance', 'card'].includes(queryDomain) && getDatasetCapability(inputArgs?.datasetId)?.datePolicy.semantics !== 'saved-state'
          && queryDomain === ownTask.subject && !ownTask.comparisonScopes?.length
          && ['startDate', 'endDate'].every(key => inputArgs[key] === undefined || typeof inputArgs[key] === 'string'
            && /^20\d{2}-\d{2}-\d{2}$/.test(inputArgs[key]) && Number.isFinite(Date.parse(inputArgs[key] + 'T00:00:00Z'))
            && new Date(inputArgs[key] + 'T00:00:00Z').toISOString().slice(0, 10) === inputArgs[key])) {
          queryInput = { ...inputArgs, ...ownTask.scope };
        }
        if (call.function.name === 'query_data' && ownTask?.mode === 'query' && ownTask.subject === 'cards') {
          queryInput = { ...inputArgs };
          if (ownTask.metric === 'card-count' && ['card-cards', 'card-counts', 'card-monthlyConsumption'].includes(inputArgs?.datasetId)) {
            queryInput.datasetId = 'card-counts';
            queryInput.filter = typeof inputArgs.filter === 'string' && ownMessage.includes(inputArgs.filter) ? inputArgs.filter : '';
            delete queryInput.sort;
            delete queryInput.direction;
            delete queryInput.groupBy;
          }
          if (['card-counts', 'card-monthlyConsumption'].includes(queryInput.datasetId) && ownTask.allCardTypes === true) {
            // Explicit all-card intent includes virtual accounts. The model
            // must not silently turn it into only the two bank-card types.
            delete queryInput.cardTypes;
            if (typeof queryInput.filter === 'string' && /^(?:信用卡?|借记卡?|储蓄卡?|现金|微信|支付宝|虚拟余额)$/.test(queryInput.filter)
              && !ownMessage.includes(queryInput.filter)) queryInput.filter = '';
          }
          if (['card-counts', 'card-monthlyConsumption'].includes(queryInput.datasetId) && ownTask.cardTypes.length) {
            queryInput.cardTypes = ownTask.cardTypes;
            // A stale card-type word is not a card-name search. Only remove a
            // known type label that the current utterance did not ask to match;
            // explicit names and all other free-text filters remain intact.
            if (queryInput.datasetId === 'card-monthlyConsumption' && typeof queryInput.filter === 'string'
              && /^(?:信用卡?|借记卡?|储蓄卡?)$/.test(queryInput.filter)
              && !ownMessage.includes(queryInput.filter)) queryInput.filter = '';
          }
          if (ownTask.metric === 'card-consumption' && queryInput.datasetId === 'card-monthlyConsumption') {
            const monthly = /每月|每个月|各月|逐月|按月|走势|趋势/.test(ownMessage);
            const hasMaximum = /最大|最多|最高|第一/.test(stripQueryPresentationText(ownMessage));
            const capability = getDatasetCapability(queryInput.datasetId);
            if (monthly && !hasMaximum
              && (queryInput.groupBy === undefined || capability.acceptedArgs.groupings.includes(queryInput.groupBy))) {
              queryInput.groupBy = capability.defaults.groupBy;
              if (queryInput.sort === undefined || SORTS.includes(queryInput.sort)) queryInput.sort = capability.defaults.sort;
            } else if (hasMaximum) {
              queryInput.sort = 'amountDesc';
              if (!monthly) queryInput.groupBy = 'card';
            } else if (ownTask.chartRequest?.type === 'pie' && !monthly) queryInput.groupBy = 'card';
            const cardScope = explicitPeriod(ownMessage, todayShanghai(now()), ownTask.scope)
              || (storedTaskContext?.subject === 'cards' || binding ? ownTask.scope : null);
            if (cardScope && !ownTask.comparisonScopes.length) Object.assign(queryInput, cardScope);
          }
        }
        if (call.function.name === 'query_data' && typeof inputArgs?.datasetId === 'string' && inputArgs.datasetId.startsWith('finance-') && ownQuery) {
          const boundQuery = bindQuerySubject(ownQuery, { filter: inputArgs.filter, message: ownMessage });
          // The finance cursor follows the finance clause actually read. A
          // later finance follow-up must not inherit another subject's dates.
          queryContext = boundQuery;
          const resolved = resolveQueryArgs(inputArgs, boundQuery);
          const metric = resolved.metric || boundQuery.activeQuery?.metric;
          queryInput = { ...inputArgs, startDate: resolved.startDate, endDate: resolved.endDate,
            direction: resolved.direction === 0 ? 'expense' : resolved.direction === 1 ? 'income' : typeof resolved.direction === 'string' ? resolved.direction : 'both',
            filter: resolved.category || resolved.filter || '' };
          if (metric === 'transaction-max') Object.assign(queryInput, { datasetId: 'finance-transactions', direction: queryInput.direction === 'income' ? 'income' : 'expense', sort: 'amountDesc' });
          if (metric === 'daily-max') Object.assign(queryInput, { datasetId: 'finance-daily',
            direction: queryInput.direction === 'income' ? 'income' : 'expense', sort: queryInput.direction === 'income' ? 'incomeDesc' : 'expenseDesc' });
        }
        let args;
        try {
          // Validate the model's entire original range before any saved-state
          // pinning. Bad calendars, reversed/future ranges and capability
          // restrictions must still follow the existing guard/recovery path.
          if (call.function.name === 'query_data') {
            // Check original types/calendars/capability and reader sorts before
            // correcting any semantic scope or default sort.
            const originalArgs = validateTool(call.function.name, inputArgs, todayShanghai(now()));
            const readerIssue = readerSortIssue(inputArgs);
            // 2026-11-18（批次四）：把本轮已读数据集 id 传给钉定裁决——
            // 「单意图 + 已读钉定目标」后的跨域补充查放行（负债=账单+分期+资产组成等组合问题）；
            // 多 goals 场景不放行（goals 配对门照旧拦证据齐后的多余读取）。
            const readDatasetIds = [...datasets.values()]
              .map(dataset => dataset?.queryMeta?.datasetId).filter(Boolean);
            const allowSupplemental = (currentQueryGoals?.length || 0) <= 1;
            let targetIssue = targetDatasetIssue(inputArgs, ownTask, { message: ownMessage, readDatasetIds, allowSupplemental });
            if (!targetIssue && queryTaskBindings.length && !binding && currentQueryGoals.length
              && currentQueryGoals.length === queryTaskBindings.length) targetIssue = { path: 'datasetId', rule: 'dataset.intent.required',
                allowedValues: currentQueryGoals.map(goal => goal.task.targetDatasetId) };
            const filterIssue = filterBasisIssue(originalArgs, { task: ownTask, message: ownMessage, constraints: explicitQueryConstraints,
              previousTask: selectTaskContext(storedTaskContexts, { message: ownMessage, previous: storedTaskContext }),
              coverage: storedCoverage, queryContext: ownQuery });
            const issues = [readerIssue, targetIssue, filterIssue].filter(Boolean);
            if (targetIssue?.allowedValues.length === 1 && inputArgs.sort !== undefined) {
              const targetCap = getDatasetCapability(targetIssue.allowedValues[0]);
              const targetSorts = targetCap.acceptedArgs.readerSorts.length ? targetCap.acceptedArgs.readerSorts : targetCap.acceptedArgs.sorts;
              if (!targetSorts.includes(inputArgs.sort) && !readerIssue) issues.push({ path: 'sort', rule: 'dataset.readerSort', allowedValues: targetSorts });
            }
            if (issues.length) {
              await authorize([...new Set([...disclosed, originalArgs.domain, ...((targetIssue?.allowedValues || []).map(id => getDatasetCapability(id)?.domain).filter(Boolean))])]);
              const error = new AiError('工具参数与当前明确的数据集意图或排序能力不一致', 400, 'AI_TOOL_ARGUMENT_INVALID');
              error.validationDiagnostic = { issues };
              throw markToolParameterError(error, issues);
            }
            queryInput = pinDatasetSort(queryInput, ownTask);
          }
          args = validateTool(call.function.name, queryInput, todayShanghai(now()));
          if (explicitQueryConstraints) {
            queryInput = pinExplicitQueryConstraints(queryInput, explicitQueryConstraints, ownMessage);
            args = validateTool(call.function.name, queryInput, todayShanghai(now()));
          }
          if (call.function.name === 'query_data' && args.datasetId === 'account-balances'
            && requiresAssetCompositionDataset({ message: ownMessage, taskContext: ownTask, bindings: queryTaskBindings })) {
            // Validate the original arguments first, then keep permission gates
            // authoritative. The rejected detail packet never reaches SQL.
            await authorize([...new Set([...disclosed, args.domain, 'asset'])]);
            const issues = [{ path: 'datasetId', rule: 'dataset.assetComposition.required' }];
            const error = new AiError('按账户类型及币种的资产组成须读取全量组成汇总，请改用 asset-composition', 400, 'AI_TOOL_ARGUMENT_INVALID');
            error.validationDiagnostic = { issues };
            throw markToolParameterError(error, issues);
          }
          const cardHistoryMetric = { 'card-bills': 'card-bills', 'card-repayments': 'card-repayments' }[args.datasetId];
          if (call.function.name === 'query_data' && cardHistoryMetric && ownTask?.mode === 'query'
            && ownTask.subject === 'cards' && ownTask.metric === cardHistoryMetric && ownTask.scope
            && !ownTask.comparisonScopes?.length) {
            // Original model dates have already passed the unchanged validation above.
            // A legal different month must not replace a user's explicit/inherited card-history scope.
            queryInput = { ...queryInput, ...ownTask.scope };
            args = validateTool(call.function.name, queryInput, todayShanghai(now()));
          }
          if (call.function.name === 'query_data' && getDatasetCapability(args.datasetId)?.datePolicy.semantics === 'saved-state') {
            const savedScope = ownTask?.scope || explicitPeriod(ownMessage, todayShanghai(now()), ownQuery?.activeQuery) || initial.scope;
            const pinned = validateTool('query_data', { datasetId: args.datasetId,
              ...(savedScope ? { startDate: savedScope.startDate, endDate: savedScope.endDate } : {}) }, todayShanghai(now())).scope;
            queryInput = { ...queryInput, startDate: pinned.startDate, endDate: pinned.endDate };
            args = validateTool(call.function.name, queryInput, todayShanghai(now()));
          }
        }
        catch (error) {
          logToolValidationFailure(error, { requestId: request.requestId, conversationId: conversation.id, model: initial.config.model,
            round: lastProviderRound, tool: call.function.name, content: call.function.arguments,
            effectiveContent: JSON.stringify(queryInput) }, privateSecrets);
          validationLogged = true;
          if (error.code !== 'AI_SCOPE_INVALID' || !hasInvalidUserDates(request.message)) markToolParameterError(error,
            error.code === 'AI_SCOPE_INVALID' ? [{ path: 'startDate', rule: 'scope.calendar' }, { path: 'endDate', rule: 'scope.calendar' }] : undefined);
          throw error;
        }
        if (call.function.name === 'query_data') {
          queryInput = resumePageInput(ownMessage, queryInput, storedCoverage, queryContext);
          args = validateTool(call.function.name, queryInput, todayShanghai(now()));
        }
        // 2026-11-18（PLAN_AI_REGEX_OVERHAUL 批次二）：cardRef 显式引用——模型从卡片清单
        // 回执里取候选柄（r_ 形态）精确定位卡片，读侧按服务端反解的 id 命中；
        // 原话语序正则降级为兜底。ref 只能出自本轮获准回执（snapshots.refMap），
        // cardId 由服务端反解产生、不进模型视野。
        if (call.function.name === 'query_data' && typeof args.cardRef === 'string' && args.cardRef) {
          const refSource = snapshots.find(snapshot => snapshot.refMap?.[args.cardRef]?.kind === 'card');
          if (!refSource) {
            const issues = [{ path: 'cardRef', rule: 'dataset.cardRef.required' }];
            throw markToolParameterError(new AiError('卡片候选柄不在本轮已取清单中：请先用 list_choices 或 card-cards 读取卡片清单，再引用回执行里的 ref', 400, 'AI_TOOL_ARGUMENT_INVALID'), issues);
          }
          queryInput = { ...queryInput, cardId: await previews.resolve(userId, refSource.previewId, args.cardRef, 'card') };
        }
        const key = hash({ name: call.function.name, scope: args.scope, requestedScope: args.requestedScope,
          datasetId: args.datasetId, group: args.group, filter: args.filter, offset: args.offset || 0,
          direction: args.direction, sort: args.sort, groupBy: args.groupBy, limit: args.limit, bankName: args.bankName, cardType: args.cardType, cardTypes: args.cardTypes,
          // 分类清单的类型过滤必须参与回放键：漏掉会让不同 categoryType 的查询回放
          // 第一次的结果，模型看到「categoryType 被忽略」并误判（实机 79f1d943/13:43）。
          categoryType: args.categoryType || null,
          resolution: args.resolution || 'auto', cursor: args.cursor || null,
          cardId: queryInput.cardId || null, cardRef: args.cardRef || null });
        if (seen.has(key)) {
          const cached = seen.get(key);
          const replay = { ...cached, ...queryEffectiveArgs(call.function.name, inputArgs,
            redactContextData(args, text => egress.scrub(text)), cached) };
          const bytes = Buffer.byteLength(JSON.stringify(replay));
          if (bytes > MAX_TOOL_BYTES || disclosureBytes + bytes > MAX_DISCLOSURE_BYTES) throw new AiError('本次必要数据超过外发上限，请缩小范围', 400, 'AI_DISCLOSURE_LIMIT',
    { ruleId: 'v3-request.disclosure-budget', origin: 'infrastructure', stage: 'tools', recovery: 'LIMIT_STOP', effects: 'none' });
          disclosureBytes += bytes;
          return replay;
        }
        if (toolAttempts >= maxToolCalls) throw new AiError('模型超过受控工具预算', 502, 'AI_LOOP_BLOCKED',
    { ruleId: 'v3-request.tool-budget', origin: 'infrastructure', stage: 'tools', recovery: 'LIMIT_STOP', effects: 'none' });
        toolAttempts++;
        budget.tool?.(call.function.name, args);
        // 分类清单元数据（list_choices + categoryType）不含金额/流水，按负责人拍板豁免数据授权卡；
        // 其它工具/域仍走既有授权门，避免为分类开通用后门。
        const categoryMetadataRead = call.function.name === 'list_choices' && args.group === 'categories'
          && typeof args.categoryType === 'string';
        await authorize([...new Set([...disclosed, ...(categoryMetadataRead ? [] : [args.domain])])]);
        status({ stage: 'reading', tool: call.function.name, domain: args.domain, datasetId: args.datasetId || null });
        const repo = repository || (liveRepository ||= createBusinessReadRepository({ dbConfig: initial.config.db, now }));
        // businessRead's fixedAsset snapshot uses the original utterance to
        // decide whether recycle-bin rows are in scope (restore/permanentDelete).
        // Passing the message keeps that existing switch reachable from V3.
        if (queryInput.cardId) args.cardId = queryInput.cardId;
        args.queryId = `q_${crypto.randomBytes(12).toString('hex')}`;
        queryInputs.set(args.queryId, args);
        const raw = call.function.name === 'query_data' && args.domain === 'finance' && typeof repo.queryDataset === 'function'
          ? await repo.queryDataset(userId, { ...args, message: ownMessage })
          : await repo.query(userId, { ...args, ...args.scope, message: ownMessage,
            ...(call.function.name === 'list_choices' ? { candidateOnly: true } : {}) });
        budget.check();
        const selected = redactSelectedText(selectSnapshot(call.function.name, args, raw,
          { cardType: requestedCardType(ownMessage, raw.choices?.cards || []) }), raw, userId, privateSecrets);
        selected.datasets = enrichAnalysisDatasets(selected.datasets, {
          comparisonScopes: ownTask?.comparisonScopes, comparisonDatasets: [...datasets.values()],
          comparisonDirection: ownQuery?.activeQuery?.direction === 1 ? 'income' : 'expense' });
        if (call.function.name === 'query_data') {
          if (args.cursor && !selected.datasets[0]?.queryMeta?.page?.offset)
            throw new AiError('此结果没有应用续查凭据，请重新查询第一页', 400, 'AI_QUERY_CURSOR_INVALID');
          fitQueryWindow(selected, args, userId, 12 * 1024, now());
        }
        const prepared = await previews.prepare(userId, { message: request.message, scope: args.scope, snapshot: selected,
          conversationId: conversation.id, connectionId: initialConnection, provider: initialFingerprint, context: [] });
        // 与入口授权门同一豁免口径：分类清单元数据不弹数据授权卡。
        await authorize([...new Set([...disclosed, ...(categoryMetadataRead ? [] : [args.domain])])]);
        const approved = await previews.approveAndGet(userId, prepared.previewId, request.consent);
        const [claimed] = await executor.execute('UPDATE ai_analysis_preview SET request_id=? WHERE id=? AND user_id=? AND expires_at>? AND request_id IS NULL AND approved_at>=0',
          [request.requestId, prepared.previewId, userId, new Date(now()).getTime()]);
        if (claimed.affectedRows !== 1) throw new AiError('查询授权证物已使用，本轮已停止', 409, 'AI_PREVIEW_ALREADY_SENT');
        const payload = await previews.toProvider(userId, prepared.previewId);
        const toolResult = { scope: payload.scope, datasets: payload.datasets, choices: payload.choices, asOf: payload.asOf,
          readContracts: datasetReadContracts(payload.datasets.map(dataset => dataset.datasetId)),
          ...(call.function.name === 'list_choices' ? { choiceCoverage: payload.choiceCoverage || selected.choiceCoverage || choiceCoverage(args, raw, selected) } : {}),
          ...(args.queryNotice ? { queryNotice: args.queryNotice } : {}) };
        const effective = queryEffectiveArgs(call.function.name, inputArgs,
          redactContextData(args, text => egress.scrub(text)), toolResult);
        Object.assign(toolResult, effective);
        if (call.function.name === 'query_data' && payload.datasets.length === 1) {
          const source = payload.datasets[0];
          const identity = pageCompactionIdentity(args, userId, { queryMeta: source.queryMeta,
            conversationId: conversation.id, now: now().getTime() });
          if (identity) toolResult.datasets = [{ ...source, compactionIdentity: identity }];
        }
        const bytes = Buffer.byteLength(JSON.stringify(toolResult));
        if (bytes > MAX_TOOL_BYTES || disclosureBytes + bytes > MAX_DISCLOSURE_BYTES) throw new AiError('本次必要数据超过外发上限，请缩小范围', 400, 'AI_DISCLOSURE_LIMIT',
    { ruleId: 'v3-request.disclosure-budget', origin: 'infrastructure', stage: 'tools', recovery: 'LIMIT_STOP', effects: 'none' });
        // Authorization is checked immediately before the next provider call too.
        if (!categoryMetadataRead) disclosed.add(args.domain);
        disclosureBytes += bytes; snapshots.push({ ...approved, previewId: prepared.previewId, rawChoices: raw.choices, rawDatasets: raw.datasets,
          ...(toolResult.choiceCoverage?.cards && !args.filter && !args.bankName && !args.cardType ? { completeAccounts: completeCardCandidates(raw) } : {}),
          ...(call.function.name === 'list_choices' ? { choiceCoverage: toolResult.choiceCoverage } : {}) });
        for (const dataset of payload.datasets) datasets.set(dataset.queryMeta?.queryId || dataset.datasetId, dataset);
        const trace = { tool: call.function.name, domain: categoryMetadataRead ? null : args.domain, ...(args.datasetId ? { datasetId: args.datasetId } : {}),
          ...(call.function.name === 'query_data' ? { queryId: args.queryId } : {}),
          records: payload.datasets.reduce((count, dataset) => count + dataset.rows.length, 0) + Object.values(payload.choices).reduce((count, rows) => count + rows.length, 0),
          bytes, digest: prepared.digest, previewId: prepared.previewId };
        toolTrace.push(trace);
        record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat', phase: 'tool',
          providerHost: host(initial.config), model: initial.config.model, toolName: call.function.name,
          request: inputArgs, response: { ...trace, result: toolResult, ...effective }, status: 'ok' });
        if (typeof emit === 'function') emit('tool', trace);
        seen.set(key, toolResult);
        return toolResult;
      }
      async function runContextTool(name, inputArgs) {
        if (openMode) {
          contextDisclosed = true;
          await authorize(undefined, null, isMemoryMutation(name) ? 'operate' : 'read', name === 'memory_delete'
            ? '删除你明确要求忘掉的记忆' : name === 'memory_write' ? '保存你要求记住的信息' : '读取必要的记忆或历史对话');
        }
        const key = hash({ name, args: inputArgs, ...(isContextMemoryTool(name) && !isMemoryMutation(name) ? { memoryEpoch } : {}) });
        if (seen.has(key) && seen.get(key)?.interception?.recovery !== 'AI_REVISE') return seen.get(key);
        if (toolAttempts >= maxToolCalls) throw new AiError('模型超过受控工具预算', 502, 'AI_LOOP_BLOCKED',
    { ruleId: 'v3-request.tool-budget', origin: 'infrastructure', stage: 'tools', recovery: 'LIMIT_STOP', effects: 'none' });
        toolAttempts++;
        // Failed calls also consume budget, and identical writes never repeat a side effect.
        seen.set(key, null);
        await authorize();
        let result, contextExecutionStarted = false;
        try {
          const args = checkToolArguments(() => isMemoryDeleteTool(name) ? validateMemoryDeleteTool(name, inputArgs)
            : isMemoryTool(name) ? validateMemoryTool(name, inputArgs) : validateHistoryTool(name, inputArgs), inputArgs);
          if (isContextMemoryTool(name) && personalState?.settings.useMemory === false)
            throw new AiError('用户已关闭使用记忆，请在 AI 个性化页面管理', 403, 'AI_MEMORY_DISABLED');
          budget.tool?.(name, isContextMemoryTool(name) && !isMemoryMutation(name) ? { args, memoryEpoch } : args);
          status({ stage: 'reading', tool: name });
          if (name === 'memory_list') {
            const index = await memoryStore.list(userId), visible = index.files.filter(item => safeMemoryPath(item.path));
            const files = visible.slice(args.offset, args.offset + args.limit);
            result = { files: files.map(memoryMetadata), count: visible.length, totalBytes: index.totalBytes,
              truncated: index.truncated === true || args.offset + files.length < visible.length,
              nextOffset: args.offset + files.length < visible.length ? args.offset + files.length : null,
              warnings: redactContextData(index.warnings?.slice(0, 3) || [], text => egress.scrub(text)), untrusted: true };
          } else if (name === 'memory_read') {
            if (!safeMemoryPath(args.path)) throw new AiError('记忆文件名含凭据或内部标识，不能对外读取', 400, 'AI_MEMORY_SENSITIVE_DATA');
            const entry = await memoryStore.read(userId, args), page = memoryReadPage(entry.content, args);
            const content = egress.scrub(page.content);
            result = { ...memoryMetadata(entry), ...page, content, contentRedacted: content !== page.content,
              source: egress.scrub(Array.from(entry.source).slice(0, 300).join('')), untrusted: true };
          } else if (name === 'memory_search') {
            const found = await memoryStore.search(userId, args);
            const visible = found.matches.filter(item => safeMemoryPath(item.path));
            result = { ...found, count: visible.length, matches: visible.map(item => {
              const text = egress.scrub(item.text);
              return { ...item, text, textRedacted: text !== item.text };
            }),
              warnings: redactContextData(found.warnings?.slice(0, 3) || [], text => egress.scrub(text)), untrusted: true };
          } else if (name === 'memory_write') {
            if (uncertainMemoryEffect) throw new AiError('上次记忆操作的结果尚未确认，请先核对记忆状态。', 409, 'AI_RECEIPT_REQUIRED',
              { ruleId: 'memory-write.uncertain-prior-effect', origin: 'infrastructure', stage: 'tools', recovery: 'READ_RECEIPT', effects: 'uncertain' });
            const evidence = args.evidence;
            const partialDeletion = args.operation === 'patch' && !args.content.replace(/^\s*>\s?/gm, '').trim();
            const source = evidence.historyRef != null ? historyRefs.get(evidence.historyRef)
              : Number.isInteger(evidence.sourceTurn) && userTurns[evidence.sourceTurn] != null ? { role: 'user', text: userTurns[evidence.sourceTurn] } : null;
            if (!source || source.role !== 'user' || !source.text.includes(evidence.quote)) {
              throw new AiError('记忆必须逐字引用本轮或历史工具返回的真实用户原话', 400, 'AI_MEMORY_SOURCE_INVALID');
            }
            if ([args.path, args.title, args.content, evidence.quote].some(value => memorySecrets.some(secret => value.includes(secret)))) {
              throw new AiError('记忆内容含凭据或内部标识，请只保存相关偏好或背景', 400, 'AI_MEMORY_SENSITIVE_DATA');
            }
            if (partialDeletion) {
              // Removing a complete record needs the same current-turn request
              // and model-visible read revision as deleting an entire file.
              validateMemoryDeleteEvidence({ path: args.path, expectedRevision: args.expectedRevision,
                evidence: { sourceTurn: evidence.sourceTurn, quote: evidence.quote }, reason: args.reason },
              { userTurns, currentTurn: userTurns.length - 1, readReceipts: memoryReadReceipts });
            }
            // Neither a previous memory nor assistant prose may authorize a new remembered fact.
            const previous = args.operation === 'patch' ? await memoryStore.read(userId, { path: args.path }) : null;
            const scopedWrite = scopeMemoryWrite(args, source.text, previous, partialDeletion);
            contextExecutionStarted = true;
            const saved = await memoryStore.write(userId, { ...scopedWrite, signal: budget.signal });
            memoryEpoch++;
            const deletionEffect = partialDeletion && saved.changed === true ? { partialDeleted: true } : {};
            memoryReceipts.push({ saved: true, path: saved.path, revision: saved.revision, changed: saved.changed, ...deletionEffect });
            result = { status: 'saved', ...memoryMetadata(saved), changed: saved.changed, ...deletionEffect };
          } else if (name === 'memory_delete') {
            if (uncertainMemoryEffect) throw new AiError('上次记忆操作的结果尚未确认，请先核对记忆状态。', 409, 'AI_RECEIPT_REQUIRED',
              { ruleId: 'memory-delete.uncertain-prior-effect', origin: 'infrastructure', stage: 'tools', recovery: 'READ_RECEIPT', effects: 'uncertain' });
            validateMemoryDeleteEvidence(args, { userTurns, currentTurn: userTurns.length - 1, readReceipts: memoryReadReceipts });
            if (!safeMemoryPath(args.path)) throw new AiError('记忆路径无效', 400, 'AI_MEMORY_SENSITIVE_DATA');
            contextExecutionStarted = true;
            const deleted = memoryDeletion
              ? await memoryDeletion(userId, args.path, { expectedRevision: args.expectedRevision }, { signal: budget.signal })
              : await memoryStore.remove(userId, { path: args.path, expectedRevision: args.expectedRevision, signal: budget.signal });
            memoryEpoch++; memoryReceipts.push({ ...deleted, deleted: true });
            result = { status: 'deleted', ...deleted, deleted: true };
          } else if (name === 'history_search') {
            const rows = await historyReader.search(userId, conversation.id, args);
            const matches = rows.slice(0, args.limit).filter(item => ['user', 'assistant'].includes(item.role)).map(item => {
              const ref = `h_${crypto.randomBytes(16).toString('hex')}`;
              historyRefs.set(ref, item);
              const chars = Array.from(item.text);
              return { ref, role: item.role, text: egress.scrub(chars.slice(0, 500).join('')), sourceDate: item.sourceDate,
                ...(item.sourceTime ? { sourceTime: item.sourceTime } : {}),
                status: item.status, truncated: chars.length > 500 };
            });
            result = { matches, count: matches.length, untrusted: true };
          } else {
            const item = historyRefs.get(args.ref);
            if (!item) throw new AiError('历史引用不属于本轮查询结果', 400, 'AI_HISTORY_REF_INVALID');
            const chars = Array.from(item.text);
            result = { ref: args.ref, role: item.role, text: egress.scrub(chars.slice(0, 3000).join('')),
              ...(item.sourceTime ? { sourceTime: item.sourceTime } : {}),
              sourceDate: item.sourceDate, status: item.status, truncated: chars.length > 3000, untrusted: true };
          }
        } catch (error) {
          if (['AI_LOOP_BLOCKED', 'AI_REQUEST_CANCELLED', 'AI_TURN_TIMEOUT', 'AI_SCOPE_DENIED', 'AI_CONNECTION_EXPIRED'].includes(error.code)) throw error;
          if (contextExecutionStarted) uncertainMemoryEffect = true;
          if (!contextExecutionStarted && ['AI_MEMORY_SOURCE_INVALID', 'AI_MEMORY_CONTENT_NOT_SOURCED', 'AI_HISTORY_REF_INVALID',
            'AI_MEMORY_DELETE_NOT_REQUESTED', 'AI_MEMORY_DELETE_SOURCE_INVALID', 'AI_MEMORY_DELETE_REVISION_REQUIRED'].includes(error.code))
            markInterception(error, { ruleId: `context-evidence.${name}.${error.code}`, origin: 'model', stage: 'tools', recovery: 'AI_REVISE', effects: 'none' });
          stopAtBoundary(error, { ruleId: `context-tool.${name}`, stage: 'tools',
            effects: contextExecutionStarted ? 'uncertain' : 'none', recovery: contextExecutionStarted ? 'READ_RECEIPT' : 'SYSTEM_RECOVERY' });
          const decision = publicInterception(error);
          result = { ...(isToolParameterError(error) ? toolErrorFeedback(error, inputArgs, lastProviderRound < maxProviderCalls - 1 && toolAttempts < maxToolCalls) : {}),
            status: 'error', code: error.code && /^AI_/.test(error.code) ? error.code : 'AI_CONTEXT_TOOL_FAILED', interception: decision,
            recoverable: decision.recovery === 'AI_REVISE', retryAllowed: decision.recovery === 'AI_REVISE' && lastProviderRound < maxProviderCalls - 1 && toolAttempts < maxToolCalls,
            message: egress.scrub(error instanceof AiError ? error.message : '记忆或历史暂时无法读取，请稍后重试。') };
          if (isMemoryMutation(name)) memoryErrors.push(result);
        }
        await authorize();
        const bytes = Buffer.byteLength(JSON.stringify(result));
        if (bytes > MAX_TOOL_BYTES || disclosureBytes + bytes > MAX_DISCLOSURE_BYTES) throw new AiError('本次必要数据超过外发上限，请缩小范围', 400, 'AI_DISCLOSURE_LIMIT',
    { ruleId: 'v3-request.disclosure-budget', origin: 'infrastructure', stage: 'tools', recovery: 'LIMIT_STOP', effects: 'none' });
        disclosureBytes += bytes;
        if (isContextMemoryTool(name) && result.status === 'error') failedMemoryTool = true;
        if (name === 'memory_read' && result.status !== 'error') memoryReadReceipts.push({ ...result });
        if (name === 'memory_search' && result.status !== 'error') {
          memorySearchReceipts.push({ ...result });
          memorySearchEvidence.push({ args: validateMemoryTool(name, inputArgs), result: { ...result }, epoch: memoryEpoch });
        }
        const trace = { tool: name, records: result.matches?.length ?? result.files?.length ?? (result.status === 'error' ? 0 : 1), bytes, digest: hash(result) };
        toolTrace.push(trace);
        record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat', phase: 'tool',
          providerHost: host(initial.config), model: initial.config.model, toolName: name,
          request: inputArgs, response: { ...trace, result }, status: result.status === 'error' ? 'error' : 'ok' });
        if (typeof emit === 'function') emit('tool', trace);
        seen.set(key, result);
        return result;
      }
      // calculate 记账口径与 runContextTool 一致：预算锁定、去重缓存、字节上限、
      // tool 事件审计（request/response 含表达式与结果）。参数或算式错误以
      // status:error 结果反馈模型重试，不中断整轮——与记忆/历史工具同语义。
      async function runCalcTool(name, inputArgs) {
        const key = hash({ name, args: inputArgs });
        if (seen.has(key) && seen.get(key)?.interception?.recovery !== 'AI_REVISE') return seen.get(key);
        if (toolAttempts >= maxToolCalls) throw new AiError('模型超过受控工具预算', 502, 'AI_LOOP_BLOCKED',
    { ruleId: 'v3-request.tool-budget', origin: 'infrastructure', stage: 'tools', recovery: 'LIMIT_STOP', effects: 'none' });
        toolAttempts++;
        seen.set(key, null);
        let result;
        try {
          const args = checkToolArguments(() => validateCalcTool(name, inputArgs), inputArgs);
          budget.tool?.(name, args);
          result = evaluateCalc(args);
        } catch (error) {
          if (['AI_LOOP_BLOCKED', 'AI_REQUEST_CANCELLED', 'AI_TURN_TIMEOUT', 'AI_SCOPE_DENIED', 'AI_CONNECTION_EXPIRED'].includes(error.code)) throw error;
          if (['AI_CALC_ARGUMENT_INVALID', 'AI_CALC_INVALID_EXPRESSION', 'AI_CALC_DIVIDE_BY_ZERO', 'AI_CALC_OVERFLOW'].includes(error.code) && getInterception(error)?.recovery !== 'BLOCKED')
            markInterception(error, { ruleId: `calculation.${error.code}`, origin: 'model', stage: 'tools', recovery: 'AI_REVISE', effects: 'none' });
          stopAtBoundary(error, { ruleId: 'calculation.infrastructure', stage: 'tools' });
          result = { status: 'error', code: error.code && /^AI_/.test(error.code) ? error.code : 'AI_CALC_FAILED',
            interception: publicInterception(error), recoverable: getInterception(error).recovery === 'AI_REVISE',
            message: error instanceof AiError ? error.message : '计算服务暂时不可用，请稍后重试。' };
        }
        const bytes = Buffer.byteLength(JSON.stringify(result));
        if (bytes > MAX_TOOL_BYTES || disclosureBytes + bytes > MAX_DISCLOSURE_BYTES) throw new AiError('本次必要数据超过外发上限，请缩小范围', 400, 'AI_DISCLOSURE_LIMIT',
    { ruleId: 'v3-request.disclosure-budget', origin: 'infrastructure', stage: 'tools', recovery: 'LIMIT_STOP', effects: 'none' });
        disclosureBytes += bytes;
        const trace = { tool: name, records: result.status === 'error' ? 0 : 1, bytes, digest: hash(result) };
        if (result.status !== 'error') calculations.push(result);
        toolTrace.push(trace);
        record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat', phase: 'tool',
          providerHost: host(initial.config), model: initial.config.model, toolName: name,
          request: inputArgs, response: { ...trace, result }, status: result.status === 'error' ? 'error' : 'ok' });
        if (typeof emit === 'function') emit('tool', trace);
        seen.set(key, result);
        return result;
      }
      let searchAttempts = 0;
      let stoppedSearchResult = null;
      const searchSources = new Map();
      async function runSearchTool(name, inputArgs) {
        // 场景门先于参数/预算/HTTP；模型强行请求也不能越过该门。
        if (!searchEnabled) throw new AiError('本轮未开放联网搜索', 403, 'AI_TOOL_DENIED');
        // §3b：每一次联网调用都必须落在有效会话授权下——无授权=整轮带授权卡失败，
        // 用户批准（access='web_search'）后重发才继续；与数据授权同流。
        await grants.requireWebSearch(userId, conversation.id, host(initial.config));
        if (stoppedSearchResult) return stoppedSearchResult;
        if (toolAttempts >= maxToolCalls) throw new AiError('模型超过受控工具预算', 502, 'AI_LOOP_BLOCKED',
    { ruleId: 'v3-request.tool-budget', origin: 'infrastructure', stage: 'tools', recovery: 'LIMIT_STOP', effects: 'none' });
        toolAttempts++;
        let result;
        try {
          if (++searchAttempts > 2) throw new AiError('本轮搜索次数已达上限', 429, 'AI_WEB_SEARCH_TURN_LIMIT');
          const args = checkToolArguments(() => validateWebSearchTool(name, inputArgs), inputArgs);
          budget.check();
          budget.tool?.(name, { ...args, searchAttempt: searchAttempts });
          result = await webSearchTools.search(initial.config, args, { egress, signal: budget.signal,
            reserve: input => { budget.check(); return searchBudget.reserve(input); } });
          budget.check();
        } catch (error) {
          if (['AI_LOOP_BLOCKED', 'AI_REQUEST_CANCELLED', 'AI_TURN_TIMEOUT', 'AI_SCOPE_DENIED', 'AI_CONNECTION_EXPIRED'].includes(error.code)) throw error;
          stopAtBoundary(error, { ruleId: 'web-search.infrastructure', stage: 'tools' });
          result = { status: 'error', code: /^AI_WEB_SEARCH_/.test(error.code || '') ? error.code : 'AI_WEB_SEARCH_FAILED',
            interception: publicInterception(error), recoverable: getInterception(error).recovery === 'AI_REVISE',
            message: error instanceof AiError ? egress.scrub(error.message) : '搜索暂时不可用，请稍后重试。', untrusted: true };
        }
        if (result.status === 'error' && result.interception?.recovery !== 'AI_REVISE') stoppedSearchResult = result;
        const bytes = Buffer.byteLength(JSON.stringify(result));
        if (bytes > MAX_TOOL_BYTES || disclosureBytes + bytes > MAX_DISCLOSURE_BYTES)
          throw new AiError('本次必要数据超过外发上限，请缩小范围', 400, 'AI_DISCLOSURE_LIMIT',
    { ruleId: 'v3-request.disclosure-budget', origin: 'infrastructure', stage: 'tools', recovery: 'LIMIT_STOP', effects: 'none' });
        disclosureBytes += bytes;
        if (result.status === 'ok') for (const item of result.results || []) searchSources.set(item.url, item);
        const trace = { tool: name, records: result.results?.length || 0, bytes, digest: hash(result),
          // P2（chat-demo 模式④）：已清洗搜索词随 trace 下发（SSE 供过程区轮播；回执供审计）。error 轮无 query。
          ...(typeof result.query === 'string' && result.query ? { query: result.query } : {}) };
        toolTrace.push(trace);
        record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat', phase: 'web_search',
          providerHost: new URL(initial.config.searchBaseUrl).host, toolName: name,
          request: { query: result.query || egress.scrub(inputArgs?.query || '').slice(0, 120) },
          response: { ...trace, cached: result.cached === true, sourceHosts: (result.results || []).map(item => new URL(item.url).host) },
          status: result.status === 'error' ? 'error' : 'ok', errorCode: result.code || null });
        if (typeof emit === 'function') emit('tool', trace);
        return result;
      }
      // ===== V4 对话内记账短路（PLAN_AI_V4_CHAT_CAPTURE_20261122）=====
      // 业务模式下新建交易陈述（taskContext.mode === 'record'，isNewTransactionStatement 判定
      // 含显式金额/记账动词与查询文本前置排除）：跳过模型证据循环，走 V4 确定性管道——
      // 一次模型调用提取语义值，服务器校验+候选匹配，captureCard 随轮返回；用户在卡片上
      // 填空确认后走 /v4/capture/confirm 出草稿，最终入账仍复用 /v3/drafts/:id/commit 链
      // （授权/资金核验/落库全复用，零新增资金执行面）。
      // 降级方向（fail-open）：语义提取失败/开关关闭/空识别 → 记审计后落回 V3 原模型循环，
      // 不比现状差；env AI_V4_CAPTURE_IN_CHAT=0 一行回退。
      // 续接轮（pending-supplement/pending-cancel）、记忆操作、换题、能力问答、open 模式一律不短路。
      async function persistCaptureResult({ captureCard, answer }) {
        const conn = await executor.getConnection();
        try {
          await conn.beginTransaction();
          const operationOutcome = buildOperationOutcome([]);
          const result = { contractVersion: 3, answer, conversationId: conversation.id, datasets: [], chart: null,
            captureCard, operationOutcome, toolTrace: [], promptVersion: CAPTURE_PROMPT_VERSION,
            promptDigest, contractDigest, disclosureBytes: 0,
            // providerCalls 用闸门真实计数（语义提取这一次调用），不能写死 1：
            // 回执校验会拿它与 ai_request_run.provider_calls 逐值比对。
            // FP-7 重新发起是 0 模型轮（不调语义提取）：providerCalls=0 时必须带 0 模型标记，
            // 否则 v3RecoveryValid 按 toolCalls=0 形态拒收 → 409 AI_RECEIPT_UNAVAILABLE 整笔回滚。
            request: { requestId: request.requestId, providerCalls: budget.calls, maxProviderCalls, maxToolCalls, toolCalls: 0, usage,
              ...(contextStats ? { context: contextStats } : {}), ...zeroModelMarker(budget.calls) } };
          const savedTask = taskContext ? finalizeTaskContext(taskContext, { status: 'awaiting_input', turnId: request.requestId }) : null;
          const appendPayload = { message: request.message, answer, draft: null, sentAt, requestId: request.requestId,
            business: { contractVersion: 3, operationOutcome, toolTrace: [], promptVersion: CAPTURE_PROMPT_VERSION,
              promptDigest, contractDigest, disclosureBytes: 0, request: result.request, captureCard },
            ...(request.retryOf ? { retryOf: request.retryOf } : {}),
            ...(savedTask ? { taskContext: savedTask, taskContexts: upsertTaskContext(storedTaskContexts, savedTask) } : {}),
            queryCoverage: attachQueryCoverage(storedCoverage, [], { turnId: request.requestId, queryInputs: [] }),
            contextSummary };
          await initial.conversationStore.append(userId, conversation.id, appendPayload, conn);
          await initial.requestGuard.saveV3Recovery(conn, userId, request.requestId, result);
          await conn.commit();
          return result;
        } catch (error) { await conn.rollback().catch(() => {}); throw error; }
        finally { conn.release(); }
      }
      // FP-2 落库（PLAN_AI_V3_FASTPATH_EXTENSION_20261125 §5）：待补补充轮 0 模型。
      // 只更新待补上下文与回执（pendingTask + business.pendingTransactions），不入账、不出草稿；
      // providerCalls 取闸门真实计数（0），与预算续接「确定性分项 providerCalls:0」同口径。
      async function persistPendingSupplement({ pendingTask, answer, cancelled = false }) {
        const conn = await executor.getConnection();
        try {
          await conn.beginTransaction();
          await assertCurrentPendingTask(conn);
          const operationOutcome = buildOperationOutcome([]);
          const summary = ['awaiting_input', 'awaiting_confirmation'].includes(pendingTask?.status)
            ? summarizePendingTransactionTask(pendingTask, { conversationId: conversation.id, now }) : null;
          const result = { contractVersion: 3, answer, conversationId: conversation.id, datasets: [], chart: null,
            ...(summary ? { pendingTask: summary } : {}),
            operationOutcome, toolTrace: [], promptVersion, promptDigest, contractDigest, disclosureBytes: 0,
            // 0 模型轮标记：providerCalls=0 且没有 businessContinuation 时，回执必须靠它通过
            // v3RecoveryValid（toolCalls=0 形态）。缺它 → 409 AI_RECEIPT_UNAVAILABLE + 整笔回滚。
            // 标记统一由 fastpath/flags 的 zeroModelMarker 产生（复查 N3：消除双写点口径差）。
            request: { requestId: request.requestId, providerCalls: budget.calls, maxProviderCalls, maxToolCalls,
              toolCalls: 0, usage, ...zeroModelMarker(budget.calls) } };
          const savedTask = taskContext ? finalizeTaskContext(taskContext, {
            status: pendingTask?.status === 'awaiting_input' ? 'awaiting_input' : 'succeeded',
            turnId: request.requestId }) : null;
          const appendPayload = { message: request.message, answer, draft: null, sentAt, requestId: request.requestId,
            business: { contractVersion: 3, operationOutcome, toolTrace: [], promptVersion, promptDigest, contractDigest,
              disclosureBytes: 0, request: result.request, pendingTransactions: pendingTask,
              ...(cancelled ? { pendingCancelled: true } : {}) },
            ...(request.retryOf ? { retryOf: request.retryOf } : {}),
            ...(savedTask ? { taskContext: savedTask, taskContexts: upsertTaskContext(storedTaskContexts, savedTask) } : {}),
            queryCoverage: attachQueryCoverage(storedCoverage, [], { turnId: request.requestId, queryInputs: [] }),
            contextSummary };
          await initial.conversationStore.append(userId, conversation.id, appendPayload, conn);
          await initial.requestGuard.saveV3Recovery(conn, userId, request.requestId, result);
          await conn.commit();
          return result;
        } catch (error) { await conn.rollback().catch(() => {}); throw error; }
        finally { conn.release(); }
      }
      // 短路口径收窄（真机已验收行为保持）：只接管「无待补批次、无预算续接任务、非预算意图、
      // 原话含金额候选」的干净新建交易。
      // ① pendingContext 存在=会话有未完成批次，补充/续接必须走 V3 语义链（重放③④的带金额补充轮）；
      // ② businessContinuation 存在=预算分项续接进行中（「把刚才那一笔购物预算算进去」），预算管道优先；
      // ③ 原话含「预算」=预算意图（prepare_budget 管道/预算提案），不是交易登记（「购物预算 1500 元」
      //    会被 isNewTransactionStatement 判 record——「购」+显式金额——但语义是预算，必须留在 V3）；
      // ④ 无金额候选的模糊指令（「帮我记一下 4 号那笔钱」）继续走 V3 澄清卡链（重放①，ask_user 真机
      //    验收行为）。金额候选=数字+单位 或 剥掉日期数字（N月/N号/N日）后仍含数字——2026-11-22 实机
      //    258cc419 轮修复：「买菜花了 3.8；喝茶 花了38」省略单位曾落回 V3 门循环被弱模型耗尽。
      // ⑤ V4 卡片接管的是信息基本齐全的明确记账（含无单位数字金额）——缺项用户在卡片上填。
      // 授权前置：V4 卡片读 card_base/bus_category（finance 域），未授权轮不接管（authorize 抛
      // AI_GRANT_REQUIRED → 降级 V3 → 授权卡，行为与 V3 一致，不白耗 provider 调用）。
      // ⑥ 模式可达性（2026-11-22 实机 258cc419 复盘修复）：原条件 `!openMode` 把 operate（生活助手·
      //    操作模式）一并排除，而 operate 正是负责人实际记账入口 → 短路在真实使用路径上从未可达
      //    （全库 ai_call_log phase='v4-capture' 0 条、meta.business.captureCard 0 条），每轮都落回
      //    V3 六层门循环被弱模型（sensenova-6.8-flash-lite）耗尽成 AI_VALIDATION_EXHAUSTED。
      //    改为只排除纯闲聊/分析（relaxedMode = chat/analysis），放行 business(无 mode) 与 operate。
      // ⑦ 特殊账务（转账/还款/退款/分期/购汇/提现…）不接管：V3 原链会按 AI_ACTION_NOT_ALLOWED
      //    明确拒绝普通收支草稿；V4 若接走会把它包装成普通支出（2026-11-23 审计修复）。
      // ⑧ 外币不接管（2026-11-25 审计补丁 D4）：原判定没有外币排除，而 v4/validate.js 的
      //    validateFields 不校验币种、confirm 端点写死 currency:'CNY' —— 「在香港花了 100 港币」
      //    会出「支出 100 元」卡并按人民币入账。判定纯函数见 service/fastpath/capture.js 第 11 项。
      //
      // 调用形状（PLAN_AI_V3_FASTPATH_EXTENSION_20261125 §3）：判定与执行都收在
      // service/fastpath/*；本处只保留唯一调用点，后续快路径在此注册即可，不再改主编排结构。
      const reminderDraft = fpFlags.all && !relaxedMode && !capabilityOnly && !pendingContext && !businessContinuation &&
        !currentTurnIntent.businessSuppressed && !options.askAnswer ? planTodoReminderDraft(request.message) : null;
      const fast = reminderDraft ? null : await fastpaths.tryRun({
        task: taskContext, intent: currentTurnIntent, queryGoals: currentQueryGoals, message: request.message,
        pending: pendingContext, continuation: businessContinuation,
        openMode, relaxedMode, capabilityOnly, mode: request.mode,
        specialAccounting: SPECIAL_ACCOUNTING, hasAmount: hasAmountCandidate,
        userId, request, conversation, record,
        // 审计 phase 由各路径自带（capture='v4-capture'、supplement='meta'），均为前端白名单已有值。
        runners: {
          // FP-7 过期草稿重新发起（0 模型，PLAN_AI_EXPIRED_DRAFT_REISSUE_20261212）：判定见 fastpath/reissue.js。
          // 选不出唯一一笔过期草稿 → null（静默回落，不写审计）。
          reissue: async () => {
            // 先按只读口径取候选（与 FP-1 读候选同一授权）：读不到、或本会话没有能唯一选定的过期草稿
            // → null，静默回落。顺序很重要——分析模式下若先要操作授权，一句没有对应草稿的「补录那笔」
            // 会平白弹出切换模式的授权框。
            try { await authorize(['finance']); }
            catch (error) {
              // 未授权不是异常路径：照常回落，由后续链路按既有方式向用户要授权。其它错误（预算/连接变化）照抛。
              if (!error?.code?.startsWith('AI_GRANT_') && error?.code !== 'AI_DOMAIN_NOT_GRANTED') throw error;
              return null;
            }
            const expired = await legacyService.listExpiredDrafts?.(userId, conversation.id);
            if (!expired?.length) return null;
            const choices = await listChoiceRows(executor, userId);
            const amounts = extractTransactionAmounts(request.message,
              { tails: choices.cards.map(card => card.tail).filter(Boolean) });
            const draft = pickExpiredDraft({ drafts: expired, message: request.message, choices, amounts });
            if (!draft) return null;
            // 准备草稿是写入级动作，按 operate 口径过网关：业务/操作模式放行；分析/闲聊模式由 authorize
            // 按既有规则抛 AI_GRANT_REQUIRED（带 authorizationRequest）。这次异常不能让注册表当“降级”吞掉——
            // 带回调用点原样抛出，前端才会弹授权框、同意后切到操作模式重试。
            try { await authorize(['finance'], undefined, 'operate', '重新发起过期的记账草稿'); }
            catch (error) {
              if (!error?.authorizationRequest) throw error;
              return { authorizationRequired: error };
            }
            // 同一张过期草稿反复发起 → 同一张卡；已经发过就原样再给一次（确认端有回执重放保护，不会重复出草稿）。
            const captureId = reissueCaptureId(draft.id);
            const captureCard = await legacyService.loadCaptureCard?.(userId, conversation.id, captureId)
              || buildReissueCard({ draft, choices, conversationId: conversation.id, requestId: request.requestId, captureId, clock: now });
            if (!captureCard) return null;
            return { captureCard, answer: egress.scrub(reissueAnswer(captureCard)), usage: null, parseFallback: false,
              taskContext: reissueTaskContext() };
          },
          // FP-8 分析/闲聊模式下的明确记账指令（判定见 fastpath/recordSwitch.js）：同上，确定性请求切换操作模式。
          recordSwitch: async () => {
            try { await authorize(['finance'], undefined, 'operate', '把这句记账准备成待核对的卡片'); }
            catch (error) {
              if (!error?.authorizationRequest) throw error;
              return { authorizationRequired: error };
            }
            return null; // 网关放行却仍停在分析/闲聊模式（不应发生）→ 不接管。
          },
          capture: async () => {
            await authorize(['finance']);
            status({ stage: 'selecting' });
            const bridged = await chatCaptureBridge.tryCapture({ userId, message: request.message,
              conversationId: conversation.id, requestId: request.requestId, config: initial.config,
              // 2026-11-22 实机 16:53 修复：语义提取这次**真实付费**调用必须经过本轮预算闸门
              // （budget.invoke）——否则 ai_request_run.provider_calls 不增（仍为 0），而回执里写的是
              // 1 → saveV3Recovery 的 `provider_calls=?` 匹配 0 行 → AI_RECEIPT_UNAVAILABLE 整笔
              // 回滚 → captureCard 从未送达用户，还会绕开每日调用额度。
              invokeProvider: fn => budget.invoke(async signal => {
                let observed = null, protocol = null, failure = null;
                const started = Date.now();
                try {
                  const raw = await fn(signal, { onUsage: value => { observed = value; },
                    onRequestProtocol: value => { protocol = value; } });
                  observed = raw?.usage || observed;
                  return raw;
                } catch (error) {
                  failure = error;
                  observed = observed || error?.usage || error?.diagnostics?.usage;
                  throw error;
                } finally {
                  totalTokens += accumulateProviderUsage(usage, observed);
                  contextStats = mergeRequestStats(contextStats, protocol?.context);
                  record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat',
                    phase: 'provider', toolName: 'v4-capture', providerHost: host(initial.config), model: initial.config.model,
                    request: protocol ? { protocol } : null, usage: providerUsage(observed), durationMs: Date.now() - started,
                    status: failure ? 'error' : 'ok', errorCode: failure?.code || null });
                }
              }),
              scrub: text => egress.scrub(text) });
            if (!bridged) return null;
            if (bridged.continueConversation) {
              record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat',
                phase: 'v4-capture', toolName: 'capture-deferred', status: 'ok' });
              return null;
            }
            // 2026-11-25 第三轮审计 P0：金额量级分歧（服务器与模型差 10/100/1000/10000 倍）
            // 时金额已留空让用户填——必须留痕，否则"卡片金额为空"看起来像产品缺陷。
            if (bridged.amountMagnitudeConflicts?.length) {
              record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat',
                phase: 'v4-capture', toolName: 'capture-amount-magnitude', status: 'ok',
                request: { count: bridged.amountMagnitudeConflicts.length },
                response: { conflicts: bridged.amountMagnitudeConflicts } });
            }
            return bridged;
          },
          // FP-2 待补补充轮（0 模型）：取消直接清批次；补充则确定性回填该笔的缺失字段。
          // 任何歧义（选不出笔/账户/分类）→ resolved=null 或 next=null → 回落 V3，结果类型不变。
          supplement: async hit => {
            if (contextualOnlySupplement && selectedPendingIndex == null && hit?.kind !== 'cancel') return null;
            if (hit?.kind === 'cancel') {
              const next = clearPendingTransactionContext({ conversationId: conversation.id, turnId: request.requestId, now });
              if (!next) return null;
              return await persistPendingSupplement({ pendingTask: next, answer: '已取消本批待补充记账。', cancelled: true });
            }
            // 读候选（card_base / bus_category）属 finance 域只读。
            await authorize(['finance']);
            const choices = await listChoiceRows(executor, userId);
            const resolved = resolveSupplement({ pending: pendingContext, message: request.message, choices,
              today: todayShanghai(now()), pendingItemIndex: selectedPendingIndex, exactDateOnly: contextualOnlySupplement });
            if (!resolved) return null;
            const next = buildSupplementTask({ pending: pendingContext, remappedItems: pendingTransactions?.items, resolved, userTurns, userTurnDates, userTurnIds,
              message: request.message, sourceDate: todayShanghai(now()), turnId: request.requestId,
              conversationId: conversation.id, now });
            if (!next) return null;
            return await persistPendingSupplement({ pendingTask: next,
              answer: composeSupplementAnswer({ resolved, pending: pendingContext }) });
          },
        },
      });
      // FP-7/FP-8：分析/闲聊模式需要操作模式时，运行器把既有 authorize 的 AI_GRANT_REQUIRED（带
      // authorizationRequest）原样带回。必须在这里抛——注册表把运行器异常当“降级”吞掉，而这一次
      // 正是要交给前端弹授权框、同意后原样重试的那一个（与模型自己调用 request_authorization 的结果同形）。
      if (fast?.result?.authorizationRequired) throw fast.result.authorizationRequired;
      if (fast?.id === 'reissue') {
        const bridged = fast.result;
        taskContext = bridged.taskContext || taskContext;
        record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat',
          phase: 'v4-capture', toolName: 'capture-reissue', status: 'ok',
          response: { captureId: bridged.captureCard.captureId, count: 1,
            complete: bridged.captureCard.transactions.every(txn => txn.complete) } });
        return await persistCaptureResult(bridged);
      }
      if (fast?.id === 'capture') {
        const bridged = fast.result;
        record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat',
          phase: 'v4-capture', status: 'ok',
          response: { captureId: bridged.captureCard.captureId, count: bridged.captureCard.transactions.length,
            complete: bridged.captureCard.transactions.every(txn => txn.complete),
            ...(bridged.parseFallback ? { parseFallback: true } : {}) } });
        return await persistCaptureResult(bridged);
      }
      if (fast?.id === 'supplement') {
        // 0 模型轮：回执由 persistPendingSupplement 组装（providerCalls=budget.calls=0）。
        // phase 用前端白名单已有的 'meta'（不新增协议值，避免日志抽屉整页校验失败）。
        record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat',
          phase: 'meta', status: 'ok', toolName: 'supplement',
          response: { taskId: fast.result?.pendingTask?.taskId || null,
            status: fast.result?.pendingTask?.status || (fast.hit?.kind === 'cancel' ? 'cleared' : null),
            cancelled: fast.hit?.kind === 'cancel' || undefined } });
        return fast.result;
      }
      // Every correction shares this request's provider/token/time budgets and
      // approved evidence. Never restart tools, the request guard or persistence.
      const recoveryController = createRecoveryController();
      if (reminderDraft) {
        output = reminderDraft;
        record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat',
          phase: 'meta', toolName: 'todo-reminder', status: 'ok',
          response: { status: reminderDraft.proposal ? 'draft_planned' : 'unsupported_time' } });
      }
      let recoveryFallback = null, correctionCandidate = null;
      let round = budget.calls;
      while (true) {
        let persistenceStarted = false;
        try {
          for (; !reminderDraft && round < maxProviderCalls; round++) {
            if (recoveryFallback && output) break;
            await authorize();
            if (totalTokens >= (initial.config.maxUsageTokens || MAX_USAGE_TOKENS)) throw new AiError('本轮已达到token预算，已停止后续模型请求', 429, 'AI_TOKEN_BUDGET_EXCEEDED',
    { ruleId: 'v3-request.token-budget', origin: 'infrastructure', stage: 'tools', recovery: 'LIMIT_STOP', effects: 'none' });
            if (!relaxedMode && !nativeBudgetPrepared && datasets.size && !queryStage) {
              queryStage = responseStage({ taskContext, bindings: queryTaskBindings, message: businessMessage,
                actions: initial.businessPolicy?.actions || [], hasVerifiedRead: true,
                hasPendingTask: projectedSemanticState?.tasks.some(task => !task.expired
                  && ['pending', 'needs_input', 'needs_specific_review'].includes(task.status)) }) === 'query';
            }
            const finalRound = finalizing || round === maxProviderCalls - 1;
            const outboundMessages = correctionCandidate ? [...messages, correctionCandidate] : messages;
            const requestMessages = structuredClone(finalRound ? buildFinalizationMessages(outboundMessages, responseLanguage,
              capabilityOnly ? CAPABILITY_FINALIZE_PROMPT : relaxedMode ? OPEN_FINALIZE_PROMPT : queryStage ? QUERY_FINALIZE_PROMPT : FINALIZE_PROMPT) : outboundMessages);
            correctionCandidate = null;
            // Fold only verified pagination views after text scrubbing and tool selection.
            // Raw server datasets remain the authority for claims and calculations.
            const roundValidation = responseValidation.forResult({ datasets: [...datasets.values()] });
            const approvedRefs = snapshots.flatMap(snapshot => Object.keys(snapshot.refMap || {}));
            const scrubModelText = text => searchAttempts
              ? scrubWithCitations(text, value => egress.scrub(value, approvedRefs), [...searchSources.values()])
              : roundValidation.privateSources ? egress.scrub(text, approvedRefs) : egress.scrubText(text, approvedRefs);
            // Intermediate provider prose is untrusted too. Re-check it after tool
            // dispatch has established the scope and before a later paid round.
            for (const message of requestMessages) if (message.role === 'assistant') {
              if (message.content != null) message.content = scrubModelText(message.content);
              if (message.reasoning_content) message.reasoning_content = scrubModelText(message.reasoning_content);
              for (const call of message.tool_calls || []) call.function.arguments = scrubModelText(call.function.arguments);
            }
            const offeredTools = openMode ? openDefinitions : memorySearchGoal ? definitions.filter(definition =>
              memorySearchEvidence.length ? ['memory_search', 'memory_read'].includes(definition.function.name)
                : definition.function.name === 'memory_search') : definitions;
            const enabledTools = personalState?.settings.useMemory === false
              ? offeredTools.filter(definition => !isContextMemoryTool(definition.function.name)) : offeredTools;
            const stageTools = queryStage ? enabledTools.filter(definition => definition.function.name !== 'prepare_budget'
              && (!isMemoryMutation(definition.function.name) || ['write', 'delete'].includes(currentTurnIntent.memoryOperation))) : enabledTools;
            const selectedTools = finalRound || capabilityOnly ? [] : queryRecoveryOnly ? stageTools.filter(definition => ['query_data', 'list_choices'].includes(definition.function.name)) : numericRecoveryUsed ? stageTools.filter(definition => isCalcTool(definition.function.name)) : currentTurnIntent.businessSuppressed
              ? stageTools.filter(definition => !['query_data', 'list_choices'].includes(definition.function.name)) : stageTools;
            permittedToolNames = selectedTools.map(definition => definition.function.name);
            status({ stage: finalRound ? 'finalizing' : round === 0 ? 'selecting' : 'reasoning', round: round + 1, maxRounds: maxProviderCalls });
            const started = Date.now();
            let raw, requestProtocol = null, observedUsage = null, providerStarted = false;
            let liveThought;
            try {
              // Final round sends no `tools` at all. deepseek.js only emits tool_choice
              // when tools.length > 0, so `tools=[]` is the HTTP-level guarantee;
              // toolChoice is kept as an explicit orchestration/provider-contract marker.
              // The hard constraint lives below: any tool_calls on finalRound is rejected.
              // Collect complete reasoning privately. It is scrubbed as one string
              // and only published after the result transaction and claim checks succeed.
              const thought = createReasoningRound(round + 1, text => roundValidation.privateSources ? egress.scrub(text) : egress.scrubText(text));
              const thoughtLifecycle = createReasoningLifecycle({ round: round + 1, requestId: request.requestId,
                thinkingRequested: Boolean(initial.config.thinking), onEvent: emit });
              liveThought = createLiveReasoning({ round: round + 1, requestId: request.requestId, onEvent: emit,
                scrub: text => egress.scrub(text), consumeBudget: size => {
                  if (liveReasoningChars + size > 24000) return false;
                  liveReasoningChars += size; return true;
                } });
              // FP-4 / FP-6（0 模型）：命中时本轮不调用供应商，直接以「模型已发起一次工具调用」的
              // 形态进入工具执行段（授权/参数校验/成文/持久化全部复用）。伪响应 usage=null，
              // providerCalls 与 token 用量都保持 0；_zeroModel 只用于审计区分，不进业务字段。
              if (zeroCall && round === 0 && !finalRound) {
                let zeroArgs = {};
                try { zeroArgs = JSON.parse(zeroCall.function.arguments); } catch { /* 构造方保证合法 JSON */ }
                raw = { message: { role: 'assistant', content: '', tool_calls: [zeroCall] }, usage: null, _zeroModel: true };
                record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat',
                  phase: 'meta', toolName: zeroKind === 'budget' ? 'budget-regex' : 'query-zero', status: 'ok',
                  request: { round: round + 1, tool: zeroCall.function.name },
                  response: { mode: 'zero-model', datasetId: zeroArgs.datasetId || null, sourceRef: zeroArgs.sourceRef || null } });
              } else raw = await budget.invoke(signal => {
                thoughtLifecycle.start();
                const control = { json: finalRound && (!relaxedMode || capabilityOnly),
                  onRequestProtocol: protocol => { requestProtocol = protocol; },
                  onUsage: value => { observedUsage = value; },
                  maxTokens: initial.config.maxOutputTokens || (relaxedMode ? 6000 : 2400), signal,
                  ...(finalRound ? { toolChoice: 'none' } : requireQueryTool ? { toolChoice: { type: 'function', function: { name: 'query_data' } } } : {}),
                  ...(finalRound && (!relaxedMode || capabilityOnly) && initial.config.structuredOutput === 'json_schema' ? {
                    responseSchema: capabilityOnly || queryStage ? QUERY_JSON_SCHEMA : DOMAIN_OUTPUT_SCHEMA,
                    schemaName: capabilityOnly ? 'life_assistant_capability_v1' : queryStage ? 'life_assistant_query_v1' : 'life_assistant_v3' } : {}) };
                const preparedRequest = prepareChatRequest(initial.config, requestMessages, selectedTools, control, true);
                for (let index = 0; index < requestMessages.length; index += 1)
                  requestMessages[index] = preparedRequest.messages[index];
                providerStarted = true;
                return provider(initial.config, requestMessages, selectedTools, control,
                delta => {
                  if (delta?.type === 'reasoning') { budget.check(); thought.push(delta.text); liveThought.push(delta.text); }
                  if (delta?.type === 'content' && delta.text) liveThought.finish();
                  thoughtLifecycle.delta(delta);
                });
              });
              thoughtLifecycle.finish(raw?.message || raw);
              liveThought.finish(raw?.message || raw);
              const completeThought = thought.finish(raw?.message || raw);
              if (completeThought && reasoningRounds.reduce((size, item) => size + item.text.length, 0) + completeThought.text.length <= 24000)
                reasoningRounds.push(completeThought);
            } catch (error) {
              liveThought?.clear();
              const failedUsage = raw?.usage || observedUsage || error?.usage || error?.diagnostics?.usage;
              if (providerStarted) totalTokens += accumulateProviderUsage(usage, failedUsage);
              record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat', phase: providerStarted ? 'provider' : 'meta',
                providerHost: host(initial.config), model: initial.config.model, thinkingEnabled: Boolean(initial.config.thinking),
                request: { promptVersion, round: round + 1, finalRound, transport: 'stream', ...(requestProtocol ? { protocol: requestProtocol } : {}),
                  maxTokens: initial.config.maxOutputTokens || (relaxedMode ? 6000 : 2400), json: finalRound && (!relaxedMode || capabilityOnly),
                  thinkingEnabled: Boolean(initial.config.thinking), messages: requestMessages, tools: selectedTools },
                durationMs: Date.now() - started, status: 'error', errorCode: error.code || null, usage: providerStarted ? providerUsage(failedUsage) : null,
                httpStatus: Number.isFinite(error.status) ? error.status : null,
                response: { message: error.message, causeCode: error.causeCode, providerStatus: error.providerStatus,
                  diagnostics: error.diagnostics || null, providerDetail: error.providerDetail || null } });
              throw error;
            }
            const response = raw?.message ?? raw;
            lastModelContent = response?.content;
            lastProviderRound = round + 1;
            validationStage = 'provider-envelope';
            logProviderReasoning(response, { requestId: request.requestId, conversationId: conversation.id,
              model: initial.config.model, round: round + 1,
              stage: finalRound ? 'finalizing' : round === 0 ? 'selecting' : 'reasoning' }, privateSecrets);
            const reportedUsage = raw?.usage || observedUsage;
            if (!raw?._zeroModel) record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat', phase: 'provider',
              providerHost: host(initial.config), model: initial.config.model, thinkingEnabled: Boolean(initial.config.thinking),
              request: { promptVersion, round: round + 1, finalRound, transport: 'stream', ...(requestProtocol ? { protocol: requestProtocol } : {}),
                maxTokens: initial.config.maxOutputTokens || (relaxedMode ? 6000 : 2400), json: finalRound && (!relaxedMode || capabilityOnly),
                thinkingEnabled: Boolean(initial.config.thinking), messages: requestMessages, tools: selectedTools },
              durationMs: Date.now() - started, status: 'ok', response: raw, usage: providerUsage(reportedUsage) });
            if (!raw?._zeroModel) totalTokens += accumulateProviderUsage(usage, reportedUsage);
            contextStats = mergeRequestStats(contextStats, requestProtocol?.context);
            budget.check();
            if (response?.role !== 'assistant') throw new AiError('模型返回角色无效', 502, 'AI_INVALID_RESULT',
              { ruleId: 'provider.response-role', origin: 'infrastructure', stage: 'tools', recovery: 'SYSTEM_RECOVERY', effects: 'none' });
            if (response.tool_calls?.length) {
              if (finalRound) checkModelOutput('output-schema', () => { throw new AiError('最终答复阶段不能调用工具，请直接返回结果', 502, 'AI_INVALID_RESULT'); }, 'tool_calls');
              const exhaustedCalcBatch = !finalRound && relaxedMode && responseValidation.forResult({ datasets: [...datasets.values()] }).businessRead
                && Array.isArray(response.tool_calls) && response.tool_calls.length <= maxToolCalls
                && response.tool_calls.length > maxToolCalls - toolAttempts
                && response.tool_calls.every(call => call?.function?.name === 'calculate' && call.type === 'function'
                  && typeof call.id === 'string' && call.id.length > 0 && call.id.length <= 128
                  && typeof call.function.arguments === 'string' && call.function.arguments.length <= 4000);
              if (finalRound || !Array.isArray(response.tool_calls) || response.tool_calls.length > maxToolCalls - toolAttempts && !exhaustedCalcBatch)
                throw new AiError('模型超过受控工具预算', 502, 'AI_LOOP_BLOCKED',
    { ruleId: 'v3-request.tool-budget', origin: 'infrastructure', stage: 'tools', recovery: 'LIMIT_STOP', effects: 'none' });
              // Selection errors are returned with the offered directory before
              // dispatch, so a wrong name cannot perform a read or mutation.
              const ids = response.tool_calls.map(call => call.id);
              if (new Set(ids).size !== ids.length) checkModelOutput('tool-envelope', () => { throw new AiError('模型工具调用编号重复', 502, 'AI_INVALID_RESULT'); });
              messages.push({ role: 'assistant', content: response.content || null, tool_calls: response.tool_calls,
                ...(response.reasoning_content ? { reasoning_content: response.reasoning_content } : {}) });
              if (exhaustedCalcBatch) {
                // Reject the entire batch before dispatch: no extra calculation or
                // budget allowance. Pair each native call and use the remaining
                // provider round only to deliver already verified facts.
                const result = { status: 'error', code: 'AI_TOOL_BUDGET_EXCEEDED',
                  message: '剩余工具额度不足，本批计算均未执行。停止工具调用，仅按已取得数据和成功计算回执回答；没有回执的比例或合计请省略。' };
                const bytes = Buffer.byteLength(JSON.stringify(result)) * response.tool_calls.length;
                if (bytes > MAX_TOOL_BYTES || disclosureBytes + bytes > MAX_DISCLOSURE_BYTES)
                  throw new AiError('本次必要数据超过外发上限，请缩小范围', 400, 'AI_DISCLOSURE_LIMIT',
    { ruleId: 'v3-request.disclosure-budget', origin: 'infrastructure', stage: 'tools', recovery: 'LIMIT_STOP', effects: 'none' });
                disclosureBytes += bytes;
                for (const call of response.tool_calls) messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
                record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat', phase: 'numeric-tool-limit',
                  providerHost: host(initial.config), model: initial.config.model, status: 'error', errorCode: result.code,
                  request: { requested: response.tool_calls.length, remaining: maxToolCalls - toolAttempts }, response: { executed: 0 } });
                finalizing = true;
                continue;
              }
              const beforeTools = toolTrace.length, beforeSeen = seen.size;
              let batchParameterError = false;
              for (const call of response.tool_calls) {
                if (nativeBudgetPrepared && !turnGoals.allowedAfterPrepare(call.function?.name)) break;
                // FP-4 影子（PLAN §5）：未接管时仍比对「确定性参数 vs 模型参数」，
                // 只记审计（phase='meta' tool_name='query-zero-shadow'），不改变任何业务结果。
                if (zeroShadow && round === 0 && call.function?.name === 'query_data') {
                  try {
                    const modelArgs = JSON.parse(call.function.arguments);
                    const diff = diffQueryArgs(modelArgs, zeroShadow.args);
                    record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat',
                      phase: 'meta', toolName: 'query-zero-shadow', status: 'ok',
                      request: { datasetId: zeroShadow.datasetId, round: round + 1 },
                      response: { same: diff.same, diff: diff.keys } });
                  } catch { /* 参数不是合法 JSON 时由 runTool 按既有路径报错 */ }
                }
                const beforeAttempt = toolAttempts;
                let result;
                try {
                  if (memorySearchGoal && !selectedTools.some(definition => definition.function.name === call.function?.name))
                    throw markToolSelectionError(new AiError('纯记忆搜索选择了本轮未开放的工具', 403, 'AI_TOOL_DENIED'), selectedTools.map(definition => definition.function.name));
                  result = await runTool(call);
                }
                catch (error) {
                  if (!isToolParameterError(error)) throw error;
                  budget.check();
                  let originalArgs;
                  try { originalArgs = JSON.parse(call.function.arguments); } catch (_) { originalArgs = { invalidJson: call.function.arguments }; }
                  const failureKey = digestInput({ name: call.function.name, args: originalArgs });
                  // Failed reads never enter the successful cache. Both deduplication
                  // and the per-request tool limit include validation failures.
                  if (toolAttempts === beforeAttempt) {
                    if (toolAttempts >= maxToolCalls) throw new AiError('模型超过受控工具预算', 502, 'AI_LOOP_BLOCKED',
    { ruleId: 'v3-request.tool-budget', origin: 'infrastructure', stage: 'tools', recovery: 'LIMIT_STOP', effects: 'none' });
                    toolAttempts++;
                    budget.tool?.(call.function.name, { failedArguments: originalArgs, validationAttempt: toolAttempts });
                  }
                  failedTools.set(failureKey, error);
                  batchParameterError = true;
                  const retryAllowed = round < maxProviderCalls - 2 && toolAttempts < maxToolCalls;
                  result = toolErrorFeedback(error, originalArgs, retryAllowed);
                  const bytes = Buffer.byteLength(JSON.stringify(result));
                  if (bytes > MAX_TOOL_BYTES || disclosureBytes + bytes > MAX_DISCLOSURE_BYTES) throw new AiError('本次必要数据超过外发上限，请缩小范围', 400, 'AI_DISCLOSURE_LIMIT',
    { ruleId: 'v3-request.disclosure-budget', origin: 'infrastructure', stage: 'tools', recovery: 'LIMIT_STOP', effects: 'none' });
                  disclosureBytes += bytes;
                  record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat', phase: 'tool-recovery',
                    providerHost: host(initial.config), model: initial.config.model, toolName: call.function.name,
                    status: 'error', errorCode: error.code, request: { round: round + 1 }, response: result });
                }
                if (result?.interception?.recovery === 'AI_REVISE') batchParameterError = true;
                messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
                if (call.function?.name === 'prepare_budget' && nativeBudgetPrepared) turnGoals.markPrepare('budget.create', {
                  status: nativeBudgetPrepared.receipt.status === 'needs_specific_review' ? 'needs_input' : 'prepared',
                  ref: nativeBudgetPrepared.receipt.sourceRef });
                if (isContextMemoryTool(call.function?.name)) turnGoals.markMemory(call.function.name, result,
                  result?.status === 'error' ? 'error' : isMemoryMutation(call.function.name) ? undefined : 'succeeded');
                turnGoals.setQueriesComplete(targetedQueriesComplete());
                // Complete only the requested goal set; extra model tasks do not
                // execute, while explicit query/memory subgoals remain required.
                if (nativeBudgetPrepared && !budgetHasAuxiliaryRequest && !batchParameterError && turnGoals.canFinalizePrepared()) break;
                // FP-5（PLAN_AI_V3_FASTPATH_EXTENSION_20261125 §5）：记忆写/删的回执就是权威结果，
                // 本轮只有这一个目标且已完成 → 服务器直接成稿，不再花一次最终化 JSON 调用。
                // 2026-11-25 复查 N4 / 第三轮审计 P1-2：除读类词外，还要剥离记忆表达后
                // **没有任何其它诉求**才接管——否则「记住我住北京，顺便说说北京天气」会只回
                // 「已保存记忆」，把提问吞掉。判据见 fastpath/finalize.js 的 isMemoryOnlyRequest。
                if (fpFlags.memoryFinalize
                  && !batchParameterError && ['write', 'delete'].includes(currentTurnIntent.memoryOperation)
                  && isMemoryOnlyRequest(request.message)
                  && turnGoals.canFinalizeMemory()) { memoryFinalize = true; break; }
              }
              if (nativeBudgetPrepared && !budgetHasAuxiliaryRequest && !batchParameterError && (turnGoals.canFinalizePrepared()
                || turnGoals.snapshot().settled || !turnGoals.snapshot().goals.length)) {
                output = { answer: nativeBudgetPrepared.decision.action === 'needs_specific_review'
                  ? '当前预算计划不保存外币字段，请确认是否采用人民币预算数值并保留原币备注；不会进行汇率换算。'
                  : '已准备你要求的预算草稿，请核对金额、日期和处理口径后确认。',
                  proposal: null, proposals: null, clarification: null, chart: null, interpretation: null };
                break;
              }
              if (nativeBudgetPrepared && budgetHasAuxiliaryRequest && !batchParameterError) {
                pushFeedbackMessage(messages, 'budget-auxiliary', { role: 'user', content:
                  '预算已按本轮工具回执准备，勿重复准备；请继续回答用户同一轮中尚未处理的问题，保留附带解释或分析。' });
                if (turnGoals.snapshot().settled || !turnGoals.snapshot().goals.length) finalizing = true;
              }
              // FP-5 成稿：话术只引用回执里真实发生的变更；回执形状不满足则不短路（交 V3 的失败提示）。
              if (memoryFinalize) {
                const answer = memoryFinalizeAnswer(memoryReceipts);
                if (answer) {
                  output = { answer, proposal: null, proposals: null, clarification: null, chart: null, interpretation: null };
                  record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat',
                    phase: 'meta', toolName: 'memory-finalize', status: 'ok',
                    response: { receipts: memoryReceipts.length } });
                  break;
                }
                memoryFinalize = false;
              }
              if (memoryRemainder && !batchParameterError && turnGoals.canFinalizeMemory()) {
                pushFeedbackMessage(messages, 'memory-auxiliary', { role: 'user', content:
                  '记忆已按本轮工具回执保存，不要重复写入。请继续处理原消息中的其他诉求。' });
                if (currentTurnIntent.businessSuppressed && !classifyCurrentTurn(memoryRemainder).memoryRequest) finalizing = true;
              }
              if (batchParameterError) {
                if (round >= maxProviderCalls - 2 || toolAttempts >= maxToolCalls) finalizing = true;
                status({ stage: finalizing ? 'finalizing' : 'reasoning', round: round + 1, maxRounds: maxProviderCalls });
                continue;
              }
              // A whole batch that only replays approved business-query evidence
              // cannot fill a data gap. Pair every result first, then spend the next
              // provider call on the final answer rather than repeating that loop.
              // Fresh or mixed reads and context tools keep their normal workflow.
              if (toolTrace.length === beforeTools && seen.size === beforeSeen
                && response.tool_calls.every(call => ['query_data', 'list_choices'].includes(call.function.name))) finalizing = true;
              // A simple monthly-card chart has a concrete completion condition:
              // complete rows and summary for the current types and exact scope.
              // Once satisfied, chasing an older task cannot improve this answer.
              // Incomplete windows, comparisons and mixed batches still may read.
              const completionScope = effectiveGoalScope({ task: taskContext || {} }, todayShanghai(now()));
              const completeMonthly = !queryTaskBindings.length && taskContext?.mode === 'query' && taskContext.metric === 'card-consumption'
                && ['line', 'bar'].includes(taskContext.chartRequest?.type)
                && !taskContext.comparisonScopes?.length && !/同时|以及|另外|对比|比较/.test(request.message)
                && response.tool_calls.every(call => call.function.name === 'query_data'
                  && JSON.parse(call.function.arguments).datasetId === 'card-monthlyConsumption')
                && [...datasets.values()].find(dataset => {
                  const meta = dataset.queryMeta;
                  return meta?.groupBy === 'cardMonth' && meta.rowsComplete === true && meta.summaryComplete === true
                    && meta.effectiveScope.startDate === completionScope?.startDate && meta.effectiveScope.endDate === completionScope?.endDate
                    && JSON.stringify(meta.filters.cardTypes || []) === JSON.stringify(taskContext.cardTypes || [])
                    && (!meta.filters.text || request.message.includes(meta.filters.text));
                });
              const simpleFinance = !queryTaskBindings.length && taskContext?.mode === 'query' && taskContext.subject === 'finance'
                && !taskContext.comparisonScopes?.length && !/同时|以及|另外|对比|比较|原因|为什么|建议|分析/.test(request.message)
                && response.tool_calls.every(call => call.function.name === 'query_data');
              const completeFinance = simpleFinance && [...datasets.values()].find(dataset => {
                const meta = dataset.queryMeta;
                if (!meta || meta.summaryComplete !== true || meta.effectiveScope.startDate !== completionScope?.startDate
                  || meta.effectiveScope.endDate !== completionScope?.endDate) return false;
                if (taskContext.metric === 'summary' && ['line', 'bar'].includes(taskContext.chartRequest?.type)) return dataset.datasetId === 'finance-monthly'
                  && meta.rowsComplete === true && meta.filters.direction === 'both' && !meta.filters.text;
                return !taskContext.chartRequest && meta.rankingComplete === true && (taskContext.metric === 'transaction-max'
                  && dataset.datasetId === 'finance-transactions' && meta.sort === 'amountDesc'
                  || taskContext.metric === 'daily-max' && dataset.datasetId === 'finance-daily'
                    && (meta.sort === 'expenseDesc' && meta.filters.direction === 'expense'
                      || meta.sort === 'incomeDesc' && meta.filters.direction === 'income'));
              });
              const grounded = completeMonthly || completeFinance;
              // FP-3 扩展（PLAN_AI_V3_FASTPATH_EXTENSION_20261125 §5）：无图表的单数据集查询，
              // 回执完整且服务器模板可成文时，免掉"最终化"那次生成调用。
              // 判定集中在 service/fastpath/queryGrounded.js（白名单 + 完整性旗标 + 原话字面筛选），
              // 只扩既有模板，不新增成文逻辑；明细/资产等无模板数据集仍走模型。
              // 开关（默认关闭，opt-in）：未验收前不改变既有"生成→纠错"流程契约；
              // 只认首轮工具（round===0）——任何纠错/补证轮都不接管，避免绕过校验。
              // 成文来源二选一，语义显式拆开（审计指出原来 `|| Boolean(zeroCall)` 像旁路）：
              //   · whitelist      —— FP-3 白名单免生成，受 AI_FASTPATH_QUERY_GROUNDED 控制；
              //   · fastpath-zero  —— FP-4 接管后的内部成文，**不受 FP-3 开关影响**：
              //                       关掉 FP-3 关的是"白名单免生成"，不是"零模型查询的成文能力"。
              // FP-6 的 zeroCall 是 prepare_budget，不产生 datasets，不会命中这里。
              const groundedSource = zeroCall ? 'fastpath-zero' : (fpFlags.queryGrounded ? 'whitelist' : null);
              const groundedSimpleEnabled = Boolean(groundedSource);
              const groundedSimple = groundedSimpleEnabled && !grounded && round === 0
                && !relaxedMode && !currentTurnIntent.auxiliaryRequest && !uncoveredQueryText(request.message, taskContext)
                && !queryTaskBindings.length && taskContext?.mode === 'query' && !taskContext.comparisonScopes?.length
                && !taskContext.chartRequest && !failedTools.size && !numericRecoveryUsed && !batchParameterError
                && !/同时|以及|另外|对比|比较|原因|为什么|建议|分析|怎么看|如何/.test(request.message)
                && response.tool_calls.every(call => call.function.name === 'query_data')
                ? completeGroundedSimple({ datasets: [...datasets.values()], message: request.message }) : null;
              const groundedDataset = grounded || groundedSimple;
              if (groundedDataset && !relaxedMode && !queryNeedsComposition && !currentTurnIntent.auxiliaryRequest
                && !toolTrace.some(item => ['memory_write', 'history_search', 'history_read'].includes(item.tool))) {
                // Facts and chart are entirely defined by the approved query, so
                // this read-only packet needs no further generative operation.
                // Validate the same output schema and use the common authorization,
                // chart, claims, persistence and receipt path below.
                // 只有既有 completeFinance 的月度汇总分支才带图；FP-3 不产生图表。
                const summaryChart = Boolean(completeFinance && groundedDataset.datasetId === 'finance-monthly');
                // FP-3 第二批（PLAN §5）：无专用模板的数据集用「条数 + 范围」通用句兜底，
                // 只陈述回执里的 matchedRowCount/returnedRowCount，金额与结论留给下方数据卡。
                const secondBatchAnswer = isSecondBatch(groundedDataset.datasetId) ? groundedSecondBatchAnswer(groundedDataset) : '';
                output = validateOutput({ answer: secondBatchAnswer, proposal: null, proposals: null, clarification: null,
                  chart: completeMonthly || summaryChart ? { datasetId: groundedDataset.datasetId, queryId: groundedDataset.queryMeta.queryId,
                    type: taskContext.chartRequest.type, xKey: 'month', yKeys: summaryChart ? ['income', 'expense'] : ['amountCNY'], title: groundedDataset.title } : null });
                record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat',
                  phase: 'grounded-done', providerHost: host(initial.config), model: initial.config.model, status: 'ok',
                  request: { queryId: groundedDataset.queryMeta.queryId, reason: completeMonthly ? 'complete-monthly-card-evidence'
                    : summaryChart ? 'complete-monthly-finance-evidence'
                      : completeFinance ? 'complete-finance-ranking-evidence'
                        : `complete-simple-query-evidence:${groundedSource || 'whitelist'}` }, response: output });
                break;
              }
              const completeMemorySearch = memorySearchCompletion({ ...memorySearchContext,
                searches: memorySearchEvidence.filter(search => search.epoch === memoryEpoch) });
              if (completeMemorySearch && response.tool_calls.every(call => ['memory_search', 'memory_read'].includes(call.function.name))) {
                messages.push({ role: 'system', content: completeMemorySearch.finalizationInstruction });
                finalizing = true;
              }
              if (!relaxedMode && targetedQueriesComplete()) {
                if (queryNeedsComposition) pushFeedbackMessage(messages, 'query-auxiliary', { role: 'user', content:
                  '获准数据已取得，不要重复查询；结果卡片会展示核实的数据和日期。请保留并处理原消息中的其他诉求。' });
                finalizing = true;
              }
              requireQueryTool = false;
              continue;
            }
            if (typeof response.content !== 'string') throw new AiError('模型未返回有效结构化答复', 502, 'AI_INVALID_RESULT',
              { ruleId: 'provider.response-content', origin: 'infrastructure', stage: 'tools', recovery: 'SYSTEM_RECOVERY', effects: 'none' });
            if (response.content.length > 30000) checkModelOutput('output-schema', () => { throw new AiError('模型答复超出长度限制，请精简答复', 502, 'AI_ANSWER_TOO_LONG'); }, 'answer');
            if (relaxedMode && !capabilityOnly) {
              const numericScope = responseValidation.forResult({ datasets: [...datasets.values()] });
              const numericCandidate = numericScope.businessRead ? searchAttempts
                ? scrubWithCitations(response.content, value => egress.scrub(value), [...searchSources.values()]) : egress.scrub(response.content) : response.content;
              if (numericScope.businessRead) scenarioContexts.push(numericCandidate);
              const numericCheck = numericScope.businessRead ? verifyChatNumbers(numericCandidate,
                { datasets: [...datasets.values()], calculations, sourceMessage: request.message, scenarioMessage: scenarioContexts.join('\n'),
                  ...(taskContext?.mode === 'record' ? { recordMessage: request.message } : {}), ...choiceEvidences() }) : { valid: true };
              if (!numericCheck.valid) {
                const claims = reconcileMemoryClaims(response.content, { receipts: memoryReceipts, readReceipts: memoryReadReceipts,
                  searchReceipts: memorySearchReceipts, errors: memoryErrors, explicitOnly: numericScope.memoryExplicitOnly });
                checkModelOutput('result-claims', () => assertResultClaims(normalizeSavedStateClaims(claims.businessClaimsText, [...datasets.values()]),
                  { artifacts: [], currentReceipts: [], scope: numericScope.claimsScope }));
              }
              if (!numericCheck.valid && !finalRound && round < maxProviderCalls - 2 && toolAttempts < maxToolCalls) {
                // 2026-11-15（域7 复现）：纠正必须每次都带当次的具体数字。以前只纠正一次，
                // 第二次失败就变成盲纠正（反馈里只有「数字缺少本轮可信依据」），模型无法定位，
                // 结果整轮耗尽（AI_VALIDATION_EXHAUSTED）。轮次与工具预算仍是上限。
                numericRecoveryUsed = true;
                // Keep approved native receipts, not the unverified answer. Leave
                // one calculation round and one tool-free final round in the budget.
                pushFeedbackMessage(messages, 'numeric', { role: 'system', content: '本轮答复含没有本轮证据的数字：' +
                  numericCheck.unsupportedNumbers.slice(0, 20).join('、') + '。'
                  + NUMERIC_FEEDBACK_GUIDANCE });
                if (numericCheck.scenarioInputs?.length) pushFeedbackMessage(messages, 'scenario', { role: 'system', content:
                  '本轮明确讨论的假设输入参数=' + JSON.stringify(numericCheck.scenarioInputs.slice(0, 20)) +
                  '。它们只支持明确标注的情景推演，派生结果仍须calculate；重述假设，不得把假设输入或结果说成当前或已保存的账本事实。' });
                record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat', phase: 'numeric-recovery',
                  providerHost: host(initial.config), model: initial.config.model, status: 'error', errorCode: 'AI_NUMBER_NOT_GROUNDED',
                  request: { round: round + 1 }, response: { unsupportedNumbers: numericCheck.unsupportedNumbers.slice(0, 20) } });
                continue;
              }
              if (!numericCheck.valid) checkModelOutput('answer-numbers', () => {
                const error = new AiError('答复含没有本轮可信依据的数字，请按已有查询或计算回执纠正。', 502, 'AI_NUMBER_NOT_GROUNDED');
                // 数字只放在受控字段里（不进反馈文案）：反馈文案必须来自注册表，
                // 但纠正必须让模型知道是哪些数字，否则只能盲改直到耗尽（域7 复现）。
                const unsupported = (numericCheck.unsupportedNumbers || []).slice(0, 20)
                  .map(value => String(value).slice(0, 24)).filter(value => /^[-+]?\d[\d.]*$/.test(value));
                if (unsupported.length) error.unsupportedNumbers = unsupported;
                error.validationDiagnostic = { issues: [{ path: 'answer', rule: 'answer.numberEvidence' }] };
                throw error;
              }, 'answer');
              output = { answer: response.content, proposal: null, proposals: null, clarification: null, chart: null };
              break;
            }
            if (!finalRound) {
              // Native-tool responses are intermediate material, even if they resemble valid JSON.
              // Final candidates are validated without tools; corrections reuse the
              // same request budget and never repair bytes or retry the transport.
              const approvedRefs = snapshots.flatMap(snapshot => Object.keys(snapshot.refMap || {}));
              messages.push({ role: 'assistant', content: egress.scrub(response.content, approvedRefs) });
              const missing = missingQueryEvidence();
              if (missing.length) {
                // Missing reads cannot turn an unauthorized action into a query
                // recovery. Check recognizable native proposal intent before
                // requesting another paid round; malformed prose still follows
                // the single tool-free schema validation path below.
                let nativePacket;
                try { nativePacket = parseSingleJsonObject(response.content); } catch {}
                const nativeProposals = nativePacket?.clarification?.items || nativePacket?.proposals
                  || (nativePacket?.proposal ? [nativePacket.proposal] : []);
                if (Array.isArray(nativeProposals)) for (const proposed of nativeProposals) {
                  if (typeof proposed?.kind === 'string' && proposed.kind !== 'transaction.create') {
                    checkModelOutput('proposal-intent', () => assertV3ProposalIntent(proposed.kind, businessMessage));
                  }
                }
              }
              if (missing.length && !failedTools.size && !freshQueryRecoveryUsed && round < maxProviderCalls - 2 && toolAttempts < maxToolCalls) {
                const feedback = freshQueryFeedback(missing);
                // 2026-11-15（域6 复现）：反馈不能以 system 消息紧跟在 assistant 内容消息之后，
                // OpenAI 兼容供应商（DeepSeek/Qwen）会直接 400（商汤宽松，此前未暴露）。
                // 按应用既有做法用 user 角色投送：内容一字不改，角色边界不变。
                pushFeedbackMessage(messages, 'fresh-query', { role: 'user', content: JSON.stringify(feedback) });
                freshQueryRecoveryUsed = true; requireQueryTool = true; finalizing = false;
                record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat', phase: 'query-evidence-recovery',
                  status: 'pending', request: { round: round + 1 }, response: feedback });
                continue;
              }
              if (!memoryTaskAttempted() && !memoryTaskRecoveryUsed && round < maxProviderCalls - 2 && toolAttempts < maxToolCalls) {
                pushFeedbackMessage(messages, 'memory-task', { role: 'user', content: `本轮明确要求的长期记忆${currentTurnIntent.memoryOperation}操作尚未处理。业务查询完成不等于记忆任务完成；请使用相应memory工具处理该要求，并依据实际工具回执答复，不重查已取得的数据。` });
                memoryTaskRecoveryUsed = true; finalizing = false; requireQueryTool = false;
                continue;
              }
              finalizing = true;
              continue;
            }
            try {
              validationStage = 'json-parse';
              // 2026-11-22（负责人拍板）：用户没点名币种就一律 CNY，不猜。
              // 币种决策对象由服务器填（弱模型在 currency.decisionEvidence 上写错会让纠正轮耗尽）；
              // 用户点名外币时不改写，交给既有策略判定（普通记账不支持外币会明确报错）。
              const parsed = checkModelOutput('json-parse', () => normalizeInterpretationCurrency(parseSingleJsonObject(response.content), request.message));
              validationStage = 'action-policy';
              // A model cannot disguise an explicitly excluded money operation as a normal draft, even in a malformed packet.
              const rawProposals = Array.isArray(parsed.proposals) ? parsed.proposals : parsed.proposal ? [parsed.proposal] : [];
              for (const proposed of rawProposals) if (proposed?.kind === 'transaction.create') {
                const source = Number.isInteger(proposed.evidence?.sourceTurn) ? userTurns[proposed.evidence.sourceTurn] || '' : '';
                if (SPECIAL_ACCOUNTING.test(`${request.message} ${source} ${typeof proposed.fields?.remark === 'string' ? proposed.fields.remark : ''}`)) throw new AiError('转账、还款等特殊账务不能包装成普通收支草稿，请使用原业务入口', 403, 'AI_ACTION_NOT_ALLOWED');
              }
              validationStage = 'output-schema';
              output = checkModelOutput(capabilityOnly ? 'capability-output-schema' : queryStage ? 'query-output-schema' : 'output-schema',
                () => capabilityOnly ? validateCapabilityOutput(parsed) : queryStage ? validateQueryOutput(parsed) : validateOutput(parsed));
            } catch (error) {
              logModelValidationFailure(error, { requestId: request.requestId, conversationId: conversation.id,
                model: initial.config.model, round: lastProviderRound, stage: validationStage, content: response.content }, privateSecrets);
              validationLogged = true;
              throw error;
            }
            validationStage = 'result-protocol';
            if (responseLanguageMismatch(output.answer, responseLanguage) && !languageRecoveryUsed && round < maxProviderCalls - 1
              && totalTokens < (initial.config.maxUsageTokens || MAX_USAGE_TOKENS)) {
              languageRecoveryUsed = true;
              messages.push({ role: 'system', content: `The previous final answer used the wrong response language. ${languageInstruction(responseLanguage)} Preserve the user facts, original quotations and all proposal fields/evidence; change only the answer language. Return the same final JSON protocol.` });
              record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat', phase: 'language-recovery',
                status: 'pending', request: { round: round + 1, responseLanguage }, response: { correctionAllowed: true, toolsAllowed: false } });
              output = null; finalizing = true;
              continue;
            }
            break;
          }
          if (!output) throw new AiError('模型未在预算内完成答复', 502, 'AI_PROVIDER_CALL_LIMIT',
    { ruleId: 'v3-request.provider-budget', origin: 'infrastructure', stage: 'tools', recovery: 'LIMIT_STOP', effects: 'none' });
          status({ stage: 'validating' });
          await authorize();
          const cancelledPending = pendingTransactions && isPendingTransactionCancellation(request.message);
          if (output.interpretation?.tasks.some(candidate => candidate.taskRef && initialSemanticTasks?.tasks.some(task =>
            task.taskId === candidate.taskRef.taskId && task.itemId === candidate.taskRef.itemId && task.status === 'cancelled'))) semanticEndedTask = true;
          for (const candidate of output.interpretation?.tasks || []) {
            const projected = candidate.taskRef && currentArtifactSnapshot?.tasks.find(entry =>
              entry.taskKey === semanticArtifactTaskKey(candidate.taskRef));
            if (projected?.blocked && candidate.action !== 'query')
              throw new AiError('原卡状态或版本已变化，请先核对原卡；未执行新操作。', 409, 'AI_PROPOSAL_CONFLICT');
          }
          semanticResolution = nativeBudgetPrepared?.resolution || (output.interpretation ? checkModelOutput('semantic-plan', () => resolveSemanticInterpretation(output.interpretation, {
            userId, conversationId: conversation.id, requestId: request.requestId, userTurns, userTurnIds, userTurnDates,
            currentTurn: userTurns.length - 1, sentAt, previousState: projectedSemanticState, businessPolicy: initial.businessPolicy,
          })) : null);
          if (semanticResolution) {
            semanticTasks = semanticResolution.state;
            const actions = semanticResolution.decisions.filter(item => ['prepare', 'update_draft', 'read_original', 'cancel'].includes(item.action));
            if (actions.length > 1 && actions.some(item => item.kind !== 'transaction.create')) checkModelOutput('semantic-plan', () => {
              throw new AiError('本轮有多个业务项，请明确单项审阅范围。', 400, 'AI_INVALID_RESULT');
            });
            output = { ...output, proposal: null, proposals: null, clarification: null };
            if (actions.length >= 2 && actions.every(item => item.kind === 'transaction.create' && item.action === 'prepare')) output.proposals = actions.map(item => ({
              kind: item.kind, fields: item.fields, evidence: item.evidence,
            }));
            if (actions.length === 1 && ['prepare', 'update_draft'].includes(actions[0].action)) output.proposal = {
              kind: actions[0].kind, fields: actions[0].fields, evidence: actions[0].evidence,
            };
            if (semanticResolution.decisions.some(item => item.action === 'needs_specific_review')) output.answer =
              '预算计划没有港币字段。可以按你指定的数值建立人民币预算，备注保留原港币背景且不做汇率换算；是否采用这个具体方案？';
          }
          const todoNotices = new Set((semanticResolution?.decisions || []).map(item => item.notice).filter(Boolean));
          const proposedList = (cancelledPending ? [] : output.clarification?.items || output.proposals || (output.proposal ? [output.proposal] : []))
            .filter(item => {
              if (semanticResolution || !TODO_WRITES.has(item.kind)) return true;
              const notice = reminderClockNotice(businessMessage);
              if (notice) todoNotices.add(notice);
              return !notice;
            });
          if (todoNotices.size) {
            const preserveAnswer = proposedList.length || semanticResolution?.decisions.some(item => !item.notice)
              || datasets.size || currentQueryGoals.length || memoryReceipts.length || memoryReadReceipts.length
              || memorySearchReceipts.length || searchSources.size || calculations.length;
            output = { ...output, answer: [preserveAnswer && output.answer.trim(), ...todoNotices].filter(Boolean).join('\n\n'), ask_user: null };
          }
          const clarificationOnly = Boolean(output.clarification && proposedList.length);
          // 澄清反问连问上限（PLAN_AI_CLARIFY_20261121）：达到上限按现有校验失败链回落，
          // recovery 反馈要求模型改用已获准信息直接回答，而不是继续追问。
          if (output.ask_user && (storedAskUser?.sequence || 0) >= ASK_USER_MAX_SEQUENCE) checkModelOutput('output-schema', () => {
            throw new AiError('连续澄清反问已达上限，请基于已获准的信息直接回答，或明确说明还缺少什么。', 502, 'AI_INVALID_RESULT');
          }, 'ask_user');
          if (openMode && proposedList.length) await authorize(undefined, null, 'operate', '准备你要求的待确认操作草稿');
          const missingFresh = missingQueryEvidence().filter(goal => {
            if (!semanticResolution) return !semanticEndedTask || goal.task?.subject !== 'budget';
            if (semanticResolution.decisions.some(item => item.action === 'query' && !item.task.proposalId)) return true;
            return !semanticResolution.decisions.some(item => KIND_DOMAIN[item.kind.split('.')[0]] === goal.task?.subject
              && (item.action !== 'query' || item.task.proposalId));
          });
          if (missingFresh.length && !failedTools.size) {
            // A source-free final answer cannot claim a changed query returned zero.
            checkModelOutput('query-evidence', () => { throw new AiError('本轮尚未读取到所请求的新查询结果，不能沿用之前的结果，请重试', 502, 'AI_QUERY_EVIDENCE_REQUIRED'); }, 'datasets');
          }
          if (missingFresh.length && failedTools.size && output.answer.trim()) {
            // A rejected parameter packet proves a failed query, never zero matches.
            // Use server-known failure facts while preserving every approved read.
            const dateErrorsOnly = [...failedTools.values()].every(error => error.code === 'AI_SCOPE_INVALID');
            const futureNotice = dateErrorsOnly ? futureFinanceQueryNotice({ message: request.message, today: todayShanghai(now()),
              goals: currentQueryGoals, bindings: queryTaskBindings, queryContext, datasets: [...datasets.values()], queryInputs,
              failures: [...failedTools.values()], successfulQueries: toolTrace.filter(item => item.tool === 'query_data').length }) : null;
            const answer = futureNotice || (dateErrorsOnly ? '查询日期无效，请核对日期。'
              : '本轮查询未完成：工具参数未通过校验，无法确认是否有匹配记录。请核对参数后重新查询。');
            output = { ...output, answer };
          }
          const readDatasets = [...datasets.values()];
          const memoryClaims = reconcileMemoryClaims(output.answer, { receipts: memoryReceipts, readReceipts: memoryReadReceipts,
            searchReceipts: memorySearchReceipts, errors: memoryErrors, explicitOnly: responseValidation.forResult({ datasets: readDatasets,
              memoryReceipts, memoryReadReceipts, memorySearchReceipts, memoryErrors }).memoryExplicitOnly });
          if (memoryClaims.corrected) checkModelOutput('answer-memory-claims', () => {
            throw new AiError('答复的记忆完成声明与实际回执不一致，请核对成功和失败的具体操作，不重复执行。', 502, 'AI_MEMORY_CLAIM_MISMATCH');
          }, 'answer');
          const scopeText = snapshots.findLast(item => item.snapshot?.datasets?.length)?.scope || null;
          const chartTasks = queryTaskBindings.length ? queryTaskBindings.map(binding => binding.taskContext) : taskContext ? [taskContext] : [];
          // Chat/analysis wording ("能不能给我画个图") yields a chat-mode taskContext that still
          // carries chartRequest; relaxed mode must want a chart there too. The chart itself is
          // still derived server-side from real datasets only — the model never supplies one.
          const wantsChart = !currentTurnIntent.businessSuppressed && (relaxedMode
            ? CHART_INTENT.test(businessMessage) || Boolean(taskContext?.chartRequest)
            : chartTasks.length ? chartTasks.some(task => task.mode === 'query' && Boolean(task.chartRequest)) : CHART_INTENT.test(businessMessage));
          let proposedChart = output.chart;
          const knownChart = knownFinanceChart(proposedChart, currentQueryGoals, readDatasets, queryInputs, todayShanghai(now()));
          if (knownChart) proposedChart = knownChart;
          if (!proposedChart && wantsChart) {
            const matching = chartTasks.filter(task => task.chartRequest).flatMap(task => readDatasets.filter(dataset =>
              task.metric === 'card-count' ? dataset.datasetId === 'card-counts'
                : task.metric === 'card-consumption' ? dataset.datasetId === 'card-monthlyConsumption'
                  && dataset.queryMeta?.groupBy === 'cardMonth' && task.chartRequest.type !== 'pie'
                : task.subject === 'finance' && (dataset.datasetId === 'finance-monthly'
                  || dataset.datasetId === 'finance-daily' && task.targetDatasetId === 'finance-daily')).map(dataset => ({ task, dataset })));
            if (matching.length === 1 && matching[0].dataset.rows.length) {
              const { dataset, task } = matching[0], keys = task.metric === 'card-count' ? ['count']
                : task.metric === 'card-consumption' ? ['amountCNY'].filter(key => dataset.columns.some(column => column.key === key))
                : ['income', 'expense'].filter(key => dataset.columns.some(column => column.key === key));
              // 2026-11-15 修复（域3 复现）：逐日收支图的横轴是日期，不是月份。
              const xKey = task.metric === 'card-count' ? 'type' : dataset.datasetId === 'finance-daily' ? 'date' : 'month';
              if (keys.length) proposedChart = { datasetId: dataset.datasetId, queryId: dataset.queryMeta?.queryId,
                type: task.chartRequest.type, xKey, yKeys: keys, title: dataset.title };
            }
          }
          const completedAssetPie = !proposedChart && wantsChart
            ? knownAssetCompositionPie(currentQueryGoals, readDatasets, queryInputs, todayShanghai(now())) : null;
          if (completedAssetPie) proposedChart = completedAssetPie;
          proposedChart = pinCardBillChartAxis(proposedChart, readDatasets, { message: request.message, tasks: chartTasks });
          const { chart, note: chartNote } = checkModelOutput('chart', () => validateChart(proposedChart, readDatasets, scopeText, wantsChart), 'chart');
          if (completedAssetPie && chart) output = { ...output, answer: clearCompletedAssetPieRetry(output.answer) };
          const requiredDomains = new Set(toolTrace.map(item => item.domain).filter(Boolean));
          // A larger history window must not turn an unrelated old purchase of the
          // same price into a competing source for this turn's missing envelope.
          const currentTurn = userTurns.length - 1;
          const pendingContinuation = taskContext?.mode === 'pending-supplement' ? pendingTransactions : null;
          const allEntities = snapshots.flatMap(snapshot => Object.values(snapshot.snapshot.choices || {}).flat()).filter(item => item?.name);
          const resolve = async (ref, kind) => {
            if (ref == null) return null;
            const source = snapshots.find(snapshot => snapshot.refMap?.[ref]?.kind === kind);
            if (!source) checkModelOutput('proposal-reference', () => { throw new AiError('模型须选择本轮获准工具返回的引用', 400, 'AI_REF_INVALID'); });
            return previews.resolve(userId, source.previewId, ref, kind);
          };
          const preparedTransactions = [], transactionInputs = [], transactionIntents = [], businessInputs = [], precheckedAmounts = [];
          const continuedItems = new Map();
          let missingTransactionFields = [];
          let needsContinuationConfirmation = false;
          let priorDraftMessage = '';
          const evidenceClaims = new Set();
          let transactionAccounts = snapshots.findLast(snapshot => snapshot.completeAccounts)?.completeAccounts;
          const recordAmountEvidence = (kind, fields, scopeIndex) => {
            const field = kind === 'transaction.create' ? 'amount' : kind === 'budget.create' ? 'budgetAmount' : kind === 'fixedAsset.create' ? 'buyPrice' : null;
            const label = kind === 'budget.create' ? fields.title : kind === 'fixedAsset.create' ? fields.info : null;
            if (field && fields[field] != null) precheckedAmounts.push({ kind, field, value: fields[field], scopeIndex, ...(label ? { label } : {}) });
            if (kind === 'fund.returnBatch') {
              const fund = snapshots.flatMap(snapshot => snapshot.rawChoices?.funds || []).find(item => item.id === fields.fundId);
              for (const entry of fields.entries || []) precheckedAmounts.push({ kind, field: 'entries.amount', value: entry.amount,
                scopeIndex, date: entry.date, ...(fund?.name ? { label: fund.name } : {}) });
            }
          };
          // 2026-11-22（负责人指示"补充必须绑定到指定的那一笔"）：本轮明确指向哪一笔
          // （前端点了该笔按钮 → pendingItemIndex；或原话说了"第N笔"/"A支出"/该笔备注）。
          // 指认不出来就保持 null——**不猜**，让模型问一次。
          const pendingTargetIndex = pendingContinuation
            ? resolvePendingItemIndex(pendingTransactions, request.message, selectedPendingIndex) : null;
          const sharedAccount = pendingContinuation?.items.length > 1 && pendingTargetIndex == null &&
            request.message.trim().startsWith('都是') && isAccountSupplementText(request.message);
          const pinnedSupplementTurns = (pendingContext?.supplementSources || []).map(source => ({
            turn: userTurnIds.indexOf(source.turnId), itemIndexes: source.itemIndexes,
          })).filter(source => source.turn >= 0);
          for (const [proposalIndex, outputProposal] of proposedList.entries()) {
            const proposalPath = output.clarification ? `clarification.items[${proposalIndex}]` : output.proposals ? `proposals[${proposalIndex}]` : 'proposal';            // 追加178：先走原 null-evidence 恢复，再做转述修复（严格超集：修复前能过的原引用照旧返回）。
            // 追加179（S1）：金额修复后接日期修复，同一指认轮内重建失真 dateQuote。
            const claimedTurn = outputProposal.evidence?.transactionSourceTurn ?? outputProposal.evidence?.sourceTurn;
            const claimedQuote = outputProposal.evidence?.transactionQuote ?? outputProposal.evidence?.quote;
            const legacyOrigin = askOrigin >= 0 && buildTaskContext({ message: userTurns[askOrigin], today: userTurnDates[askOrigin] })?.mode === 'record'
              ? askOrigin : taskContext?.mode === 'chat' && !pendingTransactions && (historicalContinuationReply || asksDraftStatus || /核对/.test(request.message))
              && Number.isInteger(claimedTurn) && claimedTurn >= currentTurn - 3 && claimedTurn < currentTurn
              && claimedQuote?.trim() && userTurns[claimedTurn]?.includes(claimedQuote)
              && buildTaskContext({ message: userTurns[claimedTurn], today: userTurnDates[claimedTurn] })?.mode === 'record'
              ? claimedTurn : null;
            const amountRecoverySources = userTurns.map((text, index) => index === (legacyOrigin ?? currentTurn) ? text : '');
            let proposed = outputProposal.kind === 'transaction.create' ? { ...outputProposal, fields: { ...outputProposal.fields } } : repairTransactionDateEvidence(
              repairTransactionAmountEvidence(
                recoverMissingAmountEvidence(outputProposal, amountRecoverySources, allEntities), userTurns, allEntities), userTurns);
            let boundItem = null;
            const semanticDecision = semanticResolution?.decisions.find(item => item.kind === proposed.kind && ['prepare', 'update_draft'].includes(item.action));
            if (proposed.kind !== 'transaction.create' && !semanticDecision) checkModelOutput('proposal-intent', () => {
              assertV3ProposalIntent(proposed.kind, businessMessage, { entities: allEntities });
              if (proposed.kind === 'budget.create' && hasUnsupportedBusinessCurrency(businessMessage)) {
                const error = new AiError('当前预算通道不支持外币，不能默认为人民币登记。', 400, 'AI_INVALID_INPUT');
                error.validationDiagnostic = { issues: [{ path: `${proposalPath}.fields`, rule: 'proposal.currencyUnsupported' }] };
                throw error;
              }
            });
            if (proposed.kind === 'transaction.create') {
              if (proposed.fields.direction === '0' || proposed.fields.direction === '1')
                proposed = { ...proposed, fields: { ...proposed.fields, direction: Number(proposed.fields.direction) } };
              // 服务器锚定（PLAN_AI_CAPTURE_SERVER_ANCHOR）：忽略模型自带 evidence，统一重锚——
              // 锚上的值构造服务器证据（后续各门按既有口径校验，天然通过）；锚不上的值视为
              // 未提供（置 null 进待补/澄清），防幻觉值洗白。跨轮锚定（narration 在早于本轮的
              // 原话）按 S4 口径置确认卡，用户确认后走 resume 管道出草稿。
              if (!['record', 'pending-supplement', 'chat'].includes(taskContext?.mode) || currentTurnIntent.businessSuppressed ||
                  (pendingTransactions && taskContext?.mode === 'chat')) checkModelOutput('transaction-intent', () => {
                throw new AiError('本轮没有明确续接这笔交易；请使用原卡或说明要补哪一笔。', 400, 'AI_TRANSACTION_INTENT_REQUIRED');
              }, proposalPath);
              if (pendingContinuation) {
                boundItem = bindPendingTransaction(pendingContinuation, proposed, { targetIndex: pendingTargetIndex,
                  singleProposal: proposedList.length === 1, userTurns, today: todayShanghai(now()), supplementTurns: pinnedSupplementTurns, sharedAccount,
                  tails: snapshots.flatMap(snapshot => snapshot.rawChoices?.cards || []).map(row => row.tail).filter(Boolean) });
                if (!boundItem || continuedItems.has(boundItem.index)) checkModelOutput('transaction-evidence', () => {
                  throw new AiError('不能唯一对应待补笔次，请指明要补的那一笔。', 400, 'AI_TRANSACTION_EVIDENCE_MISMATCH');
                }, proposalPath);
                proposed = { ...proposed, fields: boundItem.fields, evidence: boundItem.evidence };
                needsContinuationConfirmation = true;
              } else {
                const today = todayShanghai(now());
                const allowedTurns = new Set([legacyOrigin ?? currentTurn]);
                const dateTurns = new Set(allowedTurns);
                if (legacyOrigin != null && (legacyOrigin === askOrigin || legacyOrigin === currentTurn - 1 && historicalContinuationReply)) {
                  allowedTurns.add(currentTurn);
                  if (proposed.fields.transDate && extractTransactionDate(request.message, { today }) === proposed.fields.transDate)
                    dateTurns.add(currentTurn);
                }
                const anchorInfo = anchorTransactionFields(proposed.fields,
                  { userTurns, userTurnDates, allowedTurns, dateTurns, entities: allEntities, today },
                  { amount: '金额', date: '日期', direction: '方向' });
                if (anchorInfo.amountAmbiguous) checkModelOutput('amount-evidence', () => {
                  throw new AiError('原话中有多处相同金额，请分别核对每笔交易，不合并生成草稿', 400, 'AI_AMOUNT_NOT_EXPLICIT');
                }, `${proposalPath}.evidence`);
                proposed.evidence = buildAnchoredEvidence(anchorInfo.turns, legacyOrigin ?? currentTurn, { userTurns });
                if (legacyOrigin != null) needsContinuationConfirmation = true;
                if (proposed.fields.amount != null && anchorInfo.turns.amount == null) proposed.fields.amount = null;
                if (proposed.fields.direction != null && anchorInfo.turns.direction == null) proposed.fields.direction = null;
                if (proposed.fields.transDate != null && anchorInfo.turns.date == null) proposed.fields.transDate = null;
              }
              if (proposed.fields.amount != null) checkModelOutput('amount-evidence', () => validateAmountEvidence(proposed, proposed.fields.amount, userTurns, allEntities), `${proposalPath}.evidence`);
              const sourceTurn = proposed.evidence?.transactionSourceTurn ?? proposed.evidence?.sourceTurn, sourceText = userTurns[sourceTurn] || '';
              checkModelOutput('transaction-evidence', () => {
                const evidence = proposed.evidence, quote = evidence?.transactionQuote ?? evidence?.quote;
                if (!Number.isInteger(sourceTurn) || !sourceText || typeof quote !== 'string' || !quote.trim() || !sourceText.includes(quote)
                  || sourceTurn > evidence.sourceTurn || (evidence.transactionSourceTurn != null) !== (evidence.transactionQuote != null))
                  throw new AiError('交易来源必须逐字引用用户原话；补金额时保留原交易来源', 400, 'AI_TRANSACTION_EVIDENCE_MISMATCH');
              }, `${proposalPath}.evidence`);
              if (mentionsForeignCurrency(sourceText) || mentionsForeignCurrency(userTurns[proposed.evidence.sourceTurn]))
                throw new AiError('这笔交易的原话包含外币或未确认的币种，不能作为人民币收支；请在对应资产账户登记', 400, 'AI_CURRENCY_UNSUPPORTED');
              // A recent batch can have more than the three drafts carried in
              // TASK_INPUT. Check this source turn's own receipts before offering
              // historical recovery, so newer cards cannot hide an existing one.
              const sourceHistory = history.filter(turn => turn.role === 'assistant' && turn.turnId && turn.turnId === userTurnIds[sourceTurn]);
              if (sourceTurn !== userTurns.length - 1 && sourceHistory.some(turn => turn.draftId || turn.draftIds?.length || turn.business?.draftIds?.length)
                  && !actualDrafts.some(draft => draft.sourceText?.includes(egress.scrub(sourceText)))) {
                await authorize(['finance']);
                actualDrafts.push(...await loadDraftContext({ legacyService, userId, conversation: { ...conversation, latestDraftId: null },
                  history: sourceHistory, scrub: text => egress.scrub(text) }));
              }
              const prior = actualDrafts.find(draft => ['pending', 'reviewed', 'committed'].includes(draft.status)
                && draft.sourceText && draft.sourceText.includes(egress.scrub(sourceText)) && sourceText);
              if (prior && sourceTurn !== userTurns.length - 1) {
                // 2026-11-15 修复（域3 复现）：一批超过三笔时，首批已生成草稿，
                // 用户说「把剩下的一起录入」会被当成重复交易整批拒绝。
                // 重复必须落到「同一笔交易」：同源话术 + 同金额 + 同方向 + 同日期。
                const guard = duplicateTransaction(actualDrafts, { sourceText, proposed, scrub: value => egress.scrub(value) });
                if (guard.duplicate) {
                  priorDraftMessage = prior.status === 'committed' ? '这笔已经有入账回执，请查看原记录；新交易请另发完整原话。'
                    : '这笔已经有草稿，请在原卡片核对或修改；本次没有重复生成。';
                  continue;
                }
              }
              // Legacy conversations may predate persisted pending intent. Permit a
              // direct payment/date reply only to their immediately preceding,
              // unfinished user transaction, never arbitrary historical money.
              const latestPrior = priorUserTurns.at(-1);
              const legacySupplement = sourceTurn === askOrigin || !pendingTransactions && sourceTurn === userTurns.length - 2
                && latestPrior?.user === sourceText && ['unknown', 'failed'].includes(latestPrior.status)
                && /支付|付的|尾号|借记卡|信用卡|现金|微信|支付宝/.test(request.message)
                && !/查|看|统计|分析|多少|哪|图|比例|支出|收入|花了|买了|[?？]/.test(request.message)
                && ['record'].includes(buildTaskContext({ message: sourceText, today: userTurnDates[sourceTurn] || todayShanghai(now()) })?.mode);
              const currentRecord = taskContext?.mode === 'record' && sourceTurn === userTurns.length - 1;
              const pendingSupplement = taskContext?.mode === 'pending-supplement' && pendingTransactions;
              if (!currentRecord && !pendingSupplement && !legacySupplement) {
                // 服务器锚定成功=字段值全部来自用户原话（意图蕴含），跳过口径门；未锚上时维持
                // 原口径门（防无来源完整草稿）。
                // recovery. This stores evidence only, never an executable draft.
                // 追加180（S4）：意图门软落库——证据门已全过的提案不再因本轮口径硬抛，
                // 落 awaiting_confirmation 待确认（result.pendingTask → 客户端确认卡 →
                // /v3/transaction/pending/resume 直接出草稿，不经模型）。覆盖两类：
                // ①旧轮续接（窗口内 + 原话轮自身 record，含既有支付词续接=严格超集）；
                // ②当前轮 chat 口径（裸数字确认话术，证据指本轮且字段完整）。
                // 查询轮/抑制轮/窗口外维持硬抛。意图正则一字未动。
              const sourceRecord = sourceTurn === currentTurn - 1
                  ? buildTaskContext({ message: sourceText, today: userTurnDates[sourceTurn] || todayShanghai(now()) })?.mode === 'record' : false;
                const fieldsComplete = proposed.fields.amount != null && [0, 1].includes(proposed.fields.direction)
                  && proposed.fields.currency === 'CNY' && proposed.fields.transDate != null
                  && proposed.fields.categoryRef != null && proposed.fields.accountRef != null && proposed.fields.payMethod != null;
                const softContinuation = !currentTurnIntent.businessSuppressed && taskContext?.mode !== 'query' && !pendingTransactions
                  && (sourceTurn < userTurns.length - 1 && sourceRecord || sourceTurn === userTurns.length - 1 && fieldsComplete);
                if (!softContinuation)
                  checkModelOutput('transaction-intent', () => { throw new AiError('本轮没有续接这笔交易的意图，请询问用户并清空提案', 400, 'AI_TRANSACTION_INTENT_REQUIRED'); }, proposalPath);
                needsContinuationConfirmation = true;
              }
            }
            requiredActions.add(proposed.kind);
            if (!runtime(userId).businessPolicy?.actions.includes(proposed.kind)) throw new AiError('此业务动作尚未开放', 403, 'AI_ACTION_NOT_ALLOWED');
            const domain = KIND_DOMAIN[proposed.kind.split('.')[0]];
            if (domain) { requiredDomains.add(domain); await authorize([...requiredDomains]); }
            const fields = { ...proposed.fields };
            for (const [external, internal, kind] of [['accountRef', 'accountId', 'card'], ['categoryRef', 'categoryId', 'category'], ['fundRef', 'fundId', 'fund'],
              ['targetRef', 'targetId', proposed.kind.startsWith('category.') ? 'category' : proposed.kind.startsWith('todo.') ? 'todo' : proposed.kind.startsWith('card.') ? 'card' : 'fixedAsset']]) {
              if (Object.hasOwn(fields, external)) {
                fields[internal] = await resolve(fields[external], kind);
                if (proposed.kind !== 'transaction.create' && ['targetRef', 'fundRef'].includes(external)
                  && fields[internal] && !uniqueBusinessTarget(fields[external], kind, snapshots, request.message, isRejectedAccountSelection)) fields[internal] = null;
                delete fields[external];
              }
            }
            const amount = proposed.kind === 'transaction.create' ? fields.amount : proposed.kind === 'budget.create' ? fields.budgetAmount : proposed.kind === 'fixedAsset.create' ? fields.buyPrice : null;
            // 追加179（S2）：非交易 kind 在 scope 政策门之前做转述修复；语义决策绑定的提案走自己的 fieldEvidence 链，不在此修。
            if (proposed.kind !== 'transaction.create' && !semanticDecision) proposed = repairScopedAmountEvidence(proposed, businessMessage);
            if (amount != null) checkModelOutput('amount-evidence', () => {
              if (proposed.kind !== 'transaction.create' && !semanticDecision && (proposed.evidence?.sourceTurn !== userTurns.length - 1
                || typeof proposed.evidence?.quote !== 'string' || !businessMessage.includes(proposed.evidence.quote))) {
                const error = new AiError('金额必须来自当前业务任务的用户原话，不能挪用其它历史金额。', 400, 'AI_AMOUNT_NOT_EXPLICIT');
                error.validationDiagnostic = { issues: [{ path: `${proposalPath}.evidence`, rule: 'proposal.sourceScope' }] };
                throw error;
              }
              validateAmountEvidence(proposed, amount, userTurns, allEntities);
            }, `${proposalPath}.evidence`);
            if (proposed.kind === 'transaction.create') {
              const evidenceClaim = hash({ sourceTurn: proposed.evidence?.sourceTurn, quote: proposed.evidence?.quote, amount: fields.amount });
              if (evidenceClaims.has(evidenceClaim)) checkModelOutput('amount-evidence', () => { throw new AiError('多笔交易重复引用同一金额来源，请逐笔写明不同交易片段', 400, 'AI_TRANSACTION_EVIDENCE_MISMATCH'); }, `${proposalPath}.evidence`);
              evidenceClaims.add(evidenceClaim);
              const transactionSourceTurn = proposed.evidence.transactionSourceTurn ?? proposed.evidence.sourceTurn;
              const sourceText = userTurns[transactionSourceTurn] || request.message;
              const transactionTurnIndexes = boundItem?.sourceTurns || [...new Set([transactionSourceTurn, currentTurn])];
              const sourceUtterances = transactionTurnIndexes.map(index => boundItem && pendingContinuation.items.length > 1 && index === transactionSourceTurn
                ? proposed.evidence.transactionQuote ?? proposed.evidence.quote : userTurns[index]);
              if (SPECIAL_ACCOUNTING.test(`${sourceText} ${request.message} ${fields.remark || ''}`)) throw new AiError('特殊账务不通过普通记账草稿处理', 403, 'AI_ACTION_NOT_ALLOWED');
              if (fields.accountId) {
                if (transactionAccounts === undefined) {
                  const repo = repository || (liveRepository ||= createBusinessReadRepository({ dbConfig: initial.config.db, now }));
                  const today = todayShanghai(now());
                  try {
                    transactionAccounts = completeCardCandidates(await repo.query(userId, { domains: ['finance'],
                      startDate: today, endDate: today, group: 'cards', candidateOnly: true }));
                  } catch (error) {
                    if (error.code !== 'AI_SCOPE_TOO_LARGE') throw error;
                    transactionAccounts = null;
                  }
                  budget.check();
                }
                const candidates = transactionAccounts || [];
                const selected = candidates.find(row => row.id === fields.accountId);
                const rejected = isRejectedAccountSelection(selected, sourceUtterances, candidates);
                const selectionTexts = accountSelectionUtterances(sourceUtterances, candidates);
                const named = !rejected && (isExplicitSelectedAccount(selected, candidates, selectionTexts,
                  { allowBareTail: Boolean(pendingTransactions) }) || explicitUniqueAccountSelection(selected, candidates, sourceUtterances));
                const paymentTypes = { 现金: ['virtual_cash'], 微信: ['virtual_wechat'], 支付宝: ['virtual_alipay'],
                  余额: ['virtual_cash', 'virtual_wechat', 'virtual_alipay', 'virtual_balance'], 银行卡: ['debit', 'credit'] };
                const matching = candidates.filter(row => (paymentTypes[fields.payMethod] || []).includes(row.type));
                if (!selected || rejected || (!named && (boundItem && !selectionTexts.length || matching.length !== 1 || matching[0].id !== selected.id))) {
                  fields.accountId = null;
                }
              }
              if (fields.transDate) {
                const dateSourceTurn = proposed.evidence.dateSourceTurn ?? transactionSourceTurn;
                const dateText = proposed.evidence.dateQuote ?? userTurns[dateSourceTurn];
                checkModelOutput('date-evidence', () => {
                  if (!Number.isInteger(dateSourceTurn) || dateSourceTurn < transactionSourceTurn || !dateText || !userTurns[dateSourceTurn]?.includes(dateText) ||
                      (proposed.evidence.dateSourceTurn != null) !== (proposed.evidence.dateQuote != null))
                    throw new AiError('日期须引用原交易同轮或之后的用户原话', 400, 'AI_DATE_NOT_EXPLICIT');
                  validateDateEvidence(fields.transDate, dateText, userTurnDates[dateSourceTurn], todayShanghai(now()));
                }, `${proposalPath}.fields.transDate`);
              }
              // 修C→修F（PLAN_AI_CAPTURE_SERVER_ANCHOR）：日期未锚上时置 null 进待补契约
              // （missingFields 含「日期」），不再整轮拒绝——问一次就够，不由 ask_user 循环承担。
              if (fields.amount != null && (!/^(0|[1-9]\d{0,9})(\.\d{1,2})?$/.test(fields.amount) || !/[1-9]/.test(fields.amount)))
                checkModelOutput('proposal-fields', () => { throw new AiError('普通人民币收支须正数金额且最多到分', 400, 'AI_AMOUNT_INVALID'); }, `${proposalPath}.fields.amount`);
              if (!fields.amount || ![0, 1].includes(fields.direction) || fields.currency !== 'CNY' || !fields.transDate || !fields.accountId || !fields.categoryId || !fields.payMethod) {
                const missingFields = [...(!fields.amount ? ['金额'] : []), ...(![0, 1].includes(fields.direction) ? ['方向'] : []),
                  ...(fields.currency !== 'CNY' ? ['人民币币种'] : []), ...(!fields.transDate ? ['日期'] : []), ...(!fields.accountId ? ['账户'] : []), ...(!fields.categoryId ? ['分类'] : []), ...(!fields.payMethod ? ['支付方式'] : [])];
                missingTransactionFields = [...new Set([...missingTransactionFields, ...missingFields])];
                transactionIntents.push({ fields, evidence: proposed.evidence, missingFields });
                if (boundItem) continuedItems.set(boundItem.index, transactionIntents.at(-1));
                continue;
              }
              fields.remark ??= '';
              checkModelOutput('proposal-fields', () => validateTransactionTool('propose_transaction', fields, todayShanghai(now())), `${proposalPath}.fields`);
              recordAmountEvidence(proposed.kind, fields, proposalIndex);
              transactionInputs.push({ fields, evidence: proposed.evidence, missingFields: [],
                message: sourceUtterances.join('\n').slice(0, 1500) });
              transactionIntents.push(transactionInputs.at(-1));
              if (boundItem) continuedItems.set(boundItem.index, transactionIntents.at(-1));
            } else {
              if (proposed.kind === 'fund.returnBatch' && fields.entries) {
                checkModelOutput('fund-evidence', () => validateFundBatchSource(fields.entries, {
                  message: businessMessage, sourceTurn: userTurns.length - 1, userTurns, entities: allEntities,
                  fundId: fields.fundId, funds: snapshots.flatMap(snapshot => snapshot.rawChoices?.funds || []),
                }), `${proposalPath}.fields.entries`);
              }
              const source = snapshots.findLast(snapshot => snapshot.scope.domains.includes(domain));
              // Null optional metadata is omitted; mandatory omissions remain visible in the shared typed proposal card.
              for (const key of Object.keys(fields)) if (fields[key] == null && !['targetId', 'fundId'].includes(key)) delete fields[key];
              // fixedAsset.create is prefill-only. If the model invents
              // tag/useYears/residualRate/buyDate to satisfy the six required
              // fields, normalizeBusinessFields rejects the whole proposal before
              // the actionUnavailable guidance card can render. Keep only the two
              // user-supplied fields; the server then reports missingFields and
              // emits the guidance card that the client contract requires.
              if (proposed.kind === 'fixedAsset.create') {
                for (const key of Object.keys(fields)) if (!['info', 'buyPrice'].includes(key)) delete fields[key];
              }
              checkModelOutput('proposal-fields', () => normalizeBusinessFields(proposed.kind, fields, { now: now().getTime() }), `${proposalPath}.fields`);
              recordAmountEvidence(proposed.kind, fields, proposalIndex);
              businessInputs.push({ kind: proposed.kind, fields, source: 'user-readonly', conversationId: conversation.id,
                previewId: source?.previewId || null, sourceDigest: semanticDecision?.sourceDigest || hash({ requestId: request.requestId, promptVersion, message: request.message, toolTrace }),
                ...(semanticDecision ? { semanticTaskIndex: semanticDecision.taskIndex, semanticAction: semanticDecision.action,
                  existingProposalId: semanticDecision.task.proposalId || null, bookingPolicy: semanticDecision.bookingPolicy } : {}),
                check: connection => authorize([...new Set([...disclosed, ...(domain ? [domain] : [])])], connection) });
            }
          }
          const responseEvidence = createResponseEvidence({ datasets: readDatasets, calculations, claimSources,
            validatedInputs: createScopedAmountEvidence(precheckedAmounts), sourceMessage: request.message,
            scenarioMessage: scenarioContexts.join('\n'),
            ...(taskContext?.mode === 'record' ? { recordMessage: request.message } : {}), ...choiceEvidences() });
          const candidateAnswer = searchAttempts
            ? scrubWithCitations(output.answer, value => egress.scrub(value), [...searchSources.values()])
            : egress.scrub(output.answer);
          if (readDatasets.length) checkModelOutput('answer-query-claims', () => assertQueryModelProse(
            candidateAnswer, readDatasets, { evidence: responseEvidence }), 'answer');
          // A batch is reviewed together. Keep incomplete intent as a clarification,
          // never persist only its complete members or fail an ordinary missing-account turn.
          const incompleteBatch = pendingContinuation && !priorDraftMessage && continuedItems.size !== pendingContinuation.items.length;
          const selectedUpdate = incompleteBatch && pendingTargetIndex != null && continuedItems.size === 1 && continuedItems.has(pendingTargetIndex);
          if (incompleteBatch && !selectedUpdate && !missingTransactionFields.length) checkModelOutput('transaction-evidence', () => {
            throw new AiError('补充后的提案遗漏或错配了原批次交易，请保留整批身份并逐笔核对。', 400, 'AI_TRANSACTION_EVIDENCE_MISMATCH');
          }, 'proposals');
          if (clarificationOnly && !missingTransactionFields.length && !incompleteBatch && !needsContinuationConfirmation) checkModelOutput('output-schema', () => { throw new AiError('待补充意图必须有缺项，完整交易请使用草稿协议', 502, 'AI_INVALID_RESULT'); }, 'clarification');
          if (!missingTransactionFields.length && !clarificationOnly && !needsContinuationConfirmation) for (const input of transactionInputs) {
            status({ stage: 'drafting' });
            preparedTransactions.push(await legacyService.prepareTransactionProposal(userId, input.fields,
              { message: input.message, conversationId: conversation.id, budget }));
          }
          const pinnedPending = taskContext?.mode === 'pending-supplement' ? pinPendingTransactionSupplement(pendingContext,
            { message: request.message, sourceDate: todayShanghai(now()), turnId: request.requestId, conversationId: conversation.id,
              itemIndexes: sharedAccount ? pendingContinuation.items.map((_, index) => index) : pendingTargetIndex == null ? undefined : [pendingTargetIndex], now }) : pendingContext;
          const pendingIntents = pendingContinuation ? pendingContinuation.items.map((item, index) => {
            if (continuedItems.has(index)) return continuedItems.get(index);
            const { missingFields, evidence, ...fields } = item;
            return { fields, missingFields, evidence };
          }) : transactionIntents;
          const nextPendingContext = cancelledPending ? clearPendingTransactionContext({ conversationId: conversation.id, turnId: request.requestId, now })
            : incompleteBatch && !selectedUpdate ? pinnedPending : needsContinuationConfirmation && !pendingIntents.some(item => item.missingFields.length) && !priorDraftMessage
            ? buildPendingTransactionContext({ transactions: pendingIntents,
              userTurns, userTurnDates, userTurnIds, previous: pinnedPending,
              conversationId: conversation.id, turnId: request.requestId, status: 'awaiting_confirmation', now })
            : missingTransactionFields.length || selectedUpdate
            ? buildPendingTransactionContext({ transactions: pendingIntents, userTurns, userTurnDates, userTurnIds,
              previous: pinnedPending, conversationId: conversation.id, turnId: request.requestId, now })
            : transactionInputs.length || priorDraftMessage
              ? clearPendingTransactionContext({ conversationId: conversation.id, turnId: request.requestId, now })
              : currentTurnIntent.topicReset ? clearPendingTransactionContext({ conversationId: conversation.id, turnId: request.requestId, now }) : pendingContext;
          // 澄清反问卡（PLAN_AI_CLARIFY_20261121）：输出通道与草稿/待补充互斥（validateOutput 已保证），
          // 卡片文本按答复同一口径过 egress 清洗后落 meta；sequence 供连问上限判定。
          const askUserCard = output.ask_user ? createAskUserCard({ conversationId: conversation.id, turnId: request.requestId,
            sequence: (storedAskUser?.sequence || 0) + 1, question: egress.scrub(output.ask_user.question),
            options: output.ask_user.options.map(option => ({ id: option.id, label: egress.scrub(option.label),
              detail: option.detail ? egress.scrub(option.detail) : '' })),
            allowFreeText: output.ask_user.allowFreeText === true, now: () => now().getTime() }) : null;
          if (askUserCard) record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat',
            phase: 'ask-issue', status: 'ok', response: { askId: askUserCard.askId, sequence: askUserCard.sequence,
              optionCount: askUserCard.options.length, allowFreeText: askUserCard.allowFreeText } });
          const buildResult = artifacts => {
            finalResponseValidation = responseValidation.forResult({ artifacts, datasets: readDatasets,
              memoryReceipts, memoryReadReceipts, memorySearchReceipts, memoryErrors });
            finalMemoryClaims = { receipts: memoryReceipts, readReceipts: memoryReadReceipts,
              searchReceipts: memorySearchReceipts, errors: memoryErrors, explicitOnly: finalResponseValidation.memoryExplicitOnly };
            finalReasoningScrub = text => finalResponseValidation.privateSources ? egress.scrub(text) : egress.scrubText(text);
            return assembleTurnResult({ modelAnswer: output.answer, chart, chartNote,
            relaxedMode, openMode, request, sentAt, currentTurnIntent, topicBoundary, responseLanguage, scopeText, conversationId: conversation.id,
            responseValidation: finalResponseValidation,
            responseEvidence,
            businessContinuation,
            semanticTasks,
            semanticSummary: summarizeSemanticTasks(semanticTasks),
            calculations,
            scenarioMessage: scenarioContexts.join('\n'),
            ...(searchAttempts ? { answerScrub: text => scrubWithCitations(text, value => egress.scrub(value), [...searchSources.values()]) } : {}),
            // P2（chat-demo 模式④）：本轮成功搜索的清洗投影快照，供回执 sources 字段（v3ResultAssembly 只增不改）。
            ...(searchSources.size ? { webSources: [...searchSources.values()] } : {}),
            promptVersion, promptDigest, contractDigest, disclosureBytes, usage, contextStats, budget,
            maxProviderCalls, maxToolCalls, toolAttempts, toolTrace, readDatasets, transactionIntents, businessInputs,
            proposedList, priorDraftMessage, missingTransactionFields, incompleteBatch, cancelledPending,
            clarificationOnly, asksDraftStatus, actualDrafts, actualArtifacts, nextPendingContext, pendingTransactions,
            ...(askUserCard ? { askUserCard } : {}), ...(options.askAnswer ? { askAnswer: options.askAnswer } : {}),
             queryContext, taskContext, queryTaskBindings, storedTaskContexts, storedCoverage, contextSummary, queryNeedsComposition,
            currentQueryGoals, queryInputs, financeBindings, missingFresh, memoryReceipts, memoryReadReceipts,
            memorySearchReceipts, memoryErrors, failedTools, egress, now,
            // FP-4/FP-6：0 模型工具轮标记（写进回执 request，供 v3RecoveryValid 识别）。
            zeroModel: Boolean(zeroCall || reminderDraft) }, artifacts);
          };
          // Check completion claims against validated prepared candidates before
          // opening the transaction; no synthetic saved IDs or receipts are used.
          const candidates = preparedTransactions.filter(item => item.preparedDraft)
            .map(item => ({ ...item.preparedDraft, status: 'pending' }));
          if (businessInputs.length) {
            const input = businessInputs[0];
            candidates.push({ ...normalizeBusinessFields(input.kind, input.fields, { now: now().getTime() }), status: 'pending' });
          }
          if (!preparedTransactions.length && !businessInputs.length) checkModelOutput('result-claims', () => buildResult([]));
          else if (!priorDraftMessage && !missingTransactionFields.length) {
            const validation = responseValidation.forResult({ datasets: readDatasets, memoryReceipts, memoryReadReceipts, memorySearchReceipts, memoryErrors });
            const claims = reconcileMemoryClaims(output.answer, { receipts: memoryReceipts, readReceipts: memoryReadReceipts,
              searchReceipts: memorySearchReceipts, errors: memoryErrors, explicitOnly: validation.memoryExplicitOnly });
            checkModelOutput('result-claims', () => assertPreparedResultClaims(claims.businessClaimsText,
              { candidates, scope: validation.claimsScope }));
            if (!claims.answer.trim() && !readDatasets.length) checkModelOutput('result-claims', () => { throw new AiError('模型未返回可用答复', 502, 'AI_INVALID_RESULT'); });
          }
          await authorize();
          persistenceStarted = true;
          if (preparedTransactions.length) return await legacyService.persistTransactionBatch(userId, preparedTransactions,
            { conversationId: conversation.id, budget, buildResult, assertAuthorization: connection => authorize([...requiredDomains], connection) });
          // Non-transaction proposal creation and chat/recovery append use the same transaction.
          if (typeof executor.getConnection !== 'function') throw new AiError('AI 结果保存必须支持事务', 503, 'AI_TRANSACTION_REQUIRED');
          return await persistResult([]);
          async function persistResult(artifacts) {
            const conn = await executor.getConnection();
            try {
              await conn.beginTransaction();
                if (pendingContinuation || cancelledPending) await assertCurrentPendingTask(conn);
                await authorize([...requiredDomains], conn);
              if (semanticResolution && typeof initial.conversationStore.loadSemanticTasks === 'function') {
                const [owned] = await conn.execute('SELECT id FROM ai_conversation WHERE id=? AND user_id=? FOR UPDATE', [conversation.id, userId]);
                if (owned.length !== 1) throw new AiError('对话不存在或不属于当前用户。', 404, 'AI_CONVERSATION_EXPIRED');
                const latest = await initial.conversationStore.loadSemanticTasks(userId, conversation.id, conn);
                if ((latest?.revision || 0) !== (initialSemanticTasks?.revision || 0)) throw new AiError('任务状态已变化，请重新读取。', 409, 'AI_PROPOSAL_CONFLICT');
              }
              const existingDecision = semanticResolution?.decisions.find(item => item.task?.proposalId && ['read_original', 'cancel', 'query'].includes(item.action));
              if (existingDecision) {
                let proposal = await proposals.get(userId, existingDecision.task.proposalId, conn);
                if (proposal.conversationId !== conversation.id || proposal.kind !== existingDecision.kind) throw new AiError('原卡与当前任务不匹配。', 409, 'AI_PROPOSAL_CONFLICT');
                if (existingDecision.action === 'cancel' && ['pending', 'reviewed'].includes(proposal.status)) {
                  const previousTask = initialSemanticTasks.tasks.find(task => task.taskId === existingDecision.task.taskId && task.itemId === existingDecision.task.itemId);
                  if (proposal.version !== previousTask?.proposalVersion) throw new AiError('原卡版本已变化，请重新核对。', 409, 'AI_PROPOSAL_CONFLICT');
                  proposal = await proposals.act(userId, proposal.id, previousTask.proposalVersion, 'discard', conn);
                }
                semanticTasks = bindSemanticProposal(semanticTasks, existingDecision.taskIndex, proposal);
                artifacts = [{ proposal }];
              }
              if (businessInputs.length) {
                const input = businessInputs[0];
                let original = input.existingProposalId ? await proposals.get(userId, input.existingProposalId, conn) : null;
                const boundTask = input.semanticTaskIndex != null ? initialSemanticTasks?.tasks.find(task =>
                  task.taskId === semanticTasks.tasks[input.semanticTaskIndex].taskId && task.itemId === semanticTasks.tasks[input.semanticTaskIndex].itemId) : null;
                if (original && (original.conversationId !== conversation.id || original.kind !== input.kind
                  || original.version !== boundTask?.proposalVersion)) throw new AiError('原卡版本已变化，请先读取并核对最新卡片。', 409, 'AI_PROPOSAL_CONFLICT');
                let proposal;
                const renewedDecision = output.interpretation?.tasks.find(candidate => candidate.action === 'update_draft'
                  && candidate.taskRef?.taskId === boundTask?.taskId && candidate.taskRef?.itemId === boundTask?.itemId);
                const renewsPolicy = renewedDecision?.currency?.decisionEvidence?.sourceTurn === userTurns.length - 1
                  || renewedDecision?.alternatives?.some(alternative => alternative.evidence?.sourceTurn === userTurns.length - 1);
                if (original && input.semanticAction === 'update_draft' && input.bookingPolicy?.decisionStatus === 'selected'
                  && renewsPolicy && typeof proposals.editWithSemanticPolicy === 'function') {
                  const updated = await proposals.editWithSemanticPolicy(userId, input.existingProposalId, boundTask.proposalVersion,
                    input.fields, { interpretation: output.interpretation, taskIndex: input.semanticTaskIndex,
                      semanticContext: { userId, conversationId: conversation.id, requestId: request.requestId, userTurns, userTurnIds,
                        userTurnDates, currentTurn: userTurns.length - 1, sentAt, previousState: projectedSemanticState,
                        businessPolicy: initial.businessPolicy } }, conn);
                  proposal = updated.proposal; semanticResolution = updated.resolution; semanticTasks = updated.resolution.state;
                } else proposal = original
                  ? await proposals.edit(userId, input.existingProposalId, boundTask.proposalVersion, input.fields, conn)
                  : await proposals.create(userId, input, conn);
                if (input.semanticTaskIndex != null) semanticTasks = bindSemanticProposal(semanticTasks, input.semanticTaskIndex, proposal);
                const choices = {};
                for (const snapshot of snapshots) for (const [group, rows] of Object.entries(snapshot.snapshot.choices || {})) {
                  choices[group] = [...(choices[group] || []), ...rows.map(row => row.ref ? { ...row, id: snapshot.refMap[row.ref]?.id } : row)].filter(row => !row.ref || row.id);
                }
                artifacts = [{ proposal: { ...proposal, choices } }];
              }
              if (actualArtifacts) {
                actualArtifacts = await loadConversationArtifactState({ executor: conn, userId, conversationId: conversation.id, now });
                budget.check();
              }
              const { result, appendPayload } = buildResult(artifacts);
              await initial.conversationStore.append(userId, conversation.id, appendPayload, conn);
              await initial.requestGuard.saveV3Recovery(conn, userId, request.requestId, result);
              await authorize([...requiredDomains], conn); budget.check(); await conn.commit();
              return result;
            } catch (error) { await conn.rollback().catch(() => {}); throw error; }
            finally { conn.release(); }
          }
        } catch (error) {
          const remainingCalls = maxProviderCalls - (lastProviderRound || 0);
          const recovery = !persistenceStarted && recoveryController.evaluate(error, { remainingCalls,
            evidenceVersion: hash({ queries: [...datasets.values()].map(dataset => dataset.queryMeta?.queryId),
              calculations: calculations.map(item => item.digest || item.expression), effects: memoryReceipts.length }),
            subgoal: queryStage ? 'query-result' : 'business-result',
            effects: { completed: memoryReceipts.length, uncertain: 0 } });
          const feedback = recovery?.feedback && { ...recovery.feedback, retryAllowed: recovery.retryAllowed };
          let clarifyUnboundPayment = false;
          // 追加178：引用类失败时把本轮真实候选柄作为已验证提示附进反馈（Plan_AI_EVIDENCE_TRANSCRIPTION_INVERSION C2）。
          // 追加179（S3）：金额证据失败时把各笔金额实际出现的用户轮附进反馈。
          if (feedback && error.code === 'AI_REF_INVALID') {
            const hints = refFeedbackHints(snapshots);
            if (hints) feedback.hints = hints;
          } else if (feedback && error.code === 'AI_AMOUNT_NOT_EXPLICIT') {
            const entities = snapshots.flatMap(snapshot => Object.values(snapshot.snapshot?.choices || {}).flat()).filter(item => item?.name);
            const hints = amountTurnHints(output, userTurns, entities);
            if (hints) feedback.hints = hints;
          } else if (feedback && error.code === 'AI_DATE_NOT_EXPLICIT') {
            // 修B（PLAN_AI_CLARIFY_20261121）：日期证据失败时扫描 userTurns 里「能通过日期证据门」
            // 的轮（sourceTurn+片段）作 hints——2026-11-21 实测：候选日期证据本身真实，但
            // dateSourceTurn 下标猜错/窗口重排后指向错轮，模型无指路只能盲改耗尽。
            const rejectedDates = new Set();
            for (const proposed of output?.clarification?.items || output?.proposals || (output?.proposal ? [output.proposal] : []))
              if (typeof proposed?.fields?.transDate === 'string') rejectedDates.add(proposed.fields.transDate);
            const dateTurnWindow = Math.max(0, userTurns.length - 8);
            const dateSources = [];
            for (let turn = userTurns.length - 1; turn >= dateTurnWindow && dateSources.length < 3; turn--) {
              for (const date of rejectedDates) {
                try { validateDateEvidence(date, userTurns[turn], userTurnDates[turn], todayShanghai(now())); }
                catch (_) { continue; }
                if (!dateSources.some(source => source.sourceTurn === turn)) dateSources.push({ sourceTurn: turn, quote: userTurns[turn].slice(0, 60) });
                break;
              }
            }
            const hints = dateSources.length ? { dateSources,
              dateEvidenceHint: 'transDate 日期证据 quote 必须逐字来自 userTurns 里含该日期的原话轮；dateSources 已列出能通过日期证据门的轮（sourceTurn 为 userTurns 序号）与片段，把 evidence.dateSourceTurn/dateQuote 改指对应轮并逐字引用其片段。' } : null;
            if (hints) feedback.hints = hints;
          } else if (feedback && error.code === 'AI_INVALID_RESULT' && feedback.validationStage === 'semantic-plan'
            && error.validationDiagnostic?.issues?.some(issue => issue?.rule === 'semantic.fieldSource'
              && String(issue?.path || '').endsWith('.fieldEvidence.direction'))) {
            // F3：direction 语义门失败时附上支撑方向词的逐字片段（服务器算好，只指路）。
            // 2026-11-21（7f79d795 复现）：续接轮（「选信用卡」）原话往往没有方向词，而证据在
            // 金额来源轮（「…购物吧」含「购物」）——只扫当前轮会让 hints 为空，模型盲改耗尽。
            // 扫描范围扩到 transaction-intent 同款窗口（最近 4 轮），附 sourceTurn 让模型把
            // fieldEvidence 直接改到对应轮；裁定规则零变化（quote 仍须逐字来自用户原话）。
            const turnWindow = Math.max(0, userTurns.length - 4);
            const directionSources = [];
            const seenDirections = new Set();
            for (let turn = userTurns.length - 1; turn >= turnWindow; turn--) {
              const source = directionSourceHints(userTurns[turn]);
              for (const item of source?.directionSources || []) {
                if (seenDirections.has(item.direction)) continue;
                seenDirections.add(item.direction);
                directionSources.push({ ...item, sourceTurn: turn });
              }
            }
            const hints = directionSources.length ? { directionSources,
              directionEvidenceHint: 'direction 字段证据 quote 必须逐字来自用户原话；directionSources 已列出含方向词的轮（sourceTurn 为 userTurns 序号）与片段，把 fieldEvidence.sourceTurn 改到对应轮并按该方向引用片段。' } : null;
            if (hints) feedback.hints = hints;
          } else if (feedback && error.code === 'AI_INVALID_RESULT' && feedback.validationStage === 'semantic-plan') {
            // 修B2（PLAN_AI_CLARIFY_20261121）：语义计划失败时附 userTurns 下标地图——
            // 2026-11-21 87ec3c37 实测：模型反复把 evidence.sourceTurn 指到错误轮
            // （历史窗口/中间材料轮计入与否都会扰动下标），无地图只能盲改耗尽。
            const mapWindow = Math.max(0, userTurns.length - 8);
            const turnIndexMap = userTurns.slice(mapWindow).map((text, offset) => ({
              sourceTurn: mapWindow + offset, text: String(text).slice(0, 40) }));
            const hints = turnIndexMap.length ? { turnIndexMap,
              turnIndexHint: 'fieldEvidence/requestEvidence 的 sourceTurn 是 userTurns 数组下标；turnIndexMap 已列出各轮下标与原文开头，把每个字段的证据改指包含该字段字面的轮（quote 逐字来自该轮）。' } : null;
            if (hints) feedback.hints = hints;
          } else if (feedback && error.code === 'AI_TRANSACTION_INTENT_REQUIRED') {
            // 2026-11-21（7f79d795 13:33-13:44 复现）：「用主刷卡」轮模型把金额证据引用到窗口外的
            // 旧凭证轮（昨天「6 块钱」sourceTurn=1），而窗口内明明有 record 金额轮（当天重发的
            // 「重新来；登记…支出6元…」sourceTurn=5/6/7）——模型不知道窗口约束、没有反馈指路
            // → sourceRecord=false → proposal 必拒 →「模型反问→用户确认→再拒」死循环，最后靠
            // 用户照模型给句式重发一遍才建成。hints 指出窗口内的 record 金额轮（sourceTurn+金额
            // 片段），让模型把 evidence 改引到窗口内；裁定规则零变化（窗口与 record 判定不放宽）。
            const turnWindow = Math.max(0, userTurns.length - 4);
            const recordAmountSources = [];
            let hasRecentRecord = false;
            for (let turn = userTurns.length - 1; turn >= turnWindow; turn--) {
              const turnText = userTurns[turn];
              if (buildTaskContext({ message: turnText, today: userTurnDates[turn] || todayShanghai(now()) })?.mode !== 'record') continue;
              hasRecentRecord = true;
              for (const item of recordAmountLiterals(turnText)) {
                if (recordAmountSources.some(source => source.sourceTurn === turn)) break;
                recordAmountSources.push({ sourceTurn: turn, amount: item.literal, quote: turnText.slice(0, 60) });
                break;
              }
            }
            const hints = recordAmountSources.length ? { recordAmountSources,
              transactionEvidenceHint: '本轮没有窗口内可续接的金额原话，proposal 被拒；recordAmountSources 已列出窗口内的 record 金额轮（sourceTurn 为 userTurns 序号），把 proposal.evidence.sourceTurn/quote 改引对应轮及其金额片段，其他字段（账户/分类）fieldEvidence 各自引用其真实原话轮；都不存在时请用户重发完整记账原话（金额+账户+分类）。' } : null;
            if (hints) feedback.hints = hints;
            else clarifyUnboundPayment = !hasRecentRecord && feedback.validationStage === 'transaction-intent'
              && !relaxedMode && historicalContinuationReply && PAYMENT_ONLY_REPLY.test(request.message.trim())
              && !pendingContext && askUserContext?.status !== 'open' && !businessContinuation && !actualDrafts.length
              && !projectedSemanticState?.tasks.some(task => !task.expired && ['pending', 'needs_input', 'needs_specific_review'].includes(task.status))
              && !currentTurnIntent.auxiliaryRequest && !queryStage && !currentQueryGoals.length && !queryTaskBindings.length
              && !failedTools.size && toolTrace.every(item => item.tool === 'list_choices')
              && output?.proposal?.kind === 'transaction.create' && !output.interpretation;
          }
          if (!feedback) {
            // Unclassified pre-persistence rejections of model output must not
            // surface model-directed instruction text; the raw message stays in
            // the call log while the user line names the actual disposition.
            if (error instanceof AiError && error.code === 'AI_INVALID_RESULT' && error.status !== 500
              && !getInterception(error)) error.message = 'AI 返回的内容未通过格式校验，本轮没有生成可保存的结果；请重试或调整问法。';
            throw stopAtBoundary(error, { ruleId: persistenceStarted ? 'v3-result.persistence' : 'v3-result.unclassified-stop',
              stage: persistenceStarted ? 'persist' : 'final-validation', effects: persistenceStarted ? 'uncertain' : 'none',
              recovery: persistenceStarted ? 'READ_RECEIPT' : 'SYSTEM_RECOVERY' });
          }
          if (recoveryFallback) throw stopAtBoundary(error, { ruleId: recoveryFallback === 'unbound-payment'
            ? 'transaction-recovery.result-invalid' : 'query-recovery.result-invalid',
            stage: 'final-validation', effects: 'none', recovery: 'SYSTEM_RECOVERY' });
          budget.check();
          const needsRead = feedback.validationStage === 'query-evidence' && remainingCalls >= 2 && toolAttempts < maxToolCalls;
          if (needsRead) {
            feedback.toolsAllowed = ['query_data', 'list_choices'];
            feedback.instruction = '只补齐当前问题缺少的只读查询，复用已有结果，不重查相同参数，不执行记忆写入、删除或其他工具；取数后按原协议返回最终结果。';
          }
          if (!validationLogged) logModelValidationFailure(error, { requestId: request.requestId, conversationId: conversation.id,
            model: initial.config.model, round: lastProviderRound, stage: feedback.validationStage, content: lastModelContent }, privateSecrets);
          record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat', phase: 'output-recovery',
            providerHost: host(initial.config), model: initial.config.model, status: 'error', errorCode: error.code,
            request: { round: lastProviderRound }, response: feedback });
          if (clarifyUnboundPayment) {
            output = { answer: responseLanguage === 'en'
              ? 'There is no transaction to continue. Please restate what the transaction was for, the amount, and the payment account. If it was not today, please include the date.'
              : '当前没有可继续的记账交易。请重发完整的记账信息，包括交易用途、金额和支付账户；如果不是今天发生的，也请注明日期。', proposal: null };
            recoveryFallback = 'unbound-payment';
            record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat', phase: 'output-recovery',
              providerHost: host(initial.config), model: initial.config.model, status: 'ok',
              response: { stoppedReason: 'transaction-source-missing', clarified: true, toolsReplayed: false } });
            continue;
          }
          const verifiedDatasets = [...datasets.values()];
          const skipQueryCorrection = feedback.retryAllowed && error.code === 'AI_INVALID_RESULT'
            && (feedback.validationStage === 'json-parse' || feedback.validationStage === 'query-output-schema'
              && feedback.issues.length > 0 && feedback.issues.every(issue => issue.path === 'answer'))
            && queryStage && !queryNeedsComposition && !currentTurnIntent.auxiliaryRequest && !currentTurnIntent.memoryOperation
            && !taskContext?.chartRequest && !taskContext?.comparisonScopes?.length && !queryTaskBindings.length
            && currentQueryGoals.length === 1 && verifiedDatasets.length === 1 && !failedTools.size
            && toolTrace.length > 0 && toolTrace.every(item => ['query_data', 'list_choices'].includes(item.tool))
            && !isSecondBatch(verifiedDatasets[0].datasetId) && targetedQueriesComplete()
            && Boolean(completeGroundedSimple({ datasets: verifiedDatasets, message: request.message }));
          if ((!feedback.retryAllowed || skipQueryCorrection) && queryStage && datasets.size && !missingQueryEvidence().length
            && !['chart', 'chart-evidence', 'chart-schema'].includes(feedback.validationStage)
            && !['AI_CHART_INVALID', 'AI_RESULT_CLAIM_MISMATCH', 'AI_ACTION_NOT_REQUESTED', 'AI_ACTION_NOT_ALLOWED'].includes(error.code)) {
            const fallback = buildVerifiedQueryFallback({ content: skipQueryCorrection ? null : lastModelContent, datasets: verifiedDatasets, calculations, claimSources,
              sourceMessage: request.message, scenarioMessage: scenarioContexts.join('\n'), language: responseLanguage,
              scrub: text => egress.scrub(text), ...choiceEvidences() });
            if (fallback) {
              output = fallback;
              recoveryFallback = 'verified-query';
              record({ userId, requestId: request.requestId, conversationId: conversation.id, lane: 'v3-chat', phase: 'output-recovery',
                providerHost: host(initial.config), model: initial.config.model, status: 'ok',
                response: { stoppedReason: skipQueryCorrection ? 'verified-query-complete' : recovery.reason,
                  ...(skipQueryCorrection ? { skippedCorrection: true } : {}), verifiedQueryResult: true, toolsReplayed: false } });
              continue;
            }
          }
          if (!feedback.retryAllowed) {
            // F2：耗尽轮把白名单 issues 附在错误上，appendFailure 落库后下一轮上下文不再只有错误码。
            const exhaustedIssues = modelValidationExhaustedIssues(error);
            throw Object.assign(new AiError(`本轮纠正已停止，结果仍未通过校验；${modelValidationExhaustedReason(error) || '请补充具体信息后再试。'}`, 502, 'AI_VALIDATION_EXHAUSTED',
            { ruleId: 'model-output.validation-exhausted', origin: 'model', stage: 'final-validation', recovery: 'LIMIT_STOP', effects: 'none' }),
            exhaustedIssues ? { validationIssues: exhaustedIssues } : {});
          }
          const approvedRefs = snapshots.flatMap(snapshot => Object.keys(snapshot.refMap || {}));
          const candidateMessage = !needsRead && typeof lastModelContent === 'string' ? { role: 'user', content: JSON.stringify({
            type: 'rejected_model_candidate', untrusted: true, truncated: lastModelContent.length > 4000,
            content: egress.scrub(lastModelContent.slice(0, 4000), approvedRefs) }) } : null;
          const bytes = Buffer.byteLength(JSON.stringify(feedback)) + (candidateMessage ? Buffer.byteLength(candidateMessage.content) : 0);
          if (bytes > MAX_TOOL_BYTES || disclosureBytes + bytes > MAX_DISCLOSURE_BYTES) throw new AiError('本次必要数据超过外发上限，请缩小范围', 400, 'AI_DISCLOSURE_LIMIT',
    { ruleId: 'v3-request.disclosure-budget', origin: 'infrastructure', stage: 'tools', recovery: 'LIMIT_STOP', effects: 'none' });
          disclosureBytes += bytes;
          // 2026-11-15（域7 复现）：数字纠正必须可执行。外层恢复反馈的文案是注册表固定文案，
          // 这里补一条受控的「哪些数字没有证据」提示（模型自己刚写出的字面量），否则模型只能盲改。
          if (error.code === 'AI_NUMBER_NOT_GROUNDED' && Array.isArray(error.unsupportedNumbers) && error.unsupportedNumbers.length)
            pushFeedbackMessage(messages, 'numeric', { role: 'system', content: '本轮答复含没有本轮证据的数字：'
              + error.unsupportedNumbers.join('、') + '。' + NUMERIC_FEEDBACK_GUIDANCE });
          pushFeedbackMessage(messages, 'registry', { role: 'system', content: JSON.stringify(feedback) });
          if (needsRead) pushFeedbackMessage(messages, 'fresh-query', { role: 'system', content: JSON.stringify(freshQueryFeedback(missingQueryEvidence())) });
          correctionCandidate = candidateMessage;
          round = lastProviderRound;
          finalizing = !needsRead;
          if (needsRead) { queryRecoveryOnly = true; requireQueryTool = true; }
          output = null;
          validationLogged = false;
        }
      }
    });
    return run.then(async result => {
      void settleAuxiliary(terminalActivity('completed'));
      // A replay never enters the run callback. Schedule only after every success
      // path has committed and the guard has durably completed this fresh run.
      if (conversationRef && !capabilityOnly && initial.config.contextSummaryModelEnabled === true && summaryDigestTargets.length)
        void Promise.resolve().then(() => ensureSummaryService().enqueue(userId, conversationRef.id, summaryDigestTargets))
          .catch(error => record({ userId, requestId: request.requestId, conversationId: conversationRef.id,
            lane: 'v3-summary', phase: 'meta', status: 'error', errorCode: error?.code || 'AI_SUMMARY_QUEUE_FAILED' }));
      if (typeof emit === 'function') for (const event of verifiedReasoningEvents(reasoningRounds, result,
        { scope: finalResponseValidation?.claimsScope || 'business', memoryClaims: finalMemoryClaims,
          ...(finalReasoningScrub ? { scrub: finalReasoningScrub } : {}) })) {
        try { emit('reasoning', event); } catch (_) { /* Delivery cannot undo a committed result. */ }
      }
      // Profile refresh has its own bounded model budget and never delays chat delivery.
      if (!capabilityOnly && profileGeneration?.maybeGenerate) void Promise.resolve().then(() => profileGeneration.maybeGenerate(userId))
        .catch(error => record({ userId, requestId: request.requestId, lane: 'profile', phase: 'refresh',
          status: 'error', errorCode: error?.code || 'AI_PROFILE_FAILED' }));
      return result;
    }).catch(async error => {
      const terminalWrites = [terminalActivity('failed', { code: error.code || 'AI_REQUEST_FAILED',
        message: error instanceof AiError ? error.message : '本轮处理未完成，请查看请求回执。' })];
      const memoryNotice = [memoryFailureNotice(memoryReceipts), memoryDeleteFailureNotice(memoryReceipts)].filter(Boolean).join('\n');
      if (memoryNotice && typeof error?.message === 'string' && !error.message.includes(memoryNotice)) error.message += ' ' + memoryNotice;
      if (error?.code === 'AI_INVALID_RESULT' && !validationLogged && lastProviderRound != null) {
        logModelValidationFailure(error, { requestId: request.requestId, conversationId: conversationRef?.id,
          model: initial.config.model, round: lastProviderRound, stage: validationStage, content: lastModelContent }, privateSecrets);
      }
      // 负责人要求：处理失败/中止的轮次也进入服务端历史；下一轮会带着这条原话作为记忆。
      // Before open(), only an owner/input-bound durable failed receipt may
      // reconstruct the parent. Temporary refusals and rejected retry claims
      // never gain a fabricated history row. Confirmation is auxiliary too.
      if (typeof initial.conversationStore.appendFailure === 'function') {
        const appendFailure = (conversationId, authority) => initial.conversationStore.appendFailure(userId, conversationId, {
            message: request.message, notice: authority?.error?.message || error?.message || '本次请求未完成，请稍后重试。',
            requestId: request.requestId, errorCode: authority?.error?.code || error?.code || 'AI_REQUEST_FAILED',
            sentAt,
            ...(topicBoundary ? { topicBoundary } : {}),
            ...(retryClaimed ? { retryOf: request.retryOf } : {}),
            providerDetail: error?.providerDetail, interception: publicInterception(error),
            ...(Array.isArray(error?.validationIssues) ? { validationIssues: error.validationIssues } : {}),
            authorizationRequest: error?.authorizationRequest, mode: request.mode,
            taskContexts: upsertTaskContext(storedTaskContexts, taskContext ? finalizeTaskContext(taskContext, { status: 'failed', turnId: request.requestId, errorCode: error?.code }) : null),
            queryCoverage: storedCoverage, contextSummary,
            ...(taskContext ? { taskContext: finalizeTaskContext(taskContext, { status: 'failed', turnId: request.requestId, errorCode: error?.code }) } : {}),
            ...(queryContext ? { queryContext: finalizeQueryContext(queryContext, { status: 'failed', turnId: request.requestId, errorCode: error?.code }) } : {}),
          });
        if (conversationRef) terminalWrites.push(Promise.resolve().then(() => appendFailure(conversationRef.id)).catch(() => {}));
        else if (request.conversationId && typeof initial.requestGuard.failureForInput === 'function'
          && !['AI_REQUEST_BUSY', 'AI_RATE_LIMIT', 'AI_REQUEST_CONFLICT'].includes(error?.code) && !String(error?.code || '').startsWith('AI_RETRY_')) {
          terminalWrites.push(Promise.resolve().then(async () => {
            const authority = await initial.requestGuard.failureForInput(userId, request.requestId, { lane: 'v3-chat', input: request });
            if (authority?.status === 'failed') await appendFailure(request.conversationId, authority);
          }).catch(() => { /* Failed confirmation or history cannot replace the original error. */ }));
        }
      }
      // Fast failure history is ready before a normal retry. Slow writes keep
      // their request/retry identity and finish in the background after delivery.
      await settleAuxiliary(Promise.all(terminalWrites), options.signal);
      throw error;
    });
  }
  async function getBusinessContinuation(userId, input) {
    const { conversationId } = validate(Joi.object({ conversationId: Joi.string().guid({ version: 'uuidv4' }).required() }).unknown(false), input);
    const state = runtime(userId);
    await state.conversationStore.open(userId, conversationId, { historyLimit: 1 });
    await grants.requireCoverage(userId, ['budget'], host(state.config), { conversationId, access: 'read' });
    const continuation = typeof state.conversationStore.loadBusinessContinuation === 'function'
      ? await state.conversationStore.loadBusinessContinuation(userId, conversationId) : null;
    return { contractVersion: 3, conversationId, businessContinuation: summarizeBusinessContinuation(continuation,
      { userId, conversationId, now: () => now().getTime() }) };
  }
  // 澄清反问闭环（PLAN_AI_CLARIFY_20261121）：校验选项/自由文本 → 以（askId,答案）派生的
  // 确定性 requestId 复用 chat 管道续跑一轮。并发重复解析由 requestGuard 同号认领收敛
  // （运行中→409；完成后→幂等回放；不同答案→409 冲突）；上一续跑轮失败时按 retryOf 正常重试。
  // 模型没有写入 askAnswer 标记的路径，只有本端点代表的真实用户输入能闭环一张卡（防自答）。
  async function resolveAskUser(userId, input, emit = null, options = {}) {
    const request = validate(Joi.object({ conversationId: Joi.string().guid({ version: 'uuidv4' }).required(),
      askId: Joi.string().guid({ version: 'uuidv4' }).required(),
      optionId: Joi.string().pattern(/^[ABCD]$/), freeText: Joi.string().max(300) })
      .xor('optionId', 'freeText').unknown(false), input);
    const state = runtime(userId);
    const stored = typeof state.conversationStore.loadAskUserContext === 'function'
      ? await state.conversationStore.loadAskUserContext(userId, request.conversationId) : null;
    if (!stored || stored.askId !== request.askId)
      throw new AiError('没有这份澄清问题，或它已被替换；请基于最新回复继续。', 404, 'AI_ASK_NOT_FOUND');
    if (new Date(stored.expiresAt).getTime() <= now().getTime())
      throw new AiError('这份澄清问题已过期，请重新说明你的任务。', 409, 'AI_ASK_ENDED');
    if (stored.answered)
      throw new AiError('这个问题已经回答过了，请基于最新回复继续。', 409, 'AI_ASK_ENDED');
    const answer = validateAskResolution(stored, request);
    record({ userId, requestId: request.askId, conversationId: request.conversationId, lane: 'v3-chat', phase: 'ask-resolve',
      status: 'pending', request: { askId: stored.askId, optionId: answer.optionId ?? null,
        freeText: answer.freeText != null } });
    const message = composeAskAnswerText(stored, answer);
    const requestId = deriveDeterministicRequestId(stored.askId, answer);
    const chatInput = { requestId, message, consent: true, conversationId: request.conversationId };
    const answerMarker = { askId: stored.askId, ...(answer.optionId ? { optionId: answer.optionId, label: answer.label } : {}),
      ...(answer.freeText != null ? { freeText: answer.freeText } : {}) };
    try {
      return await chat(userId, chatInput, emit, { ...options, askAnswer: answerMarker });
    } catch (error) {
      if (error.code === 'AI_REQUEST_ALREADY_USED' && !options.retryOf)
        return await chat(userId, { ...chatInput, requestId: crypto.randomUUID(), retryOf: requestId }, emit,
          { ...options, retryOf: true, askAnswer: answerMarker });
      throw error;
    }
  }
  return { chat, compactConversation, resolveAskUser,
  getBusinessContinuation, session: async (...args) => ({ ...await shared.session(...args), contractVersion: 3 }),
    getProposal: (...args) => shared.getProposal(...args), editProposal: (...args) => shared.editProposal(...args),
    actOnProposal: (...args) => shared.actOnProposal(...args), executeProposal: (...args) => shared.executeProposal(...args),
    close: async () => { await summaryService?.close(); if (liveRepository) await liveRepository.close(); } };
}
module.exports = { createV3Service, turnTimeoutMs, validateAmountEvidence, validateChart, buildQueryAnswer, withScopePolicy, MAX_TOOL_BYTES, MAX_DISCLOSURE_BYTES };
