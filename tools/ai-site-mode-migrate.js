const { FILE, readSection } = require('./ai-migration-sections');

// 2026-11-21：AI 站点总开关落库（ai_config.mode，NULL=跟随 env；'disabled'=全站关闭）。
// 规格与 ai-context-summary-migrate.js 一致：快照 → 幂等应用（容忍 ER_DUP_FIELDNAME）→
// 校验列存在 → 记 _migrations。不改任何既有行（新列 NULL 即跟随 env，行为与迁移前逐字节一致）。

async function applySiteModeMigration(conn) {
  const [before] = await conn.execute(
    `SELECT TABLE_NAME,COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_config'`);
  const existed = before.some(row => row.COLUMN_NAME === 'mode');
  const statements = readSection('024');
  for (const sql of statements) {
    if (!/^ALTER TABLE ai_config ADD COLUMN mode\b/.test(sql))
      throw new Error('Unexpected site mode migration scope');
    try { await conn.query(sql); }
    catch (error) { if (error.code !== 'ER_DUP_FIELDNAME') throw error; }
  }
  const [columns] = await conn.execute(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_config' AND COLUMN_NAME='mode'`);
  if (!columns.length) throw new Error('Site mode migration column missing: ai_config.mode');
  const [site] = await conn.execute('SELECT mode FROM ai_config WHERE id = 1');
  await conn.query('CREATE TABLE IF NOT EXISTS _migrations (filename VARCHAR(255) PRIMARY KEY, applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB');
  await conn.execute('INSERT IGNORE INTO _migrations (filename) VALUES (?)', [FILE]);
  return { migration: FILE, columnExistedBefore: existed, siteMode: site[0]?.mode ?? null };
}

if (require.main === module) {
  const target = process.argv[2];
  if (!target || !/^[a-zA-Z0-9_]+$/.test(target) || process.argv.length > 3) {
    console.error('Usage: node tools/ai-site-mode-migrate.js <explicit_database_name>'); process.exitCode = 1;
  } else {
    require('dotenv').config({ quiet: true });
    (async () => {
      const conn = await require('mysql2/promise').createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306),
        user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: target, connectTimeout: 5000 });
      try { console.log(JSON.stringify({ database: target, ...await applySiteModeMigration(conn) })); }
      finally { await conn.end(); }
    })().catch(error => { console.error(JSON.stringify({ failed: true, code: error.code || error.name, message: error.message })); process.exitCode = 1; });
  }
}
module.exports = { applySiteModeMigration };
