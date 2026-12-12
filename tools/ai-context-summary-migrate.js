const { FILE, readSection } = require('./ai-migration-sections');

// 2026-11-17：上下文摘要开关落库（站点默认 + 本人覆盖）。
// 规格与既有迁移一致：快照 → 幂等应用（容忍 ER_DUP_FIELDNAME）→ 校验列与既有数据未变 → 记 _migrations。
const TABLES = ['ai_config', 'ai_user_preference'];
const COLUMN = 'context_summary_model_enabled';

async function applyContextSummaryMigration(conn) {
  const [before] = await conn.execute(
    `SELECT TABLE_NAME,COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('ai_config','ai_user_preference')`);
  const existed = before.some(row => row.TABLE_NAME === 'ai_config' && row.COLUMN_NAME === COLUMN);
  const statements = readSection('022');
  for (const sql of statements) {
    if (!/^ALTER TABLE (?:ai_config|ai_user_preference) ADD COLUMN context_summary_model_enabled\b/.test(sql))
      throw new Error('Unexpected context summary migration scope');
    try { await conn.query(sql); }
    catch (error) { if (error.code !== 'ER_DUP_FIELDNAME') throw error; }
  }
  const [columns] = await conn.execute(
    `SELECT TABLE_NAME,COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('ai_config','ai_user_preference')`);
  for (const table of TABLES)
    if (!columns.some(row => row.TABLE_NAME === table && row.COLUMN_NAME === COLUMN))
      throw new Error('Context summary migration column missing: ' + table);
  // 站点默认：本次把默认打开（用户 2026-11-17 指示「开」）。已有列且已有值的行不动。
  await conn.query('UPDATE ai_config SET context_summary_model_enabled = 1 WHERE id = 1 AND context_summary_model_enabled IS NULL');
  const [site] = await conn.execute('SELECT context_summary_model_enabled FROM ai_config WHERE id = 1');
  const [prefs] = await conn.execute('SELECT user_id, context_summary_model_enabled FROM ai_user_preference');
  await conn.query('CREATE TABLE IF NOT EXISTS _migrations (filename VARCHAR(255) PRIMARY KEY, applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB');
  await conn.execute('INSERT IGNORE INTO _migrations (filename) VALUES (?)', [FILE]);
  return { migration: FILE, columnExistedBefore: existed,
    siteDefault: site[0]?.context_summary_model_enabled ?? null,
    userOverrides: prefs.filter(row => row.context_summary_model_enabled !== null).length };
}

if (require.main === module) {
  const target = process.argv[2];
  if (!target || !/^[a-zA-Z0-9_]+$/.test(target) || process.argv.length > 3) {
    console.error('Usage: node tools/ai-context-summary-migrate.js <explicit_database_name>'); process.exitCode = 1;
  } else {
    require('dotenv').config({ quiet: true });
    (async () => {
      const conn = await require('mysql2/promise').createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306),
        user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: target, connectTimeout: 5000 });
      try { console.log(JSON.stringify({ database: target, ...await applyContextSummaryMigration(conn) })); }
      finally { await conn.end(); }
    })().catch(error => { console.error(JSON.stringify({ failed: true, code: error.code || error.name, message: error.message })); process.exitCode = 1; });
  }
}
module.exports = { applyContextSummaryMigration };