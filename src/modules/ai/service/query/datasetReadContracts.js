'use strict';
// Static read meaning only. SQL, authorization, observed evidence and completeness stay with existing readers/gates.
const { DATASET_CAPABILITIES, getDatasetCapability } = require('./datasetCapabilities');
const READ_CONTRACT_VERSION = 1;
const VALUE_BASES = Object.freeze(['recorded-flow', 'saved-snapshot', 'plan', 'configuration', 'schedule', 'registered-income', 'registered-delta', 'registered-summary', 'saved-comparison', 'mixed-plan-state']);
const CURRENCY_BASES = Object.freeze(['row', 'CNY-normalized', 'unverified-saved', 'not-applicable']);
const EVIDENCE_ROLES = Object.freeze(['query', 'calculation']);
const DATE_NOTES = Object.freeze({ 'date-range': '日期范围按本数据集的交易、工作、计划、登记或发生日期解释，不代表期间内所有现实活动。',
  'saved-state': '读取目前保存状态；请求日期不能重建历史状态，保存时间不等于实时核验时间。',
  'mixed-plan-state': '计划配置读取当前保存值，仅期次状态按请求月份窗口读取；不是历史配置快照。' });
const COMMON = Object.freeze(['目录不授予读取权限，不扩大现有服务端授权或数据源。',
  '目录不是观测查询证据，不能标记已查询、全量或排名完成；范围、粒度、分页及asOf以实际queryMeta为准。',
  '计算继承输入性质、对象、日期、币种及粒度，不能把计划、配置或保存值升级为实际流水或执行回执；缺记录不等于现实值为零。',
  'query/calculation仅描述可承载用途，不授权全部数字或运算；无币种字段的保存金额不因默认值或旧记忆证明CNY。']);
const FLOW = ['剔除转账、信用卡还款、删除及冲正；原币CNY逐笔到分，已知外币按有效冻结汇率amount * exchange_rate / 100折人民币至分。',
  '无效币种或缺失/非正汇率未计金额，全部未定价时金额为空；未定价仍计来源笔数，不能称完整金额或完整最大值。'];
const STOCK = ['存量资产不能跨日期求和；月/年粒度仅取范围内每期最后一条匹配保存记录，并非保证自然期末快照。',
  '总额无币种字段，旧快照可能混币，不证明CNY，不重建余额或清算。'];
// Descriptions follow financeDatasetRead/financeQueryMoney, businessRead and largeDatasetSql, not memory or provider policy.
const spec = (valueBasis, currencyBasis, countGrain, amountMeaning, limitations = []) => ({ valueBasis, currencyBasis, countGrain, amountMeaning, limitations });
const SEMANTICS = {
  'finance-monthly': spec('recorded-flow', 'CNY-normalized', '结果行是消费月/年；count及sourceRecordCount是匹配收支流水笔数', 'income/expense为各方向已定价流水合计，不是余额', FLOW),
  'finance-categories': spec('recorded-flow', 'CNY-normalized', '结果行是分类与方向组合；count是该组流水笔数', 'amountCNY为分类与方向的已定价合计', FLOW),
  'finance-transactions': spec('recorded-flow', 'row', '明细每行一笔匹配流水；sourceRecordCount为全范围匹配流水笔数', 'amount/currency是原币记录；amountCNY另为有效冻结汇率折算值，不证明原币一致', FLOW),
  'finance-daily': spec('recorded-flow', 'CNY-normalized', '每行是实际resolution的日/月/年；count是来源流水笔数，不是天数', 'income/expense为该期间各方向已定价流水合计', FLOW),
  'account-balances': spec('saved-snapshot', 'row', '每行是本人未删除账户及其保存余额；不是流水笔数', 'balance按保存currency呈现，信用卡负余额为保存负债', ['缺快照返回空值，不重建余额；不同币种不可直接相加，不证明实时银行余额。']),
  'card-cards': spec('configuration', 'unverified-saved', '每行一张未删除保存卡片；不是消费活跃卡数量', 'creditLimit/tempLimit为保存固定/临时额度配置，不是余额或账单负债', ['nextRepayDate由配置repayDay和当前上海日期计算，月份不足按月底，仅日期参考，不证明欠款或已安排还款。', '到期仅登记月份，不猜具体日；共享池额度不能逐卡相加，基础设置不重建历史账单。']),
  'card-counts': spec('configuration', 'not-applicable', '每行一个卡片类型；count为该类型全部匹配未删除卡片数，包含挂失/注销保存记录', '无金额字段，类型数量不等于消费笔数或消费活跃卡数量', ['虚拟账户也按类型计数；正常候选数与卡数量分开，展示行数不能冒充全量。', '卡数量不能直接作消费占比分母；共享池限额不是成员逐卡额度求和。']),
  'card-monthlyConsumption': spec('recorded-flow', 'CNY-normalized', 'groupBy=card每行一张有匹配消费的卡；cardMonth每行卡与月/年组合；count是消费流水笔数', 'amountCNY是查询范围内已定价支出消费，不是账单或待还；sourceCurrencies才是原币证据', [...FLOW, '无消费卡不构成消费结果行；消费分母不可借card-counts，展示页不能重新合成全量。']),
  // 2026-11-16（能力开放 + 用户拍板放开类别）：按卡逐笔流水明细。底层 account.card_id 一直存在，
  // 读侧此前只有按卡聚合与不带卡的全账本明细，于是「这张卡这个月每一笔」永远取不到。
  // 类别全开：普通消费、转账、信用卡还款与冲正全部提供，只剔除用户已删除的记录。
  'card-transactions': spec('recorded-flow', 'row', '明细每行一笔匹配流水；sourceRecordCount是该卡全范围匹配流水笔数，不是全账本笔数', 'amount/currency是原币记录；amountCNY另为有效冻结汇率折算值；direction沿用账本原值（0支出、1收入）；consumptionExpense是消费口径小计（剔转账/还款/冲正）', ['类别全开：普通消费、转账、信用卡还款与冲正全部提供，只剔除用户已删除的记录；已知外币按每笔有效冻结汇率折人民币至分。', '无效币种或缺失/非正汇率未计金额，全部未定价时金额为空；未定价仍计来源笔数，不能称完整金额或完整最大值。', '只列用户指明的那张卡（卡别名或尾号唯一命中）的流水，指认到多张或没有时不返回。', '含还款与转账时全类别支出合计不等于按卡区间消费统计；消费口径小计与按卡区间消费统计一致，答复需分清两个口径。', '虚拟余额与现金是虚拟账户，不属于实体银行卡维度。']),
  'card-bills': spec('saved-snapshot', 'unverified-saved', '每行是保存信用卡账单记录，范围按bill_month月份而非逐日切片', 'billAmount/needRepay/repaid是保存本期账单、待还和已还值', ['可能未同步最新流水；跨月待还不能相加当总欠款，不执行精密重算，不证明全部实时负债。']),
  'card-repayments': spec('recorded-flow', 'row', '每行一条已保存还款记录，按repay_time范围；月/年汇总按期间与currency', 'amount为登记还款额，现有reader明确发布currency=CNY，不是原外币消费金额', ['仅历史保存记录，排除关联已删除流水；不把计划当还款，不证明银行到账，不开放实际还款。']),
  'card-pools': spec('configuration', 'unverified-saved', '每行一个未删除共享额度池，额度按池计一次', 'creditLimit/tempLimit为池保存配置，不是实时可用额度或负债', ['共享额度不能将池值与成员卡值重复相加。']),
  'budget-plans': spec('plan', 'unverified-saved', '每行一条按plan_date匹配的预算计划；月/年可按期间和type聚合来源计划数', 'planned=budget_amount；registeredUsed=used_amount手动登记使用额；remaining=ROUND(budget_amount-used_amount,2)', ['计划日期不是消费日期；登记使用额不是实际流水消费，executed仅保存is_excute，不证明执行回执；不外发原明细JSON。']),
  'todo-events': spec('schedule', 'not-applicable', '每行是范围内事件发生项；年度重复可同id多次，月/年按类型与保存状态计发生项，不是唯一待办数', '无金额字段，status为保存状态，不证明完成时间', ['保留原登记日期，二月二十九日非闰年不生成；剔除飞机模式占位，不自动完成或修改提醒。']),
  'work-salary': spec('registered-income', 'unverified-saved', '每行一条work_date_dt每日工资登记；月/年按期间、company及type聚合来源记录', 'daySalary/subsidy为登记工资补贴；deductions=ROUND(cut+social+fund+tax,2)；income为保存实得记录', ['工资登记不是银行到账，缺记录不是零工资；不自动生成补写，不用当前work-rules重建历史工资。']),
  'work-rules': spec('configuration', 'unverified-saved', '每行一项目前保存任职规则，没有历史规则快照', 'dailyEstimate仅在职formal按标准工作日（零/空回退22）将基本工资、社保、公积金、税分别到分扣减的每日参考估算', ['当前规则不是历史工资或实际到账；月补贴不按日计入，无兼职工时不估收入；具体日期需符合入离职范围。']),
  'asset-snapshots': spec('saved-snapshot', 'unverified-saved', '明细每行一条record_date系统快照，同日可多条；来源记录数不是天数', 'totalAsset/creditDebt/netAsset为保存流动资产、信用负债及净值，范围不含固定资产和基金', STOCK),
  'asset-registers': spec('saved-snapshot', 'unverified-saved', '明细每行一条register_date手工登记，同日可多条；来源记录数不是天数', 'totalAsset/creditDebt/netAsset为手工保存存量总额，不是收入增量', [...STOCK, '与系统快照分别呈现，不重复相加，不读取原始资产JSON。']),
  'asset-composition': spec('saved-snapshot', 'row', '每行一个账户类型与保存币种组合；count为账户数，missingSnapshots是缺快照或币种数', 'positiveAssets/creditDebt/creditOverflow/otherDebt分别为非信用正资产、信用负/正余额、非信用负余额', ['按保存币种分组，不能混币；缺快照不重建，缺项不是完整总额；保存信用余额不是CreditCore实时欠款，共享额度不是负债。']),
  'asset-comparison': spec('saved-comparison', 'unverified-saved', '每行一日双方各自最新保存记录的配对，不是两份资产或完整天数', 'manualNetAsset/systemNetAsset为同日保存净值；netDifference固定空值，不能证明同口径CNY差额', ['不跨日期配对，不补快照、不推导差额或汇率、不重复求和，不作为异常账务或对账结论。']),
  'fixedAsset-saved': spec('saved-snapshot', 'unverified-saved', '每行一个保存固定资产对象，是否包括回收站以实际读取为准', 'savedValue=now_val已保存账面价值；secondhandPrice仅登记二手价；折旧为登记值', ['不是实时市场估值或真实评估，可能未折旧到今天；不调用自动折旧列表，不正式折旧或精密重算。']),
  'fund-holdings': spec('registered-summary', 'unverified-saved', '每行一个未删除基金的保存历史汇总，不是基金日数或全部交易数', 'principal为invest加兼容后本金增量到分；profit为登记收益增量合计四位；marketValue为两者之和到分的登记市值', ['不是行情市值或单位净值，lastReportDate是最后登记日期；按既有旧快照规则转换历史，不补收益、本金或汇率，不与asset存量重复相加。']),
  'fund-history': spec('registered-delta', 'unverified-saved', '每行一条record_date收益登记；月/年按期间与基金聚合，count是来源登记条数', 'net_value是登记日收益增量（profit四位保留正负），market_val是本金增量（capitalDelta到分），不是单位净值或每日市值', ['旧记录market_val=invest且ABS(net_value)>ABS(invest)*0.5时，profit=net_value-invest、capitalDelta=0；否则保留两种增量含义。', '不补缺失日期，不把未登记当零，不取基金账户或交易账户，不把本金增量改称收益。']),
  'installment-plans': spec('mixed-plan-state', 'unverified-saved', '每行一个当前分期计划；pending/entered/void/entering/unknown仅保存月份窗口内期次状态数，不是流水笔数', 'amount为每期计划金额，periods为配置总期数；nextDate/endDate为当前计划日期，不是实际消费或还款', ['仅检查保存month_records前120个键中的合法月份，异常状态归unknown；缺失/损坏状态不证明零期次或全量。', '不触发自动作废、入账或账单对账；entered不独立证明实际流水，unknown不能当已入账，不外发原JSON或卡/流水ID。']),
};
function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
const IDS = Object.freeze(Object.keys(DATASET_CAPABILITIES));
// Fail before assembly: a new registry entry requires explicit semantics, never a silently omitted entry/default.
if (IDS.length !== 24 || IDS.length !== Object.keys(SEMANTICS).length || IDS.some(id => !Object.hasOwn(SEMANTICS, id)))
  throw new Error('AI dataset read contract inconsistent: dataset coverage');
const CONTRACTS = freeze(Object.fromEntries(IDS.map(datasetId => {
  const capability = getDatasetCapability(datasetId), entry = SEMANTICS[datasetId];
  return [datasetId, { version: READ_CONTRACT_VERSION, datasetId, domain: capability.domain, dateSemantics: capability.datePolicy.semantics,
    ...entry, limitations: [...COMMON, DATE_NOTES[capability.datePolicy.semantics], ...entry.limitations], allowedEvidenceRoles: [...EVIDENCE_ROLES] }];
})));
function assertDatasetReadContracts({ registry = DATASET_CAPABILITIES, contracts = CONTRACTS } = {}) {
  const fail = detail => { throw new Error(`AI dataset read contract inconsistent: ${detail}`); };
  const keys = Object.keys(registry);
  if (keys.length !== 24 || keys.length !== Object.keys(contracts).length || keys.some(id => !Object.hasOwn(contracts, id))) fail('dataset coverage');
  for (const id of keys) {
    const entry = contracts[id], capability = registry[id];
    if (!entry || entry.version !== READ_CONTRACT_VERSION || entry.datasetId !== id || entry.domain !== capability?.domain
      || entry.dateSemantics !== capability?.datePolicy?.semantics || !Object.hasOwn(DATE_NOTES, entry.dateSemantics)) fail(`${id}.registry`);
    if (!VALUE_BASES.includes(entry.valueBasis) || !CURRENCY_BASES.includes(entry.currencyBasis)
      || !['countGrain', 'amountMeaning'].every(key => typeof entry[key] === 'string' && entry[key].trim())
      || !Array.isArray(entry.limitations) || !entry.limitations.length || entry.limitations.some(text => typeof text !== 'string' || !text.trim())
      || !Array.isArray(entry.allowedEvidenceRoles) || !entry.allowedEvidenceRoles.length
      || new Set(entry.allowedEvidenceRoles).size !== entry.allowedEvidenceRoles.length || entry.allowedEvidenceRoles.some(role => !EVIDENCE_ROLES.includes(role))) fail(`${id}.semantics`);
  }
  return true;
}
const clone = value => freeze(JSON.parse(JSON.stringify(value)));
function getDatasetReadContract(id) {
  return typeof id === 'string' && Object.hasOwn(CONTRACTS, id) ? clone(CONTRACTS[id]) : undefined;
}
function datasetReadContracts(ids) {
  if (ids === undefined) return clone(IDS.map(id => CONTRACTS[id]));
  if (!Array.isArray(ids)) return freeze([]);
  const selected = new Set(ids);
  if ([...selected].some(id => typeof id !== 'string' || !Object.hasOwn(CONTRACTS, id))) return freeze([]);
  return clone(IDS.filter(id => selected.has(id)).map(id => CONTRACTS[id]));
}
function queryPolicyText(id) {
  const entry = getDatasetReadContract(id);
  return entry ? `${entry.datasetId}（读取含义v${entry.version}，${entry.dateSemantics}，${entry.valueBasis}，${entry.currencyBasis}）：${entry.amountMeaning}。${entry.countGrain}。${entry.limitations.join(' ')}` : '';
}
assertDatasetReadContracts();
module.exports = { READ_CONTRACT_VERSION, VALUE_BASES, CURRENCY_BASES, EVIDENCE_ROLES,
  getDatasetReadContract, datasetReadContracts, queryPolicyText, assertDatasetReadContracts };
