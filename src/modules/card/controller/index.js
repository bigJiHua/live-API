const Card = require("../model");
const CardLog = require("../model/log");
const AccountSettlement = require("../../account/service/settlement");
const CreditPool = require("../model/pool");
const CreditCore = require("../core/CreditCore");

/**
 * 卡片控制器
 */
class CardController {
  /**
   * 获取卡片列表
   */
  async getList(req, res) {
    try {
      const { cardType, isHide, includeInactive } = req.query;
      const filters = {};

      if (cardType) filters.cardType = cardType;
      if (isHide !== undefined) filters.isHide = parseInt(isHide);
      // 卡片列表页/日志选卡器需要包含隐藏与注销卡；其余选卡场景默认只返回可用卡
      if (String(includeInactive) === '1' || String(includeInactive) === 'true') {
        filters.includeInactive = true;
      }

      const cards = await Card.findAll(req.userId, filters);

      if (!cards || cards.length === 0) return res.say("暂无卡片", 204);
      return res.json({ status: 200, message: "获取成功", data: cards });
    } catch (error) {
      console.error("获取卡片列表错误:", error);
      return res.say("获取失败", 500);
    }
  }

  /**
   * 获取单个卡片详情
   */
  async getById(req, res) {
    if (!req.params.id) return res.say("卡片id不能为空", 400);
    try {
      const card = await Card.findById(req.params.id, req.userId);

      // R4：findById 返回单卡对象（非数组），无 length 属性；原 `card.length === 0` 判断永不生效
      if (!card) return res.say("卡片不存在", 404);
      return res.json({ status: 200, message: "获取成功", data: card });
    } catch (error) {
      console.error("获取卡片详情错误:", error);
      return res.say("获取失败", 500);
    }
  }

  /**
   * 创建卡片
   */
  async create(req, res) {
    try {
      const card = await Card.create({
        userId: req.userId,
        ...(req.body.data || req.body), // 🔄 2026-10-13（api.md P2-12 同模式）：双路径兼容明文/加密请求
      });

      if (!card || !card.id) {
        throw new Error('卡片创建失败');
      }

      // ===== 创建卡片时初始化余额快照 =====
      await AccountSettlement.initCardBalance(card.id, req.userId);

      // 记录操作日志（创建快照）
      let createDetail = null;
      try {
        createDetail = await Card.buildSnapshotDetail(card);
      } catch (err) {
        console.error("计算卡片创建快照失败:", err);
      }
      await CardLog.log(card.id, req.userId, "创建卡片", req.ip, createDetail);

      return res.status(200).json({
        status: 200,
        message: "创建成功",
        data: card,
      });
    } catch (error) {
      console.error("创建卡片错误:", error);
      return res.say(error.message || "创建失败", 500);
    }
  }

  /**
   * 更新卡片
   */
  async update(req, res) {
    try {
      const updates = req.body.data || req.body; // 🔄 2026-10-13（api.md P2-12 同模式）
      const original = await Card.findById(req.params.id, req.userId);
      const card = await Card.update(req.params.id, req.userId, updates);

      if (!card) return res.say("卡片不存在", 404);

      // 记录操作日志 + 字段变更明细（明细失败不影响保存主流程）
      let changeDetail = null;
      try {
        changeDetail = await Card.buildChangeDetail(original, updates);
      } catch (err) {
        console.error("计算卡片变更明细失败:", err);
      }
      await CardLog.log(req.params.id, req.userId, "更新卡片", req.ip, changeDetail);

      return res.json({ status: 200, message: "更新成功", data: card });
    } catch (error) {
      console.error("更新卡片错误:", error);
      return res.say(error, 500);
    }
  }

  /**
   * 卡片操作日志列表（通用，cardId 可选）
   * GET /card/logs?cardId=&operateType=&page=&pageSize=
   */
  async getLogs(req, res) {
    try {
      const { cardId, operateType, keyword, page, pageSize } = req.query;
      const result = await CardLog.findAll(req.userId, { cardId, operateType, keyword, page, pageSize });
      return res.json({ status: 200, message: "获取成功", data: result });
    } catch (error) {
      console.error("获取卡片日志错误:", error);
      return res.say("获取失败", 500);
    }
  }

  /**
   * 卡片重点字段变更记录（编辑页最新 N 条）
   * GET /card/:id/log-changes?limit=5
   */
  async getImportantChanges(req, res) {
    try {
      const list = await CardLog.findImportantChanges(req.params.id, req.userId, req.query.limit);
      return res.json({ status: 200, message: "获取成功", data: list });
    } catch (error) {
      console.error("获取卡片重点变更错误:", error);
      return res.say("获取失败", 500);
    }
  }

  /**
   * 批量更新排序：前端整列 1-N 重排后一次提交
   * body: { items: [{ id, sort }] }
   */
  async updateSortBatch(req, res) {
    try {
      const items = req.body.items || req.body.data?.items || req.body;
      if (!Array.isArray(items) || items.length === 0) {
        return res.say("排序数据为空", 400);
      }
      const changed = await Card.updateSortBatch(req.userId, items);
      // 补充排序变更日志（逐卡记录真实变化，失败不影响排序结果）
      for (const item of changed) {
        try {
          await CardLog.log(item.id, req.userId, "更新排序", req.ip, [{
            field: 'sort',
            label: '排序',
            old: String(item.oldSort),
            new: String(item.newSort)
          }]);
        } catch (err) {
          console.error("记录排序日志失败:", err);
        }
      }
      return res.json({ status: 200, message: "排序已保存" });
    } catch (error) {
      console.error("批量更新排序错误:", error);
      return res.say("排序保存失败", 500);
    }
  }

  /**
   * 删除卡片
   */
  async delete(req, res) {
    try {
      const original = await Card.findById(req.params.id, req.userId);
      const result = await Card.delete(req.params.id, req.userId);

      if (!result) return res.say("卡片不存在", 404);

      // 记录操作日志（删除快照）
      let deleteDetail = null;
      try {
        deleteDetail = await Card.buildSnapshotDetail(original);
      } catch (err) {
        console.error("计算卡片删除快照失败:", err);
      }
      await CardLog.log(req.params.id, req.userId, "删除卡片", req.ip, deleteDetail);

      return res.json({ status: 200, message: "删除成功" });
    } catch (error) {
      console.error("删除卡片错误:", error);
      return res.say("删除失败", 500);
    }
  }

  /**
   * 注销卡片（敏感操作，需 PIN）
   * POST /card/:id/cancel
   */
  async cancel(req, res) {
    try {
      const updates = { ...(req.body.data || req.body), status: '注销' };
      const original = await Card.findById(req.params.id, req.userId);
      if (!original) return res.say("卡片不存在", 404);

      const card = await Card.update(req.params.id, req.userId, updates, { allowCancel: true });
      if (!card) return res.say("卡片不存在", 404);

      let changeDetail = null;
      try {
        changeDetail = await Card.buildChangeDetail(original, updates);
      } catch (err) {
        console.error("计算卡片注销明细失败:", err);
      }
      await CardLog.log(req.params.id, req.userId, "更新卡片", req.ip, changeDetail);

      return res.json({ status: 200, message: "注销成功", data: card });
    } catch (error) {
      console.error("注销卡片错误:", error);
      return res.say(error, 500);
    }
  }

  /**
   * 已删卡片列表（数据管理 - 已删卡流水）
   * GET /card/deleted
   */
  async getDeletedCards(req, res) {
    try {
      const list = await Card.findDeleted(req.userId);
      return res.json({ status: 200, message: "获取成功", data: list });
    } catch (error) {
      console.error("获取已删卡片错误:", error);
      return res.say("获取失败", 500);
    }
  }

  /**
   * 已删卡片流水明细
   * GET /card/deleted/:id/flows?page=&pageSize=
   */
  async getDeletedCardFlows(req, res) {
    try {
      const { page, pageSize } = req.query;
      const result = await Card.findDeletedFlows(req.params.id, req.userId, { page, pageSize });
      return res.json({ status: 200, message: "获取成功", data: result });
    } catch (error) {
      console.error("获取已删卡流水错误:", error);
      return res.say(error.message || "获取失败", 500);
    }
  }

  // ===================== 共享额度池（痛点2） =====================

  /** 创建共享池 */
  async createPool(req, res) {
    try {
      const { bankId, bankName, totalCreditLimit, totalTempLimit, creditReportMerged, currency, remark } = req.body.data || req.body;
      const pool = await CreditPool.create({
        userId: req.userId,
        bankId, bankName,
        totalCreditLimit, totalTempLimit, creditReportMerged, currency, remark
      });
      return res.json({ status: 200, message: "创建成功", data: pool });
    } catch (error) {
      console.error("创建共享池错误:", error);
      return res.say("创建失败", 500);
    }
  }

  /** 更新共享池 */
  async updatePool(req, res) {
    try {
      const { totalCreditLimit, totalTempLimit, bankId, bankName, creditReportMerged, currency, remark } = req.body.data || req.body;
      const pool = await CreditPool.update(req.params.id, req.userId, {
        totalCreditLimit, totalTempLimit, bankId, bankName, creditReportMerged, currency, remark
      });
      if (!pool) return res.say("共享池不存在", 404);
      return res.json({ status: 200, message: "更新成功", data: pool });
    } catch (error) {
      console.error("更新共享池错误:", error);
      return res.say("更新失败", 500);
    }
  }

  /** 列出我的共享池 */
  async listPools(req, res) {
    try {
      const pools = await CreditPool.findByUser(req.userId);
      return res.json({ status: 200, message: "获取成功", data: pools });
    } catch (error) {
      console.error("获取共享池错误:", error);
      return res.say("获取失败", 500);
    }
  }

  /** 删除共享池 */
  async deletePool(req, res) {
    try {
      await CreditPool.delete(req.params.id, req.userId);
      return res.json({ status: 200, message: "删除成功" });
    } catch (error) {
      console.error("删除共享池错误:", error);
      return res.say("删除失败", 500);
    }
  }

  /** 把卡片归入/移出共享池 */
  async assignCardPool(req, res) {
    try {
      const { cardId, poolId } = req.body.data || req.body;
      // assignCard 内部已事务化更新 share_pool_id 并全池重算（旧池/新池/本卡，H1 审计）
      await CreditPool.assignCard(cardId, req.userId, poolId || null);
      return res.json({ status: 200, message: "操作成功" });
    } catch (error) {
      console.error("归入共享池错误:", error);
      return res.say("操作失败", 500);
    }
  }
}

module.exports = new CardController();

