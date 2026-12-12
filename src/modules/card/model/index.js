const db = require('../../../common/config/db');
const idUtils = require('../../../common/utils/idUtils');
const CardBill = require('./bill');
// 延迟加载，避免与 CreditCore 形成循环依赖

/**
 * 卡片模型 - 对应数据库 card_base 表
 */
class Card {
  static tableName = 'card_base';

  // 虚拟账户类型
  static VIRTUAL_CARDS = {
    CASH: 'xxxx',     // 现金
    BALANCE: 'yyyy',  // 余额（微信+支付宝）
  };

  // 卡片编辑可记录字段（白名单）——字段名 → 中文标签
  static CHANGE_FIELD_META = {
    bankId: '银行',
    cardLevel: '卡等级',
    mainSub: '主副卡',
    cardOrg: '卡组织',
    cardLength: '卡号长度',
    last4No: '卡号后4位',
    cardBin: '卡BIN',
    alias: '卡片别名',
    cardImg: '卡面',
    openDate: '开卡日期',
    expireDate: '过期日期',
    billDay: '账单日',
    repayDay: '还款日',
    currency: '币种',
    status: '卡片状态',
    isDefault: '设为默认卡',
    isHide: '隐藏卡片',
    sort: '排序',
    tag: '标签',
    remark: '备注',
    color: '卡片颜色',
    annualFee: '年费',
    feeFreeRule: '免年费规则',
    creditLimit: '信用额度',
    tempLimit: '临时额度',
    pointsRate: '积分比例',
    sharePoolId: '共享额度池',
    sourceFrom: '来源'
  };

  static CHANGE_FIELD_COLUMNS = {
    bankId: 'bank_id',
    cardLevel: 'card_level',
    mainSub: 'main_sub',
    cardOrg: 'card_org',
    cardLength: 'card_length',
    last4No: 'last4_no',
    cardBin: 'card_bin',
    alias: 'alias',
    cardImg: 'card_img',
    openDate: 'open_date',
    expireDate: 'expire_date',
    billDay: 'bill_day',
    repayDay: 'repay_day',
    currency: 'currency',
    status: 'status',
    isDefault: 'is_default',
    isHide: 'is_hide',
    sort: 'sort',
    tag: 'tag',
    remark: 'remark',
    color: 'color',
    annualFee: 'annual_fee',
    feeFreeRule: 'fee_free_rule',
    creditLimit: 'credit_limit',
    tempLimit: 'temp_limit',
    pointsRate: 'points_rate',
    sharePoolId: 'share_pool_id',
    sourceFrom: 'source_from'
  };

  /**
   * 计算卡片编辑的字段差异（供 card_log.change_detail 使用）
   * @param {object|null} original 更新前的卡片行
   * @param {object} updates 前端提交的字段
   * @returns {Promise<Array<{field:string,label:string,old:string,new:string}>>}
   */
  static async buildChangeDetail(original, updates = {}) {
    if (!original) return [];

    const numericFields = new Set(['sort', 'billDay', 'repayDay', 'creditLimit', 'tempLimit', 'pointsRate', 'annualFee']);
    const boolFields = new Set(['isDefault', 'isHide']);
    const changed = [];

    for (const [field, label] of Object.entries(this.CHANGE_FIELD_META)) {
      if (!Object.prototype.hasOwnProperty.call(updates, field)) continue;
      const oldRaw = original[this.CHANGE_FIELD_COLUMNS[field]];
      const newRaw = updates[field];

      let same;
      if (boolFields.has(field)) {
        same = Boolean(Number(oldRaw)) === Boolean(newRaw);
      } else if (numericFields.has(field)) {
        same = Number(oldRaw || 0) === Number(newRaw || 0);
      } else if (field === 'sharePoolId') {
        same = (oldRaw || null) === (newRaw || null);
      } else {
        same = String(oldRaw ?? '') === String(newRaw ?? '');
      }
      if (!same) changed.push({ field, label, oldRaw, newRaw });
    }

    if (changed.length === 0) return [];

    // 银行/共享池存的是 ID，日志里换成可读名称
    const nameMap = {};
    const resolve = async (field, table, nameColumn, extraWhere = '') => {
      const ids = [...new Set(changed
        .filter((c) => c.field === field)
        .flatMap((c) => [c.oldRaw, c.newRaw])
        .filter(Boolean))];
      if (ids.length === 0) return;
      const placeholders = ids.map(() => '?').join(',');
      const [rows] = await db.execute(
        `SELECT id, ${nameColumn} AS name FROM ${table} WHERE user_id = ? AND id IN (${placeholders}) ${extraWhere}`,
        [original.user_id, ...ids]
      );
      rows.forEach((row) => { nameMap[`${field}:${row.id}`] = row.name || ''; });
    };
    await resolve('bankId', 'bus_category', 'name', "AND type = 'bank'");
    await resolve('sharePoolId', 'card_credit_pool', 'bank_name');

    const formatValue = (field, value) => {
      if (field === 'bankId' || field === 'sharePoolId') {
        if (!value) return '未设置';
        return nameMap[`${field}:${value}`] || String(value);
      }
      if (boolFields.has(field)) return Number(value) ? '是' : '否';
      if (value === undefined || value === null || value === '') return '未设置';
      if (numericFields.has(field)) {
        const n = Number(value);
        return Number.isFinite(n) ? String(n) : String(value);
      }
      if (field === 'cardImg') return String(value).split('/').pop() || '未设置';
      return String(value);
    };

    return changed.map(({ field, label, oldRaw, newRaw }) => ({
      field,
      label,
      old: formatValue(field, oldRaw),
      new: formatValue(field, newRaw)
    }));
  }

  /**
   * 生成卡片快照明细（创建/删除日志用）：以空值为基线，记录当前字段值
   * @param {object} card card_base 行
   */
  static async buildSnapshotDetail(card) {
    if (!card) return [];
    const updates = {
      bankId: card.bank_id,
      cardLevel: card.card_level,
      mainSub: card.main_sub,
      cardOrg: card.card_org,
      cardLength: card.card_length,
      last4No: card.last4_no,
      cardBin: card.card_bin,
      alias: card.alias,
      cardImg: card.card_img,
      openDate: card.open_date,
      expireDate: card.expire_date,
      billDay: card.bill_day,
      repayDay: card.repay_day,
      currency: card.currency,
      status: card.status,
      isDefault: card.is_default,
      isHide: card.is_hide,
      sort: card.sort,
      tag: card.tag,
      remark: card.remark,
      color: card.color,
      annualFee: card.annual_fee,
      feeFreeRule: card.fee_free_rule,
      creditLimit: card.credit_limit,
      tempLimit: card.temp_limit,
      pointsRate: card.points_rate,
      sharePoolId: card.share_pool_id,
      sourceFrom: card.source_from
    };
    const baseline = { id: card.id, user_id: card.user_id };
    return this.buildChangeDetail(baseline, updates);
  }


  /**
   * 初始化虚拟账户（现金、余额）
   * 在 card_base 表中创建虚拟账户记录（如果不存在）
   * 虚拟银行分类写入 bus_category 表 (type='bank')
   */
  static async initVirtualCards(userId) {
    const now = String(Date.now());
    const results = [];

    // 1. 初始化虚拟银行分类到 bus_category 表
    const BusBank = require('../../category/model/bank');
    await BusBank.initVirtualBanks(userId);

    // 2. 创建/更新虚拟卡片（只创建不存在的，不重复更新）
    for (const [type, cardId] of Object.entries(this.VIRTUAL_CARDS)) {
      const alias = type === 'CASH' ? '现金' : '余额';
      const cardType = type === 'CASH' ? 'virtual_cash' : 'virtual_balance';
      const bankId = cardId; // xxxx 或 yyyy

      // 检查是否已存在
      const [existing] = await db.execute(
        'SELECT id, bank_id FROM card_base WHERE id = ? AND user_id = ?',
        [cardId, userId]
      );

      if (existing.length === 0) {
        // 创建新记录 - 所有字段都用占位符
        const query = `
          INSERT INTO card_base (
            id, user_id, bank_id, card_type, card_level, main_sub, card_org,
            card_length, last4_no, card_bin, credit_limit, temp_limit,
            alias, card_img, open_date, expire_date,
            bill_day, repay_day, currency, status, is_default, is_hide, sort,
            tag, remark, color, annual_fee, fee_free_rule, source_from,
            points_rate, create_time, update_time, is_deleted
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `;
        await db.execute(query, [
          cardId, userId, bankId, cardType, '000', '000', '000',
          '0', '0000', '000', 0, 0,
          alias, '', '0000-00-00', '0000-00-00',
          0, 0, 'CNY', '正常', 0, 0, 99,
          '', '', '#999999', 0, '', '系统',
          1, now, now, 0
        ]);
        console.log(`[虚拟账户] 创建 ${alias} (${cardId})`);
      } else if (existing[0].bank_id !== bankId) {
        // 仅当 bank_id 不匹配时才更新
        await db.execute(
          'UPDATE card_base SET bank_id = ?, update_time = ? WHERE id = ? AND user_id = ?',
          [bankId, now, cardId, userId]
        );
        console.log(`[虚拟账户] 修复 bank_id: ${existing[0].bank_id} -> ${bankId}`);
      }

      // 获取并返回虚拟账户信息
      const [rows] = await db.execute(
        'SELECT * FROM card_base WHERE id = ? AND user_id = ?',
        [cardId, userId]
      );
      if (rows[0]) {
        results.push(rows[0]);
      }
    }

    return results;
  }

  /**
   * 获取卡片列表 - 根据卡类型返回不同字段
   * 自动初始化虚拟账户（如果不存在）
   */
  static async findAll(userId, filters = {}, executor) {
    // 确保虚拟账户已初始化
    await this.initVirtualCards(userId);
    // 🔄 2026-10-13（api.md P2-6）：executor 透传——aggregate 在事务内被调用时
    //    （AccountSettlement.validate → CreditCore.aggregate(user_id, conn)），
    //    查询必须走同一连接才能读到事务内未提交数据。不传时行为不变。
    const ex = executor || db;

    let whereClause = `WHERE ${this.tableName}.user_id = ? AND ${this.tableName}.is_deleted = 0`;
    const params = [userId];

    // 默认只返回可用卡（排除已注销与隐藏卡）；卡片列表页/日志选卡器需显式传 includeInactive
    if (!filters.includeInactive) {
      whereClause += ` AND ${this.tableName}.status <> '注销' AND ${this.tableName}.is_hide = 0`;
    }

    if (filters.cardType) {
      whereClause += ` AND ${this.tableName}.card_type = ?`;
      params.push(filters.cardType);
    }

    if (filters.isHide !== undefined) {
      whereClause += ` AND ${this.tableName}.is_hide = ?`;
      params.push(filters.isHide);
    }

    // 根据卡类型返回不同字段
    // 银行名：LEFT JOIN bus_category(type='bank')，供前端 `alias || 银行名(尾号)` 兜底展示
    const bankJoin = `LEFT JOIN bus_category b ON b.id = ${this.tableName}.bank_id AND b.type = 'bank' AND b.is_deleted = 0`;
    const bankSelect = `, b.name AS bank_name`;

    if (filters.cardType === 'credit') {
      // 信用卡返回完整字段
      const query = `
        SELECT ${this.tableName}.id, ${this.tableName}.user_id, ${this.tableName}.bank_id, ${this.tableName}.card_type, ${this.tableName}.card_bin, ${this.tableName}.card_length, ${this.tableName}.last4_no, ${this.tableName}.alias,
               ${this.tableName}.open_date, ${this.tableName}.expire_date, ${this.tableName}.card_org, ${this.tableName}.tag, ${this.tableName}.bill_day, ${this.tableName}.repay_day,
               ${this.tableName}.credit_limit, ${this.tableName}.temp_limit, ${this.tableName}.points_rate, ${this.tableName}.share_pool_id,
               ${this.tableName}.status, ${this.tableName}.is_hide,
               ${this.tableName}.card_img, ${this.tableName}.color${bankSelect}
        FROM ${this.tableName}
        ${bankJoin}
        ${whereClause}
        ORDER BY ${this.tableName}.is_default DESC, ${this.tableName}.sort ASC, ${this.tableName}.create_time DESC
      `;
      const [rows] = await ex.execute(query, params);
      return rows;
    } else if (filters.cardType === 'debit') {
      // 借记卡返回基础字段
      const query = `
        SELECT ${this.tableName}.id, ${this.tableName}.user_id, ${this.tableName}.bank_id, ${this.tableName}.card_type, ${this.tableName}.card_bin, ${this.tableName}.card_length, ${this.tableName}.last4_no, ${this.tableName}.alias,
               ${this.tableName}.open_date, ${this.tableName}.expire_date, ${this.tableName}.card_org, ${this.tableName}.tag, ${this.tableName}.status, ${this.tableName}.is_hide,
               ${this.tableName}.card_img, ${this.tableName}.color${bankSelect}
        FROM ${this.tableName}
        ${bankJoin}
        ${whereClause}
        ORDER BY ${this.tableName}.is_default DESC, ${this.tableName}.sort ASC, ${this.tableName}.create_time DESC
      `;
      const [rows] = await ex.execute(query, params);
      return rows;
    } else {
      // 不筛选时默认返回信用卡字段
      const query = `
        SELECT ${this.tableName}.id, ${this.tableName}.user_id, ${this.tableName}.bank_id, ${this.tableName}.card_type, ${this.tableName}.card_bin, ${this.tableName}.card_length, ${this.tableName}.last4_no, ${this.tableName}.alias,
               ${this.tableName}.open_date, ${this.tableName}.expire_date, ${this.tableName}.card_org, ${this.tableName}.tag, ${this.tableName}.bill_day, ${this.tableName}.repay_day,
               ${this.tableName}.credit_limit, ${this.tableName}.temp_limit, ${this.tableName}.points_rate, ${this.tableName}.share_pool_id,
               ${this.tableName}.status, ${this.tableName}.is_hide,
               ${this.tableName}.card_img, ${this.tableName}.color${bankSelect}
        FROM ${this.tableName}
        ${bankJoin}
        ${whereClause}
        ORDER BY ${this.tableName}.is_default DESC, ${this.tableName}.sort ASC, ${this.tableName}.create_time DESC
      `;
      const [rows] = await ex.execute(query, params);
      return rows;
    }
  }

  /**
   * 根据ID查找卡片
   * 🔄 2026-10-13（api.md P2-6）：新增 executor 参数——CreditCore 在事务内重算账单时，
   *    findById 原先走全局 db 读不到事务内未提交的卡变更（如改 bill_day 后重算用旧值）。
   *    不传时行为不变（全局 db），现有调用方零影响。
   */
  static async findById(id, userId, executor) {
    const ex = executor || db;
    const query = `SELECT * FROM ${this.tableName} WHERE id = ? AND user_id = ? AND is_deleted = 0`;
    const [rows] = await ex.execute(query, [id, userId]);
    return rows[0] || null;
  }

  /**
   * 创建卡片
   */
  static async create({
    userId,
    bankId,
    cardType,
    cardLevel,
    mainSub,
    cardOrg,
    cardLength,
    last4No,
    cardBin,
    creditLimit,
    tempLimit,
    alias,
    cardImg,
    openDate,
    expireDate,
    billDay,
    repayDay,
    currency,
    status,
    isDefault,
    isHide,
    sort,
    tag,
    remark,
    color,
    annualFee,
    feeFreeRule,
    sourceFrom,
    pointsRate,
    sharePoolId
  }) {
    const id = idUtils.billId();
    const now = String(Date.now());

    // C6：sharePoolId 必须验证池归属，禁止绕过 CreditPool 管理链路直接写入不存在的池
    if (sharePoolId) {
      const CreditPool = require('./pool');
      const pool = await CreditPool.findById(sharePoolId, userId);
      if (!pool) throw new Error('共享池不存在');
    }

    const query = `
      INSERT INTO ${this.tableName} (
        id, user_id, bank_id, card_type, card_level, main_sub, card_org,
        card_length, last4_no, card_bin, credit_limit, temp_limit,
        alias, card_img, open_date, expire_date,
        bill_day, repay_day, currency, status, is_default, is_hide, sort,
        tag, remark, color, annual_fee, fee_free_rule, source_from,
        share_pool_id, points_rate, create_time, update_time, is_deleted
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
    `;

    await db.execute(query, [
      id,
      userId,
      bankId || '',
      cardType || 'debit',
      cardLevel || '',
      mainSub || '主卡',
      cardOrg || '',
      cardLength || '19',
      last4No || '',
      cardBin || '',
      creditLimit || 0,
      tempLimit || 0,
      alias || '',
      cardImg || '',
      openDate || '',
      expireDate || '',
      billDay || 0,
      repayDay || 0,
      currency || 'CNY',
      status || '正常',
      isDefault ? 1 : 0,
      isHide ? 1 : 0,
      sort || 99,
      tag || '',
      remark || '',
      color || '#0052cc',
      annualFee || 0,
      feeFreeRule || '',
      sourceFrom || '手动',
      sharePoolId || null,
      pointsRate || 1,
      now,
      now
    ]);

    // 信用卡：立即初始化当前月账单
    if (cardType === 'credit') {
      try {
        const CardBill = require('./bill');
        await CardBill.getOrCreateBill(id, userId);
      } catch (err) {
        console.error('初始化账单失败:', err);
      }
    }

    return this.findById(id, userId);
  }

  /**
   * 更新卡片
   */
  static async update(id, userId, updates, options = {}) {
    // console.log('[Card.update] 接收到的 updates:', JSON.stringify(updates));
    
    // 获取原始卡片数据
    const original = await this.findById(id, userId);
    // 注销属于敏感操作：必须走 POST /card/:id/cancel（PIN 验证），禁止普通编辑接口绕过
    if (original && updates.status === '注销' && original.status !== '注销' && !options.allowCancel) {
      throw new Error('注销卡片请使用注销接口（需 PIN 验证）');
    }
    // P1-3 审计：禁止 credit ⇄ debit 类型切换——切换会让历史流水被重新解读（信用债务消失/借记支出被当信用负债），
    // 如需变更类型，必须先冲正/迁移该卡全部历史流水后重新创建。
    if (original && updates.cardType !== undefined && updates.cardType !== original.card_type) {
      throw new Error('不允许修改卡片类型（信用卡/借记卡不可互相切换）。如需变更，请删除卡片后重新创建');
    }
    const billDayChanged = updates.billDay !== undefined && original && updates.billDay !== original.bill_day;
    const repayDayChanged = updates.repayDay !== undefined && original && updates.repayDay !== original.repay_day;
    const isCreditCard = original && original.card_type === 'credit';

    // R6：信用卡 billDay/repayDay 必须 1-31（null/0 会让 REPAY_DATE_SQL 与 #computeMonths 计算失效、
    //     MySQL STR_TO_DATE 返回 NULL 导致逾期判断与还款日展示异常）
    if (isCreditCard) {
      if (updates.billDay !== undefined) {
        const bd = Number(updates.billDay);
        if (!Number.isInteger(bd) || bd < 1 || bd > 31) {
          throw new Error('信用卡账单日必须在 1-31 之间');
        }
      }
      if (updates.repayDay !== undefined) {
        const rd = Number(updates.repayDay);
        if (!Number.isInteger(rd) || rd < 1 || rd > 31) {
          throw new Error('信用卡还款日必须在 1-31 之间');
        }
      }
    }

    // 信用卡修改账单日/还款日：检查是否是新卡
    if (isCreditCard && (billDayChanged || repayDayChanged)) {
      const hasAccountRecords = await this._hasAccountRecords(id, userId);
      const hasRepayRecords = await this._hasRepayRecords(id);
      
      if (hasAccountRecords || hasRepayRecords) {
        throw new Error('该卡片已有收支记录或还款记录，不允许修改账单日/还款日。如需修改，请删除相关记录后重新创建卡片。');
      }
      
      // console.log('[Card.update] 新卡检测通过，允许修改账单日/还款日');
    }

    const now = String(Date.now());
    const fields = [];
    const params = [];

    const fieldMap = {
      bankId: 'bank_id',
      cardType: 'card_type',
      cardLevel: 'card_level',
      mainSub: 'main_sub',
      cardOrg: 'card_org',
      cardLength: 'card_length',
      last4No: 'last4_no',
      cardBin: 'card_bin',
      alias: 'alias',
      cardImg: 'card_img',
      openDate: 'open_date',
      expireDate: 'expire_date',
      billDay: 'bill_day',
      repayDay: 'repay_day',
      currency: 'currency',
      status: 'status',
      isDefault: 'is_default',
      isHide: 'is_hide',
      sort: 'sort',
      tag: 'tag',
      remark: 'remark',
      color: 'color',
      annualFee: 'annual_fee',
      feeFreeRule: 'fee_free_rule',
      sourceFrom: 'source_from',
      creditLimit: 'credit_limit',
      tempLimit: 'temp_limit',
      pointsRate: 'points_rate'
      // C6：sharePoolId 不再在 fieldMap 中直写——必须走 CreditPool.assignCard
      //     （归属校验 + 两侧/全池重算），否则绕过共享池管理链路。
    };

    // C6：检测池变更（与原值不同才算），交由 CreditPool.assignCard 处理
    const poolChange = updates.sharePoolId !== undefined && original &&
      (updates.sharePoolId || null) !== (original.share_pool_id || null);

    Object.keys(updates).forEach(key => {
      if (key === 'sharePoolId') return; // 跳过，走 assignCard
      if (fieldMap[key] !== undefined) {
        let value = updates[key];
        // 处理布尔值转 tinyint
        if (key === 'isDefault' || key === 'isHide') {
          value = value ? 1 : 0;
        }
        fields.push(`${fieldMap[key]} = ?`);
        params.push(value);
      }
    });

    if (fields.length === 0 && !poolChange) {
      // console.log('[Card.update] 没有需要更新的字段，fields:', fields);
      return this.findById(id, userId);
    }

    if (fields.length > 0) {
      fields.push('update_time = ?');
      params.push(now);
      params.push(id, userId);

      const query = `
        UPDATE ${this.tableName}
        SET ${fields.join(', ')}
        WHERE id = ? AND user_id = ? AND is_deleted = 0
      `;
      await db.execute(query, params);
    }

    // C6：池变更必须走 CreditPool.assignCard（归属校验 + 事务化更新 + 旧池/新池全池重算）
    if (poolChange) {
      const CreditPool = require('./pool');
      await CreditPool.assignCard(id, userId, updates.sharePoolId || null);
    }

    // 修改账单日/还款日/额度后，统一由 CreditCore 重算账单
    // （sharePoolId 变更已由 assignCard 完成全池重算，不在此重复触发）
    const limitChanged =
      updates.creditLimit !== undefined ||
      updates.tempLimit !== undefined ||
      updates.pointsRate !== undefined;

    if (isCreditCard && (billDayChanged || repayDayChanged || limitChanged)) {
      const CreditCore = require('../core/CreditCore');
      setImmediate(() => {
        CreditCore.syncCardBills(id, userId).catch(err => {
          console.error(`[账单同步] 失败 (cardId=${id}):`, err.message);
        });
      });
    }

    return this.findById(id, userId);
  }

  /**
   * 批量更新排序：接收 [{ id, sort }]，单事务内逐个 UPDATE。
   * 用于前端拖拽/上下移动后的整列 1-N 重排，一次请求完成。
   * @param {string} userId
   * @param {Array<{id:string, sort:number}>} items
   */
  static async updateSortBatch(userId, items) {
    if (!Array.isArray(items) || items.length === 0) return [];

    const valid = items
      .filter((it) => it && it.id && Number.isFinite(Number(it.sort)))
      .map((it) => ({ id: it.id, sort: Number(it.sort) }));
    if (valid.length === 0) return [];

    // 先读旧排序，提交成功后返回真实变化项供写日志
    const placeholders = valid.map(() => '?').join(',');
    const [oldRows] = await db.execute(
      `SELECT id, sort FROM ${this.tableName} WHERE user_id = ? AND is_deleted = 0 AND id IN (${placeholders})`,
      [userId, ...valid.map((it) => it.id)]
    );
    const oldMap = new Map(oldRows.map((row) => [row.id, Number(row.sort)]));

    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      for (const it of valid) {
        await conn.execute(
          `UPDATE ${this.tableName} SET sort = ?, update_time = ? WHERE id = ? AND user_id = ? AND is_deleted = 0`,
          [it.sort, String(Date.now()), it.id, userId]
        );
      }
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    return valid
      .filter((it) => oldMap.has(it.id) && oldMap.get(it.id) !== it.sort)
      .map((it) => ({ id: it.id, oldSort: oldMap.get(it.id), newSort: it.sort }));
  }

  /**
   * 删除卡片
   * - 只删除 account_balance（余额数据无意义）
   * - 流水保留在库中并标记删除，可通过「数据管理-已删卡流水」按卡查看
   * - 账单/还款/日志同样保留
   */
  static async delete(id, userId) {
    const now = String(Date.now());
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();

      // 1. 删除关联的账户余额（余额快照无保留意义）
      await conn.execute(
        `UPDATE account_balance SET is_deleted = 1, update_time = ? WHERE card_id = ? AND user_id = ?`,
        [now, id, userId]
      );

      // 2. 软删流水（与卡片同一时间戳，供已删卡流水页精确识别）
      await conn.execute(
        `UPDATE account SET is_deleted = 1, update_time = ? WHERE card_id = ? AND user_id = ?`,
        [now, id, userId]
      );

      // 3. 软删除卡片主表
      const query = `
        UPDATE ${this.tableName}
        SET is_deleted = 1, update_time = ?
        WHERE id = ? AND user_id = ?
      `;
      const [result] = await conn.execute(query, [now, id, userId]);

      await conn.commit();
      return result.affectedRows > 0;
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }
  }

  /**
   * 已删卡片列表（数据管理 - 已删卡流水）
   */
  static async findDeleted(userId) {
    const query = `
      SELECT cb.id, cb.alias, cb.bank_id, cb.last4_no, cb.card_type, cb.status,
             cb.is_hide, cb.color, cb.update_time, b.name AS bank_name,
             (SELECT COUNT(*) FROM account a
              WHERE a.card_id = cb.id AND a.user_id = cb.user_id
                AND a.is_deleted = 1 AND a.update_time >= cb.update_time) AS flow_count
      FROM ${this.tableName} cb
      LEFT JOIN bus_category b ON b.id = cb.bank_id AND b.type = 'bank' AND b.is_deleted = 0
      WHERE cb.user_id = ? AND cb.is_deleted = 1
      ORDER BY cb.update_time DESC
    `;
    const [rows] = await db.execute(query, [userId]);
    return rows;
  }

  /**
   * 已删卡片的流水明细（分页）
   */
  static async findDeletedFlows(cardId, userId, filters = {}) {
    const [cardRows] = await db.execute(
      `SELECT id, alias, last4_no, card_type, update_time FROM ${this.tableName}
       WHERE id = ? AND user_id = ? AND is_deleted = 1`,
      [cardId, userId]
    );
    if (!cardRows[0]) throw new Error('已删卡片不存在');

    const page = Math.max(1, parseInt(filters.page, 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(filters.pageSize, 10) || 30));
    const offset = (page - 1) * pageSize;
    // 仅取随卡片一起删除的流水（同一时间戳），避免把此前手动删除的流水混入
    const params = [userId, cardId, cardRows[0].update_time];

    const [countRows] = await db.execute(
      `SELECT COUNT(*) AS total FROM account
       WHERE user_id = ? AND card_id = ? AND is_deleted = 1 AND update_time >= ?`,
      params
    );

    const [rows] = await db.execute(
      `SELECT a.id, a.card_id, a.direction, a.amount, a.currency, a.exchange_rate,
              a.trans_date, a.pay_type, a.pay_method, a.remark, a.create_time,
              c.name AS category_name
       FROM account a
       LEFT JOIN bus_category c ON c.id = a.category_id
       WHERE a.user_id = ? AND a.card_id = ? AND a.is_deleted = 1 AND a.update_time >= ?
       ORDER BY a.trans_date DESC, a.create_time DESC
       LIMIT ${pageSize} OFFSET ${offset}`,
      params
    );

    return {
      card: { id: cardRows[0].id, alias: cardRows[0].alias, last4No: cardRows[0].last4_no, cardType: cardRows[0].card_type },
      list: rows,
      total: Number(countRows[0]?.total) || 0,
      page,
      pageSize
    };
  }

  /**
   * 已注销卡片校验：注销卡禁止新增/修改流水与还款
   */
  static async assertUsable(cardId, userId, executor) {
    if (!cardId) return;
    const ex = executor || db;
    const [rows] = await ex.execute(
      `SELECT status FROM ${this.tableName} WHERE id = ? AND user_id = ? AND is_deleted = 0`,
      [cardId, userId]
    );
    if (rows[0] && rows[0].status === '注销') {
      throw new Error('该卡片已注销，不能新增或修改流水');
    }
  }

  /**
   * 检查卡片是否有收支记录（排除冲正）
   * @returns {Promise<boolean>}
   */
  static async _hasAccountRecords(cardId, userId) {
    const [rows] = await db.execute(
      `SELECT COUNT(*) as cnt FROM account 
       WHERE card_id = ? AND user_id = ? AND is_deleted = 0 AND reversed_id IS NULL
       LIMIT 1`,
      [cardId, userId]
    );
    return rows[0].cnt > 0;
  }

  /**
   * 检查卡片是否有还款记录
   * @returns {Promise<boolean>}
   */
  static async _hasRepayRecords(cardId) {
    const [rows] = await db.execute(
      `SELECT COUNT(*) as cnt FROM card_repay 
       WHERE card_id = ? AND is_deleted = 0
       LIMIT 1`,
      [cardId]
    );
    return rows[0].cnt > 0;
  }
}

module.exports = Card;
