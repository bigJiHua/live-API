// 快路径开关的**唯一读取点**（2026-11-25 审计修复：原实现散落 4 处 process.env 判定，
// 现在恰好一致只是巧合，没有单点治理）。
//
// 语义（负责人 2026-11-25 拍板「全开」）：
//   · 生产默认全开：不写即启用，显式 0/false/off 才关闭该条；
//   · AI_FASTPATH_ALL=0 关闭全部快路径**与聊天内记账卡片**（FP-1）——但 /v4/capture/confirm
//     是正式业务端点（用户在卡片上点确认），不在此闸内；
//   · 零模型查询是三态：on（默认）/ shadow（只比对不接管）/ off；
//   · jest 环境由 tests/setup.js 显式写成 0/off，保住「模型路径」的证据门测试覆盖。
//
// 调用方只应通过本模块读取 AI_FASTPATH_ 系列环境变量，不要各自直接读——否则又会漂移。

const ENV = Object.freeze({
  all: 'AI_FASTPATH_ALL',
  capture: 'AI_V4_CAPTURE_IN_CHAT',
  supplement: 'AI_FASTPATH_SUPPLEMENT',
  queryGrounded: 'AI_FASTPATH_QUERY_GROUNDED',
  memoryFinalize: 'AI_FASTPATH_MEMORY_FINALIZE',
  budgetRegex: 'AI_FASTPATH_BUDGET_REGEX',
  queryZeroMode: 'AI_FASTPATH_QUERY_ZERO_MODE',
  queryZeroDatasets: 'AI_FASTPATH_QUERY_ZERO_DATASETS',
  reissue: 'AI_FASTPATH_REISSUE',
  recordSwitch: 'AI_FASTPATH_RECORD_SWITCH',
});

// 显式关闭值：0 / false / off / no（大小写与空格宽容）。不写 = 开。
const FALSEY = new Set(['0', 'false', 'off', 'no']);

function explicitlyOff(key) {
  const raw = process.env[key];
  return raw != null && FALSEY.has(String(raw).trim().toLowerCase());
}

/**
 * 读取开关快照。**调用方在每轮对话开头取一次并持有**，同一轮内多处判定共用同一值；
 * 本函数本身每次调用都会重读环境变量（无缓存）。
 * @returns {Readonly<{all: boolean, capture: boolean, supplement: boolean, queryGrounded: boolean,
 *   memoryFinalize: boolean, budgetRegex: boolean, queryZeroMode: 'on'|'shadow'|'off',
 *   queryZeroDatasets: string, reissue: boolean, recordSwitch: boolean}>}
 */
function fastPathFlags() {
  const allOff = explicitlyOff(ENV.all);
  const rawMode = String(process.env[ENV.queryZeroMode] || '').trim().toLowerCase();
  const queryZeroMode = allOff || rawMode === 'off' ? 'off' : rawMode === 'shadow' ? 'shadow' : 'on';
  return Object.freeze({
    all: !allOff,
    capture: !allOff && !explicitlyOff(ENV.capture),
    supplement: !allOff && !explicitlyOff(ENV.supplement),
    queryGrounded: !allOff && !explicitlyOff(ENV.queryGrounded),
    memoryFinalize: !allOff && !explicitlyOff(ENV.memoryFinalize),
    budgetRegex: !allOff && !explicitlyOff(ENV.budgetRegex),
    // FP-7 过期草稿重新发起 / FP-8 分析模式记账指令切换操作模式（2026-12-12）。
    reissue: !allOff && !explicitlyOff(ENV.reissue),
    recordSwitch: !allOff && !explicitlyOff(ENV.recordSwitch),
    queryZeroMode,
    // 原始串（逗号分隔），数据集合法性由 zeroModel 按 RULES 校验，避免本模块反向依赖规则表。
    queryZeroDatasets: String(process.env[ENV.queryZeroDatasets] || '').trim(),
  });
}

/** 按路径 id 判定是否启用（供 fastpath/registry 使用）。三态键（queryZeroMode）只有 'on' 算启用。 */
function pathEnabled(id) {
  const flags = fastPathFlags();
  const value = flags[id];
  return flags.all !== false && (value === true || value === 'on');
}

/**
 * 0 模型轮回执标记的**唯一产生函数**（2026-11-25 复查 N3：原有两个写点、口径不同）。
 * 读侧 = `requestGuard.v3RecoveryValid`（toolCalls∈{0,1}）与前端 `validateAiRequestBudget`。
 * @param {number} providerCalls 预算闸门真实计数
 * @returns {object} `providerCalls===0` 时返回 `{ zeroModel: true }`，否则空对象（展开用）。
 */
function zeroModelMarker(providerCalls) {
  return providerCalls === 0 ? { zeroModel: true } : {};
}

module.exports = { fastPathFlags, pathEnabled, zeroModelMarker, FASTPATH_ENV_KEYS: ENV };
