const mysql = require('mysql2/promise');
const { AiError } = require('../core/errors');
const { isSupportedDraftCategory } = require('../business/draftPolicy');
const { financeQueryMoney } = require('./financeQueryMoney');
const { cardNameSql, cardBankJoin, dedupeCardNames } = require('../business/cardNames');

const CARD_NAME = cardNameSql();
const CARD_BANK_JOIN = cardBankJoin();
// 候选窗口口径（2026-11-25 审计修复 D1）：必须与 v4/choices.js 的展示侧**同一份数字**。
//   · 账户（卡）：100 —— 2026-11-22 LIMIT 50 事故的直接教训（81 张卡场景），卡行也更大；
//   · 分类：501 —— 字典类数据（低基数、结构化），V4 卡片本来就展示到 501 条，
//     接受侧若仍卡 100，用户「在卡上选到第 101~501 个分类」就会 409「分类过多」。
// 两侧常量漂移过一次（502 vs 101），因此这里与 v4/choices.js 都带注释互相引用。
const ACCOUNT_LIMIT = 100;
const CATEGORY_LIMIT = 501;

// Independent pool. Never import production writable pools or business models.
function createReadRepository(dbConfig) {
  const pool = mysql.createPool({ ...dbConfig, connectionLimit: 2, queueLimit: 8,
    waitForConnections: true, multipleStatements: false, connectTimeout: 5000, decimalNumbers: false });
  async function read(work) {
    const conn = await pool.getConnection();
    try {
      await conn.query('SET TRANSACTION READ ONLY');
      await conn.beginTransaction();
      const select = async (sql, params) => {
        const [rows] = await conn.execute({ sql, timeout: 5000 }, params);
        return rows;
      };
      const result = await work(select);
      await conn.rollback();
      return result;
    } catch (error) {
      await conn.rollback().catch(() => {});
      // 2026-11-25 复查 N2 配套：业务语义错误（如候选窗口超限 AI_SCOPE_TOO_LARGE）必须**原样透传**——
      // 原实现把一切错误都包装成 AI_READ_FAILED(503)，用户永远看不到「分类过多，请先使用手动记账」
      // 这类可行动文案（历史上 confirm 超限就是这样被吞掉的）。
      if (error instanceof AiError) throw error;
      throw new AiError('只读查询失败，请检查只读账户权限及数据库结构', 503, 'AI_READ_FAILED');
    } finally { conn.release(); }
  }
  const valid = `a.user_id = ? AND a.is_deleted = 0 AND a.reversed_id IS NULL
    AND a.pay_type <> '转账' AND a.category_id <> 'CATEGORY_REPAY'
    AND a.trans_date >= ? AND a.trans_date <= ?`;
  const { cny, unpriced, currency, total, forDirection } = financeQueryMoney();
  return {
    summary(userId, { startDate, endDate }) {
      return read(async select => {
        const params = [userId, startDate, endDate];
        const totals = await select(`SELECT
          ${forDirection(1)} AS income,
          ${forDirection(0)} AS expense,
          COUNT(*) AS count, COALESCE(SUM(${unpriced}), 0) AS unpricedCount FROM account a WHERE ${valid}`, params);
        const categories = await select(`SELECT a.direction, COALESCE(c.name, '未分类') AS category,
          ${total} AS amount, COUNT(*) AS count, COALESCE(SUM(${unpriced}), 0) AS unpricedCount FROM account a
          LEFT JOIN bus_category c ON c.id = a.category_id AND c.user_id = a.user_id AND c.is_deleted = 0
          WHERE ${valid} GROUP BY a.direction, COALESCE(c.name, '未分类') ORDER BY amount DESC LIMIT 30`, params);
        return { startDate, endDate, currency: 'CNY', ...totals[0], incomplete: Number(totals[0]?.unpricedCount || 0) > 0,
          categories: categories.map(row => ({ ...row, incomplete: Number(row.unpricedCount || 0) > 0 })), categoryLimit: 30,
          policy: '消费口径：剔除转账、信用卡还款、已删除及冲正流水；已知币种与有效冻结汇率按每笔折人民币至分。币种缺失或无效、汇率缺失或非正的记录未计金额；全部未定价时金额为空，不是完整总额。' };
      });
    },
    transactions(userId, { startDate, endDate, categoryId, limit, offset }) {
      return read(async select => {
        const filter = categoryId ? ' AND a.category_id = ?' : '';
        const params = [userId, startDate, endDate, ...(categoryId ? [categoryId] : [])];
        const totals = await select(`SELECT COUNT(*) AS count, COALESCE(SUM(${unpriced}), 0) AS unpricedCount FROM account a WHERE ${valid}${filter}`, params);
        const rows = await select(`SELECT DATE_FORMAT(a.trans_date, '%Y-%m-%d') AS date, a.direction, a.amount, ${currency} AS currency,
          ${cny} AS amountCNY, COALESCE(c.name, '未分类') AS category, a.remark FROM account a
          LEFT JOIN bus_category c ON c.id = a.category_id AND c.user_id = a.user_id AND c.is_deleted = 0
          WHERE ${valid}${filter} ORDER BY a.trans_date DESC, a.id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
        return { startDate, endDate, rows, total: totals[0].count, unpricedCount: totals[0].unpricedCount || 0,
          incomplete: Number(totals[0].unpricedCount || 0) > 0, limit, offset,
          hasMore: offset + rows.length < totals[0].count };
      });
    },
    choices(userId) {
      return read(async select => {
        // 窗口是内部常量（非用户输入），拼成字面量保持「SQL 固定、参数只有 userId」的既有契约
        // （tests/unit/aiReadRepository.test.js 明确断言 params 只有 userId）。
        const categories = await select(`SELECT id, name, type FROM bus_category
          WHERE user_id = ? AND is_deleted = 0 AND type IN ('income', 'expense')
          ORDER BY sort, id LIMIT ${CATEGORY_LIMIT + 1}`, [userId]);
        const accounts = await select(`SELECT c.id, ${CARD_NAME} AS name,
          c.card_type AS type, CASE WHEN c.last4_no REGEXP '^[0-9]{1,4}$' THEN c.last4_no ELSE NULL END AS tail
          FROM card_base c ${CARD_BANK_JOIN} WHERE c.user_id = ? AND c.is_deleted = 0 AND c.status = '正常'
          ORDER BY c.id LIMIT ${ACCOUNT_LIMIT + 1}`, [userId]);
        // 超限判定与 v4/choices.js 同口径：**按取回的原始行数判定**（两侧必须一致）。
        // 2026-11-25 复查 N2 + 第三轮审计 P2：曾出现「一侧按过滤前、一侧按过滤后」——
        //   · 不一致时，用户在卡片上选得到、提交却 409；
        //   · 都按过滤后时，原始行超限但过滤后不超 → 用户拿到**被静默截断**的候选（更隐蔽）。
        // 结论：两侧都按**原始行数**判定并报错 —— 宁可明确拒绝，也不给一份残缺候选。
        // 注意判定用的是原始行（过滤前），返回给调用方的仍是过滤后的结果。
        if (categories.length > CATEGORY_LIMIT)
          throw new AiError('分类过多，请先使用手动记账', 400, 'AI_SCOPE_TOO_LARGE');
        if (accounts.length > ACCOUNT_LIMIT)
          throw new AiError('账户过多，请先使用手动记账', 400, 'AI_SCOPE_TOO_LARGE');
        // Same shared rule as the V3 repository: no "未命名账户" and no duplicate names.
        return { categories: categories.filter(isSupportedDraftCategory), accounts: dedupeCardNames(accounts) };
      });
    },
    // 2026-11-25 第三轮审计 P2：按 id 精确取候选（**不受候选窗口限制**）。
    // 用途：读历史草稿时只需该草稿引用的那一条分类/账户——账户多的用户不该因为
    // "候选过多"就打不开自己的草稿。
    choicesByIds(userId, { categoryIds = [], accountIds = [] } = {}) {
      return read(async select => {
        const ids = value => (Array.isArray(value) ? value.filter(item => typeof item === 'string' && item) : []);
        const categoryIdList = ids(categoryIds);
        const accountIdList = ids(accountIds);
        const categories = categoryIdList.length
          ? await select(`SELECT id, name, type FROM bus_category
              WHERE user_id = ? AND is_deleted = 0 AND id IN (${categoryIdList.map(() => '?').join(',')})`,
          [userId, ...categoryIdList])
          : [];
        const accounts = accountIdList.length
          ? await select(`SELECT c.id, ${CARD_NAME} AS name,
              c.card_type AS type, CASE WHEN c.last4_no REGEXP '^[0-9]{1,4}$' THEN c.last4_no ELSE NULL END AS tail
              FROM card_base c ${CARD_BANK_JOIN}
              WHERE c.user_id = ? AND c.is_deleted = 0 AND c.status = '正常' AND c.id IN (${accountIdList.map(() => '?').join(',')})`,
          [userId, ...accountIdList])
          : [];
        return { categories, accounts: dedupeCardNames(accounts) };
      });
    },
    close: () => pool.end(),
  };
}
// 口径常量导出（2026-11-25 审计修复 D1）：与 v4/choices.js 的 V4_CHOICE_LIMITS 必须相等，
// 一致性由 tests/unit/aiV4Boundary.test.js 守护。
module.exports = { createReadRepository, V3_CHOICE_LIMITS: { accounts: ACCOUNT_LIMIT, categories: CATEGORY_LIMIT } };
