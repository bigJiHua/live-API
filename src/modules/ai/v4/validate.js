// V4 确定性字段校验（PLAN_AI_CAPTURE_SERVER_ANCHOR 方案二）：每字段独立校验，返回校验结果。
// 无正则门、无意图门、无窗口——只做数据合法性检查。
// 必填字段（2026-11-25 第三轮审计 P1）：**三处必须一致**——
//   ① 本文件 REQUIRED；② 前端 `web/src/components/ai/AiCaptureCard.vue` 的 REQUIRED；
//   ③ `service/business/financialWorkflow.js` 的 missingFields 判定。
// 原实现把 payMethod 当可选、前端也按可选显示「✓ 可确认」，而 confirm 走 financialWorkflow 时
// 又把支付方式算进缺项 → 用户点确认必 409「请补齐分类、资金账户和支付方式」。
// 一致性由 tests/unit/aiV4Boundary.test.js 的跨端契约用例守护。
const REQUIRED = ['direction', 'amount', 'transDate', 'categoryRef', 'accountRef', 'payMethod'];
// 支付方式允许值与 financialWorkflow 的缺项判定**同源**（见 service/business/payMethods.js）。
const { PAY_METHODS } = require('../service/business/payMethods');

function validateFields(fields, choices) {
  const result = { valid: {}, missing: [], errors: [] };
  for (const key of REQUIRED) result.valid[key] = false;
  result.valid.remark = true; // 可选

  if (fields.amount != null) {
    if (/^\d+(\.\d{1,2})?$/.test(String(fields.amount)) && parseFloat(fields.amount) > 0) result.valid.amount = true;
    else result.errors.push('金额必须是正数且最多两位小数');
  } else result.missing.push('金额');

  if (fields.direction != null) {
    if ([0, 1].includes(fields.direction)) result.valid.direction = true;
    else result.errors.push('方向必须是 0（支出）或 1（收入）');
  } else result.missing.push('方向');

  if (fields.transDate != null) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(fields.transDate) && !Number.isNaN(Date.parse(`${fields.transDate}T00:00:00Z`))) result.valid.transDate = true;
    else result.errors.push('日期格式无效');
  } else result.missing.push('日期');

  if (fields.categoryRef != null) {
    const cat = (choices.categories || []).find(row => row.ref === fields.categoryRef);
    if (cat) result.valid.categoryRef = true;
    else result.errors.push('分类引用不在候选列表中');
  } else result.missing.push('分类');

  if (fields.accountRef != null) {
    const card = (choices.cards || []).find(row => row.ref === fields.accountRef);
    if (card) result.valid.accountRef = true;
    else result.errors.push('账户引用不在候选列表中');
  } else result.missing.push('账户');

  if (fields.payMethod == null) result.missing.push('支付方式');
  else if (!PAY_METHODS.includes(fields.payMethod)) result.errors.push('支付方式不在允许范围');
  else result.valid.payMethod = true;

  // 2026-11-25 审计修复 D3：普通收支只支持人民币。
  // 原实现完全不看 currency，而 confirm 端点又把 currency 写死 'CNY' ——
  // 带 USD 的请求会被静默改写成人民币入账（confirm 是独立端点，可绕过聊天入口的外币排除）。
  // 省略 currency 仍按 CNY（既有产品口径：卡片不带币种），不猜、不改写外币。
  if (fields.currency != null && fields.currency !== 'CNY')
    result.errors.push('普通收支只支持人民币；外币请在资产账户中登记');

  result.complete = REQUIRED.every(key => result.valid[key]) && result.errors.length === 0;
  return result;
}

// 账户匹配口径（2026-11-22 负责人数据策略）：尾号 > 银行(+卡类型) > 别名（最后兜底）。
// 与 V3 的 list_choices 候选共享同一实现（service/business/cardIdentity.js），两个通道口径一致。
const { matchByIdentity } = require('../service/business/cardIdentity');

function matchAccount(hint, cards) {
  return matchByIdentity(hint, cards);
}

module.exports = { validateFields, matchAccount, REQUIRED, PAY_METHODS };
