const { createPreferenceStore } = require('../../src/modules/ai/service/memory/preferences');
const { applyContextSummaryMigration } = require('../../tools/ai-context-summary-migrate');

// 2026-11-17：上下文摘要开关（用户拍板「开，然后这个开关写进设置里 由数据库提供存储变更状态
// 然后前端的设置-AI个性化里提供这个开关」）。
describe('preference store third flag', () => {
  test('set 三态合并：只传 contextSummary 不动思考与联网', async () => {
    const store = createPreferenceStore();
    await store.set('u1', true, true);
    await store.set('u1', undefined, undefined, true);
    expect(store.getFlags('u1')).toEqual({ thinking: true, webSearch: true, contextSummary: true });
    await store.set('u1', undefined, undefined, false);
    expect(store.getFlags('u1')).toEqual({ thinking: true, webSearch: true, contextSummary: false });
  });

  test('未设置的旗标是 undefined（区分显式 false），旧旗标维持既有语义', async () => {
    const store = createPreferenceStore();
    await store.set('u2', true);
    expect(store.getFlags('u2')).toEqual({ thinking: true, webSearch: false, contextSummary: undefined });
  });

  test('先设后关再只更新思考：摘要保持本人显式值', async () => {
    const store = createPreferenceStore();
    await store.set('u5', true, false, true);
    await store.set('u5', false);
    expect(store.getFlags('u5')).toEqual({ thinking: false, webSearch: false, contextSummary: true });
  });
});

describe('preference persistence', () => {
  test('新库：三列写入', async () => {
    const calls = [];
    const executor = { execute: jest.fn(async sql => { calls.push(sql);
      if (String(sql).startsWith('SELECT user_id')) return [[{ user_id: 'u3', thinking_enabled: 1, web_search_enabled: 0,
        context_summary_model_enabled: null }]];
      return [{ affectedRows: 1 }]; }) };
    const store = createPreferenceStore({ executor });
    await store.set('u3', true, false, true);
    const insert = calls.find(sql => String(sql).includes('INSERT INTO ai_user_preference'));
    expect(insert).toContain('context_summary_model_enabled');
    expect(executor.execute.mock.calls.find(([sql]) => sql === insert)[1]).toEqual(['u3', 1, 0, 1]);
  });

  test('老库：缺列时读取回落两列，写入退回两列', async () => {
    const calls = [];
    let insertTried = false;
    const executor = { execute: jest.fn(async sql => { calls.push(sql);
      if (String(sql).includes('context_summary_model_enabled')) {
        // 读取与写入的「带新列」版本各失败一次（列不存在），退回旧形状。
        if (String(sql).startsWith('SELECT user_id') || insertTried === false && String(sql).includes('INSERT'))
          throw Object.assign(new Error('Unknown column'), { code: 'ER_BAD_FIELD_ERROR' });
        insertTried = true;
        throw Object.assign(new Error('Unknown column'), { code: 'ER_BAD_FIELD_ERROR' });
      }
      if (String(sql).startsWith('SELECT user_id')) return [[{ user_id: 'u4', thinking_enabled: 0, web_search_enabled: 1 }]];
      return [{ affectedRows: 1 }];
    }) };
    const store = createPreferenceStore({ executor });
    await store.set('u4', false, true, true);
    const inserts = calls.filter(sql => String(sql).includes('INSERT INTO ai_user_preference'));
    expect(inserts).toHaveLength(2);
    expect(inserts[0]).toContain('context_summary_model_enabled');
    expect(inserts[1]).not.toContain('context_summary_model_enabled');
    expect(executor.execute.mock.calls.find(([sql]) => sql === inserts[1])[1]).toEqual(['u4', 0, 1]);
  });
});

describe('migration', () => {
  function conn() {
    let metaQueries = 0;
    return {
      execute: jest.fn(async sql => {
        const text = String(sql);
        // information_schema 查询出现两次：执行前（无新列）、执行后（有新列）。
        if (text.startsWith('SELECT TABLE_NAME')) {
          metaQueries += 1;
          return [metaQueries === 1
            ? [{ TABLE_NAME: 'ai_config', COLUMN_NAME: 'daily_provider_calls' },
               { TABLE_NAME: 'ai_user_preference', COLUMN_NAME: 'thinking_enabled' }]
            : [{ TABLE_NAME: 'ai_config', COLUMN_NAME: 'daily_provider_calls' },
               { TABLE_NAME: 'ai_config', COLUMN_NAME: 'context_summary_model_enabled' },
               { TABLE_NAME: 'ai_user_preference', COLUMN_NAME: 'thinking_enabled' },
               { TABLE_NAME: 'ai_user_preference', COLUMN_NAME: 'context_summary_model_enabled' }]];
        }
        if (text.includes('SELECT context_summary_model_enabled FROM ai_config')) return [[{ context_summary_model_enabled: 1 }]];
        if (text.startsWith('SELECT user_id')) return [[{ user_id: 'u1', context_summary_model_enabled: null }]];
        return [{ affectedRows: 1 }];
      }),
      query: jest.fn(async sql => { if (/^ALTER TABLE/.test(String(sql))) return [[]]; return [[]]; }),
    };
  }

  test('adds the columns idempotently and turns the site default on without touching user rows', async () => {
    const connection = conn();
    const out = await applyContextSummaryMigration(connection);
    expect(out.columnExistedBefore).toBe(false);
    expect(out.siteDefault).toBe(1);
    expect(out.userOverrides).toBe(0);
    const alters = connection.query.mock.calls.filter(([sql]) => String(sql).startsWith('ALTER TABLE')).map(([sql]) => sql);
    console.log('ALTERS=' + JSON.stringify(alters.map(s => String(s).slice(0, 70))));
    expect(alters).toHaveLength(2);
    expect(alters.every(sql => sql.includes('context_summary_model_enabled'))).toBe(true);
    // 站点默认的 UPDATE 与 ALTER 一样走 conn.query。
    expect(connection.query.mock.calls.some(([sql]) => /UPDATE ai_config SET context_summary_model_enabled = 1/.test(String(sql)))).toBe(true);
    expect(connection.execute.mock.calls.some(([sql]) => String(sql).includes('INSERT IGNORE INTO _migrations'))).toBe(true);
  });

  test('an unexpected migration failure fails loudly', async () => {
    const connection = { execute: jest.fn().mockRejectedValue(new Error('db down')), query: jest.fn() };
    await expect(applyContextSummaryMigration(connection)).rejects.toThrow('db down');
  });
});