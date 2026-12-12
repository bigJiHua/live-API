const crypto = require('crypto');
const db = require('../../../../common/config/db');
const { AiError } = require('../core/errors');
const { createAiBusinessActions } = require('../../../../common/services/aiBusinessActions');

const COLUMNS = 'id,user_id,kind,payload,source,conversation_id,preview_id,status,version,expires_at,receipt,target_snapshot';
const TTL = 15 * 60 * 1000;
const json = value => typeof value === 'string' ? JSON.parse(value) : value;
const clone = value => value == null ? value : structuredClone(value);
// MySQL JSON reorders keys; snapshots contain only primitive metadata plus the
// dependency hash, so compare sorted key/value pairs rather than wire order.
const snapshotKey = value => JSON.stringify(value == null ? null : Object.keys(value).sort().map(key => [key,value[key]]));
function conflict(message = '提案版本或状态已变化，请重新核对') { throw new AiError(message, 409, 'AI_PROPOSAL_CONFLICT'); }
function checkId(id) { if (typeof id !== 'string' || !id.trim() || id.length > 50) throw new AiError('提案编号不正确'); }
function checkVersion(version) { if (!Number.isInteger(version) || version < 1) throw new AiError('提案版本不正确'); }

function createBusinessProposalStore({ executor = db, now = Date.now, actions = createAiBusinessActions({ now }) } = {}) {
  async function transaction(work, check = () => {}) {
    // There is deliberately no fallback to the pool: business rows and their
    // committed receipt must use one connection or the operation is refused.
    if (typeof executor.getConnection !== 'function') throw new AiError('业务执行器必须支持事务', 503, 'AI_TRANSACTION_REQUIRED');
    const conn = await executor.getConnection();
    let committed = false;
    try {
      await conn.beginTransaction();
      const outcome = await work(conn);
      await check(conn);
      await conn.commit();
      committed = true;
      return outcome;
    } catch (error) {
      if (!committed) await conn.rollback().catch(() => {});
      throw error;
    } finally { conn.release(); }
  }
  function toProposal(row) {
    const payload = json(row.payload) || {};
    return {
      id: row.id, kind: row.kind, fields: clone(payload.fields || {}), status: row.status,
      version: Number(row.version), expiresAt: Number(row.expires_at), missingFields: clone(payload.missingFields || []),
      source: row.source, conversationId: row.conversation_id || null, previewId: row.preview_id || null,
      schemaVersion: payload.schemaVersion || 2, policyVersion: payload.policyVersion || 1, sourceDigest: payload.sourceDigest || null,
      ...(payload.bookingPolicy ? { bookingPolicy: clone(payload.bookingPolicy) } : {}),
      ...(payload.actionUnavailable ? { actionUnavailable: true, actionReason: payload.actionReason } : {}),
      targetSnapshot: clone(json(row.target_snapshot)), receipt: clone(json(row.receipt)),
    };
  }
  async function find(conn, userId, id, lock = false) {
    checkId(id);
    const [rows] = await conn.execute(`SELECT ${COLUMNS} FROM ai_business_proposal WHERE id=? AND user_id=?${lock ? ' FOR UPDATE' : ''}`, [id, userId]);
    if (rows.length !== 1) throw new AiError('提案不存在或不属于当前用户', 404, 'AI_PROPOSAL_NOT_FOUND');
    const proposal = toProposal(rows[0]);
    if (!['committed', 'discarded'].includes(proposal.status) && proposal.expiresAt <= now()) throw new AiError('提案已过期，请重新生成', 410, 'AI_PROPOSAL_EXPIRED');
    return proposal;
  }
  async function get(userId, id, connection = executor) {
    const proposal = await find(connection, userId, id, connection !== executor);
    if (proposal.receipt) proposal.receipt = await actions.getReceipt(connection, userId, proposal.receipt);
    return proposal;
  }
  function editable(proposal, version) {
    checkVersion(version);
    if (proposal.version !== version) conflict();
    if (!['pending', 'reviewed'].includes(proposal.status)) conflict(proposal.status === 'discarded' ? '这份提案已取消' : '这份提案已执行');
  }
  function ready(proposal, normalized) {
    if (proposal.bookingPolicy && (proposal.bookingPolicy.decisionStatus !== 'selected' || proposal.bookingPolicy.expiresAt <= now()
      || proposal.bookingPolicy.fieldsDigest !== require('./semanticTaskPolicy').digestSemanticFields(normalized.fields)))
      throw new AiError('这份预算的处理方案已变化或失效，请重新核对具体方案。', 409, 'AI_PROPOSAL_CONFLICT');
    if (normalized.actionUnavailable) throw new AiError(normalized.actionReason, 403, 'AI_ACTION_NOT_ALLOWED');
    if (normalized.missingFields.length) throw new AiError('请先补齐提案中的必填字段', 400, 'AI_PROPOSAL_INCOMPLETE');
    if (proposal.status === 'discarded') conflict('这份提案已取消');
  }
  async function assertSnapshot(conn, userId, proposal) {
    const target = await actions.prepare(conn, userId, proposal.kind, proposal.fields, true);
    if (snapshotKey(target.targetSnapshot) !== snapshotKey(proposal.targetSnapshot)) throw new AiError('目标已发生变化，请重新编辑并核对提案', 409, 'AI_TARGET_CONFLICT');
    return target;
  }
  const policyEdits = new WeakMap();
  function checkEditFields(fields) {
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new AiError('提案编辑字段格式不正确');
  }
  function resolvePolicyEdit(userId, proposal, fields, control) {
    const { digestSemanticFields: digest, readSemanticTasks, resolveSemanticInterpretation } = require('./semanticTaskPolicy');
    const { canonical } = require('../claims/v3Evidence');
    const { interpretation, semanticContext: context, taskIndex } = control;
    const validDate = value => typeof value === 'string' && /^20\d{2}-\d{2}-\d{2}$/.test(value)
      && Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
    // The caller owns source loading and grant/CAS checks. Never take context
    // from HTTP/model fields, or accept their self-reported resolved approval.
    if (proposal.kind !== 'budget.create' || !proposal.bookingPolicy || !context
      || String(context.userId) !== String(userId) || !proposal.conversationId || context.conversationId !== proposal.conversationId
      || !Number.isFinite(context.sentAt) || context.sentAt > now() || context.sentAt + TTL <= now()
      || !Array.isArray(context.userTurns) || !context.userTurns.length || context.userTurns.length > 16
      || !Array.isArray(context.userTurnIds) || context.userTurnIds.length !== context.userTurns.length
      || !Array.isArray(context.userTurnDates) || context.userTurnDates.length !== context.userTurns.length
      || context.userTurns.some(text => typeof text !== 'string' || !text.trim())
      || context.userTurnIds.some(id => typeof id !== 'string' || !id.trim()) || new Set(context.userTurnIds).size !== context.userTurnIds.length
      || !context.userTurnDates.every(validDate) || context.currentTurn !== context.userTurns.length - 1
      || context.requestId !== context.userTurnIds[context.currentTurn]
      || context.businessPolicy?.enabled !== true || !Array.isArray(context.businessPolicy.domains) || !context.businessPolicy.domains.includes('budget')
      || !Array.isArray(context.businessPolicy.actions) || !context.businessPolicy.actions.includes(proposal.kind)
      || !Number.isInteger(taskIndex) || taskIndex < 0) conflict('原卡与本轮语义任务或来源不匹配');
    const previousState = readSemanticTasks(context.previousState, { userId, conversationId: proposal.conversationId, now: now() });
    const previous = previousState?.tasks[taskIndex];
    const storedDigest = digest(actions.normalize(proposal.kind, proposal.fields).fields);
    if (!previous || previous.expired || ['cancelled', 'completed'].includes(previous.status)
      || previous.kind !== proposal.kind || previous.proposalId !== proposal.id || previous.proposalVersion !== proposal.version
      || digest(actions.normalize(previous.kind, previous.fields).fields) !== storedDigest
      || previous.bookingPolicy?.fieldsDigest !== storedDigest || snapshotKey(previous.bookingPolicy) !== snapshotKey(proposal.bookingPolicy)
      || proposal.bookingPolicy.ruleId !== 'budget.numericBasisRestatement' || proposal.bookingPolicy.version !== 1
      || proposal.bookingPolicy.bookingBasis !== 'CNY' || proposal.bookingPolicy.noConversion !== true
      || !/^[A-Z]{3}$/.test(proposal.bookingPolicy.originalCurrency) || proposal.bookingPolicy.originalCurrency === 'CNY'
      || proposal.bookingPolicy.expiresAt <= now()) conflict('原卡版本、字段或处理方案已变化，请重新核对');
    for (const source of [previous.requestSource, ...Object.values(previous.fieldSources), ...(previous.policySources || []),
      ...(previous.originalCurrencySource ? [previous.originalCurrencySource] : [])]) {
      const index = context.userTurnIds.indexOf(source.turnId);
      if (index < 0 || source.role != null && source.role !== 'user' || context.userTurns[index] !== source.text
        || context.userTurnDates[index] !== source.sourceDate) conflict('语义任务的原始用户来源已变化');
    }
    const resolution = resolveSemanticInterpretation(interpretation, { ...context, previousState });
    const decision = resolution?.decisions.find(item => item.taskIndex === taskIndex);
    const candidate = interpretation?.tasks?.find(item => item.taskRef?.taskId === previous.taskId && item.taskRef?.itemId === previous.itemId);
    const selected = candidate?.currency?.basis === 'CNY' ? candidate.currency.decisionEvidence
      : candidate?.alternatives?.find(item => item.when === 'unsupported_currency' && item.basis === 'CNY')?.evidence;
    const normalized = actions.normalize(proposal.kind, { ...proposal.fields, ...fields });
    const fieldsDigest = digest(normalized.fields), policy = decision?.bookingPolicy;
    if (candidate?.action !== 'update_draft' || decision?.action !== 'update_draft' || decision.kind !== proposal.kind
      || decision.task.proposalId !== proposal.id || decision.task.proposalVersion !== proposal.version
      || !selected || selected.sourceTurn !== context.currentTurn
      || !decision.task.policySources.some(source => source.turnId === context.requestId && source.quote === selected.quote)
      || policy?.decisionStatus !== 'selected' || policy.ruleId !== 'budget.numericBasisRestatement' || policy.version !== 1
      || policy.bookingBasis !== 'CNY' || policy.noConversion !== true || policy.originalCurrency !== proposal.bookingPolicy.originalCurrency
      || policy.expiresAt !== previous.expiresAt || policy.expiresAt <= now() || policy.numericAmount !== canonical(normalized.fields.budgetAmount)
      || policy.fieldsDigest !== fieldsDigest || decision.task.fieldsDigest !== fieldsDigest || digest(decision.fields) !== fieldsDigest
      || normalized.missingFields.length) conflict('本轮没有与原卡新字段一致的有效具体方案选择');
    for (const key of new Set([...Object.keys(proposal.fields), ...Object.keys(normalized.fields)])) {
      if (key !== 'notes' && JSON.stringify(normalized.fields[key]) !== JSON.stringify(proposal.fields[key])
        && decision.task.fieldSources[key]?.turnId !== context.requestId) conflict('修改字段必须对应本轮真实用户来源');
    }
    const token = {};
    policyEdits.set(token, { userId: String(userId), id: proposal.id, version: proposal.version, fieldsDigest, policy: clone(policy) });
    return { token, resolution };
  }
  async function editOnConnection(conn, userId, id, version, fields, token = null, lockedProposal = null) {
    const proposal = lockedProposal || await find(conn, userId, id, true); editable(proposal, version);
    // Both edit paths use this one CAS write and always lose reviewed status.
    const changed = { ...proposal.fields, ...fields }, normalizedFields = actions.normalize(proposal.kind, changed);
    const fieldsDigest = require('./semanticTaskPolicy').digestSemanticFields(normalizedFields.fields);
    const policyUnchanged = !Object.keys(fields).some(key => key !== 'notes' && JSON.stringify(fields[key]) !== JSON.stringify(proposal.fields[key]));
    let bookingPolicy = proposal.bookingPolicy ? { ...proposal.bookingPolicy,
      numericAmount: require('../claims/v3Evidence').canonical(String(normalizedFields.fields.budgetAmount)), fieldsDigest,
      ...(!policyUnchanged ? { decisionStatus: 'awaiting_selection' } : {}) } : null;
    if (token) {
      const binding = policyEdits.get(token); policyEdits.delete(token);
      if (!binding || binding.userId !== String(userId) || binding.id !== id || binding.version !== version
        || binding.fieldsDigest !== fieldsDigest) conflict('具体方案与本次编辑不匹配');
      bookingPolicy = binding.policy;
    }
    const normalized = { ...normalizedFields, schemaVersion: proposal.schemaVersion, policyVersion: proposal.policyVersion,
      sourceDigest: proposal.sourceDigest, ...(bookingPolicy ? { bookingPolicy } : {}) };
    const target = await actions.prepare(conn, userId, proposal.kind, normalized.fields, true);
    const [result] = await conn.execute(`UPDATE ai_business_proposal SET payload=?,target_snapshot=?,status='pending',version=version+1,updated_at=?
      WHERE id=? AND user_id=? AND version=? AND status IN ('pending','reviewed') AND expires_at>?`,
    [JSON.stringify(normalized), target.targetSnapshot ? JSON.stringify(target.targetSnapshot) : null, String(now()), id, userId, version, now()]);
    if (result.affectedRows !== 1) conflict();
  }
  return {
    async create(userId, { kind, fields, source = 'user-readonly', conversationId = null, previewId = null, sourceDigest = null, bookingPolicy = null, check = () => {} }, externalConnection = null) {
      if (!['user-readonly', 'image-ocr'].includes(source)) throw new AiError('提案来源不允许执行', 403, 'AI_ACTION_FORBIDDEN');
      if ((conversationId != null && (typeof conversationId !== 'string' || conversationId.length > 50)) ||
          (previewId != null && (typeof previewId !== 'string' || previewId.length > 50))) throw new AiError('提案溯源编号不正确');
      if (sourceDigest != null && (typeof sourceDigest !== 'string' || !/^[a-f0-9]{64}$/.test(sourceDigest))) throw new AiError('提案来源摘要格式无效');
      const normalized = { ...actions.normalize(kind, fields), schemaVersion: 2, policyVersion: 1, sourceDigest,
        ...(bookingPolicy ? { bookingPolicy } : {}) };
      const id = crypto.randomUUID(), expiresAt = now() + TTL, stamp = String(now());
      const createOnConnection = async conn => {
        await check(conn);
        if (conversationId) {
          const [owned] = await conn.execute('SELECT id FROM ai_conversation WHERE id=? AND user_id=? FOR UPDATE', [conversationId, userId]);
          if (owned.length !== 1) throw new AiError('对话不存在或不属于当前用户', 404, 'AI_CONVERSATION_EXPIRED');
          // 一次对话最多新建 3 个分类（含待核对/已执行），防止大量/批量灌入。
          if (kind === 'category.create') {
            const [created] = await conn.execute("SELECT COUNT(*) AS n FROM ai_business_proposal WHERE user_id=? AND conversation_id=? AND kind='category.create' AND status IN ('pending','reviewed','committed') AND expires_at>?",
              [userId, conversationId, now()]);
            if (Number(created[0]?.n || 0) >= 3) throw new AiError('本次对话最多新建 3 个分类', 400, 'AI_CATEGORY_LIMIT');
          }
        }
        const target = await actions.prepare(conn, userId, kind, normalized.fields);
        await check(conn);
        await conn.execute(`INSERT INTO ai_business_proposal (id,user_id,kind,payload,source,conversation_id,preview_id,status,version,expires_at,target_snapshot,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,'pending',1,?,?,?,?)`, [id, userId, kind, JSON.stringify(normalized), source, conversationId, previewId,
          expiresAt, target.targetSnapshot ? JSON.stringify(target.targetSnapshot) : null, stamp, stamp]);
        await check(conn);
      };
      if (externalConnection) {
        if (typeof externalConnection.execute !== 'function') throw new AiError('提案事务连接无效', 503, 'AI_TRANSACTION_REQUIRED');
        await createOnConnection(externalConnection);
        return find(externalConnection, userId, id);
      }
      await transaction(createOnConnection, check);
      return get(userId, id);
    },
    get,
    async edit(userId, id, version, fields, externalConnection = null) {
      checkVersion(version); checkEditFields(fields);
      if (externalConnection) { await editOnConnection(externalConnection, userId, id, version, fields); return find(externalConnection, userId, id); }
      await transaction(conn => editOnConnection(conn, userId, id, version, fields));
      return get(userId, id);
    },
    // Internal only: interpretation is untrusted, semanticContext is built from
    // server-loaded user sources/state. The surrounding transaction must retain
    // its authorization and semantic-state CAS checks before and after this call.
    async editWithSemanticPolicy(userId, id, version, fields, control, externalConnection = null) {
      checkVersion(version); checkEditFields(fields);
      if (!control || typeof control !== 'object' || Array.isArray(control)
        || Object.keys(control).some(key => !['interpretation', 'semanticContext', 'taskIndex'].includes(key))) conflict('语义编辑输入不正确');
      const update = async conn => {
        const proposal = await find(conn, userId, id, true); editable(proposal, version);
        const { token, resolution } = resolvePolicyEdit(userId, proposal, fields, control);
        await editOnConnection(conn, userId, id, version, fields, token, proposal);
        return { proposal: await find(conn, userId, id), resolution };
      };
      if (externalConnection) {
        if (typeof externalConnection.execute !== 'function') throw new AiError('提案事务连接无效', 503, 'AI_TRANSACTION_REQUIRED');
        return update(externalConnection);
      }
      return transaction(update);
    },
    async act(userId, id, version, action, externalConnection = null) {
      checkVersion(version);
      if (!['review', 'discard'].includes(action)) throw new AiError('提案操作不正确');
      const actOnConnection = async conn => {
        const proposal = await find(conn, userId, id, true); editable(proposal, version);
        if (action === 'review') {
          ready(proposal, actions.normalize(proposal.kind, proposal.fields));
          await assertSnapshot(conn, userId, proposal);
        }
        const [result] = await conn.execute(`UPDATE ai_business_proposal SET status=?,version=version+1,updated_at=?
          WHERE id=? AND user_id=? AND version=? AND status IN ('pending','reviewed') AND expires_at>?`,
        [action === 'review' ? 'reviewed' : 'discarded', String(now()), id, userId, version, now()]);
        if (result.affectedRows !== 1) conflict();
      };
      if (externalConnection) { await actOnConnection(externalConnection); return find(externalConnection, userId, id); }
      await transaction(actOnConnection);
      return get(userId, id);
    },
    async execute(userId, id, version) {
      checkVersion(version);
      const outcome = await transaction(async conn => {
        const proposal = await find(conn, userId, id, true);
        // Concurrent clicks and transport replays return the durable receipt.
        // They never invoke the business executor or its backup worker again.
        if (proposal.status === 'committed') {
          if (version !== proposal.version && version !== proposal.version - 1) conflict();
          return {};
        }
        editable(proposal, version);
        if (proposal.status !== 'reviewed') conflict('请先核对提案再执行');
        if (!['user-readonly', 'image-ocr'].includes(proposal.source)) throw new AiError('提案来源不允许执行', 403, 'AI_ACTION_FORBIDDEN');
        ready(proposal, actions.normalize(proposal.kind, proposal.fields));
        const target = await assertSnapshot(conn, userId, proposal);
        const result = await actions.execute(conn, userId, proposal, target.row, { executor });
        if (!result?.receipt) throw new AiError('业务执行缺少回执', 500, 'AI_RECEIPT_REQUIRED');
        const [saved] = await conn.execute(`UPDATE ai_business_proposal SET status='committed',version=version+1,receipt=?,updated_at=?
          WHERE id=? AND user_id=? AND version=? AND status='reviewed' AND expires_at>?`, [JSON.stringify(result.receipt), String(now()), id, userId, version, now()]);
        if (saved.affectedRows !== 1) conflict();
        return { afterCommit: result.afterCommit };
      });
      // A file backup cannot participate in SQL rollback. Its durable queued
      // job is committed first; only this successful transition may start it.
      if (outcome.afterCommit) outcome.afterCommit();
      return get(userId, id);
    },
  };
}

module.exports = { createBusinessProposalStore };
