// 021 运维迁移定向离线单测；绝不连接公共数据库。
jest.mock('mysql2/promise', () => ({ createConnection: jest.fn(() => { throw Error('Live SQL forbidden'); }) }));
const fs = require('fs');
const path = require('path');
const { applyTurnCallLimitsMigration } = require('../../tools/ai-budget-settings-migrate');
const { FILE, migrationPath, readSection } = require('../../tools/ai-migration-sections');
const NEW = ['max_provider_calls', 'max_tool_calls'];

function fixture({ existing = false, emptySite = false, site = {}, users, skipAdd, mutateInsert = false, ddlError } = {}) {
  const columns = new Map(['ai_config', 'ai_user_preference'].map(table => [table, new Set(existing ? NEW : [])]));
  const tables = {
    ai_config: [{ id: 1, daily_provider_calls: 2345, max_usage_tokens: 45678, max_output_tokens: '2048', provider_timeout_ms: 12000,
      turn_timeout_ms: 90000, history_tokens: 7654, search_daily_calls: 41, search_calls_used: 3, updated_at: 123,
      ...(existing ? { max_provider_calls: 9, max_tool_calls: 17 } : {}), ...site }],
    ai_user_preference: users || [{ user_id: 'old-owner', thinking_enabled: 1, web_search_enabled: 1, daily_provider_calls: 321,
      max_usage_tokens: 23456, max_output_tokens: '1024', provider_timeout_ms: 8000, turn_timeout_ms: 60000,
      ...(existing ? { max_provider_calls: 7, max_tool_calls: null } : {}) }]
  };
  if (emptySite) tables.ai_config = [];
  const ledger = new Set();
  const conn = {
    execute: jest.fn(async (sql, params) => {
      if (sql.includes('information_schema.COLUMNS')) return [[...columns].flatMap(([TABLE_NAME, fields]) => [...fields].map(COLUMN_NAME => ({ TABLE_NAME, COLUMN_NAME })))];
      if (sql.startsWith('SELECT ')) {
        const match = sql.match(/^SELECT (.+) FROM (ai_config|ai_user_preference)/);
        if (!match) throw Error(`Unexpected SELECT: ${sql}`);
        const keys = match[1].split(',').map(key => key.trim());
        return [tables[match[2]].map(row => Object.fromEntries(keys.map(key => [key, row[key]])))];
      }
      if (sql === 'INSERT IGNORE INTO _migrations (filename) VALUES (?)') { ledger.add(params[0]); return [{ affectedRows: 1 }]; }
      throw Error(`Unexpected execute: ${sql}`);
    }),
    query: jest.fn(async sql => {
      const alter = sql.match(/^ALTER TABLE (ai_config|ai_user_preference) ADD COLUMN (max_provider_calls|max_tool_calls)\b/);
      if (alter) {
        if (ddlError) throw Object.assign(Error('DDL denied'), { code: ddlError });
        const [, table, column] = alter;
        if (columns.get(table).has(column)) throw Object.assign(Error('duplicate column'), { code: 'ER_DUP_FIELDNAME' });
        if (skipAdd === `${table}.${column}`) return [{ affectedRows: 0 }];
        columns.get(table).add(column);
        for (const row of tables[table]) row[column] = table === 'ai_config' ? column === 'max_provider_calls' ? 5 : 8 : null;
        return [{ affectedRows: 0 }];
      }
      if (sql.startsWith('INSERT IGNORE INTO ai_config')) {
        if (!tables.ai_config.length) tables.ai_config.push({ id: 1, max_provider_calls: 5, max_tool_calls: 8 });
        if (mutateInsert) tables.ai_user_preference[0].max_provider_calls = 8;
        return [{ affectedRows: 0 }];
      }
      if (sql.startsWith('CREATE TABLE IF NOT EXISTS _migrations')) return [{ affectedRows: 0 }];
      throw Error(`Unexpected query: ${sql}`);
    })
  };
  return { conn, tables, columns, ledger };
}
afterEach(() => jest.restoreAllMocks());

test('legacy five-field values and flags survive 021; duplicate-column retries are idempotent and ledger has only 021', async () => {
  const f = fixture(), original = structuredClone(f.tables);
  for (let index = 0; index < 2; index++) {
    expect(await applyTurnCallLimitsMigration(f.conn)).toMatchObject({ migration: FILE, defaults: { max_provider_calls: 5, max_tool_calls: 8 } });
    expect(f.tables.ai_config[0]).toEqual({ ...original.ai_config[0], max_provider_calls: 5, max_tool_calls: 8 });
    expect(f.tables.ai_user_preference[0]).toEqual({ ...original.ai_user_preference[0], max_provider_calls: null, max_tool_calls: null });
  }
  expect([...f.ledger]).toEqual([FILE]);
  const sql = f.conn.query.mock.calls.map(call => call[0]);
  expect(sql.filter(value => value.startsWith('ALTER TABLE'))).toHaveLength(8);
  expect(sql.some(value => /^UPDATE|\bDROP\b|020_|ADD COLUMN daily_provider_calls/.test(value))).toBe(false);
});

test('new-column schema with no singleton row can initialize defaults without falsely claiming old settings changed', async () => {
  const f = fixture({ existing: true, emptySite: true });
  await expect(applyTurnCallLimitsMigration(f.conn)).resolves.toMatchObject({ migration: FILE, defaults: { max_provider_calls: 5, max_tool_calls: 8 } });
  expect([...f.ledger]).toEqual([FILE]);
});

test.each([{ max_provider_calls: 20, max_tool_calls: 50 }, { max_provider_calls: 1, max_tool_calls: 1 }, { max_provider_calls: null, max_tool_calls: null }])('existing nondefaults/NULL stay unchanged: %j', async site => {
  const f = fixture({ existing: true, site }), before = structuredClone(f.tables);
  await applyTurnCallLimitsMigration(f.conn);
  await applyTurnCallLimitsMigration(f.conn);
  expect(f.tables).toEqual(before);
  expect([...f.ledger]).toEqual([FILE]);
});

test.each([{ max_provider_calls: 0 }, { max_provider_calls: 21 }, { max_provider_calls: 1.5 }, { max_provider_calls: 'invalid' }, { max_tool_calls: 0 }, { max_tool_calls: 51 }])('invalid site range is not registered: %j', async site => {
  const f = fixture({ existing: true, site }), before = structuredClone(f.tables);
  await expect(applyTurnCallLimitsMigration(f.conn)).rejects.toThrow('defaults invalid');
  expect(f.ledger.size).toBe(0);
  expect(f.tables).toEqual(before);
});

test('missing post-DDL column and nonduplicate DDL permission errors are not registered', async () => {
  const missing = fixture({ skipAdd: 'ai_user_preference.max_tool_calls' });
  await expect(applyTurnCallLimitsMigration(missing.conn)).rejects.toThrow('columns missing');
  expect(missing.ledger.size).toBe(0);
  const denied = fixture({ ddlError: 'ER_TABLEACCESS_DENIED_ERROR' });
  await expect(applyTurnCallLimitsMigration(denied.conn)).rejects.toMatchObject({ code: 'ER_TABLEACCESS_DENIED_ERROR' });
  expect(denied.ledger.size).toBe(0);
});

test('existing new values changing during migration fail verification before ledger registration', async () => {
  const f = fixture({ existing: true, mutateInsert: true });
  await expect(applyTurnCallLimitsMigration(f.conn)).rejects.toThrow('changed existing settings');
  expect(f.ledger.size).toBe(0);
});

test.each([
  'DROP TABLE ai_user_preference;',
  'UPDATE ai_config SET daily_provider_calls=1;',
  'ALTER TABLE ai_provider_profile ADD COLUMN max_tool_calls INT;',
  'ALTER TABLE ai_config ADD COLUMN daily_provider_calls INT;'
])('strict scope refuses unrelated SQL before executing it: %s', async injected => {
  const actualRead = fs.readFileSync;
  jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) =>
    path.resolve(file) === migrationPath() ? `-- @@section 021\n${injected}\n` : actualRead(file, ...args));
  const f = fixture();
  await expect(applyTurnCallLimitsMigration(f.conn)).rejects.toThrow('Unexpected turn budget migration scope');
  expect(f.conn.query).not.toHaveBeenCalled();
  expect(f.ledger.size).toBe(0);
});

test('018 合并迁移的 021 段只含四条预算 ADD COLUMN 与非覆盖式单行初始化', () => {
  const statements = readSection('021');
  expect(statements).toHaveLength(5);
  expect(statements.slice(0, 4).map(sql => sql.match(/^ALTER TABLE (ai_config|ai_user_preference) ADD COLUMN (max_provider_calls|max_tool_calls)\b/).slice(1).join('.')).sort())
    .toEqual(['ai_config.max_provider_calls', 'ai_config.max_tool_calls', 'ai_user_preference.max_provider_calls', 'ai_user_preference.max_tool_calls']);
  expect(statements.at(-1)).toMatch(/^INSERT IGNORE INTO ai_config \(id, updated_at\) VALUES \(1,/);
});
