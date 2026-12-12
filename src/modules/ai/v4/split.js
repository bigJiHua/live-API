// V4 多笔切分与方向锚定（PLAN_AI_V4_CHAT_CAPTURE_20261122，2026-11-22 实机 8aa5bbb5 复盘）。
//
// 实机问题：弱模型（sensenova-6.8-flash-lite）把「买菜花了 3.8；喝茶花了 38；买水果 2.5」
// 并成 1 笔（capture 审计 count=1），还把支出说成收入（direction=1）。
// 指望模型数对笔数不稳 → 改为**服务器按原话切**：金额序列是权威，笔数由服务器定；
// 模型给的字段按位置借用（缺位沿用首笔的账户线索），分类宁可留空让用户在卡片上选。
// 方向按「金额所在小句」的收支动词锚定；小句与整句都没有动词时才采信模型的方向。

// 收支证据：支出侧 / 收入侧。宁可少认动词，也不要把「付款」当收入。
// 2026-12-12：按词形认，不再按单字子串认——旧口径「交」命中「交行」、「付」命中「支付宝」、
// 「点」命中「下午3点」、「花呗」把「花呗红包收了5块」锚成支出，「收了/收益/发了工资」又认不出收入。
const EXPENSE_WORDS = /花了|花掉|花费|买|(?<!支)付|支付(?!宝)|消费|充值|缴|用了|扣款|还款|分期|交(?:了|纳|费|款|房租|租|税|物业|学费|押金|社保|公积金|保险|水电|话费|燃气|停车费)|交(?=\s*\d)|订(?:了|个|份|餐|外卖|票|房|酒店|机票|高铁|房间)|点(?:了|个|杯|份|餐|菜|单|外卖|一)/;
const INCOME_WORDS = /收到|收了|赚了|收入|进账|到账|入账|转入|返现|报销|领到|领了|中奖|分红|利息|收益|卖出|卖了|卖掉|收款|发工资|发了(?:工资|奖金|薪资|薪水|补贴|钱)|工资(?!卡)|奖金|年终奖|退税|补贴|提成|佣金|稿费|外快/;
// 金额提取（含中文数字/日期掩码）已收口到确定性提取层；这里只保留切笔与方向锚定。
const { extractTransactionAmounts } = require('./extract');

function directionOfClause(clause) {
  const text = String(clause || '');
  const expense = EXPENSE_WORDS.test(text);
  const income = INCOME_WORDS.test(text);
  if (expense && !income) return 0;
  if (income && !expense) return 1;
  return null;
}

// 按金额序列重建条目：先按明确金额匹配模型语义，再借用位置。汇总在首位被去除后，
// 不能把后一笔的分类/支付方式向前错贴；重复同额按出现顺序逐个消费，不合并。
function rebuildItemsByAmounts(items, amounts) {
  const source = Array.isArray(items) ? items : [];
  const used = new Set();
  return amounts.map((entry, index) => {
    const matchedIndex = source.findIndex((model, modelIndex) => !used.has(modelIndex)
      && model.amount != null && Number(model.amount) === Number(entry.amount));
    const positional = source[index];
    const belongsElsewhere = positional?.amount != null && amounts.some((other, otherIndex) => otherIndex !== index
      && Number(other.amount) === Number(positional.amount));
    const modelIndex = matchedIndex >= 0 ? matchedIndex : positional && !used.has(index) && !belongsElsewhere ? index : -1;
    const model = modelIndex >= 0 ? source[modelIndex] : source[0] || {};
    if (modelIndex >= 0) used.add(modelIndex);
    return {
      amount: entry.amount,
      direction: model.direction ?? null,
      transDate: model.transDate ?? null,
      categoryHint: modelIndex >= 0 ? (model.categoryHint ?? null) : null,
      accountHint: model.accountHint ?? null,
      payMethod: model.payMethod ?? null,
      clause: entry.clause,
      segment: entry.segment,
    };
  });
}

// 方向锚定：先看本笔那一段（同一小句里「买菜花了20 收到红包5」各自有各自的动词），
// 再看所在小句，再看整句，都没有才保留模型方向。
// 2026-11-23 审计修复：不再用 `clause.includes(amount)` 找小句（金额 "8" 会命中 "3.8"，
// 把收入的 8 元锚成支出）；小句来自 extractTransactionAmounts 的字符索引，或按金额序列
// 的位置与模型条目一一对应。
function anchorDirections(items, message, amounts = []) {
  return (items || []).map((item, index) => {
    for (const scope of [item.segment || amounts[index]?.segment, item.clause || amounts[index]?.clause, message]) {
      const direction = directionOfClause(scope);
      if (direction != null) return { ...item, direction };
    }
    return item;
  });
}

module.exports = { extractTransactionAmounts, rebuildItemsByAmounts, anchorDirections, directionOfClause };
