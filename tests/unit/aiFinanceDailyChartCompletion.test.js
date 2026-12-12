const gate = require('../../src/modules/ai/service/claims/queryEvidenceGate');

const today = '2026-11-15';
const scope = { startDate: '2026-11-01', endDate: '2026-11-15' };
const message = '11 月 1 号到今天每天的收支情况。以折线图的方式呈现给我，你没搞错吧？要折线图。';

function dailyDataset(overrides = {}) {
  const rows = [
    { date: '2026-11-01', income: '0.00', expense: '90.09', count: '3' },
    { date: '2026-11-15', income: '1000.00', expense: '108.97', count: '10' },
  ];
  const base = {
    datasetId: 'finance-daily', title: '收支每日汇总',
    columns: [{ key: 'date', label: '日期', type: 'date' }, { key: 'income', label: '收入', type: 'money' },
      { key: 'expense', label: '支出', type: 'money' }, { key: 'count', label: '笔数', type: 'number' }],
    rows,
    summary: { income: '9500.00', expense: '6051.08', count: 63 },
    queryMeta: { version: 1, queryId: 'q_daily0123456789abcdef01234567', datasetId: 'finance-daily',
      requestedScope: scope, effectiveScope: scope, filters: { direction: 'both', text: '' }, sort: 'dateDesc',
      matchedRowCount: 14, returnedRowCount: rows.length, sourceRecordCount: 63,
      rowsComplete: true, summaryComplete: true, rankingComplete: false, returnedDateRange: null,
      asOf: '2026-11-15T12:42:01.827Z' },
  };
  const merged = { ...base, ...overrides };
  merged.queryMeta = { ...base.queryMeta, ...(overrides.queryMeta || {}) };
  return merged;
}

function dailyTask(overrides = {}) {
  return { mode: 'query', subject: 'finance', metric: 'summary', targetDatasetId: 'finance-daily', scope,
    chartRequest: { type: 'line', metric: 'amount' }, comparisonScopes: [], querySort: 'dateDesc',
    cardTypes: [], requireFreshQuery: true, ...overrides };
}

function goalFor(task) {
  return { task, query: { direction: null, metric: 'summary', periodSource: 'current' }, text: message, constraints: {} };
}

function inputsFor(dataset) {
  return new Map([[dataset.queryMeta.queryId, { datasetId: 'finance-daily', startDate: scope.startDate,
    endDate: scope.endDate, direction: 'both', sort: 'dateDesc' }]]);
}

test('逐日收支图可以被服务端证明并给出日期横轴', () => {
  const dataset = dailyDataset();
  const task = dailyTask();
  const goals = [goalFor(task)];
  const queryInputs = inputsFor(dataset);
  expect(gate.knownFinanceChart(null, goals, [dataset], queryInputs, today))
    .toMatchObject({ datasetId: 'finance-daily', xKey: 'date', yKeys: ['income', 'expense'], type: 'line' });
  expect(gate.explicitQueriesComplete({ goals, taskContext: task, message, datasets: [dataset], queryInputs, today })).toBe(true);
});

test('模型自产的逐日图形状被服务端图表接管，横轴不是月份', () => {
  const dataset = dailyDataset();
  const task = dailyTask();
  const goals = [goalFor(task)];
  const queryInputs = inputsFor(dataset);
  const proposed = { datasetId: 'finance-daily', xKey: 'date', yKeys: ['income', 'expense'], type: 'line' };
  expect(gate.knownFinanceChart(proposed, goals, [dataset], queryInputs, today))
    .toMatchObject({ datasetId: 'finance-daily', xKey: 'date', yKeys: ['income', 'expense'] });
  expect(gate.knownFinanceChart({ ...proposed, xKey: 'month' }, goals, [dataset], queryInputs, today)).toBeNull();
});

test('范围、方向或覆盖不成立时逐日图仍然不成立', () => {
  const task = dailyTask();
  const goals = [goalFor(task)];
  const wrongScope = dailyDataset();
  wrongScope.queryMeta.effectiveScope = { startDate: '2026-11-01', endDate: '2026-11-01' };
  expect(gate.explicitQueriesComplete({ goals, taskContext: task, message, datasets: [wrongScope], queryInputs: inputsFor(wrongScope), today })).toBe(false);
  const wrongDirection = dailyDataset();
  wrongDirection.queryMeta.filters = { direction: 'expense', text: '' };
  expect(gate.explicitQueriesComplete({ goals, taskContext: task, message, datasets: [wrongDirection], queryInputs: inputsFor(wrongDirection), today })).toBe(false);
  const incomplete = dailyDataset();
  incomplete.queryMeta.rowsComplete = false;
  incomplete.queryMeta.matchedRowCount = null;
  expect(gate.explicitQueriesComplete({ goals, taskContext: task, message, datasets: [incomplete], queryInputs: inputsFor(incomplete), today })).toBe(false);
});

test('月度图表的既有口径不变', () => {
  const monthly = { datasetId: 'finance-monthly', title: '收支月度趋势',
    columns: [{ key: 'month', label: '月份', type: 'date' }, { key: 'income', label: '收入', type: 'money' },
      { key: 'expense', label: '支出', type: 'money' }],
    rows: [{ month: '2026-11', income: '9500.00', expense: '6051.08' }],
    summary: { income: '9500.00', expense: '6051.08', count: 63 },
    queryMeta: { version: 1, queryId: 'q_monthly0123456789abcdef0123456', datasetId: 'finance-monthly',
      requestedScope: scope, effectiveScope: scope, filters: { direction: 'both', text: '' }, sort: 'monthAsc',
      matchedRowCount: 1, returnedRowCount: 1, sourceRecordCount: 63, rowsComplete: true, summaryComplete: true,
      rankingComplete: false, returnedDateRange: null, asOf: '2026-11-15T12:42:01.827Z' } };
  const task = dailyTask({ targetDatasetId: 'finance-monthly', querySort: 'monthAsc' });
  const goals = [goalFor(task)];
  const queryInputs = new Map([[monthly.queryMeta.queryId, { datasetId: 'finance-monthly', startDate: scope.startDate,
    endDate: scope.endDate, direction: 'both', sort: 'monthAsc' }]]);
  expect(gate.knownFinanceChart(null, goals, [monthly], queryInputs, today))
    .toMatchObject({ datasetId: 'finance-monthly', xKey: 'month', yKeys: ['income', 'expense'] });
});