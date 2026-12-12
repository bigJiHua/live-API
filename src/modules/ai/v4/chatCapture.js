// V4 对话内记账短路（PLAN_AI_V4_CHAT_CAPTURE_20261122）：V3 业务模式对话检测到新建交易陈述
// （taskContext.mode === 'record'）时，跳过模型证据循环，改走本管道——一次模型调用提取语义值，
// 服务器校验 + 候选匹配（与 /v4/capture/parse 端点同口径），组装 captureCard 随轮返回。
// 模型不引用 evidence、不算下标、不写逐字 quote；缺字段交给用户在卡片上补齐（确定性表单管道）。
// 任何失败由调用方（v3Service）catch 后落回 V3 原模型循环（fail-open 降级，不比现状差）。
const crypto = require('crypto');
const { AiError } = require('../service/core/errors');
const { todayShanghai } = require('../service/business/validation');
const { createV4Parser } = require('./parse');
const { validateFields, matchAccount } = require('./validate');
const { listChoiceRows } = require('./choices');
const { extractTransactionAmounts, rebuildItemsByAmounts, anchorDirections } = require('./split');
const { analyzeTransactionAmounts, extractTransactionDate, extractSharedDate, hasDateExpression, matchUniqueCategory } = require('./extract');
const { fastPathFlags } = require('../service/fastpath/flags');
const { withoutBankNames } = require('../service/business/cardIdentity');
// 支付方式 ↔ 账户类型的一致性规则与 confirm 时的资金核验（financialPreflight）同源：
// 现金只能记在现金账户、余额记在余额账户，借记卡/信用卡与现金/余额互斥。
const { accountPaymentConflict } = require('../../../common/services/accountPayment');

const CAPTURE_PROMPT_VERSION = 'v4-capture-v4';
const MAX_CAPTURE_ITEMS = 5;

// 支付方式对应的账户类型（card_base.card_type）与反向映射，两者按 accountPaymentConflict 互不冲突。
const PAY_METHOD_CARD_TYPES = Object.freeze({ 现金: 'virtual_cash', 余额: 'virtual_balance', 微信: 'virtual_wechat', 支付宝: 'virtual_alipay' });
const CARD_TYPE_PAY_METHODS = Object.freeze({ virtual_cash: '现金', virtual_balance: '余额', virtual_wechat: '微信', virtual_alipay: '支付宝',
  credit: '银行卡', debit: '银行卡' });

// 账户与支付方式互补（2026-12-12）。V4 卡片此前完全不看两者是否一致：
//   · 「记两笔现金支出」支付方式是现金，账户却留空让用户再选一次现金账户（2026-11-27 实机）；
//   · 账户已命中而模型没给支付方式 → 支付方式进 missing，其实账户类型已经决定了它；
//   · 借记卡账户 + 现金 这种矛盾组合会出一张「可确认」的卡，confirm 时必被 ACCOUNT_PAYMENT_CONFLICT 拦下。
function reconcileAccount(fields, { cards, message }) {
  const hinted = fields.accountRef ? cards.find(row => row.ref === fields.accountRef) : null;
  const cardType = PAY_METHOD_CARD_TYPES[fields.payMethod];
  // 用户说了现金/余额/微信/支付宝 → 该类型账户唯一时直接带出（多张或不唯一都不猜）。
  const card = hinted || (cardType && cards.filter(row => row.cardType === cardType).length === 1
    ? cards.find(row => row.cardType === cardType) : null);
  // 信用卡不能登记普通收入（CREDIT_INCOME_FORBIDDEN）：收入笔不预填信用卡账户。
  if (!card || card.cardType === 'credit' && fields.direction === 1) return { card: null, payMethod: fields.payMethod ?? null };
  let payMethod = fields.payMethod ?? null;
  if (payMethod == null) payMethod = CARD_TYPE_PAY_METHODS[card.cardType] ?? null;
  else if (accountPaymentConflict(card.cardType, payMethod)) {
    // 原话确实说了这种支付方式 → 矛盾留给用户改；模型自己编的 → 按账户类型纠正。
    payMethod = String(message || '').includes(payMethod) ? null : CARD_TYPE_PAY_METHODS[card.cardType] ?? null;
  }
  return { card, payMethod };
}

// 量级分歧判定（2026-11-25 第三轮审计 P0 兜底）：两个金额相差 10/100/1000/10000 倍时，
// 判定为「单位解析分歧」（万/千/亿），此时服务器不覆盖模型值，金额留空交用户填。
const MAGNITUDE_RATIOS = Object.freeze([10, 100, 1000, 10000]);

function magnitudeMismatch(modelAmount, serverAmount) {
  if (!Number.isFinite(modelAmount) || !Number.isFinite(serverAmount)) return false;
  if (modelAmount <= 0 || serverAmount <= 0) return false;
  return MAGNITUDE_RATIOS.some(ratio =>
    Math.abs(modelAmount - serverAmount * ratio) < 0.01 || Math.abs(serverAmount - modelAmount * ratio) < 0.01);
}

// 「服务器漏掉原话音级」的判定：原话小句里数字后面跟着「万/千/亿」，而服务器给出的金额
// 低于该量级的最小值（如「花了2万」被解析成 2）→ 金额不可信，留空让用户填。
// 2026-12-12：量级字必须紧跟在数字后面才算单位。此前只要小句里出现「万」就算——
// 「万事达」是卡组织，也是常见别名用词（「招行万事达借记卡花了 88」），一笔 88 元被清成空金额。
const MAGNITUDE_MIN = Object.freeze({ 万: 1000, 千: 100, 亿: 1000000 });
const MAGNITUDE_AFTER_NUMBER = /(?:\d|[零〇一二两三四五六七八九十百千万])\s*([万千亿])/;

function serverMissedMagnitude(clause, amount) {
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0) return false;
  const magnitude = String(clause || '').normalize('NFKC').match(MAGNITUDE_AFTER_NUMBER);
  return magnitude ? value < MAGNITUDE_MIN[magnitude[1]] : false;
}

// kill switch（2026-11-25 复查 R5）：改走 fastpath/flags 单点——原实现直读 process.env 且
// 语义与 flags 相反（flags 把 0/false/off/no 都算关，这里只有 '0' 算关）。
function enabled() { return fastPathFlags().capture; }

// 金额候选判定（2026-11-25 确定性提取层）：金额由服务器从原话解析（阿拉伯/中文数字、
// 元/块/毛/角、单位省略），不再依赖「数字+单位」或裸数字正则。日期数字、卡尾号、
// 「4 号那笔钱」这类没有金额的指令仍返回 false → 继续走 ask_user 澄清卡。
function hasAmountCandidate(message) {
  return extractTransactionAmounts(message).length > 0;
}

function createChatCaptureBridge({ provider, executor, now = () => new Date() } = {}) {
  if (!provider) throw new Error('V4 chat capture requires provider');
  const parse = createV4Parser({ provider, now, conversationScope: true });

  async function tryCapture({ userId, message, conversationId, requestId, config, scrub, invokeProvider }) {
    if (!enabled()) return null;
    // 候选先取：语义提取要把用户的分类表交给模型做闭集选择（此前模型不知道用户有哪些分类，
    // 只能自造「午饭/咖啡/打车」这类表外名字，服务器对不上就留空）。
    const choices = await listChoiceRows(executor, userId);
    const amountMagnitudeConflicts = [];
    let parsedItems = [], usage = null, parseFallback = false, parseError = null;
    try {
      const parsed = await parse(message, config, invokeProvider, choices);
      if (parsed.continueConversation) return { continueConversation: true, usage: parsed.usage };
      parsedItems = parsed.items;
      usage = parsed.usage;
    } catch (error) {
      // 2026-11-25 收尾：模型输出不是 JSON（AI_V4_PARSE_FAIL）时，不再直接降级 V3——
      // 能进 V4 闸门说明服务器已从原话取到金额；此时按服务器金额出卡，方向/分类/账户缺什么让用户补。
      // 供应商/预算/网络错误仍抛出，由 v3Service 走原 fail-open。
      if (error.code !== 'AI_V4_PARSE_FAIL') throw error;
      parseFallback = true;
      parseError = error;
    }
    // 2026-11-22 实机 8aa5bbb5：弱模型把 3 笔并成 1 笔、还把支出说成收入 →
    // 服务器按原话金额序列切笔、按金额所在小句的收支动词锚定方向，不指望模型数对笔数。
    // 2026-11-25 收尾：模型一笔都没认出来（parsedItems=[]）但服务器能从原话取到金额时，
    // 仍按服务器金额出卡（方向/分类/账户缺什么就让用户在卡片补），不再直接降级 V3。
    const tails = choices.cards.map(card => card.tail).filter(Boolean);
    const amountAnalysis = analyzeTransactionAmounts(message, { tails, captureRemarks: true });
    if (amountAnalysis.ambiguousNumericGrouping)
      throw new AiError('金额数字分隔有歧义，请明确各笔完整金额', 422, 'AI_V4_AMOUNT_AMBIGUOUS');
    const amounts = amountAnalysis.amounts;
    let items = parsedItems;
    if (amounts.length && (!items.length || amounts.length !== items.length)) items = rebuildItemsByAmounts(items, amounts);
    // 笔数一致时也让服务器金额覆盖模型金额（原话是权威），并把金额所在小句按位置贴上。
    // 2026-11-25 第三轮审计 P0 兜底（方向很重要）：
    //   · 服务器**漏掉原话的量级**（「2万」被当成 2）→ 金额留空让用户填：宁可补一次，
    //     也不能静默按错一个数量级入账；
    //   · 仅与模型量级冲突（模型 380 / 服务器 38，服务器才是对的）→ 仍以服务器为准，
    //     但留痕，便于事后发现解析/理解分歧。
    else if (amounts.length) items = items.map((item, index) => {
      const serverAmount = amounts[index].amount;
      const clause = item.clause || amounts[index].clause || '';
      const segment = amounts[index].segment || clause;
      if (serverMissedMagnitude(clause, serverAmount)) {
        amountMagnitudeConflicts.push({ modelAmount: item.amount, serverAmount, reason: 'server-missed-magnitude' });
        return { ...item, amount: '', clause, segment };
      }
      if (magnitudeMismatch(Number(item.amount), Number(serverAmount)))
        amountMagnitudeConflicts.push({ modelAmount: item.amount, serverAmount, reason: 'model-mismatch' });
      return { ...item, amount: serverAmount, clause, segment };
    });
    if (!items.length) throw parseError || new AiError('未识别到收支信息', 422, 'AI_V4_CAPTURE_EMPTY');
    items = anchorDirections(items, message, amounts);
    if (items.length > MAX_CAPTURE_ITEMS) throw new AiError(`单次最多识别 ${MAX_CAPTURE_ITEMS} 笔收支`, 422, 'AI_V4_CAPTURE_LIMIT');
    // 日期：只认原话能明确算出的日期；说过一次且唯一时对缺省笔生效；没有/有歧义 → 留空。
    const today = todayShanghai(now());
    const sharedDate = extractSharedDate(message, { today });
    // 分类线索里去掉银行名：账户说法混进分类线索时，「交通银行手续费」不该因为含「交通」被归到交通。
    // 整个线索就是某个分类名时保持原样（用户可能真有一个按银行名命名的分类）。
    const bankNames = choices.banks.map(bank => bank.name);
    const categoryLead = value => {
      const raw = String(value ?? '');
      return choices.categories.some(row => String(row.name || '').trim() === raw.trim()) ? raw : withoutBankNames(raw, bankNames);
    };
    // fields 统一 11 键 shape（与前端 validateAiCaptureCard 契约一致）：parse 原始 6 键 +
    // 服务器锚定 4 键（categoryRef/accountRef/categoryName/accountName，命中才填，缺省 null）+ remark。
    const transactions = items.map((raw, index) => {
      const fields = { amount: raw.amount, direction: raw.direction, transDate: null,
        categoryRef: null, accountRef: null, payMethod: raw.payMethod,
        remark: raw.amount && amounts[index]?.amount === raw.amount ? amountAnalysis.remarks[index] : '',
        categoryHint: raw.categoryHint, accountHint: raw.accountHint, categoryName: null, accountName: null };
      // 方向一致性：分类 type 与本笔方向矛盾时不预填（expense↔支出、income↔收入），留空让用户选。
      const directionType = fields.direction === 1 ? 'income' : fields.direction === 0 ? 'expense' : null;
      // 分类线索只看本笔那一段（segment），不拿整句：不打标点时整句是一个小句，
      // 第一笔的分类名会贴给后面的每一笔（2026-12-12 实机：午饭、豆浆都被预填成买菜）。
      const category = matchUniqueCategory({ hint: categoryLead(fields.categoryHint),
        text: categoryLead(raw.segment || raw.clause || message), categories: choices.categories, directionType });
      if (category) { fields.categoryRef = category.ref; fields.categoryName = category.name; }
      // 本笔小句自己提到过日期（哪怕被判为未来/歧义）→ 不能再用整句 sharedDate 补，避免串日期。
      const clause = raw.clause || '';
      fields.transDate = extractTransactionDate(clause, { today }) || (hasDateExpression(clause) ? null : sharedDate);
      if (fields.accountHint) {
        const card = matchAccount(fields.accountHint, choices.cards);
        if (card) fields.accountRef = card.ref;
      }
      const { card, payMethod } = reconcileAccount(fields, { cards: choices.cards, message });
      fields.accountRef = card ? card.ref : null;
      fields.accountName = card ? card.name : null;
      fields.payMethod = payMethod;
      const validation = validateFields(fields, choices);
      return { fields, missing: validation.missing, errors: validation.errors, complete: validation.complete };
    });
    const allMissing = [...new Set(transactions.flatMap(txn => txn.missing))];
    const lines = transactions.map((txn, index) => {
      const fields = txn.fields;
      const direction = fields.direction === 1 ? '收入' : fields.direction === 0 ? '支出' : '方向待确认';
      const amount = fields.amount ? `${direction} ${fields.amount} 元` : '金额待补充';
      const date = fields.transDate ? `，日期 ${fields.transDate}` : '';
      const account = fields.accountName ? `，${fields.accountName}` : '';
      return `${index + 1}. ${amount}${date}${account}`;
    });
    const summaryNotice = amountAnalysis.summaryConflicts.length
      ? `逐笔金额合计为 ${amountAnalysis.summaryConflicts[0].calculatedAmount} 元，与原话汇总 ${amountAnalysis.summaryConflicts.map(item => item.statedAmount).join('、')} 元不同，请核对金额和汇总口径。\n`
      : '';
    const answer = summaryNotice + (allMissing.length
      ? `已识别 ${transactions.length} 笔收支，还缺：${allMissing.join('、')}。请在下方卡片补齐后确认入账。\n`
      : `已识别 ${transactions.length} 笔收支，请在下方卡片核对后确认入账。\n`) + lines.join('\n');
    const captureCard = { version: 1, captureId: crypto.randomUUID(), conversationId, turnId: requestId,
      status: 'open', createdAt: new Date(now()).toISOString(), transactions, choices };
    return { captureCard, answer: scrub ? scrub(answer) : answer, usage: usage || null, parseFallback,
      // 量级分歧留痕（供 v3Service 记审计）：金额已留空让用户填，不是静默修正。
      amountMagnitudeConflicts: amountMagnitudeConflicts.length ? amountMagnitudeConflicts : undefined };
  }

  return { enabled, tryCapture };
}

module.exports = { createChatCaptureBridge, CAPTURE_PROMPT_VERSION, enabled, hasAmountCandidate, MAX_CAPTURE_ITEMS,
  magnitudeMismatch, serverMissedMagnitude };
