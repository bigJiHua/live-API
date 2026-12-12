const { FILE, readSection } = require('./ai-migration-sections');
const { AI_BUDGET_LIMITS } = require('../src/modules/ai/service/core/config');
async function applyTurnCallLimitsMigration(conn) {
  const required = ['max_provider_calls', 'max_tool_calls'];
  const [existing] = await conn.execute("SELECT TABLE_NAME,COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('ai_config','ai_user_preference')");
  const existingKeys = existing.filter(row => required.includes(row.COLUMN_NAME));
  const readValues = async () => {
    const snapshots = {};
    for (const table of ['ai_config', 'ai_user_preference']) {
      const columns = existingKeys.filter(row => row.TABLE_NAME === table).map(row => row.COLUMN_NAME);
      if (columns.length) {
        const identity = table === 'ai_config' ? 'id' : 'user_id';
        const [rows] = await conn.execute(`SELECT ${identity}, ${columns.join(', ')} FROM ${table} ORDER BY ${identity}`);
        snapshots[table] = rows;
      }
    }
    return snapshots;
  };
  const before = await readValues();
  const statements = readSection('021');
  for (const sql of statements) {
    if (!/^(?:ALTER TABLE (?:ai_config|ai_user_preference) ADD COLUMN (?:max_provider_calls|max_tool_calls)\b|INSERT IGNORE INTO ai_config\b)/.test(sql)) throw new Error('Unexpected turn budget migration scope');
    try { await conn.query(sql); }
    catch (error) { if (error.code !== 'ER_DUP_FIELDNAME') throw error; }
  }
  const [columns] = await conn.execute("SELECT TABLE_NAME,COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('ai_config','ai_user_preference')");
  const [rows] = await conn.execute('SELECT max_provider_calls,max_tool_calls FROM ai_config WHERE id=1');
  if (!rows[0] || ['ai_config', 'ai_user_preference'].some(table => required.some(column => !columns.some(row => row.TABLE_NAME === table && row.COLUMN_NAME === column)))) throw new Error('Turn budget migration columns missing');
  for (const [column, key] of [['max_provider_calls', 'maxProviderCalls'], ['max_tool_calls', 'maxToolCalls']]) {
    const value = rows[0][column], { min, max } = AI_BUDGET_LIMITS[key];
    if (value !== null && (!Number.isInteger(Number(value)) || Number(value) < min || Number(value) > max)) throw new Error('Turn budget migration defaults invalid');
  }
  const after = await readValues();
  for (const [table, prior] of Object.entries(before)) {
    const identity = table === 'ai_config' ? 'id' : 'user_id';
    if (prior.some(row => {
      const current = after[table]?.find(item => item[identity] === row[identity]);
      return !current || Object.keys(row).some(key => row[key] !== current[key]);
    })) throw new Error('Turn budget migration changed existing settings');
  }
  await conn.query('CREATE TABLE IF NOT EXISTS _migrations (filename VARCHAR(255) PRIMARY KEY, applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB');
  await conn.execute('INSERT IGNORE INTO _migrations (filename) VALUES (?)', [FILE]);
  return { migration: FILE, defaults: rows[0], userColumns: required };
}
async function applyBudgetSettingsMigration(conn) {
  const statements = readSection('020');
  for (const sql of statements) {
    if (!/^(?:CREATE TABLE IF NOT EXISTS ai_config\b|ALTER TABLE (?:ai_config|ai_user_preference)\b|INSERT IGNORE INTO ai_config\b|UPDATE ai_config\b)/.test(sql)) throw new Error('Unexpected migration scope');
    try { await conn.query(sql); }
    catch (error) { if (!['ER_DUP_FIELDNAME', 'ER_DUP_KEYNAME'].includes(error.code)) throw error; }
  }
  const [rows] = await conn.execute('SELECT daily_provider_calls,max_usage_tokens,max_output_tokens,provider_timeout_ms,turn_timeout_ms FROM ai_config WHERE id=1');
  const [columns] = await conn.execute("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_user_preference'");
  const required = ['daily_provider_calls', 'max_usage_tokens', 'max_output_tokens', 'provider_timeout_ms', 'turn_timeout_ms'];
  if (!rows[0] || required.some(key => rows[0][key] == null || !columns.some(column => column.COLUMN_NAME === key))) throw new Error('Budget migration verification failed');
  await conn.query('CREATE TABLE IF NOT EXISTS _migrations (filename VARCHAR(255) PRIMARY KEY, applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB');
  await conn.execute('INSERT IGNORE INTO _migrations (filename) VALUES (?)', [FILE]);
  return { migration: FILE, defaults: rows[0], userColumns: required };
}
if (require.main === module) {
  const target = process.argv[2], turnOnly = process.argv[3] === '--turn-call-limits';
  if (!target || !/^[a-zA-Z0-9_]+$/.test(target) || (process.argv[3] && !turnOnly) || process.argv.length > 4) {
    console.error('Usage: node tools/ai-budget-settings-migrate.js <explicit_database_name> [--turn-call-limits]'); process.exitCode = 1;
  } else {
    require('dotenv').config({ quiet: true });
    (async () => {
      const conn = await require('mysql2/promise').createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306),
        user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: target, connectTimeout: 5000 });
      try { console.log(JSON.stringify({ database: target, ...await (turnOnly ? applyTurnCallLimitsMigration(conn) : applyBudgetSettingsMigration(conn)) })); }
      finally { await conn.end(); }
    })().catch(error => { console.error(JSON.stringify({ failed: true, code: error.code || error.name })); process.exitCode = 1; });
  }
}
module.exports = { applyBudgetSettingsMigration, applyTurnCallLimitsMigration };
