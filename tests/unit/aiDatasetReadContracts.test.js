'use strict';
const { DATASET_CAPABILITIES, getDatasetCapability } = require('../../src/modules/ai/service/query/datasetCapabilities');
const { READ_CONTRACT_VERSION, VALUE_BASES, CURRENCY_BASES, EVIDENCE_ROLES, getDatasetReadContract,
  datasetReadContracts, queryPolicyText, assertDatasetReadContracts } = require('../../src/modules/ai/service/query/datasetReadContracts');
const ids = Object.keys(DATASET_CAPABILITIES);
const text = id => { const c = getDatasetReadContract(id); return [c.countGrain, c.amountMeaning, ...c.limitations].join(' '); };
test.each(ids)('%s has a versioned JSON-only contract consistent with the actual registry', id => {
  const c = getDatasetReadContract(id), capability = getDatasetCapability(id);
  expect(c).toEqual(JSON.parse(JSON.stringify(c)));
  expect(c).toMatchObject({ version: READ_CONTRACT_VERSION, datasetId: id, domain: capability.domain,
    dateSemantics: capability.datePolicy.semantics, allowedEvidenceRoles: ['query', 'calculation'] });
  expect(Object.keys(c).sort()).toEqual(['version', 'datasetId', 'domain', 'dateSemantics', 'valueBasis', 'currencyBasis',
    'countGrain', 'amountMeaning', 'limitations', 'allowedEvidenceRoles'].sort());
  expect(VALUE_BASES).toContain(c.valueBasis); expect(CURRENCY_BASES).toContain(c.currencyBasis);
  expect(c.limitations.every(note => typeof note === 'string' && note.trim())).toBe(true);
  expect(text(id)).toContain('目录不授予读取权限'); expect(text(id)).toContain('不是观测查询证据');
  expect(text(id)).toContain('计算继承输入性质'); expect(text(id)).toContain('缺记录不等于现实值为零');
});
test('catalog covers all 24 actual entries in registry order and date split is exactly 15/8/1', () => {
  expect(ids).toHaveLength(24); expect(datasetReadContracts().map(c => c.datasetId)).toEqual(ids);
  const counts = {}; datasetReadContracts().forEach(c => { counts[c.dateSemantics] = (counts[c.dateSemantics] || 0) + 1; });
  expect(counts).toEqual({ 'date-range': 15, 'saved-state': 8, 'mixed-plan-state': 1 });
  expect(assertDatasetReadContracts()).toBe(true);
});
test('currency declarations follow published reader fields, never memory or implicit money defaults', () => {
  // 2026-11-16（能力开放）：card-transactions 与 finance-transactions 同源（account 表逐笔），
  // 因此同样是 row 币种口径（原币字段 + 折算列），不是隐式 CNY。
  const row = ['finance-transactions', 'account-balances', 'card-repayments', 'asset-composition', 'card-transactions'];
  const normalized = ['finance-monthly', 'finance-categories', 'finance-daily', 'card-monthlyConsumption'];
  const none = ['card-counts', 'todo-events'];
  for (const id of ids) expect(getDatasetReadContract(id).currencyBasis).toBe(row.includes(id) ? 'row'
    : normalized.includes(id) ? 'CNY-normalized' : none.includes(id) ? 'not-applicable' : 'unverified-saved');
});
test.each(['unknown', '__proto__', 'constructor', '', null, 1, {}, ['budget-plans']])('unknown selector %p fails closed', id => {
  expect(getDatasetReadContract(id)).toBeUndefined(); expect(queryPolicyText(id)).toBe('');
  expect(datasetReadContracts(['budget-plans', id])).toEqual([]);
});
test('server selection is explicit, canonical and all-or-none without mutating input', () => {
  const selection = Object.freeze(['fund-history', 'budget-plans', 'fund-history']);
  expect(datasetReadContracts(selection).map(c => c.datasetId)).toEqual(['budget-plans', 'fund-history']);
  expect(datasetReadContracts([])).toEqual([]);
  for (const invalid of [null, 'budget-plans', {}, { ids: ['budget-plans'] }]) expect(datasetReadContracts(invalid)).toEqual([]);
});
test('fresh clones, arrays and exported enums are recursively frozen and cannot mutate future calls', () => {
  const a = datasetReadContracts(), b = datasetReadContracts(); expect(a).not.toBe(b); expect(a[0]).not.toBe(b[0]);
  expect(a[0].limitations).not.toBe(b[0].limitations);
  const frozen = value => { if (value && typeof value === 'object') { expect(Object.isFrozen(value)).toBe(true); Object.values(value).forEach(frozen); } };
  frozen(a); frozen(getDatasetReadContract('budget-plans')); [VALUE_BASES, CURRENCY_BASES, EVIDENCE_ROLES].forEach(frozen);
  expect(() => { a[0].currencyBasis = 'forged'; }).toThrow(TypeError);
  expect(() => { a[0].limitations.push('forged'); }).toThrow(TypeError); expect(() => a.pop()).toThrow(TypeError);
  expect(datasetReadContracts()).toEqual(b); expect(queryPolicyText('budget-plans', 'provider policy')).not.toContain('provider policy');
});
test.each(['missing', 'extra', 'domain', 'date', 'value', 'currency', 'role', 'version'])('self-check rejects %s drift rather than silently omitting', mutation => {
  const registry = structuredClone(DATASET_CAPABILITIES), contracts = Object.fromEntries(datasetReadContracts().map(c => [c.datasetId, structuredClone(c)]));
  const c = contracts['budget-plans'];
  if (mutation === 'missing') delete contracts['budget-plans'];
  if (mutation === 'extra') registry.newDataset = structuredClone(registry['budget-plans']);
  if (mutation === 'domain') c.domain = 'finance'; if (mutation === 'date') c.dateSemantics = 'saved-state';
  if (mutation === 'value') c.valueBasis = 'bank-deposit'; if (mutation === 'currency') c.currencyBasis = 'CNY-assumed';
  if (mutation === 'role') c.allowedEvidenceRoles.push('receipt'); if (mutation === 'version') c.version = 0;
  expect(() => assertDatasetReadContracts({ registry, contracts })).toThrow('AI dataset read contract inconsistent');
});
test('budget plan_date and manually registered used_amount cannot become actual consumption', () => {
  expect(getDatasetReadContract('budget-plans')).toMatchObject({ valueBasis: 'plan', currencyBasis: 'unverified-saved' });
  for (const phrase of ['plan_date', 'used_amount手动登记', '不是实际流水消费', 'ROUND(budget_amount-used_amount,2)']) expect(text('budget-plans')).toContain(phrase);
});
test('fund history preserves daily profit, principal delta, signed four places and legacy conversion without false net-value labels', () => {
  for (const phrase of ['net_value是登记日收益增量', 'market_val是本金增量', '四位保留正负', '不是单位净值或每日市值',
    'ABS(net_value)>ABS(invest)*0.5', 'profit=net_value-invest、capitalDelta=0', '不补缺失日期']) expect(text('fund-history')).toContain(phrase);
  expect(getDatasetReadContract('fund-history').currencyBasis).toBe('unverified-saved'); expect(text('fund-holdings')).toContain('不是行情市值');
});
test('salary registration is not deposit evidence and current rules do not reconstruct historical wages', () => {
  expect(getDatasetReadContract('work-salary').valueBasis).toBe('registered-income');
  for (const phrase of ['不是银行到账', '不用当前work-rules重建历史工资']) expect(text('work-salary')).toContain(phrase);
  expect(text('work-rules')).toContain('没有历史规则快照'); expect(text('work-rules')).toContain('月补贴不按日计入');
});
test('asset stock is never summed across periods, unverified totals cannot yield a currency-proven difference or real appraisal', () => {
  for (const id of ['asset-snapshots', 'asset-registers']) { expect(text(id)).toContain('不能跨日期求和'); expect(getDatasetReadContract(id).currencyBasis).toBe('unverified-saved'); }
  expect(text('asset-comparison')).toContain('netDifference固定空值'); expect(text('fixedAsset-saved')).toContain('不是实时市场估值或真实评估');
  expect(getDatasetReadContract('asset-composition').currencyBasis).toBe('row');
});
test('card counts, pooled limits, next-repay configuration, bills and consumption keep distinct meanings', () => {
  for (const phrase of ['每行一个卡片类型', '类型数量不等于消费笔数或消费活跃卡数量', '不能直接作消费占比分母', '不是成员逐卡额度求和']) expect(text('card-counts')).toContain(phrase);
  expect(text('card-cards')).toContain('不证明欠款或已安排还款'); expect(text('card-bills')).toContain('跨月待还不能相加当总欠款');
  expect(text('card-pools')).toContain('额度按池计一次'); expect(text('card-monthlyConsumption')).toContain('sourceCurrencies才是原币证据');
  expect(getDatasetReadContract('card-repayments').currencyBasis).toBe('row'); expect(text('card-repayments')).toContain('明确发布currency=CNY');
});
test('installment current configuration plus bounded period states never establishes actual flow or known zero', () => {
  expect(getDatasetReadContract('installment-plans').dateSemantics).toBe('mixed-plan-state');
  for (const phrase of ['前120个键', 'entered不独立证明实际流水', '异常状态归unknown', '缺失/损坏状态不证明零期次']) expect(text('installment-plans')).toContain(phrase);
});
