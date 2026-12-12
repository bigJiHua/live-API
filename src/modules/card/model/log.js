const db = require('../../../common/config/db');
const idUtils = require('../../../common/utils/idUtils');

/**
 * 卡片操作日志模型 - 对应数据库 card_log 表
 *
 * change_detail（JSON）结构：[{ field, label, old, new }]
 * - field：card_base 的驼峰字段名（如 last4No）
 * - old/new：已格式化好的展示值（是/否、银行名、池名等）
 */
class CardLog {
  static tableName = 'card_log';

  /** 重点字段：编辑页「重要变更」与日志页高亮只认这些 */
  static IMPORTANT_FIELDS = [
    'bankId',
    'last4No',
    'cardBin',
    'alias',
    'cardLevel',
    'cardOrg',
    'expireDate',
    'billDay',
    'repayDay',
    'creditLimit',
    'tempLimit',
    'status',
    'sharePoolId',
  ];

  static _parseDetail(value) {
    if (!value) return [];
    if (Array.isArray(value)) return value;
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  static _toRow(row) {
    return {
      id: row.id,
      cardId: row.card_id,
      cardAlias: row.card_alias || '',
      cardLast4: row.card_last4 || '',
      operateType: row.operate_type,
      operateTime: row.operate_time,
      operateIp: row.operate_ip || '',
      changes: this._parseDetail(row.change_detail),
    };
  }

  /**
   * 获取卡片日志列表（分页）
   * @param {string} userId
   * @param {{cardId?:string, operateType?:string, page?:number, pageSize?:number}} filters
   * @returns {{list:Array, total:number, page:number, pageSize:number}}
   */
  static async findAll(userId, filters = {}) {
    let whereClause = 'WHERE cl.user_id = ? AND cl.is_deleted = 0';
    const params = [userId];

    if (filters.cardId) {
      whereClause += ' AND cl.card_id = ?';
      params.push(filters.cardId);
    }

    if (filters.operateType) {
      whereClause += ' AND cl.operate_type = ?';
      params.push(filters.operateType);
    }

    if (filters.keyword) {
      const escaped = String(filters.keyword).replace(/[\\%_]/g, '\\$&');
      const like = `%${escaped}%`;
      whereClause += ` AND (cl.operate_type LIKE ? OR c.alias LIKE ? OR c.last4_no LIKE ? OR CAST(cl.change_detail AS CHAR) LIKE ?)`;
      params.push(like, like, like, like);
    }

    const page = Math.max(1, parseInt(filters.page, 10) || 1);
    // 单页上限 100，避免日志页被大 pageSize 拖死
    const pageSize = Math.min(100, Math.max(1, parseInt(filters.pageSize, 10) || 20));
    const offset = (page - 1) * pageSize;

    const [countRows] = await db.execute(
      `SELECT COUNT(*) AS total
       FROM ${this.tableName} cl
       LEFT JOIN card_base c ON cl.card_id = c.id
       ${whereClause}`,
      params
    );

    const query = `
      SELECT cl.*, c.alias as card_alias, c.last4_no as card_last4
      FROM ${this.tableName} cl
      LEFT JOIN card_base c ON cl.card_id = c.id
      ${whereClause}
      ORDER BY cl.operate_time DESC, cl.id DESC
      LIMIT ${pageSize} OFFSET ${offset}
    `;
    const [rows] = await db.execute(query, params);
    return {
      list: rows.map((row) => this._toRow(row)),
      total: Number(countRows[0]?.total) || 0,
      page,
      pageSize,
    };
  }

  /**
   * 重点字段变更记录（编辑页展示用）
   * 倒序扫描最近 100 条「更新卡片」日志，展开 change_detail 后仅保留重点字段。
   * @returns {Array<{time:string, field:string, label:string, old:string, new:string}>}
   */
  static async findImportantChanges(cardId, userId, limit = 5) {
    const max = Math.min(20, Math.max(1, parseInt(limit, 10) || 5));
    const [rows] = await db.execute(
      `SELECT operate_time, change_detail
       FROM ${this.tableName}
       WHERE user_id = ? AND card_id = ? AND operate_type = '更新卡片'
         AND change_detail IS NOT NULL AND is_deleted = 0
       ORDER BY operate_time DESC, id DESC
       LIMIT 100`,
      [userId, cardId]
    );

    const important = [];
    for (const row of rows) {
      for (const change of this._parseDetail(row.change_detail)) {
        if (!this.IMPORTANT_FIELDS.includes(change?.field)) continue;
        important.push({
          time: row.operate_time,
          field: change.field,
          label: change.label || change.field,
          old: change.old ?? '',
          new: change.new ?? ''
        });
        if (important.length >= max) return important;
      }
    }
    return important;
  }

  /**
   * 创建日志
   * @param {object} payload
   * @param {Array<{field,label,old,new}>|null} payload.changeDetail 字段变更明细
   */
  static async create({ userId, cardId, operateType, operateTime, operateIp, changeDetail }) {
    const id = idUtils.billId();
    const detail = Array.isArray(changeDetail) && changeDetail.length > 0
      ? JSON.stringify(changeDetail)
      : null;

    const query = `
      INSERT INTO ${this.tableName} (
        id, card_id, user_id, operate_type, operate_time, operate_ip, change_detail, is_deleted
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 0)
    `;

    await db.execute(query, [
      id,
      cardId,
      userId,
      operateType,
      operateTime || String(Date.now()),
      operateIp || '',
      detail
    ]);

    return { id, cardId, userId, operateType };
  }

  /**
   * 记录卡片操作
   */
  static async log(cardId, userId, operateType, operateIp, changeDetail) {
    return this.create({
      cardId,
      userId,
      operateType,
      operateTime: String(Date.now()),
      operateIp,
      changeDetail
    });
  }
}

module.exports = CardLog;
