/**
 * AI 只读数据库账号的运行时引导（bootstrap）。
 *
 * 目的：不需要人工敲命令建号。把一次性管理员凭据写进 .env（AI_DB_ROOT_USER /
 * AI_DB_ROOT_PASSWORD），重启后程序自动完成「建号 → 授 18 张业务表 SELECT → 验证」，
 * 验证通过后**自动把管理员凭据从 .env 删除**（与 src/init 步骤 6 清理 .env 同一套路），
 * 此后 .env 里只剩小权限的只读凭据。
 *
 * 判定顺序：
 *   1) 只读账号已就绪（18 表可读 + 敏感表不可读）→ 什么都不做（幂等）。
 *   2) 需要补齐 + .env 有管理员凭据 → 建号/补授权 + 验证 → 通过后清理 .env 管理员凭据。
 *   3) 需要补齐 + 没有管理员凭据 → 只告警并给出修复命令，**不阻塞启动**（AI 查询会失败，
 *      其它功能正常；生产环境 DB_* 多为最小权限账号，不该被 AI 账号问题拖住整站）。
 *   4) 有管理员凭据但引导失败 → 抛错 fail-fast：人已明确要求引导，失败要立刻暴露。
 *
 * 安全约束：
 *   - 只读账号密码取 .env 里已有的 AI_DB_PASSWORD，程序不生成、不打印任何密码。
 *   - 已存在的账号只补授权，**绝不改它的密码**（避免把运维改过的口令悄悄覆盖）。
 *   - 库固定为 AI_DB_NAME（必须与 DB_NAME 同账本，由 env-check 保证）。
 */
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const { TABLES, forbidden, AI_ACCOUNT_NAME_PATTERN, evaluateReadGrants } = require('./aiReadTables');

/**
 * 契约（2026-11-21 负责人约定，正则单一来源见 aiReadTables.AI_ACCOUNT_NAME_PATTERN）：
 * ai 开头的账号是本项目唯一 AI 读账号。引导只管理 AI_DB_USER 这一个账号：
 *   - 先查 mysql.user 判断是否存在；不存在才建号，且只建运行时来源 host（clientHost）一个；
 *   - 已存在则绝不 CREATE（不再按 host 集合扩张注册），只对已存在 host 补授权；
 *   - 已存在账号用 .env 的 AI_DB_PASSWORD 实连校验：通过 = 账密已对齐（MySQL 密码单向哈希
 *     不可反读，不做「从库读密码写 env」）；对不上时报错并列出账号 hosts、指路 rotate。
 */

const ADMIN_USER_KEY = 'AI_DB_ROOT_USER';
const ADMIN_PASSWORD_KEY = 'AI_DB_ROOT_PASSWORD';
const BLOCK_BEGIN = '# === AI_DB_ROOT bootstrap begin ===';
const BLOCK_END = '# === AI_DB_ROOT bootstrap end ===';

/**
 * 从 .env 文本里移除一次性管理员凭据。
 * 优先按 begin/end 标记整段删除；没有标记时退化为删除键值行与提到这两个键的注释行。
 * @returns {{text:string, removed:boolean, method:'marker'|'lines'|'none'}}
 */
function stripAdminCredentials(content) {
  const begin = content.indexOf(BLOCK_BEGIN);
  const end = content.indexOf(BLOCK_END);
  if (begin !== -1 && end !== -1 && end > begin) {
    const head = content.slice(0, begin);
    const tail = content.slice(end + BLOCK_END.length);
    const text = `${head}${tail}`.replace(/\n{3,}/g, '\n\n').replace(/^\s+/, '').trim() + '\n';
    return { text, removed: true, method: 'marker' };
  }
  const lines = content.split(/\r?\n/);
  const kept = [];
  let removed = false;
  for (const line of lines) {
    const trimmed = line.trim();
    const keyMatch = /^([A-Z][A-Z0-9_]*)\s*=/.exec(trimmed);
    const isKey = keyMatch && (keyMatch[1] === ADMIN_USER_KEY || keyMatch[1] === ADMIN_PASSWORD_KEY);
    const isComment = trimmed.startsWith('#') && (trimmed.includes(ADMIN_USER_KEY) || trimmed.includes(ADMIN_PASSWORD_KEY));
    if (isKey || isComment) { removed = true; continue; }
    kept.push(line);
  }
  if (!removed) return { text: content, removed: false, method: 'none' };
  const text = kept.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
  return { text, removed: true, method: 'lines' };
}

/** 写回 .env：先写临时文件再覆盖，覆盖后回读校验，最后删临时文件。 */
function writeEnvFile(envPath, text) {
  const tmp = `${envPath}.tmp`;
  fs.writeFileSync(tmp, text, { encoding: 'utf8' });
  fs.copyFileSync(tmp, envPath);
  fs.unlinkSync(tmp);
  const written = fs.readFileSync(envPath, 'utf8');
  return written === text;
}

/** 用只读凭据实连：18 张业务表都能读 + 敏感表都读不到 + 授权结构只读（SHOW GRANTS）→ 视为已就绪。 */
async function checkReadOnlyUsable(env) {
  let conn = null;
  try {
    conn = await mysql.createConnection({ host: env.AI_DB_HOST || '127.0.0.1', port: Number(env.AI_DB_PORT || 3306),
      user: env.AI_DB_USER, password: env.AI_DB_PASSWORD, database: env.AI_DB_NAME,
      multipleStatements: false, connectTimeout: 5000 });
  } catch (error) {
    return { ready: false, reason: 'connect-failed', code: error.code, unreadable: TABLES.slice(), sensitiveReadable: [] };
  }
  const unreadable = [];
  for (const table of TABLES) {
    try { await conn.query(`SELECT 1 FROM \`${table}\` LIMIT 0`); } catch (_) { unreadable.push(table); }
  }
  const sensitiveReadable = [];
  for (const table of forbidden) {
    try { await conn.query(`SELECT 1 FROM \`${table}\` LIMIT 0`); sensitiveReadable.push(table); } catch (_) { /* 拒绝才是对的 */ }
  }
  // F-1：授权结构负向检查（与 CLI verifyReadOnly 同口径）。SHOW GRANTS 查自己无需特权；
  // extra（白名单外冗余授权）只随结果上报、由 prune 处理，不纳入 ready，避免冗余授权卡死启动。
  let evaluation = { ready: true, missing: [], extra: [], nonSelect: [], forbiddenReachable: [] };
  try {
    const [grantRows] = await conn.query('SHOW GRANTS');
    evaluation = evaluateReadGrants(grantRows.map(row => String(Object.values(row)[0])), { schema: env.AI_DB_NAME });
  } catch (_) { /* SHOW GRANTS 失败不新增失败维度；上面的行为校验已覆盖 */ }
  await conn.end().catch(() => {});
  return { ready: unreadable.length === 0 && sensitiveReadable.length === 0 && evaluation.ready,
    reason: unreadable.length ? 'grants-incomplete' : sensitiveReadable.length ? 'sensitive-readable'
      : evaluation.nonSelect.length ? 'write-privilege' : evaluation.forbiddenReachable.length ? 'sensitive-grant'
      : evaluation.missing.length ? 'grants-incomplete' : null,
    unreadable, sensitiveReadable, evaluation };
}

/**
 * 确保 AI 只读账号存在且授权齐备。
 * @returns {Promise<object>} 处理结果（status: already-provisioned / provisioned / needs-admin / ai-disabled / synthetic-mode / incomplete-config / invalid-ai-account）
 */
async function ensureAiReadAccount(env = process.env, options = {}) {
  const logger = options.logger || console;
  const envPath = options.envPath || path.join(__dirname, '../../../.env');
  const result = { status: 'skipped', provisioned: false, at: new Date().toISOString() };

  if (String(env.AI_MODE || 'disabled') !== 'deepseek') { result.status = 'ai-disabled'; return result; }
  if (String(env.AI_SYNTHETIC_DATA || '') === 'true') { result.status = 'synthetic-mode'; return result; }
  const user = env.AI_DB_USER;
  const password = env.AI_DB_PASSWORD;
  const database = env.AI_DB_NAME;
  if (!user || !password || !database) { result.status = 'incomplete-config'; return result; }
  // 唯一性契约兜底（正常启动先过 env-check；ENV_CHECK_SKIP=true 时由这里挡住）：
  // 账号名必须 ai 开头、不得是 root、必须与业务同库——违规不动库。
  if (!AI_ACCOUNT_NAME_PATTERN.test(user) || user.toLowerCase() === 'root'
    || (env.DB_NAME && database !== env.DB_NAME)) {
    result.status = 'invalid-ai-account';
    result.hint = `AI_DB_USER='${user}' 违反唯一 AI 读账号契约（须以 ai 开头、非 root，且 AI_DB_NAME=${database}`
      + (env.DB_NAME ? ` 必须与 DB_NAME=${env.DB_NAME} 同库）` : '）');
    logger.warn(`[ai-db] ⚠ ${result.hint}`);
    return result;
  }

  const state = await checkReadOnlyUsable(env);
  result.state = { ready: state.ready, reason: state.reason, unreadable: state.unreadable,
    sensitiveReadable: state.sensitiveReadable, evaluation: state.evaluation };
  if (state.ready) { result.status = 'already-provisioned'; return result; }

  const adminUser = env[ADMIN_USER_KEY];
  const adminPassword = env[ADMIN_PASSWORD_KEY];
  if (!adminUser) {
    result.status = 'needs-admin';
    result.hint = `AI 只读账号不可用（${state.reason || '授权不全'}）。把数据库管理员账号密码写进 .env 的 `
      + `${ADMIN_USER_KEY} / ${ADMIN_PASSWORD_KEY} 后重启，程序会自动建号并删除这两行；`
      + `或手动执行：node tools/ai-db-account-provision.js apply`;
    logger.warn(`[ai-db] ⚠ ${result.hint}`);
    return result;
  }

  let admin = null;
  try {
    admin = await mysql.createConnection({ host: env.AI_DB_HOST || '127.0.0.1', port: Number(env.AI_DB_PORT || 3306),
      user: adminUser, password: adminPassword === undefined ? '' : adminPassword, multipleStatements: false, connectTimeout: 5000 });
  } catch (error) {
    const failure = new Error(`[ai-db] 无法用 ${ADMIN_USER_KEY}（${adminUser}）连接数据库：${error.code || error.message}；`
      + '请确认管理员账号密码正确且网络可达。引导失败不会改动任何已存在的账号。');
    failure.code = 'AI_DB_BOOTSTRAP_FAILED';
    throw failure;
  }
  try {
    const [who] = await admin.query('SELECT USER() AS u');
    const clientHost = String(who[0].u).split('@')[1] || 'localhost';
    const [rows] = await admin.query('SELECT user, host FROM mysql.user WHERE user = ?', [user]);
    const existingHosts = rows.map(r => String(r.host));
    // 唯一性契约：已存在则绝不 CREATE（避免同名多 host 扩张注册），只对已存在 host 补授权；
    // 不存在才建号，且只建运行时来源 host（clientHost）这一个。
    let grantHosts;
    if (existingHosts.length === 0) {
      await admin.query(`CREATE USER '${user}'@'${clientHost}' IDENTIFIED BY ?`, [password]);
      result.accountCreated = true;
      grantHosts = [clientHost];
    } else {
      result.accountCreated = false;
      result.existingHosts = existingHosts;
      grantHosts = existingHosts;
      if (existingHosts.length > 1) logger.warn(`[ai-db] ⚠ 账号 '${user}' 存在多个 host（${existingHosts.join(', ')}）；`
        + '契约只认一个 AI 读账号，冗余 host 可用 node tools/ai-db-account-provision.js drop --host=<host> 清理');
    }
    for (const host of grantHosts) {
      for (const table of TABLES) {
        await admin.query(`GRANT SELECT ON \`${database}\`.\`${table}\` TO '${user}'@'${host}'`);
      }
      for (const table of state.sensitiveReadable) {
        await admin.query(`REVOKE SELECT ON \`${database}\`.\`${table}\` FROM '${user}'@'${host}'`).catch(() => {});
      }
    }
    result.hosts = grantHosts;
    result.grantedTables = TABLES.length;
  } finally {
    await admin.end().catch(() => {});
  }

  const verify = await checkReadOnlyUsable(env);
  result.verification = { ready: verify.ready, reason: verify.reason, unreadable: verify.unreadable,
    sensitiveReadable: verify.sensitiveReadable, evaluation: verify.evaluation };
  if (!verify.ready) {
    const hostsHint = result.existingHosts?.length
      ? `；账号现有 host：${result.existingHosts.join(', ')}（须覆盖本机连接来源，否则请人工核对或重建账号）` : '';
    const detail = verify.reason === 'connect-failed'
      ? `只读账号存在但 .env 的 AI_DB_PASSWORD 实连失败（${verify.code}）${hostsHint}；`
        + '密码不符请用 node tools/ai-db-account-provision.js rotate 轮换后同步 .env'
      : `授权校验未通过：不可读表 ${verify.unreadable.join(',') || '无'}；`
        + `敏感表可读 ${verify.sensitiveReadable.join(',') || '无'}；`
        + `授权结构异常（缺 ${verify.evaluation?.missing?.length || 0} 项，写权限 ${verify.evaluation?.nonSelect?.length || 0} 项）${hostsHint}`;
    const error = new Error(`[ai-db] AI 只读账号引导失败：${detail}`);
    error.code = 'AI_DB_BOOTSTRAP_FAILED';
    throw error;
  }

  // 验证通过 → 把一次性管理员凭据从 .env 删除（并从进程环境清掉，不留在内存）
  if (fs.existsSync(envPath)) {
    const original = fs.readFileSync(envPath, 'utf8');
    const stripped = stripAdminCredentials(original);
    if (stripped.removed) {
      const ok = writeEnvFile(envPath, stripped.text);
      result.envCleaned = ok;
      result.envCleanMethod = stripped.method;
      if (ok) {
        delete env[ADMIN_USER_KEY];
        delete env[ADMIN_PASSWORD_KEY];
        logger.log(`[ai-db] ✅ AI 只读账号已就绪；已从 .env 移除一次性管理员凭据（${ADMIN_USER_KEY} / ${ADMIN_PASSWORD_KEY}）。`);
      } else {
        logger.warn('[ai-db] ⚠ 管理员凭据未能写回 .env，请手动删除这两行。');
      }
    } else {
      result.envCleaned = false;
      logger.warn(`[ai-db] ⚠ 未在 .env 中找到 ${ADMIN_USER_KEY} / ${ADMIN_PASSWORD_KEY}，无需清理。`);
    }
  } else {
    result.envCleaned = false;
  }
  result.provisioned = true;
  result.status = 'provisioned';
  return result;
}

module.exports = { ensureAiReadAccount, checkReadOnlyUsable, stripAdminCredentials, writeEnvFile,
  AI_ACCOUNT_NAME_PATTERN, ADMIN_USER_KEY, ADMIN_PASSWORD_KEY, BLOCK_BEGIN, BLOCK_END };

