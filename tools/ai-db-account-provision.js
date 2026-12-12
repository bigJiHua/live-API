// AI 数据库账户供给：建号 / 只读授权 / 密码轮换 / 冗余授权回收。
// 设计约束（PLAN_AI_DB_ACCOUNT_PROVISION_20261120）：
//   - 只读白名单与敏感表清单来自 ai-business-read-grants.js，同一份来源，禁止两处漂移。
//   - 密码只允许来自环境变量、交互式隐藏输入或本地随机生成，禁止命令行明文参数。
//   - 目标库必须与 DB_NAME 同一账本（与 tools/env-check.js 同一口径），否则拒绝执行。
//   - 绝不触碰业务表数据：只做 CREATE USER / ALTER USER / GRANT / REVOKE。
const assert = require('assert/strict');
const crypto = require('crypto');
const path = require('path');
const mysql = require('mysql2/promise');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const { TABLES, forbidden, AI_ACCOUNT_NAME_PATTERN, parseGrantLine } = require('../src/common/config/aiReadTables');

const COMMANDS = new Set(['plan', 'apply', 'rotate', 'prune', 'drop']);
const ROLES = new Set(['readonly', 'writer']);
const WRITE_PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];

function parseArgs(argv) {
  const options = { command: '', host: 'localhost', role: 'readonly', writeDb: '', writeTables: [],
    passwordEnv: '', oldPasswordEnv: '', generate: false, apply: false, database: '', user: '', yes: false };
  const rest = [];
  for (const arg of argv) {
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(arg);
    if (!match) { rest.push(arg); continue; }
    const [, key, value = ''] = match;
    if (key === 'host') options.host = value;
    else if (key === 'role') options.role = value;
    else if (key === 'write-db') options.writeDb = value;
    else if (key === 'write-tables') options.writeTables = value.split(',').map(item => item.trim()).filter(Boolean);
    else if (key === 'password-env') options.passwordEnv = value;
    else if (key === 'old-password-env') options.oldPasswordEnv = value;
    else if (key === 'database') options.database = value;
    else if (key === 'user') options.user = value;
    else if (key === 'generate') options.generate = true;
    else if (key === 'apply') options.apply = true;
    else if (key === 'yes') options.yes = true;
    else throw new Error(`未知参数 --${key}`);
  }
  options.command = rest[0] || '';
  return options;
}

function assertOptions(options) {
  assert.ok(COMMANDS.has(options.command), '用法：plan | apply | rotate | prune | drop');
  assert.ok(ROLES.has(options.role), '--role 仅支持 readonly | writer');
  assert.ok(options.host && options.host !== '%', 'host 必须显式指定且不允许 %');
  assert.match(options.host, /^[A-Za-z0-9._-]{1,64}$/, 'host 含非法字符');
  if (options.user) assert.match(options.user, /^[A-Za-z0-9_]{1,64}$/, '账号名非法');
  if (options.command === 'drop') assert.ok(options.yes, 'drop 会删除数据库账号，必须显式加 --yes 确认');
  if (options.role === 'writer') {
    assert.ok(options.writeDb, '--role=writer 必须显式给出 --write-db');
    assert.ok(options.writeTables.length, '--role=writer 必须显式给出 --write-tables（逐表，不授库级通配）');
    for (const table of options.writeTables) assert.match(table, /^[A-Za-z0-9_]{1,64}$/, '写表名非法');
    assert.match(options.writeDb, /^[A-Za-z0-9_]{1,64}$/, '写库名非法');
  }
  if (options.passwordEnv) assert.match(options.passwordEnv, /^[A-Za-z_][A-Za-z0-9_]*$/, '--password-env 必须是环境变量名');
}

function planGrants(grantLines, { targetSchema, whitelist }) {
  const grants = grantLines.map(parseGrantLine).filter(Boolean);
  const selectable = new Set(grants.filter(g => g.schema === targetSchema && g.level === 'table'
    && g.privileges.every(p => p === 'SELECT')).map(g => g.table));
  const missing = whitelist.filter(table => !selectable.has(table));
  const extra = grants.filter(g => g.level !== 'global' && !(g.schema === targetSchema && whitelist.includes(g.table)))
    .map(g => ({ privileges: g.privileges, schema: g.schema, table: g.table, level: g.level }));
  const forbiddenReachable = forbidden.filter(table => selectable.has(table));
  const nonSelect = grants.filter(g => g.level !== 'global' && g.privileges.some(p => p !== 'SELECT'))
    .map(g => ({ privileges: g.privileges, schema: g.schema, table: g.table }));
  return { missing, extra, forbiddenReachable, nonSelect, grantedCount: whitelist.length - missing.length };
}

function adminConfig(env) {
  return { host: env.DB_HOST || 'localhost', port: Number(env.DB_PORT || 3306), user: env.DB_USER || 'root',
    password: env.DB_PASSWORD || '', database: env.DB_NAME || 'live' };
}

// 契约门禁：操作目标是本项目唯一 AI 读账号（ai 前缀，非 root）。
function assertAiAccountName(user, action) {
  assert.notEqual(String(user).toLowerCase(), 'root', 'AI 账号不允许使用 root');
  assert.match(user, AI_ACCOUNT_NAME_PATTERN, `${action} 目标必须以 ai 开头（契约：本项目有且只有一个 AI 读账号）`);
}

async function accountExists(admin, user, host) {
  const [rows] = await admin.query('SELECT user, host FROM mysql.user WHERE user = ? AND host = ?', [user, host]);
  return rows.length > 0;
}

async function grantLines(admin, user, host) {
  const [rows] = await admin.query(`SHOW GRANTS FOR '${user}'@'${host}'`);
  return rows.map(row => String(Object.values(row)[0]));
}

async function resolvePassword(options, env, { required }) {
  if (options.passwordEnv) {
    const value = env[options.passwordEnv];
    if (!value) throw new Error(`环境变量 ${options.passwordEnv} 未设置`);
    return { password: value, source: `env:${options.passwordEnv}` };
  }
  if (options.generate) return { password: crypto.randomBytes(32).toString('hex'), source: 'generated' };
  if (required) throw new Error('缺少密码来源：用 --password-env=<环境变量名> 或 --generate（不接受命令行明文密码）');
  // 不猜密码：既不取 .env 里的 AI_DB_PASSWORD（那属于另一个账号），也不生成。
  return { password: '', source: 'none' };
}

async function verifyReadOnly({ host, port, user, password, database, whitelist }) {
  const conn = await mysql.createConnection({ host, port, user, password, database, multipleStatements: false, connectTimeout: 5000 });
  const report = { readable: [], forbiddenDenied: [], forbiddenReadable: [], failed: [], grants: [] };
  try {
    for (const table of whitelist) {
      try { await conn.query(`SELECT 1 FROM \`${table}\` LIMIT 0`); report.readable.push(table); }
      catch (error) { report.failed.push({ table, code: error.code }); }
    }
    for (const table of forbidden) {
      try {
        await conn.query(`SELECT 1 FROM \`${table}\` LIMIT 0`);
        report.forbiddenReadable.push(table);
      } catch (error) {
        if (error.code === 'ER_TABLEACCESS_DENIED_ERROR' || error.code === 'ER_DBACCESS_DENIED_ERROR') {
          report.forbiddenDenied.push(table);
        } else {
          report.failed.push({ table, code: error.code });
        }
      }
    }
    const [rows] = await conn.query('SHOW GRANTS');
    report.grants = rows.map(row => String(Object.values(row)[0]));
    report.hasWritePrivilege = report.grants.some(line => /GRANT\s+.*\b(INSERT|UPDATE|DELETE|CREATE|DROP|ALL PRIVILEGES)\b/i.test(line));
  } finally { await conn.end(); }
  return report;
}

async function runPlan(options, env) {
  const target = { database: options.database || env.AI_DB_NAME, user: options.user || env.AI_DB_USER, host: options.host };
  const admin = await mysql.createConnection({ ...adminConfig(env), multipleStatements: false });
  try {
    const exists = await accountExists(admin, target.user, target.host);
    const grants = exists ? await grantLines(admin, target.user, target.host) : [];
    const plan = planGrants(grants, { targetSchema: target.database, whitelist: TABLES });
    return { command: 'plan', target, sameLedger: target.database === env.DB_NAME, businessDatabase: env.DB_NAME,
      accountExists: exists, requiredTables: TABLES.length, grantedTables: plan.grantedCount,
      missing: plan.missing, extra: plan.extra, forbiddenReachable: plan.forbiddenReachable, nonSelect: plan.nonSelect };
  } finally { await admin.end(); }
}

async function runApply(options, env) {
  const target = { database: options.database || env.AI_DB_NAME, user: options.user || env.AI_DB_USER, host: options.host };
  assert.ok(target.user, '.env 未配置 AI_DB_USER');
  assertAiAccountName(target.user, 'apply');
  assert.equal(target.database, env.DB_NAME, `目标库 ${target.database} 必须与 DB_NAME(${env.DB_NAME}) 指向同一账本`);
  const admin = await mysql.createConnection({ ...adminConfig(env), multipleStatements: false });
  const created = { account: false, password: null };
  try {
    const exists = await accountExists(admin, target.user, target.host);
    if (!exists) {
      const resolved = await resolvePassword(options, env, { required: true });
      await admin.query(`CREATE USER '${target.user}'@'${target.host}' IDENTIFIED BY ?`, [resolved.password]);
      created.account = true;
      created.password = resolved.password;
    }
    for (const table of TABLES) {
      await admin.query(`GRANT SELECT ON \`${target.database}\`.\`${table}\` TO '${target.user}'@'${target.host}'`);
    }
    if (options.role === 'writer') {
      for (const table of options.writeTables) {
        await admin.query(`GRANT ${WRITE_PRIVILEGES.join(', ')} ON \`${options.writeDb}\`.\`${table}\` TO '${target.user}'@'${target.host}'`);
      }
    }
    const grants = await grantLines(admin, target.user, target.host);
    const plan = planGrants(grants, { targetSchema: target.database, whitelist: TABLES });
    // 实连验证需要目标账号自己的密码：建号时用刚生成的；账号已存在则必须显式提供，否则只做授权结构校验。
    const verifyPassword = created.password
      || (options.passwordEnv ? (await resolvePassword(options, env, { required: true })).password : '');
    const verification = verifyPassword
      ? await verifyReadOnly({ host: env.AI_DB_HOST || target.host, port: Number(env.AI_DB_PORT || 3306), user: target.user,
        password: verifyPassword, database: target.database, whitelist: TABLES })
      : { skipped: '未提供该账号密码（--password-env），跳过实连验证；仅核对了授权结构' };
    return { command: 'apply', target, role: options.role, accountCreated: created.account,
      grantedTables: TABLES.length - plan.missing.length, missing: plan.missing, extra: plan.extra,
      forbiddenReachable: plan.forbiddenReachable, nonSelect: plan.nonSelect,
      verification: { readable: (verification.readable || []).length, failed: verification.failed || [],
        forbiddenDenied: (verification.forbiddenDenied || []).length, forbiddenReadable: verification.forbiddenReadable || [],
        hasWritePrivilege: verification.hasWritePrivilege === true },
      newPassword: created.password || null };
  } finally { await admin.end(); }
}

async function runRotate(options, env) {
  const target = { database: options.database || env.AI_DB_NAME, user: options.user || env.AI_DB_USER, host: options.host };
  assert.ok(target.user, '.env 未配置 AI_DB_USER');
  assertAiAccountName(target.user, 'rotate');
  const admin = await mysql.createConnection({ ...adminConfig(env), multipleStatements: false });
  try {
    const exists = await accountExists(admin, target.user, target.host);
    assert.ok(exists, `账号 '${target.user}'@'${target.host}' 不存在，先执行 apply`);
    const resolved = await resolvePassword(options, env, { required: true });
    await admin.query(`ALTER USER '${target.user}'@'${target.host}' IDENTIFIED BY ?`, [resolved.password]);
    const oldPasswordEnv = options.oldPasswordEnv || (target.user === env.AI_DB_USER ? 'AI_DB_PASSWORD' : '');
    const oldPassword = oldPasswordEnv ? (env[oldPasswordEnv] || '') : '';
    let oldStillWorks = null;
    if (oldPassword && oldPassword !== resolved.password) {
      oldStillWorks = await mysql.createConnection({ host: env.AI_DB_HOST || target.host, port: Number(env.AI_DB_PORT || 3306),
        user: target.user, password: oldPassword, database: target.database, multipleStatements: false, connectTimeout: 5000 })
        .then(async conn => { await conn.query('SELECT 1'); await conn.end(); return true; })
        .catch(() => false);
    }
    const verification = await verifyReadOnly({ host: env.AI_DB_HOST || target.host, port: Number(env.AI_DB_PORT || 3306),
      user: target.user, password: resolved.password, database: target.database, whitelist: TABLES });
    return { command: 'rotate', target, passwordSource: resolved.source, oldPasswordStillWorks: oldStillWorks,
      verification: { readable: (verification.readable || []).length, failed: verification.failed || [],
        forbiddenDenied: (verification.forbiddenDenied || []).length, forbiddenReadable: verification.forbiddenReadable || [],
        hasWritePrivilege: verification.hasWritePrivilege === true },
      newPassword: resolved.password,
      notice: '新密码仅此一次输出：请写入 .env 的 AI_DB_PASSWORD 并重启 API' };
  } finally { await admin.end(); }
}

async function runPrune(options, env) {
  const target = { database: options.database || env.AI_DB_NAME, user: options.user || env.AI_DB_USER, host: options.host };
  const admin = await mysql.createConnection({ ...adminConfig(env), multipleStatements: false });
  try {
    const exists = await accountExists(admin, target.user, target.host);
    assert.ok(exists, `账号 '${target.user}'@'${target.host}' 不存在，无需回收`);
    const grants = await grantLines(admin, target.user, target.host);
    const removable = grants.map(parseGrantLine).filter(Boolean)
      .filter(g => g.level !== 'global' && !(g.schema === target.database && TABLES.includes(g.table)));
    const result = { command: 'prune', target, dryRun: !options.apply,
      removable: removable.map(g => ({ privileges: g.privileges, schema: g.schema, table: g.table })), revoked: [] };
    if (options.apply) {
      for (const g of removable) {
        const scope = g.table === '*' ? '*' : `\`${g.table}\``;
        await admin.query(`REVOKE ${g.privileges.join(', ')} ON \`${g.schema}\`.${scope} FROM '${target.user}'@'${target.host}'`);
        result.revoked.push(`${g.schema}.${g.table}`);
      }
      result.remaining = (await grantLines(admin, target.user, target.host)).filter(line => line.includes(target.database));
    }
    return result;
  } finally { await admin.end(); }
}

async function runDrop(options, env) {
  const target = { database: options.database || env.AI_DB_NAME, user: options.user || env.AI_DB_USER, host: options.host };
  assert.ok(target.user, '.env 未配置 AI_DB_USER');
  assert.notEqual(target.user.toLowerCase(), 'root', '拒绝删除 root 账号');
  const admin = await mysql.createConnection({ ...adminConfig(env), multipleStatements: false });
  try {
    const exists = await accountExists(admin, target.user, target.host);
    if (!exists) return { command: 'drop', target, dropped: false, note: '账号不存在，无需删除' };
    await admin.query(`DROP USER '${target.user}'@'${target.host}'`);
    return { command: 'drop', target, dropped: true, remaining: (await accountExists(admin, target.user, target.host)) };
  } finally { await admin.end(); }
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  assertOptions(options);
  const env = { ...process.env };
  if (options.command === 'plan') console.log(JSON.stringify(await runPlan(options, env), null, 2));
  else if (options.command === 'apply') console.log(JSON.stringify(await runApply(options, env), null, 2));
  else if (options.command === 'rotate') console.log(JSON.stringify(await runRotate(options, env), null, 2));
  else if (options.command === 'drop') console.log(JSON.stringify(await runDrop(options, env), null, 2));
  else console.log(JSON.stringify(await runPrune(options, env), null, 2));
}

if (require.main === module) {
  main().catch(cause => { console.error(JSON.stringify({ failed: true, code: cause.code || cause.name, message: cause.message })); process.exitCode = 1; });
}

module.exports = { parseArgs, assertOptions, assertAiAccountName, parseGrantLine, planGrants, resolvePassword, COMMANDS, ROLES, WRITE_PRIVILEGES };
