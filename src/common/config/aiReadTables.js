// AI 只读数据源的业务表白名单 —— 单一事实来源。
// 运行时引导（aiDbAccount.js）与运维工具（tools/ai-business-read-grants.js、
// tools/ai-db-account-provision.js）必须用同一份清单，避免两处漂移。
// TABLES：允许 AI 读取的业务表（18 张），逐表授权，不授库级通配。
// forbidden：明确禁止读取的敏感表（认证、设备、PII、附件）。
// 契约（2026-11-21 负责人约定）：ai 开头的账号是本项目唯一 AI 读账号；
// 运行时引导/配置检查/供给工具统一用本正则判定，杜绝第三处漂移。
const AI_ACCOUNT_NAME_PATTERN = /^ai[A-Za-z0-9_]*$/i;
const TABLES = Object.freeze([
  'account', 'account_balance', 'card_base', 'card_bill', 'card_repay', 'card_credit_pool',
  'card_foreign_register', 'bus_category', 'budget', 'todo', 'work_salary', 'work_job',
  'asset_snapshot', 'asset_register', 'fixed_asset', 'fund', 'bus_fund_history', 'bus_recurring',
]);

const forbidden = Object.freeze(['user_info', 'user_log', 'device_crypto', 'security_verify_log', 'sys_attachment']);

// 解析一行 SHOW GRANTS 输出
function parseGrantLine(line) {
  const match = /^GRANT\s+(.+?)\s+ON\s+(\S+)\s+TO\s+'([^']+)'@'([^']+)'(?:\s+WITH\s+(.+))?$/.exec(String(line).trim());
  if (!match) return null;
  const [, privileges, scope, user, host, withClause] = match;
  const parsed = { privileges: privileges.split(',').map(item => item.trim()), scope, user, host,
    withClause: withClause || '', schema: '', table: '', level: 'global' };
  const scoped = /^(?:`([^`]+)`|\*)\.(?:`([^`]+)`|\*)$/.exec(scope);
  if (scoped) {
    parsed.schema = scoped[1] || '*';
    parsed.table = scoped[2] || '*';
    parsed.level = parsed.schema === '*' ? 'global' : parsed.table === '*' ? 'schema' : 'table';
  }
  return parsed;
}

// 判断某账号在某库上的授权是否已覆盖白名单，且无写权限、敏感表不可达
function evaluateReadGrants(grantLines, { schema, whitelist = TABLES, sensitive = forbidden }) {
  const grants = grantLines.map(parseGrantLine).filter(Boolean);
  const selectable = new Set(grants
    .filter(g => g.schema === schema && g.level === 'table' && g.privileges.every(p => p === 'SELECT'))
    .map(g => g.table));
  const missing = whitelist.filter(table => !selectable.has(table));
  const extra = grants.filter(g => g.level !== 'global' && !(g.schema === schema && whitelist.includes(g.table)))
    .map(g => ({ privileges: g.privileges, schema: g.schema, table: g.table, level: g.level }));
  const nonSelect = grants.filter(g => g.level !== 'global' && g.privileges.some(p => p !== 'SELECT'))
    .map(g => ({ privileges: g.privileges, schema: g.schema, table: g.table }));
  const forbiddenReachable = sensitive.filter(table => selectable.has(table));
  return { ready: missing.length === 0 && forbiddenReachable.length === 0 && nonSelect.length === 0,
    missing, extra, nonSelect, forbiddenReachable };
}

module.exports = { TABLES, forbidden, AI_ACCOUNT_NAME_PATTERN, parseGrantLine, evaluateReadGrants };

