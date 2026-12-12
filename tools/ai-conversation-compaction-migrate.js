const { FILE, readSection } = require('./ai-migration-sections');

// 2026-11-17：会话压缩水位线落库（规格与既有迁移一致：幂等 → 校验 → 登记 _migrations）。
const COLUMN = 'context_compacted_message_id';

async function applyConversationCompactionMigration(conn) {
  const statements = readSection('023');
  for (const sql of statements) {
    if (!/^ALTER TABLE ai_conversation ADD COLUMN context_compacted_message_id\b/.test(sql))
      throw new Error('Unexpected conversation compaction migration scope');
    try { await conn.query(sql); }
    catch (error) { if (error.code !== 'ER_DUP_FIELDNAME') throw error; }
  }
  const [columns] = await conn.execute(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_conversation'`);
  if (!columns.some(row => row.COLUMN_NAME === COLUMN)) throw new Error('Conversation compaction migration column missing');
  // 存量会话不动（保持 NULL = 未压缩，行为与既有逐字节一致）。
  await conn.query('CREATE TABLE IF NOT EXISTS _migrations (filename VARCHAR(255) PRIMARY KEY, applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB');
  await conn.execute('INSERT IGNORE INTO _migrations (filename) VALUES (?)', [FILE]);
  return { migration: FILE, column: COLUMN };
}

if (require.main === module) {
  const target = process.argv[2];
  if (!target || !/^[a-zA-Z0-9_]+$/.test(target) || process.argv.length > 3) {
    console.error('Usage: node tools/ai-conversation-compaction-migrate.js <explicit_database_name>'); process.exitCode = 1;
  } else {
    require('dotenv').config({ quiet: true });
    (async () => {
      const conn = await require('mysql2/promise').createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306),
        user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: target, connectTimeout: 5000 });
      try { console.log(JSON.stringify({ database: target, ...await applyConversationCompactionMigration(conn) })); }
      finally { await conn.end(); }
    })().catch(error => { console.error(JSON.stringify({ failed: true, code: error.code || error.name, message: error.message })); process.exitCode = 1; });
  }
}
module.exports = { applyConversationCompactionMigration };