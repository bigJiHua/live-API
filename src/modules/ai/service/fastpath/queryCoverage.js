const { monthlyCategoryConstraint, extractExplicitQueryConstraints } = require('../prose/explicitQueryConstraints');
const { maskLiterals } = require('../conversation/currentTurnIntent');
const QUERY_WORDS = /(?:查询|查一下|查|看一下|查看|看看|看下|看|帮我|请|的|我的|本人|月度|日度|每个?月|逐月|按月|各月|每日|每天|逐日|按日|收支|收入|支出|消费|花费|汇总|统计|合计|总额|总计|一共|多少(?:元|钱)?|最大|最多|最高|最贵|单笔|一笔|哪一?天|哪一?日|是|和|与|及|信用卡|借记卡|储蓄卡|银行卡|卡片|列出|显示|展示|待办(?:日程)?|日程|工资|薪资|预算(?:计划)?|分期(?:计划)?|资产(?:组成|构成)?|账单|还款(?:记录|历史)?|共享池|有哪些|清单|列表|明细|吗|呢|吧)/gy;
const PERIOD = /(?:20\d{2}-\d{2}-\d{2}(?:\s*(?:至|到|~|～)\s*20\d{2}-\d{2}-\d{2})?|(?:20\d{2}年)?\d{1,2}月份?(?:\d{1,2}[日号])?|这个月|上个?月|本月|当月|今年|去年|本年|今天|昨天|前天)/g;
const NATIVE_CHART = /(?:给我|给|生成|画(?:一张)?|绘制|用|以)?\s*(?:月度)?(?:折线图?|柱状图?|图表)(?:给我|展示)?/g;

function coveredMonthlyFilter(message, task) {
  if (task?.targetDatasetId !== 'finance-monthly') return null;
  const candidate = monthlyCategoryConstraint(maskLiterals(message));
  return candidate && extractExplicitQueryConstraints(message)?.filter === candidate.filter ? candidate : null;
}

function uncoveredQueryText(message, task) {
  let text = String(message || '').trim();
  const category = coveredMonthlyFilter(text, task);
  if (category) text = text.slice(0, category.from) + ' ' + text.slice(category.to);
  if (task?.scope && [...text.matchAll(PERIOD)].length <= 1) text = text.replace(PERIOD, ' ');
  if (['line', 'bar'].includes(task?.chartRequest?.type)) text = text.replace(NATIVE_CHART, ' ');
  const remaining = [];
  for (let offset = 0; offset < text.length;) {
    QUERY_WORDS.lastIndex = offset;
    const match = QUERY_WORDS.exec(text);
    if (match) offset = QUERY_WORDS.lastIndex;
    else remaining.push(text[offset++]);
  }
  return remaining.join('').replace(/[\s，,。！？?！!、；;：:]/g, '');
}

function hasQueryRemainder(message, task) {
  const text = String(message || ''), semantic = maskLiterals(text);
  for (const boundary of semantic.matchAll(/(?:[。；;！？!?\n]+|(?:[，,]\s*)?(?:顺便|另外|此外|然后|接着)|[，,]\s*再)\s*/g)) {
    const remainder = text.slice(boundary.index + boundary[0].length);
    if (uncoveredQueryText(remainder, task) && !uncoveredQueryText(text.slice(0, boundary.index), task)) return true;
  }
  return false;
}

module.exports = { uncoveredQueryText, coveredMonthlyFilter, hasQueryRemainder };
