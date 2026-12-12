const { redactSecretText } = require('./diagnostics');

// 供应商真实错误摘要：只保留 HTTP 状态、供应商错误码和截断脱敏后的一句原话。
// 永不携带请求体、Authorization、用户数据或完整响应。
const CODE_LIMIT = 80, MESSAGE_LIMIT = 240;

function clean(value, limit) {
  if (typeof value !== 'string') return null;
  const text = redactSecretText(value).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, limit) : null;
}

function sanitizeProviderDetail(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const detail = {};
  if (Number.isFinite(value.status)) detail.status = value.status;
  const code = clean(typeof value.code === 'number' ? String(value.code) : value.code, CODE_LIMIT);
  if (code) detail.code = code;
  const message = clean(value.message, MESSAGE_LIMIT);
  if (message) detail.message = message;
  const cause = clean(value.cause, CODE_LIMIT);
  if (cause) detail.cause = cause;
  return Object.keys(detail).length ? detail : null;
}

function providerDetailFromDiagnostics(diagnostics) {
  if (!diagnostics || typeof diagnostics !== 'object') return null;
  const hasStatus = Number.isFinite(diagnostics.providerStatus);
  return sanitizeProviderDetail({
    status: hasStatus ? diagnostics.providerStatus : null,
    code: diagnostics.providerCode,
    message: diagnostics.providerMessage,
    // HTTP 200 does not mean its response stream completed. Retain the cause
    // even when headers arrived, so framing/size/connection failures stay distinct.
    cause: diagnostics.causeCode,
  });
}

// 2026-11-15 previousFailures 升级（PLAN_AI_FIELDMATCH_DIRECTION_ALIGNMENT_20261115）：
// 校验耗尽轮把白名单 issues（path/rule/message，服务器自有数据）带进下一轮上下文，
// 模型不再只看到错误码。绝不携带 rejected_model_candidate 或模型候选原文（untrusted）。
const PATH_LIMIT = 120, RULE_LIMIT = 80, ISSUE_MESSAGE_LIMIT = 200, MAX_PERSISTED_ISSUES = 6;
function sanitizeValidationIssues(value) {
  return (Array.isArray(value) ? value : []).slice(0, MAX_PERSISTED_ISSUES).map(issue => {
    if (!issue || typeof issue !== 'object') return null;
    const path = typeof issue.path === 'string' && issue.path ? issue.path.slice(0, PATH_LIMIT) : '$';
    const rule = typeof issue.rule === 'string' && issue.rule ? issue.rule.slice(0, RULE_LIMIT) : 'output.invalid';
    const message = clean(issue.message, ISSUE_MESSAGE_LIMIT);
    return { path, rule, ...(message ? { message } : {}) };
  }).filter(Boolean);
}

module.exports = { sanitizeProviderDetail, providerDetailFromDiagnostics, sanitizeValidationIssues };
