// FP-8 分析/闲聊模式下的明确记账指令：确定性请求切换到操作模式（0 模型）。
//
// 背景（2026-12-12 实机会话 5cf64a0b）：分析模式结构性出不了记账卡——FP-1 明确不接管 relaxed 模式，
// 工具清单里也没有建草稿的工具。既定通道是模型自己去调 request_authorization → 授权框 →
// 切到操作模式 → 重试。这条通道依赖模型配合：13:42 它调了（出卡成功），14:34 它没调，
// 直接输出「已识别 1 笔支出，请在下方卡片核对后确认入账」——当时并没有任何卡片。
//
// 本路径把这一步收归服务器：用户明确说「记」，且 FP-1 除模式外的门槛全部满足时，
// 运行器按既有 authorize(…,'operate') 口径抛 AI_GRANT_REQUIRED（带 authorizationRequest），
// 前端用既有授权框「同意并继续」→ 切到操作模式 → 原样重试 → FP-1 出卡。
//
// 边界：FP-1 的既有契约不变（分析/闲聊模式仍不直接出卡）；不带明确指令的陈述句
// （「今天买菜花了 3.8」）在分析模式下行为不变，仍交模型对话——只有明确说「记」才打断对话去要操作模式。
const { matchCapture } = require('./capture');

// 「明确要求记账」的指令说法。收得窄：陈述句、追问（「怎么记账」没有金额，本来也进不了）不算。
const RECORD_DIRECTIVE = /记一笔|记一下|记下来|帮我记|给我记|替我记|记录(?:一下|这笔)|记到|记进|记入|记账|入账|补录|补记/;

/**
 * 本轮是否由 FP-8 接管。返回 { id:'recordSwitch' } 或 null。纯函数：不读库、不调模型。
 */
function matchRecordSwitch(ctx = {}) {
  // 只处理分析/闲聊（open 模式）；操作模式与业务模式由 FP-1 直接接管。
  if (!ctx.enabled || !ctx.relaxedMode || !ctx.openMode) return null;
  // FP-1 除模式外的全部门槛（复用同一判定，避免两处漂移）：意图、金额、待补、续接、预算、特殊账务、外币…
  if (!matchCapture({ ...ctx, enabled: true, relaxedMode: false, openMode: false })) return null;
  if (typeof ctx.message !== 'string' || !RECORD_DIRECTIVE.test(ctx.message)) return null;
  return { id: 'recordSwitch' };
}

module.exports = { matchRecordSwitch, RECORD_DIRECTIVE };
