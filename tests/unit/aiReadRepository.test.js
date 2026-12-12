jest.mock('mysql2/promise', () => ({ createPool: jest.fn() }));
const mysql = require('mysql2/promise');
const { createReadRepository } = require('../../src/modules/ai/service/query/readRepository');

describe('AI repository: SQL is fixed, scoped and read-only', () => {
  let connection, pool;
  beforeEach(() => {
    connection = { query: jest.fn().mockResolvedValue([]), beginTransaction: jest.fn().mockResolvedValue(),
      execute: jest.fn().mockResolvedValue([[{ income: '1.00', expense: '2.00', count: 1 }]]),
      rollback: jest.fn().mockResolvedValue(), release: jest.fn() };
    pool = { getConnection: jest.fn().mockResolvedValue(connection), end: jest.fn() };
    mysql.createPool.mockReturnValue(pool);
  });
  test('summary uses read-only transaction, owner-bound SELECTs, no writable fallback', async () => {
    const repo = createReadRepository({ user: 'readonly' });
    await repo.summary('current_user', { startDate: '2026-11-01', endDate: '2026-11-05' });
    expect(connection.query).toHaveBeenCalledWith('SET TRANSACTION READ ONLY');
    expect(connection.query.mock.invocationCallOrder[0]).toBeLessThan(connection.beginTransaction.mock.invocationCallOrder[0]);
    for (const [statement, params] of connection.execute.mock.calls) {
      expect(statement.sql.trim()).toMatch(/^SELECT\b/i);
      expect(statement.sql).toContain('a.user_id = ?');
      expect(statement.sql).toContain('a.reversed_id IS NULL');
      expect(statement.sql).toContain("a.category_id <> 'CATEGORY_REPAY'");
      expect(params[0]).toBe('current_user');
      expect(statement.sql).not.toContain('current_user');
    }
    expect(connection.rollback).toHaveBeenCalled();
    expect(connection.release).toHaveBeenCalled();
    expect(mysql.createPool).toHaveBeenCalledWith(expect.objectContaining({ multipleStatements: false, user: 'readonly' }));
  });
  test('candidate output never selects full card or security fields', async () => {
    connection.execute.mockResolvedValue([[]]);
    await createReadRepository({}).choices('user_a');
    for (const [statement, params] of connection.execute.mock.calls) {
      expect(statement.sql).not.toMatch(/SELECT\s+\*|card_bin|password|aes_key|token/i);
      expect(statement.sql).toContain('user_id = ?');
      expect(params).toEqual(['user_a']);
    }
    const [statement] = connection.execute.mock.calls.find(([value]) => value.sql.includes('FROM card_base'));
    expect(statement.sql).toContain("last4_no REGEXP '^[0-9]{1,4}$'");
    expect(statement.sql).toContain('AS tail');
  });
  test('choices exclude special categories and select only normal owned accounts', async () => {
    const ordinary = [{ id: 'food', name: '餐饮', type: 'expense' }, { id: 'profit', name: '投资收益', type: 'income' }];
    const cards = [{ id: 'normal', name: '日常账户', type: 'debit', status: '正常' },
      { id: 'lost', name: '挂失账户', type: 'debit', status: '挂失' },
      { id: 'closed', name: '注销账户', type: 'credit', status: '注销' }];
    connection.execute.mockImplementation(async statement => {
      if (statement.sql.includes('FROM bus_category')) return [[...ordinary,
        { id: 'installment', name: '重命名分类', type: 'expense' },
        { id: 'initial', name: '初始化余额', type: 'income' },
        { id: 'move', name: '转账', type: 'expense' }]];
      const selected = statement.sql.includes("status = '正常'") ? cards.filter(card => card.status === '正常') : cards;
      return [selected.map(({ status, ...card }) => card)];
    });
    const result = await createReadRepository({ user: 'readonly' }).choices('owner');
    expect(result.categories).toEqual(ordinary);
    expect(result.accounts).toEqual([{ id: 'normal', name: '日常账户', type: 'debit' }]);
    const [statement, params] = connection.execute.mock.calls.find(([statement]) => statement.sql.includes('FROM card_base'));
    expect(statement.sql).toContain('user_id = ?');
    expect(params).toEqual(['owner']);
  });
  // 2026-11-25 复查 N2 + 第三轮审计 P2：超限判定统一按**原始行数**（两侧一致），
  // 避免「过滤后不超 → 静默截断」与「一侧过滤前、一侧过滤后 → 选得到却 409」。
  test('choices: 502 raw categories (incl. special ones) → AI_SCOPE_TOO_LARGE（不静默截断）', async () => {
    const rows = Array.from({ length: 501 }, (_, index) => ({ id: `c${index}`, name: `分类${index}`, type: 'expense' }));
    rows.push({ id: 'move', name: '转账', type: 'expense' });
    connection.execute.mockImplementation(async statement =>
      [statement.sql.includes('FROM bus_category') ? rows : []]);
    const repo = createReadRepository({ user: 'readonly' });
    await expect(repo.choices('owner')).rejects.toMatchObject({ code: 'AI_SCOPE_TOO_LARGE' });
  });
  test('choices: 501 raw categories → 正常返回（窗口内）', async () => {
    const rows = Array.from({ length: 501 }, (_, index) => ({ id: `c${index}`, name: `分类${index}`, type: 'expense' }));
    connection.execute.mockImplementation(async statement =>
      [statement.sql.includes('FROM bus_category') ? rows : []]);
    const repo = createReadRepository({ user: 'readonly' });
    const result = await repo.choices('owner');
    expect(result.categories).toHaveLength(501);
  });
  test('choices: 502 ordinary categories exceed the dictionary limit -> AI_SCOPE_TOO_LARGE', async () => {
    const rows = Array.from({ length: 502 }, (_, index) => ({ id: `c${index}`, name: `分类${index}`, type: 'expense' }));
    connection.execute.mockImplementation(async statement =>
      [statement.sql.includes('FROM bus_category') ? rows : []]);
    const repo = createReadRepository({ user: 'readonly' });
    await expect(repo.choices('owner')).rejects.toMatchObject({ code: 'AI_SCOPE_TOO_LARGE' });
  });
  test('choices: 101 deduped accounts exceed the account window -> AI_SCOPE_TOO_LARGE', async () => {
    const accounts = Array.from({ length: 101 }, (_, index) =>
      ({ id: `a${index}`, name: `日常账户${index}`, type: 'debit' }));
    connection.execute.mockImplementation(async statement =>
      [statement.sql.includes('FROM card_base') ? accounts : []]);
    const repo = createReadRepository({ user: 'readonly' });
    await expect(repo.choices('owner')).rejects.toMatchObject({ code: 'AI_SCOPE_TOO_LARGE' });
  });
  test('database failure rolls back and releases, suppresses internal error details', async () => {
    connection.execute.mockRejectedValue(new Error('password=private; SQL internal detail'));
    await expect(createReadRepository({}).summary('a', { startDate: '2026-11-01', endDate: '2026-11-05' }))
      .rejects.toMatchObject({ code: 'AI_READ_FAILED' });
    expect(connection.rollback).toHaveBeenCalled();
    expect(connection.release).toHaveBeenCalled();
  });
  test('query cannot proceed if database refuses read-only transaction', async () => {
    connection.query.mockRejectedValue(new Error('read only not supported'));
    await expect(createReadRepository({}).choices('a')).rejects.toMatchObject({ code: 'AI_READ_FAILED' });
    expect(connection.execute).not.toHaveBeenCalled();
  });
  test('legacy evidence keeps unvalued sums, original amounts and unknown currencies instead of fabricating zero or CNY', async () => {
    connection.execute.mockImplementation(async ({ sql }) => {
      if (sql.includes('AS income')) return [[{ income: null, expense: null, count: 2, unpricedCount: '2' }]];
      if (sql.includes('GROUP BY')) return [[{ direction: 0, category: '餐饮', amount: null, count: 1, unpricedCount: '1' }]];
      if (sql.includes('DATE_FORMAT')) return [[{ date: '2026-11-06', direction: 0, amount: '100.0000', currency: null, amountCNY: null, category: '餐饮', remark: '' }]];
      return [[{ count: 2, unpricedCount: '2' }]];
    });
    const repo = createReadRepository({ user: 'readonly' }), range = { startDate: '2026-11-01', endDate: '2026-11-06' };
    const sum = await repo.summary('owner', range);
    expect(sum).toMatchObject({ income: null, expense: null, unpricedCount: '2', incomplete: true,
      categories: [expect.objectContaining({ amount: null, incomplete: true })] });
    const detail = await repo.transactions('owner', { ...range, limit: 10, offset: 0 });
    expect(detail).toMatchObject({ unpricedCount: '2', incomplete: true,
      rows: [expect.objectContaining({ amount: '100.0000', currency: null, amountCNY: null })] });
  });
  test('account candidates never collapse into duplicate names for the check-card dropdown', async () => {
    connection.execute.mockImplementation(async ({ sql }) => sql.includes('FROM bus_category') ? [[]]
      : [[{ id: 'a', name: '测试银行 1234', type: 'debit', tail: '1234' },
        { id: 'b', name: '测试银行 1234', type: 'debit', tail: '1234' },
        { id: 'c', name: '测试银行 5678', type: 'debit', tail: '5678' }]]);
    const { accounts } = await createReadRepository({}).choices('owner');
    expect(accounts.map(row => row.name)).toEqual(['测试银行 1234', '测试银行 1234（2）', '测试银行 5678']);
    const [statement] = connection.execute.mock.calls.find(([value]) => value.sql.includes('FROM card_base'));
    expect(statement.sql).toContain('TRIM(CONCAT(');
    expect(statement.sql).not.toContain("'未命名账户'");
  });
});
