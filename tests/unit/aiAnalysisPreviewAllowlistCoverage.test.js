jest.mock('mysql2/promise', () => ({ createPool: jest.fn() }));
const mysql = require('mysql2/promise');
const { createBusinessReadRepository, DOMAINS } = require('../../src/modules/ai/service/business/businessRead');
const { FIELD_ALLOWLIST } = require('../../src/modules/ai/service/query/analysisPreviews');

// 2026-11-15（域6 复现）：「我的资产总览」授权后整轮报「分析预览数据格式无效，请重新选择范围」。
// 根因是 account-balances 的 bankName/tail 没在外发白名单里，逐列校验命中 invalid()，
// 而预览失败按仓库既有判定是终止级 —— 一旦某数据集漏列白名单，整轮连同已取到的数据一起作废。
// 本用例逐域断言真实数据列全部在白名单内：以后任何数据集新增列而忘了补白名单，这里立刻失败。
const now = () => new Date('2026-11-15T04:00:00Z');
const scope = { startDate: '2026-11-01', endDate: '2026-11-15' };
let conn;
beforeEach(() => {
  jest.clearAllMocks();
  conn = { query: jest.fn().mockResolvedValue(), beginTransaction: jest.fn().mockResolvedValue(),
    execute: jest.fn().mockResolvedValue([[]]), rollback: jest.fn().mockResolvedValue(), release: jest.fn() };
  mysql.createPool.mockReturnValue({ getConnection: jest.fn().mockResolvedValue(conn), end: jest.fn().mockResolvedValue() });
});

test('每个业务域读出的真实数据列都在外发白名单内', async () => {
  const repo = createBusinessReadRepository({ dbConfig: { user: 'ai_readonly' }, now });
  const missing = [];
  const seen = new Set();
  for (const domain of DOMAINS) {
    const result = await repo.query('owner-1', { ...scope, domains: [domain], message: '看看我的数据' });
    for (const dataset of result.datasets) {
      seen.add(dataset.datasetId);
      for (const column of dataset.columns) {
        if (!FIELD_ALLOWLIST[domain]?.includes(column.key)) missing.push(domain + '/' + dataset.datasetId + ':' + column.key);
      }
    }
  }
  expect(missing).toEqual([]);
  expect(seen.size).toBeGreaterThanOrEqual(10);
});

test('回收站口径下的固定资产列同样在白名单内', async () => {
  const repo = createBusinessReadRepository({ dbConfig: { user: 'ai_readonly' }, now });
  const result = await repo.query('owner-1', { ...scope, domains: ['fixedAsset'], message: '看看固定资产回收站' });
  const dataset = result.datasets.find(item => item.datasetId === 'fixedAsset-saved');
  expect(dataset).toBeTruthy();
  for (const column of dataset.columns) expect(FIELD_ALLOWLIST.fixedAsset).toContain(column.key);
});