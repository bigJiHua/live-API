// 确定性快路径（FastPath）短路器注册表。
//
// 设计（PLAN_AI_V3_FASTPATH_EXTENSION_20261125 §3）：v3Service 只保留**一个**调用点，
// 每条快路径在此注册 { id, match }：
//   · match(ctx) 为纯函数（无 IO、无时间依赖），便于穷举单测；
//   · run 由 v3Service 以 runners[id] 注入，失败一律 fail-open 回 V3 原循环；
//   · 命中但 run 返回 null（歧义/数据不足）→ 静默回落，不写审计（避免把常态当异常刷库）；
//   · 命中且 run 抛错 → 记审计后回落（status='error'）。
//
// 审计 phase 由调用方以 auditPhase 指定：FP-1 沿用既有的 'v4-capture'
// （前端日志抽屉与 phase 白名单只认这个值），新增快路径需同步前端白名单后再换值。
//
// 当前已注册：reissue（FP-7）→ capture（FP-1 记账短路）→ recordSwitch（FP-8）→ supplement（FP-2）。
// 后续阶段在此追加轮级短路器，不改 v3Service 的调用形状。
//
// 顺序（2026-12-12）：FP-7 排在 FP-1 之前——「把过期那笔 5 块的重新发起」带金额，若先轮到 FP-1 会被
// 当成一句新记账（账户/分类要从原话重新猜）；FP-7 选不出过期草稿时返回 null，FP-1 照常接管。
// FP-8 只在分析/闲聊模式命中，与 FP-1（只在操作/业务模式命中）互斥，先后无关。
const { matchCapture } = require('./capture');
const { matchSupplement } = require('./supplement');
const { matchReissue } = require('./reissue');
const { matchRecordSwitch } = require('./recordSwitch');
// 开关读取统一收口（2026-11-25 审计修复：原实现散落 4 处 process.env 判定）。
// registry 不再自己解析环境变量，直接复用单点模块；ENV_KEYS 保留导出以兼容既有调用方。
const { pathEnabled, FASTPATH_ENV_KEYS: ENV_KEYS } = require('./flags');

function createFastPathRegistry() {
  // auditPhase 必须是前端日志白名单已存在的值（web/src/utils/api/ai.js getAiLogs）：
  // capture 沿用 'v4-capture'；supplement 是 0 模型轮，用通用 'meta'，不新增协议值。
  const paths = [
    // FP-7 产出的也是记账卡，审计沿用 'v4-capture'。
    { id: 'reissue', auditPhase: 'v4-capture',
      match: ctx => matchReissue({ ...ctx, enabled: pathEnabled('reissue') }) },
    { id: 'capture', auditPhase: 'v4-capture',
      match: ctx => matchCapture({ ...ctx, enabled: pathEnabled('capture') }) },
    // FP-8 只抛授权请求（网关审计由 authorize 记 'gate'），本身不落 'v4-capture' 审计。
    { id: 'recordSwitch', auditPhase: 'meta',
      match: ctx => matchRecordSwitch({ ...ctx, enabled: pathEnabled('recordSwitch') }) },
    { id: 'supplement', auditPhase: 'meta',
      match: ctx => matchSupplement({ ...ctx, enabled: pathEnabled('supplement') }) },
  ];

  async function tryRun(ctx) {
    for (const path of paths) {
      let hit = null;
      try { hit = path.match(ctx); } catch (_) { hit = null; }
      if (!hit) continue;
      const run = ctx.runners?.[path.id];
      if (typeof run !== 'function') continue;
      try {
        // 把 match 结果（如 supplement 的 cancel/fill）传给 runner，避免二次判定。
        const result = await run(hit);
        if (result) return { id: path.id, hit, result };
      } catch (error) {
        ctx.record?.({ userId: ctx.userId, requestId: ctx.request?.requestId, conversationId: ctx.conversation?.id,
          lane: 'v3-chat', phase: path.auditPhase || 'meta', toolName: path.id, status: 'error',
          errorCode: error.code || null, response: { message: error.message } });
        // 降级：继续下一条快路径 / V3 原模型循环。
      }
    }
    return null;
  }

  return { tryRun };
}

module.exports = { createFastPathRegistry, pathEnabled, ENV_KEYS };
