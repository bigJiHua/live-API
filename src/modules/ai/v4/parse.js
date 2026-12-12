// V4 语义提取（PLAN_AI_CAPTURE_SERVER_ANCHOR 方案二）：一次模型调用提取字段语义值。
// 支持多笔：返回 JSON 数组，每个元素一笔收支。无 evidence、无门。
const { AiError } = require('../service/core/errors');
const { todayShanghai } = require('../service/business/validation');
// 支付方式允许值与卡片校验、confirm 缺项判定同源（此前这里手写 4 个，漏了「余额」，
// 用户说「用余额付的」模型只能填 null，支付方式必进 missing）。
const { PAY_METHODS } = require('../service/business/payMethods');

const MAX_PARSE_CHARS = 1500;
const PARSE_PROMPT = [
  '提取记账字段。用户可能描述一笔或多笔收支，返回JSON数组，每个元素一笔。',
  '只输出JSON数组本身（形如 [{"amount":"3.8",...}]），不要包在对象里、不要写解释文字。',
  '每个元素: {"amount":"正数最多两位小数字符串或null","direction":0或1或null,"transDate":"YYYY-MM-DD或null","categoryHint":"分类名或null","accountHint":"账户说法或null","payMethod":"现金/余额/微信/支付宝/银行卡或null"}。',
  'direction：0=支出（花了/买了/付了/消费），1=收入（收到/收了/进账/到账/发了工资）；原话是「花了」就是 0。',
  '金额必须正数；日期不明确则null；不存在的字段一律null；方向不明确则null；只返回JSON数组，不写解释。',
  // 2026-11-22 实机（会话 258cc419）：一句话里并列多笔时，弱模型常把金额合并成一笔。
  '一句里出现多个金额时，每个金额各算一笔，不要合并、也不要把一个金额拆开：例如「买菜花了3.8；喝茶花了38；买水果2.5」是三笔，金额分别是3.8、38、2.5。',
  '句尾统一说明的账户与支付方式适用于前面每一笔：例如「都是用的工商银行信用卡6036付的」→ 每笔的accountHint都写「工商银行信用卡 6036」、payMethod写「银行卡」。',
  // 2026-12-12：账户说法照抄，服务器按「尾号 > 银行+卡类型 > 别名 > 卡组织」确定性匹配；
  // 地名/商家不是账户（库里常有「北京银行」「上海银行」这类以地名命名的银行，写进去会误配）。
  'accountHint 照抄用户说的账户原词：银行、卡类型、卡组织、别名、尾号都保留，不要改写或省略；用户没说账户就填null，地名、商家、分类词不是账户，不要填进去。',
  '用户没说日期就填null（不要猜今天），卡片上会让他补。',
].join('\n');

const CHAT_ROUTE_PROMPT = [
  '以上数组规则仅用于整个用户请求只登记新收支时。分类、账户、备注、先核对不入账都属于登记要求。',
  '如果用户另外要求查数、解释、分析或办其他事，或者是在改口、撤销、假设、询问而不是陈述独立的新收支，只返回 {"route":"conversation"}，不同时返回数组。由对话处理完整诉求。',
  '例如「午饭花了18元，顺便解释怎样记账」或「花了18元，不对，实际是21元」都返回 {"route":"conversation"}；旧金额不能当作另一笔。',
].join('\n');

// 用户分类表（闭集选择）。此前提示词里没有用户的分类，弱模型只能自造「午饭/咖啡/打车」这类
// 表外名字，服务器对不上就留空。分类名交给模型并要求原样选用；分类太多时不塞（提示词会撑爆，
// 宁可退回「对不上就留空」）。放在固定规则之后、用户消息之前：规则段长期不变可吃前缀缓存，
// 分类表只随用户改分类而变。
const DICTIONARY_LIMIT = 200;
function categoryDictionary(choices) {
  const rows = Array.isArray(choices?.categories) ? choices.categories.filter(row => row && row.name) : [];
  if (!rows.length || rows.length > DICTIONARY_LIMIT) return '';
  const line = type => rows.filter(row => row.type === type)
    .map(row => `${row.name}${row.remark && rows.length <= 60 && String(row.remark).length <= 12 ? `（${row.remark}）` : ''}`).join('、');
  return `\n下面是用户自己的分类表。categoryHint 必须原样选用其中的分类名（按意思选最贴切的一个），都不合适就填null，不要自造分类名。\n支出分类：${line('expense')}\n收入分类：${line('income')}`;
}

function createV4Parser({ provider, now = () => new Date(), conversationScope = false }) {
  if (!provider) throw new Error('V4 parser requires provider');
  // invoke（可选）：本轮预算闸门的包装（budget.invoke）。对话内短路必须走它，
  // 否则这次真实付费调用不计入 provider_calls 与每日额度，回执里的 providerCalls
  // 与库里不一致 → saveV3Recovery 匹配 0 行 → 整笔回滚（2026-11-22 实机 16:53）。
  // choices（可选）：用户分类候选。传入时把分类名交给模型做闭集选择。
  return async function parse(message, config, invoke, choices) {
    if (typeof message !== 'string' || !message.trim()) throw new AiError('消息不能为空', 400, 'AI_REQUEST_INVALID');
    if (conversationScope && message.length > MAX_PARSE_CHARS) return { items: [], usage: null, continueConversation: true };
    // 2026-11-23 审计修复：原先用 UTC 日期，Asia/Shanghai 的 00:00-08:00 会把「今天」
    // 提示成昨天，卡片日期随之错一天。统一走项目共享的上海日期。
    const today = todayShanghai(now());
    const messages = [
      { role: 'system', content: `${PARSE_PROMPT}${conversationScope ? `\n${CHAT_ROUTE_PROMPT}` : ''}${categoryDictionary(choices)}\n今天的日期是 ${today}。用户说「今天」就是 ${today}，「这个月N号」就是本月N号。` },
      { role: 'user', content: message.slice(0, MAX_PARSE_CHARS) },
    ];
    const call = (signal, observers) => provider(config, messages, [], { ...observers, json: true, maxTokens: 2000, signal });
    const raw = typeof invoke === 'function' ? await invoke(call) : await call(undefined);
    const usage = raw?.usage && typeof raw.usage === 'object' ? raw.usage : null;
    let parsed;
    try {
      const content = raw?.message?.content ?? raw?.choices?.[0]?.message?.content ?? '';
      const arrStart = content.indexOf('[');
      // 只有数组、没有对象时（模型答「[]」/「没有可记的」）也要能解析；
      // 旧条件 arrStart < indexOf('{') 在「无 {」时是 0 < -1 → 误判成对象形态 → 解析失败。
      const objStart = content.indexOf('{');
      if (arrStart >= 0 && (objStart < 0 || arrStart < objStart)) {
        const arrEnd = content.lastIndexOf(']');
        parsed = JSON.parse(content.slice(arrStart, arrEnd + 1));
      } else {
        const start = content.indexOf('{'), end = content.lastIndexOf('}');
        if (start < 0 || end <= start) throw new Error('no JSON');
        parsed = JSON.parse(content.slice(start, end + 1));
      }
    } catch (_) { throw new AiError('语义提取失败，请重试', 502, 'AI_V4_PARSE_FAIL'); }
    if (conversationScope && parsed?.route === 'conversation') return { items: [], usage, continueConversation: true };
    // 2026-11-22 实机 16:53：模型有时把数组包在对象里（{"items":[...]} / {"transactions":[...]}），
    // 只认顶层数组会把 3 笔并成 1 笔（count=1）。这里把对象里的数组取出来再解析。
    if (!Array.isArray(parsed) && parsed && typeof parsed === 'object') {
      const wrapped = ['items', 'transactions', 'records', 'list', 'data', 'result', 'results']
        .map(key => parsed[key]).find(value => Array.isArray(value));
      if (wrapped) parsed = wrapped;
    }
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const items = list.filter(item => item && typeof item === 'object').map(item => ({
      amount: typeof item.amount === 'string' && /^\d+(\.\d{1,2})?$/.test(item.amount) && parseFloat(item.amount) > 0 ? item.amount : null,
      direction: item.direction === 0 || item.direction === 1 ? item.direction : null,
      transDate: typeof item.transDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.transDate) ? item.transDate : null,
      categoryHint: typeof item.categoryHint === 'string' && item.categoryHint.trim() ? item.categoryHint.trim().slice(0, 60) : null,
      accountHint: typeof item.accountHint === 'string' && item.accountHint.trim() ? item.accountHint.trim().slice(0, 60) : null,
      payMethod: PAY_METHODS.includes(item.payMethod) ? item.payMethod : null,
    }));
    // PLAN_AI_V4_CHAT_CAPTURE_20261122：对话内短路轮要把本次 provider 用量记进轮回执。
    return { items, usage };
  };
}

module.exports = { createV4Parser, PARSE_PROMPT, categoryDictionary };
