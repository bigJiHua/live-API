// 2026-11-14：AI 站点默认配置（ai_config 单行表）。预算/超时七项覆盖 env，
// 改值免重启。结构仿 settings.js 两级：L1 进程内缓存（get() 同步——providerEnv 是
// 同步函数，禁止每请求异步查表）+ L2 表 warmup 加载；刷新=惰性 SWR，≤refreshMs 生效。
// 列 NULL=跟随 env 缺省（槽位不下发）；无行/表未建=与现状逐字节一致（纯 env 模式）。
// 本表存站点默认值；本人可通过 budget-settings 在 ai_user_preference 覆盖七项。
const { AiError } = require('./errors');
const SLOTS = [
  ['daily_provider_calls', 'AI_V3_DAILY_PROVIDER_CALLS'],
  ['max_usage_tokens', 'AI_V3_MAX_USAGE_TOKENS'],
  ['max_output_tokens', 'AI_V3_MAX_OUTPUT_TOKENS'],
  ['provider_timeout_ms', 'AI_PROVIDER_TIMEOUT_MS'],
  ['turn_timeout_ms', 'AI_V3_TURN_TIMEOUT_MS'],
  ['history_tokens', 'AI_CONTEXT_HISTORY_TOKENS'],
  ['search_daily_calls', 'AI_WEB_SEARCH_DAILY_CALLS'],
  ['max_provider_calls', 'AI_V3_MAX_PROVIDER_CALLS'],
  ['max_tool_calls', 'AI_V3_MAX_TOOL_CALLS'],
  // 2026-11-17：上下文摘要（模型语义摘要）开关的站点默认。列 NULL=跟随 env；显式 0/1=强制关/开。
  ['context_summary_model_enabled', 'AI_CONTEXT_SUMMARY_MODEL_ENABLED'],
  // 2026-11-21：AI 站点总开关（kill switch）。列 NULL=跟随 env.AI_MODE；'disabled'=全站动态关闭。
  // 挂链尾：老库缺列走既有 ER_BAD_FIELD_ERROR 回退链=纯 env 模式。旗标只能关不能复活 env disabled 部署（服务层锁）。
  ['mode', 'AI_MODE'],
];

function createAiConfigStore({ executor, refreshMs = 60000 } = {}) {
  let cached = {};        // 仅含非 NULL 列映射出的 env 槽位（字符串值，env 语义）
  let loadedAt = 0, ready = false, refreshing = null;
  // 无 executor = 纯内存模式（单测「不碰公共库」铁律）：warmup 即就绪、恒为空覆盖。
  if (!executor) return { warmup: async () => { cached = {}; loadedAt = Date.now(); ready = true; },
    get: () => cached, isReady: () => ready,
    setContextSummaryModelEnabled: async () => {
      throw new AiError('当前服务未连接配置库，无法修改站点默认', 503, 'AI_CONFIG_REQUIRED');
    },
    setSiteMode: async () => {
      throw new AiError('当前服务未连接配置库，无法修改站点开关', 503, 'AI_CONFIG_REQUIRED');
    } };

  async function load() {
    // 2026-11-21：列清单按报错逐列动态摘除（ER_BAD_FIELD_ERROR 的 sqlMessage 指名缺哪列）。
    // 旧的固定回退链只能从尾部截断，处理不了「中间缺列」的库（实证：dev 库缺 search 三列
    // 但有 context/mode——固定链会把 mode 一起丢掉）。只摘真缺的列，其余槽位继续生效。
    let columns = SLOTS.map(([column]) => column);
    let rows;
    for (;;) {
      try { [rows] = await executor.execute(`SELECT ${columns.join(', ')} FROM ai_config WHERE id = 1`); break; }
      catch (error) {
        if (error.code !== 'ER_BAD_FIELD_ERROR') throw error;
        const missing = /Unknown column '([\w]+)'/i.exec(error.sqlMessage || '')?.[1];
        const index = missing ? columns.indexOf(missing) : -1;
        if (index === -1 || columns.length <= 1) throw error;
        columns.splice(index, 1);
      }
    }
    const row = rows?.[0];
    const next = {};
    if (row) for (const [column, slot] of SLOTS) {
      if (row[column] !== null && row[column] !== undefined) next[slot] = String(row[column]);
    }
    cached = next;
    loadedAt = Date.now();
    ready = true;
  }

  // 启动降级：表未建或暂不可达时按纯 env 模式运行（与现状逐字节一致），不阻断 AI 服务。
  function warmup() {
    return load().catch(() => { cached = {}; loadedAt = Date.now(); ready = true; });
  }

  function get() {
    if (ready && !refreshing && Date.now() - loadedAt >= refreshMs) {
      // 惰性 SWR：本次仍返回旧缓存，后台刷新供后续请求生效。
      refreshing = load().catch(() => {}).finally(() => { refreshing = null; });
    }
    return cached;
  }

  // 2026-11-19（负责人拍板）：站点默认层开放前端直写（单用户部署、无管理员体系）。
  // 只写本槽位，不触碰其余 8 个预算/超时项（它们仍只由运维改库）。
  // 写后必须立即刷新 L1 缓存：否则 60s 惰性 SWR 内「前端显示已改」而真实行为未变。
  async function setContextSummaryModelEnabled(enabled) {
    if (!executor) throw new AiError('当前服务未连接配置库，无法修改站点默认', 503, 'AI_CONFIG_REQUIRED');
    if (typeof enabled !== 'boolean') throw new AiError('站点默认必须是开或关', 400, 'AI_REQUEST_INVALID');
    const stamp = Date.now();
    try {
      // ai_config 允许无行（表默认单行 id=1）；缺行时补一行，避免 UPDATE 命中 0 行。
      await executor.execute('INSERT IGNORE INTO ai_config (id,updated_at) VALUES (1,?)', [stamp]);
      const [result] = await executor.execute(
        'UPDATE ai_config SET context_summary_model_enabled=?, updated_at=? WHERE id=1', [enabled ? 1 : 0, stamp]);
      if (result?.affectedRows !== 1) throw new AiError('站点默认保存失败，请稍后重试', 503, 'AI_CONFIG_REQUIRED');
    } catch (error) {
      if (error.code === 'ER_BAD_FIELD_ERROR') throw new AiError('站点默认开关尚未迁移，请先执行数据库迁移', 503, 'AI_CONFIG_REQUIRED');
      if (error instanceof AiError) throw error;
      throw new AiError('站点默认保存失败，请稍后重试', 503, 'AI_CONFIG_REQUIRED');
    }
    // 立即重载：让本次写入在下一请求即生效，不等惰性 SWR。
    await load();
    return get();
  }

  // 2026-11-21：站点总开关直写（单用户部署、无管理员体系，与 context_summary 同款）。
  // enabled=true 写 NULL（恢复跟随 env 语义，env 是 deepseek 即开）；false 写 'disabled'。
  // 写后立即重载 L1 缓存，下一请求即生效，不等惰性 SWR。
  async function setSiteMode(enabled) {
    if (!executor) throw new AiError('当前服务未连接配置库，无法修改站点开关', 503, 'AI_CONFIG_REQUIRED');
    if (typeof enabled !== 'boolean') throw new AiError('站点开关必须是开或关', 400, 'AI_REQUEST_INVALID');
    const stamp = Date.now();
    try {
      await executor.execute('INSERT IGNORE INTO ai_config (id,updated_at) VALUES (1,?)', [stamp]);
      const [result] = await executor.execute(
        'UPDATE ai_config SET mode=?, updated_at=? WHERE id=1', [enabled ? null : 'disabled', stamp]);
      if (result?.affectedRows !== 1) throw new AiError('站点开关保存失败，请稍后重试', 503, 'AI_CONFIG_REQUIRED');
    } catch (error) {
      if (error.code === 'ER_BAD_FIELD_ERROR') throw new AiError('站点开关尚未迁移，请先执行数据库迁移', 503, 'AI_CONFIG_REQUIRED');
      if (error instanceof AiError) throw error;
      throw new AiError('站点开关保存失败，请稍后重试', 503, 'AI_CONFIG_REQUIRED');
    }
    await load();
    return get();
  }

  return { warmup, get, isReady: () => ready, setContextSummaryModelEnabled, setSiteMode };
}

module.exports = { createAiConfigStore, AI_CONFIG_SLOTS: SLOTS };
