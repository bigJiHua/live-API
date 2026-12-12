// V4 候选获取：直接查用户数据库的 card_base 和 bus_category 表。
// 返回 ref = 数据库 id（confirm 端点直接用它创建交易），不做 r_ 映射。
//
// 2026-11-22 实机复盘修正（会话 258cc419）：原查询是 `LIMIT 50` 且**无 ORDER BY**，
// 而该用户有 81 张可见卡——尾号 6036 的「超惠真金」（信用卡）被 LIMIT 截断，
// V4 卡片因此无法自动命中账户，只能让用户手选；V3 的 list_choices 用 LIMIT 101 能取到。
// 现与 V3 记账候选口径（readRepository.choices，即 confirm 端点最终接受的口径）完全对齐：
//   卡片：status='正常' + ORDER BY sort,id + LIMIT 101，超 100 张报错；
//   分类：isSupportedDraftCategory 过滤（转账/还款/提现等专项分类不可作普通收支）。
// 口径对齐的意义：用户在卡片上选中的候选，confirm 端点一定能解析（不再出现「选了却提交失败」）。
//
// 2026-11-22 负责人数据策略（本文件随之改造）：
//   ① 识别主键改为「银行 / 卡类型 / 尾号」，别名只作最后兜底（见 service/business/cardIdentity.js）；
//   ② 银行（bus_category type='bank'）与卡类型是分类项 → 单独成组给出（banks / cardTypes），
//      模型能直接说「工商银行的信用卡」，不必从卡片名里猜银行；
//   ③ 分类行把「ID（ref）」与「实际名称（name）」彻底分开，服务器按 ID 落地；
//   ④ LIMIT 白名单：banks / cardTypes / categories 属字典类数据，**不受 101 行窗口限制**
//      （完整给出），只有卡明细（cards）保留窗口与超限护栏。
const { AiError } = require('../service/core/errors');
const { cardBankJoin, dedupeCardNames } = require('../service/business/cardNames');
const { isSupportedDraftCategory } = require('../service/business/draftPolicy');
const { toCardIdentityRows, cardTypeName } = require('../service/business/cardIdentity');

const CARD_BANK_JOIN = cardBankJoin();
const ROW_LIMIT = 100;
// 字典类数据（银行分类 / 卡类型 / 收支分类）不受窗口限制：低基数、结构化、必须完整。
const DICTIONARY_LIMIT = 501;

async function listChoiceRows(executor, userId) {
  // card_org（卡组织）随行给出：同一银行同一卡类型的卡常有多张，卡组织是能在行内继续收窄的事实
  // （2026-12-12 实测：19 个多卡组里 26 张卡可被「银行+卡类型+卡组织」唯一指认）。
  // card_org 是建表自带的 NOT NULL 列（三个版本的建表脚本都有），不是可选迁移。
  const [cards] = await executor.execute(
    `SELECT c.id, c.card_type AS cardType, c.alias AS alias, c.card_org AS cardOrg,
            CASE WHEN c.last4_no REGEXP '^[0-9]{1,4}$' THEN c.last4_no ELSE NULL END AS tail,
            c.bank_id AS bankRef, bank.name AS bankName
       FROM card_base c ${CARD_BANK_JOIN}
      WHERE c.user_id = ? AND c.is_deleted = 0 AND c.status = '正常'
      ORDER BY c.sort, c.id LIMIT ${ROW_LIMIT + 1}`, [userId]);
  const [categories] = await executor.execute(
    `SELECT id, name, type, remark FROM bus_category
      WHERE user_id = ? AND is_deleted = 0 AND type IN ('expense', 'income')
      ORDER BY sort, id LIMIT ${DICTIONARY_LIMIT + 1}`, [userId]);
  const [banks] = await executor.execute(
    `SELECT id, name FROM bus_category
      WHERE user_id = ? AND is_deleted = 0 AND type = 'bank'
      ORDER BY sort, id LIMIT ${DICTIONARY_LIMIT + 1}`, [userId]);
  const cardRows = dedupeCardNames(toCardIdentityRows(cards || []));
  const categoryRows = (categories || []).filter(isSupportedDraftCategory).map(row => ({
    ref: row.id, id: row.id,
    name: row.name || '', type: row.type || '', remark: row.remark || '',
  }));
  const bankRows = (banks || []).map(row => ({
    ref: row.id, id: row.id,
    name: row.name || '', type: 'bank',
  }));
  const cardTypeRows = [...new Set(cardRows.map(row => row.cardType).filter(Boolean))].map(type => ({
    ref: type, id: type,
    name: cardTypeName(type), type,
  }));
  // 超限判定按**取回的原始行数**（与 service/query/readRepository.js 的 choices 同口径）。
  // 2026-11-25 第三轮审计 P2：若这里按过滤后判定、接受侧按原始判定，会出现
  // 「卡片侧不报错（拿到被静默截断的候选）、接受侧 400」或反过来的不一致。
  // 统一按原始行数判定并报错：宁可明确拒绝，不给残缺候选。
  if ((cards || []).length > ROW_LIMIT) {
    throw new AiError('账户或分类过多，请先使用手动记账', 400, 'AI_SCOPE_TOO_LARGE');
  }
  if ((categories || []).length > DICTIONARY_LIMIT || (banks || []).length > DICTIONARY_LIMIT) {
    throw new AiError('分类过多，请先使用手动记账', 400, 'AI_SCOPE_TOO_LARGE');
  }
  return { cards: cardRows, categories: categoryRows, banks: bankRows, cardTypes: cardTypeRows };
}

// 口径常量导出（2026-11-25 审计修复 D1）：接受侧 service/query/readRepository.js 的
// ACCOUNT_LIMIT / CATEGORY_LIMIT 必须与这里**完全相等**，否则用户「在卡上选到、提交却 409」
// 会再次出现（历史上就是 502 vs 101 的漂移）。一致性由 tests/unit/aiV4Boundary.test.js 守护。
module.exports = { listChoiceRows, V4_CHOICE_LIMITS: { cards: ROW_LIMIT, dictionary: DICTIONARY_LIMIT } };

