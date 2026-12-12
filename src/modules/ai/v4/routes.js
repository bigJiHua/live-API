// V4 确定性记账管道（PLAN_AI_CAPTURE_SERVER_ANCHOR 方案二）：confirm 端点、零正则门、零模型循环。
// 2026-11-22（负责人指示"不是产品界面就删掉"）：独立的试玩页 /ai/v4 与只被它使用的
// parse / fill 两个端点已删除；对话内记账卡片只走 confirm（卡片 → 草稿 → 复用旧 commit 链）。
const { validateFields } = require('./validate');
const { listChoiceRows } = require('./choices');
const { AiError } = require('../service/core/errors');
const { localDraftRequestSchema, validate } = require('../service/business/validation');
const crypto = require('crypto');

// 幂等请求号：客户端给一个"卡片级"请求号，服务端按笔派生稳定的 uuid
//（同一张卡片重复点"确认"→ 同一批 requestId → 回执重放保护命中，不会重复出草稿）。
function deriveRequestId(base, index) {
  const hash = crypto.createHash('sha256').update(`${base}:${index}`).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-` +
    `${((parseInt(hash.slice(16, 17), 16) & 0x3) | 0x8).toString(16)}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function createV4Routes({ executor, legacyService, requireAccess, requireFinanceGrant, callLog }) {
  // 2026-11-25 审计修复 D2（fail-closed）：授权前置是**硬依赖**。
  // 原实现用 `typeof requireFinanceGrant === 'function'` 守卫，组合根漏传就会静默跳过
  // finance 授权 —— 卡片可直接转成待核对草稿（写入级动作）。现在漏传在装配期就抛，
  // 不给运行时留下"忘了传 = 不校验"的可能。
  if (typeof requireFinanceGrant !== 'function')
    throw new AiError('V4 记账确认缺少授权前置，拒绝装配该端点', 503, 'AI_GRANT_REQUIRED');
  const record = entry => { try { callLog?.record(entry); } catch (_) { /* 审计失败不改变业务结果 */ } };

  async function handleConfirm(req, res) {
    const conversationId = req.body?.data?.conversationId ?? req.body?.conversationId ?? null;
    const baseRequestId = String(req.body?.data?.requestId ?? req.body?.requestId ?? '') || crypto.randomUUID();
    const results = [], preparedIndexes = [];
    let total = 0;
    const progress = () => preparedIndexes.length ? { captureProgress: { total, preparedIndexes } } : {};
    const describeProgress = message => preparedIndexes.length
      ? `第 ${preparedIndexes.map(index => index + 1).join('、')} 笔已有草稿回执。${message}` : message;
    const setResult = (index, receipt, fields) => {
      if (!receipt?.draft?.id || !Number.isSafeInteger(receipt.draft.version) || receipt.draft.version < 1)
        throw new AiError('草稿回执尚未确认，请保持原字段重试或查看聊天中的草稿', 503, 'AI_RECEIPT_UNAVAILABLE');
      if (conversationId && receipt.draft.conversationId && receipt.draft.conversationId !== conversationId)
        throw new AiError('这笔草稿不属于原聊天，请读取原记录核对', 409, 'AI_CAPTURE_CONFLICT');
      results[index] = { draft: receipt.draft, fields };
      preparedIndexes.push(index);
    };
    try {
      // 2026-11-23 实机修复：连接设置（加密 Key + 模型）是**惰性暖机**的——用户刚换过接入商/模型时
      // 设置还在加载，读配置的接口会抛 AI_SETTINGS_LOADING（"配置正在恢复，请稍后重试"）。
      // confirm 之前只做登录校验就直接读配置 → 用户点"确认"必失败。这里先等暖机完成，
      // 把瞬时态变成一次等待（与 /ai/budget-settings 等其它正式路由同口径）。
      await legacyService.warmupSettings?.();
      requireAccess(req.userId);
      const rawFields = req.body?.data?.fields ?? req.body?.fields;
      const fieldsList = Array.isArray(rawFields) ? rawFields : [rawFields];
      if (!fieldsList.length || !fieldsList.every(f => f && typeof f === 'object')) return res.status(400).json({ status: 400, code: 'AI_REQUEST_INVALID', message: '缺少字段数据' });
      // 与对话内卡片上限一致（chatCapture.MAX_CAPTURE_ITEMS=5），服务端再兜一层，防止绕过前端批量提交。
      if (fieldsList.length > 5) return res.status(400).json({ status: 400, code: 'AI_REQUEST_INVALID', message: '单次最多确认 5 笔收支' });
      // 授权口径（2026-11-23：**服务器权威，不采信客户端的 mode**）：
      //  · 该会话有会话级授权 → 准备草稿是写入级动作，要求 access='operate'（且连接商一致）；
      //  · 该会话没有会话级授权（业务模式）→ 要求站点级白名单含 finance。
      // APP 的旧安装包不会带 mode，所以口径必须由服务端按授权现状判定。
      const session = typeof legacyService.peekSessionGrant === 'function'
        ? await legacyService.peekSessionGrant(req.userId, conversationId) : null;
      // 硬调用（装配期已保证是函数）：不再有"漏传就跳过"的分支。
      if (session && session.granted) {
        await requireFinanceGrant(req.userId, { conversationId, access: 'operate', reason: '把对话内的记账卡片转成待核对草稿' });
      } else {
        await requireFinanceGrant(req.userId, { domains: ['finance'] });
      }
      total = fieldsList.length;
      const issuedCard = conversationId && /^[\da-f-]{36}$/i.test(baseRequestId)
        ? await legacyService.loadCaptureCard?.(req.userId, conversationId, baseRequestId) : null;
      const captureId = req.body?.data?.captureId ?? req.body?.captureId;
      if (captureId != null && (captureId !== baseRequestId || !issuedCard))
        throw new AiError('原记账卡不在当前聊天，或已过期。请重新打开原聊天。', 409, 'AI_CAPTURE_CONFLICT');
      if (issuedCard && issuedCard.transactions?.length !== total)
        throw new AiError('确认笔数与原卡不一致，请刷新聊天后在原卡继续。', 409, 'AI_REQUEST_CONFLICT');
      const inputs = fieldsList.map((fields, index) => ({ requestId: deriveRequestId(baseRequestId, index), message: '',
        ...(conversationId ? { conversationId } : {}),
        fields: { amount: fields.amount == null ? null : String(fields.amount), direction: fields.direction, currency: fields.currency ?? 'CNY',
          transDate: fields.transDate, accountId: fields.accountRef, categoryId: fields.categoryRef,
          payMethod: fields.payMethod || null, remark: fields.remark || '' } }));
      for (const [index, input] of inputs.entries()) {
        const replay = await legacyService.readLocalTransactionDraftReplay?.(req.userId, input);
        if (replay) setResult(index, replay, fieldsList[index]);
      }
      const choices = preparedIndexes.length < total ? await listChoiceRows(executor, req.userId) : null;
      // 2026-11-23 审计：此处原有一段「同用户+同日期+同金额+同方向」的重复检测，SQL 引用了
      // bus_ai_draft 不存在的列（is_deleted）与不存在的关联（candidate_id → ai_transaction_candidate），
      // 每次都抛 SQL 错误后被 catch 吞掉 → 从未生效；若按字面修好还会误杀不同卡的合法同额消费。
      // 重复点击已由「卡片级请求号 + 按笔派生」在 requestGuard 层挡住，这里删除死代码。
      // 先全量校验，再逐笔准备。成功幂等会由本地草稿入口返回真实原草稿；
      // 回执缺失、回滚、内容冲突都是失败，不能据错误码推断某笔已经成功。
      const incomplete = [];
      fieldsList.forEach((fields, idx) => {
        if (results[idx]) return;
        const validation = validateFields(fields, choices);
        if (validation.complete) return;
        const detail = [...validation.missing.map(item => `缺 ${item}`), ...validation.errors].join('；');
        incomplete.push({ index: idx, detail: detail || '字段无效', missing: validation.missing, errors: validation.errors });
      });
      if (incomplete.length) {
        record({ userId: req.userId, conversationId, lane: 'v3-chat', phase: 'v4-capture', toolName: 'confirm',
          status: 'error', errorCode: 'AI_V4_INCOMPLETE',
          response: { incomplete: incomplete.map(item => ({ index: item.index, missing: item.missing, errors: item.errors })) } });
        const detail = incomplete.map(item => `第 ${item.index + 1} 笔：${item.detail}`).join('；');
        return res.status(400).json({ status: 400, code: 'AI_V4_INCOMPLETE',
          message: describeProgress(`还有 ${incomplete.length} 笔未填齐：${detail}`), ...progress(),
          missing: incomplete.flatMap(item => item.missing),
          errors: incomplete.flatMap(item => item.errors),
          incomplete: incomplete.map(item => ({ index: item.index, missing: item.missing, errors: item.errors })) });
      }
      const submittedFields = issuedCard ? inputs.map(input => validate(localDraftRequestSchema, input)).map(({ fields }) => ({
        amount: fields.amount, direction: fields.direction, currency: fields.currency, transDate: fields.transDate,
        accountRef: fields.accountId, categoryRef: fields.categoryId, payMethod: fields.payMethod, remark: fields.remark,
      })) : null;
      for (let idx = 0; idx < fieldsList.length; idx++) {
        if (results[idx]) continue;
        const receipt = await legacyService.createLocalTransactionDraft(req.userId, inputs[idx], { atomicHistory: true,
          ...(submittedFields ? { captureConfirmation: { captureId: issuedCard.captureId, conversationId, index: idx,
            fields: submittedFields } } : {}) });
        setResult(idx, receipt, fieldsList[idx]);
      }
      record({ userId: req.userId, conversationId, lane: 'v3-chat', phase: 'v4-capture', toolName: 'confirm',
        status: 'ok', response: { count: results.length } });
      res.json({ status: 200, data: { results, count: results.length } });
    } catch (error) {
      // 2026-11-23：失败也要留审计（此前这个端点失败时全库查不到任何痕迹——只能靠响应体反推）。
      // 错误体用**扁平**形态（status/code/message 同级，与其它 AI 端点一致）——前端的错误归一器
      // 只认同级字段，嵌套形态会让用户看到"请求失败（403）"而不是真实原因；授权失败还要把
      // authorizationRequest 带回去，前端才能就地弹授权卡（而不是卡死在报错上）。
      const status = error.status || 500;
      record({ userId: req.userId, conversationId, lane: 'v3-chat', phase: 'v4-capture', toolName: 'confirm',
        status: 'error', errorCode: error.code || 'AI_V4_ERROR', httpStatus: status, response: { message: error.message } });
      res.status(status).json({ status, code: error.code || 'AI_V4_ERROR', message: describeProgress(error.message || '内部错误'), ...progress(),
        ...(error.authorizationRequest ? { authorizationRequest: error.authorizationRequest } : {}) });
    }
  }

  return { handleConfirm };
}

module.exports = { createV4Routes };
