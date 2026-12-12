const { createPreviewStore } = require('../../src/modules/ai/service/query/analysisPreviews');

// 2026-11-15（域3 复现）：account-balances 实际输出 bankName/tail，
// 预览白名单漏列这两列时，「列出截止目前账户余额总览」直接报 AI_PREVIEW_INVALID。
function accountSnapshot(columns) {
  return {
    scope: { domains: ['account'], startDate: '2026-11-01', endDate: '2026-11-15' },
    asOf: '2026-11-15',
    datasets: [{
      datasetId: 'account-balances', domain: 'account', title: '账户余额快照',
      columns,
      rows: [{ name: '工资储蓄卡', type: 'debit', balance: '1234.56', currency: 'CNY',
        updatedAt: '2026-11-10 12:00:00', bankName: '招商银行', tail: '6001' }],
    }],
    choices: { cards: [], categories: [], funds: [], todos: [], fixedAssets: [] },
  };
}

const columns = [
  { key: 'name', label: '账户', type: 'text' },
  { key: 'type', label: '账户类型', type: 'text' },
  { key: 'balance', label: '余额', type: 'money' },
  { key: 'currency', label: '币种', type: 'text' },
  { key: 'updatedAt', label: '最后保存时间', type: 'text' },
  { key: 'bankName', label: '银行', type: 'text' },
  { key: 'tail', label: '尾号', type: 'text' },
];

function store() {
  return createPreviewStore({ executor: { execute: jest.fn(async () => ({ affectedRows: 1 })) }, now: () => Date.now() });
}

test('账户余额数据集含银行名与尾号时可以正常生成预览', async () => {
  const snapshot = accountSnapshot(columns);
  const result = await store().prepare('owner-1', { message: '列出截止目前账户余额总览。包含所有账户的余额',
    scope: snapshot.scope, snapshot });
  expect(result.previewId).toMatch(/^[0-9a-f-]{36}$/);
  expect(result.datasets[0].columns.map(column => column.key)).toEqual(['name', 'type', 'balance', 'currency', 'updatedAt', 'bankName', 'tail']);
  expect(result.datasets[0].rows[0].bankName).toBe('招商银行');
  expect(result.datasets[0].rows[0].tail).toBe('6001');
});

test('白名单之外的列仍然被拒绝', async () => {
  const snapshot = accountSnapshot([...columns, { key: 'secretColumn', label: '内部列', type: 'text' }]);
  await expect(store().prepare('owner-1', { message: '账户余额', scope: snapshot.scope, snapshot }))
    .rejects.toThrow(expect.objectContaining({ code: 'AI_PREVIEW_INVALID' }));
});