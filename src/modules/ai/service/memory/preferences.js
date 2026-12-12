const { AiError } = require('../core/errors');

// 追加164（2026-11-07 负责人点名）：思考能力开关的用户偏好存储。
// 与 Key 连接配置（ai_provider_setting）刻意解耦：env 级供应商（当前商汤）同样生效。
// 结构与 settingsStore 同款：L1 进程内 Map（get 同步零开销）+ L2 ai_user_preference 表
// 写库确认后更新 L1。executor 为空 = 纯内存（单测默认，无 DB 副作用）。
// 语义：Map 里没有该用户 = 未设置 → 回落 env.AI_THINKING / env 缺省；显式 true/false 都会覆盖。
// 2026-11-12：新增 webSearchEnabled（§3b 用户级联网开关，默认关——收费能力须显式开启）。

function createPreferenceStore({ executor = null, logError = () => {} } = {}) {
  const records = new Map();
  const repo = executor ? {
    async loadAll() {
      // 2026-11-17：第三个旗标——上下文摘要（模型语义摘要）。列未迁移时按「未设置」回落，
      // 不能因为缺列就让整个偏好暖机失败。
      try {
        const [rows] = await executor.execute(
          'SELECT user_id, thinking_enabled, web_search_enabled, context_summary_model_enabled FROM ai_user_preference');
        return rows.map(row => ({ userId: row.user_id, thinkingEnabled: row.thinking_enabled === 1,
          webSearchEnabled: row.web_search_enabled === 1,
          // NULL/缺失 = 本人未设置（回落站点默认），不能折叠成 false。
          contextSummaryEnabled: row.context_summary_model_enabled == null
            ? undefined : row.context_summary_model_enabled === 1 }));
      } catch (error) {
        if (error.code !== 'ER_BAD_FIELD_ERROR') throw error;
        const [rows] = await executor.execute('SELECT user_id, thinking_enabled, web_search_enabled FROM ai_user_preference');
        return rows.map(row => ({ userId: row.user_id, thinkingEnabled: row.thinking_enabled === 1,
          webSearchEnabled: row.web_search_enabled === 1 }));
      }
    },
    async persist(userId, thinkingEnabled, webSearchEnabled, contextSummaryEnabled) {
      try {
        await executor.execute(
          `INSERT INTO ai_user_preference (user_id, thinking_enabled, web_search_enabled, context_summary_model_enabled) VALUES (?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE thinking_enabled = VALUES(thinking_enabled), web_search_enabled = VALUES(web_search_enabled),
           context_summary_model_enabled = VALUES(context_summary_model_enabled)`,
          // 未设置落 NULL（回落站点默认），显式 true/false 才落 1/0。
          [userId, thinkingEnabled ? 1 : 0, webSearchEnabled ? 1 : 0,
            contextSummaryEnabled === undefined ? null : contextSummaryEnabled ? 1 : 0]);
      } catch (error) {
        // 列未迁移时退回两列写法（老库仍可保存思考与联网偏好）。
        if (error.code !== 'ER_BAD_FIELD_ERROR') throw error;
        await executor.execute(
          `INSERT INTO ai_user_preference (user_id, thinking_enabled, web_search_enabled) VALUES (?, ?, ?)
           ON DUPLICATE KEY UPDATE thinking_enabled = VALUES(thinking_enabled), web_search_enabled = VALUES(web_search_enabled)`,
          [userId, thinkingEnabled ? 1 : 0, webSearchEnabled ? 1 : 0]);
      }
    }
  } : null;
  let ready = !repo, warming = null;
  function warmup() {
    if (ready) return Promise.resolve();
    if (!warming) {
      warming = repo.loadAll().then(rows => {
        for (const row of rows) if (!records.has(row.userId)) records.set(row.userId, row);
        ready = true;
      }).catch(error => {
        warming = null;
        logError(error);
        throw new AiError('AI 偏好尚未恢复，请稍后重试', 503, 'AI_PREFERENCE_UNAVAILABLE');
      });
    }
    return warming;
  }
  return {
    warmup,
    isReady: () => ready,
    // 未设置返回 undefined（区别于显式 false）；thinking 兼容旧布尔语义
    get(userId) { return records.get(userId)?.thinkingEnabled; },
    // §3b：双旗标读取（undefined=未设置）
    getFlags(userId) {
      const record = records.get(userId);
      // 2026-11-17：contextSummary 为 undefined = 本人未设置 → 回落站点默认。
      return { thinking: record?.thinkingEnabled, webSearch: record?.webSearchEnabled,
        contextSummary: record?.contextSummaryEnabled };
    },
    async set(userId, thinkingEnabled, webSearchEnabled, contextSummaryEnabled) {
      if (!userId || typeof userId !== 'string') throw new Error('登录身份无效');
      const current = records.get(userId) || {};
      // 2026-11-17：thinking/webSearch 维持既有语义（未传 = 关，两列表 NOT NULL）。
      // contextSummary 是三态：undefined = 本人未设置（回落站点默认），只有显式布尔才落库；
      // 因此未传时**保留**当前值（含 undefined），不能像旧旗标一样折叠成 false。
      const next = { thinkingEnabled: thinkingEnabled === undefined ? current.thinkingEnabled === true : thinkingEnabled === true,
        webSearchEnabled: webSearchEnabled === undefined ? current.webSearchEnabled === true : webSearchEnabled === true,
        contextSummaryEnabled: contextSummaryEnabled === undefined ? current.contextSummaryEnabled
          : contextSummaryEnabled === true };
      if (repo) {
        await warmup();
        try { await repo.persist(userId, next.thinkingEnabled, next.webSearchEnabled, next.contextSummaryEnabled); }
        catch (error) {
          logError(error);
          throw new AiError('AI 偏好未保存，请稍后重试', 503, 'AI_PREFERENCE_UNAVAILABLE');
        }
      }
      records.set(userId, next);
    }
  };
}

module.exports = { createPreferenceStore };
