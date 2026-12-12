# 2026-11-17 变更日志

## 分类管理接入：查询+新增+改备注（PLAN_AI_CATEGORY_MANAGEMENT）
- 范围：收支/资产/固定资产/银行五类 `bus_category`（income/expense/asset/fixed/bank）。新增 `category.create` 仅开放 `name`+`remark`+受控 `categoryType`（图标 `icon_url` 不接入、sort 服务端 MAX+1）；编辑 `category.update` **仅 remark**（name/type/sort/图标不可改，空串即清空备注）。**不开放删除**；"禁止删除已使用分类"作为业务边界写入契约。
- 查询通道：`list_choices(domain=finance,group=categories,categoryType=五类)` 返回五类原始候选（含 remark，不做 draftPolicy 过滤）；不传 categoryType 维持记账候选原口径（income/expense+特殊类目剔除）。CATEGORY_TYPES 在 `datasetCapabilities.js` 单一真源。
- 防错：保留名（转账/还款/冲正/分期等）与虚拟账户名（xxxx/yyyy）拒建、虚拟银行分类拒改；同名同 type 拒重（用户行锁串行化）；同会话最多新建 3 个分类（`ai_business_proposal` 按 conversation_id 统计 pending/reviewed/committed）。
- 两阶段衔接：记账缺分类时先只出 category.create 提案、不出草稿；确认后下一轮重新 list_choices 取真实 categoryRef 再入草稿，避免同轮引用未建分类。提示词 v4.43→v4.44。
- 衔接边界（未做，勿误读）：那笔收支不做结构化跨轮留存（`pendingTransactions` 只在 transaction.create 意图时生成，分类提案轮不触发），金额/日期靠多轮上下文承接、下一轮需用户再次表达登记意图；自动留存须另立 PLAN（主编排语义扩展）。
- 并行说明回应：本文件「上下文摘要开关」条提到的 4 个套（aiCategoryManagement/aiBusinessOutputSchema/aiBusinessActionContracts/aiV3Service）失败，已由本分类线同步计数断言（15→17、16→18、v4.43→v4.44），全量 284 套 6491 项 0 失败，非遗留。
- 注册点：`v3Schema` KIND_FIELDS(+2)、`aiBusinessActions` definitions/TARGETS/execute/snapshot、`businessPolicy` ACTIONS(+2)、`businessActionContracts` SEMANTICS(+2,断言15/14/15→17/16/17)、`businessIntent`、`v3Tools`/`businessRead` 候选通道、`businessTargetSelection`(+category)、`businessProposals` 会话上限、`v3Service` targetRef kind 映射、`v3Prompt`。Web 同步：`aiBusinessContract` 标签、`AiProposalCard` schema/COMPACT_KEYS、`aiArtifactProjection`/`aiSemanticTask` kind 白名单。
- 回归：`ai:capabilities:check` 13 工具/24 数据集通过；新增 `tests/unit/aiCategoryManagement.test.js` 9/9；**API 全量 284 套 6491 项 0 失败**（同步更新 kind 计数断言 15→17、proposal schema 16→18、prompt v4.43→v4.44）；web AI 契约 583/0；api/web lint 0。**生产/真实供应商/APP 实机未验**（需负责人重启 API 加载 v4.44）。

## 请求体上下文统计与本轮 token 消耗的可观测性补充

- 需求（用户）：「补充这个请求体统计：上下文数目 以及 tokens 本轮消耗数」。背景是长会话撞上传输层请求体上限（ERR_BAD_REQUEST / AI_PROVIDER_FAILED，2026-11-16）时，日志里看不出这次到底带了多少上下文。
- 现状取证（`ai_call_log`）：
  - `usage` 列已有逐次 provider 调用的 token（prompt/completion/total/cached/reasoning）✓；
  - `request_payload` 存完整 payload；超过上限时换成裁剪摘要 `{truncated, originalBytes, summary, preview}`，摘要里只有 messageCount/roles/messageBytes；
  - 缺三件事：① 没有**请求体规模**的显式统计（工具定义体积、请求体总字节、估算 tokens）；② 请求体过大这类失败行被裁剪后**连 messages 都没有**，事后无法回答"这次带了多少"；③ 本轮层面没有"上下文规模 + token 用量"的汇总。
- 实现：
  1. 新增 `api/src/modules/ai/service/requestBodyStats.js`：`requestBodyStats(body)` 给出 messageCount / roles 分布 / messageChars / messageBytes / toolCount / toolSchemaChars / toolSchemaBytes / bodyBytes / estimatedTokens（中文按字、ASCII 按 3 字符折算，复用 `modelContext.estimateTokens`）；`mergeRequestStats(current, next)` 做本轮汇总（上下文规模取本轮最大一次，providerCalls 累加）。**只统计数量，不含任何内容**。
  2. `deepseek.js` 的 `notifyRequestProtocol` 在协议快照里加 `context` → 落进 `ai_call_log.request_payload.protocol.context`。该通知发生在 `axios.post` **之前**，因此成功行与**失败行**（含请求体过大）都带得上。
  3. `callLog.js` 的 `capPayload` 在裁剪摘要里补 `summary.context` → 请求体被裁掉时，日志仍能回答规模。
  4. `v3Service.js` 累积 `contextStats` → 结果对象 `result.request.context`（与 `result.request.usage` 并列），落在恢复表 `ai_request_run.result_payload`。
- 三个口径的区别（文档已写清，避免误读）：
  - `request.context` = **本次请求带了多少上下文**（条数/字节/工具定义体积/估算 tokens），本轮取最大一次；
  - `request.usage` = **本轮 token 消耗**（供应商计费口径：prompt 每轮重新付 → 各轮累加，completion 累加）；
  - `TASK_INPUT.historyBudget` = **对话历史预算**（带哪些历史轮、估多少 token、略过几轮），决定上下文取舍。
- 回归：API 全量 **304 套 6815 项 0 失败**（新增 `tests/unit/aiRequestBodyStats.test.js` 5 项；同步 1 个协议快照封闭形状断言，新增 context 字段）。
- 未做：实机/UI 验收（本轮只加诊断字段，无用户可见行为变更）；Web 本轮未改动。
## 前端对接核查与补齐（2026-11-17）

- 需求：用户问「前端界面对接上了吗？」。核查 web 侧与本轮三项后端改动（按卡逐笔明细 `card-transactions` 及其类别全开、请求体上下文统计与本轮用量）的对接面。
- 核查结论（无需改动的部分）：
  - `web/src/utils/aiBusinessContract.js` 的数据集契约**不枚举 datasetId**（只校验 domain/列名形状/summary 标量/queryMeta 白名单）→ 新数据集天然可用；新列 `payType`/`payMethod` 符合 `^[a-zA-Z][\w]*$`；`consumptionExpense` 是标量字符串 ✓。
  - 数据集卡片与图表走通用渲染（列标题取 `column.label`；`xKey=date` 的时间同序已在 `aiChartOptions.js` 处理）→ 无需 datasetId 分支。
  - 展示单位已在能力开放那轮补上（`aiDatasetDisplay.js`：`card-transactions` → 「笔」/「笔流水」）。
- 本轮补齐的三处真实缺口：
  1. **消息级用量一直没显示**（既有缺口，非本轮引入）：服务端 `result.request.usage` 是**蛇形**（`prompt_tokens`/`completion_tokens`/`total_tokens`），而 `useAssistantActivities.usageText` 按**驼峰**（`totalTokens`）读 → 永远读到 undefined，消息里的「tokens」从未出现过。修：`useAssistantArtifacts.js` 统一归一化成驼峰（兼容两种形态），`usageText` 同时兼容蛇形。
  2. **本轮上下文规模前端没读**：后端新增的 `result.request.context`（消息条数/字节/工具定义体积/估算 tokens）此前没有任何前端消费方 → 修：消息活动日志的完成行现在显示「完成 · 1.2s · 18,339 tokens · 上下文 13 条」。
  3. **消费口径小计会显示英文原键**：`consumptionExpense` 不在 `aiDatasetDisplay.js` 的 `LABELS`/`MONEY_KEYS` → 摘要面板会出现 `consumptionExpense 3832.94`（没有中文标签、没有金额格式）。修：`LABELS` 加「消费口径支出」、`MONEY_KEYS` 收录该键（按金额格式化，显示「已计入消费口径支出 CNY 3832.94」）；由于摘要面板只展示两个主指标，**两个口径的差别另写入 notes**：「消费口径支出 3832.94 元（不含转账与信用卡还款，与按卡消费统计同口径）」。
- 回归：新增 `web/tests/aiCardTransactionsDisplay.test.mjs` 4 项（消费口径标签/金额格式、口径说明可见、覆盖单位「笔」、用量与上下文条数展示），并纳入 `npm run test:ai` 清单 → **web AI 契约 579 项 0 失败**；web 隔离构建通过（仅既有 chunk/browserslist 提示）。
- 未做：诊断抽屉里仍是原始 request JSON（`protocol.context` 随之可见），没有单独的「上下文」图形化展示；实机/UI 验收未做（本轮只补展示层，无交互流程变化）。
## 消耗展示接到前端（消息后 Tokens 胶囊 + 输入框下方消耗明细入口）

- 需求（用户，附截图）：① 每条 AI 答复后展示消耗（按图只保留 **Tokens**，积分与耗时不做）；② **上下文**放在对话框底部输入框下方、模型选择的**左侧**，点击展开具体的模型消耗量。
- 实现（前端）：
  - 新增 `web/src/utils/aiUsageDisplay.js`（纯函数，便于单测）：`aiUsageTokenLabel(usage)` → 消息胶囊文本；`aiUsageRows(stats)` → 消耗明细行（输入/缓存命中/输出/思考/合计 tokens + 上下文消息条数 + 上下文估算 tokens + 请求体大小 + 工具定义体积）。
  - `AssistantMessage.vue`：答复操作栏新增 **Tokens 胶囊**（`.usage-chip`，胶囊+图标样式），无用量不显示。
  - `AssistantComposer.vue`：`.bar-group.bar-right` 里、**模型选择 chip 左侧**新增圆形图标按钮（`van-popover` 展开明细面板，样式沿用模型选择面板）；没有用量与上下文时按钮不出现。
  - `Assistant.vue`：新增 `usageStats` 计算（最近一条带用量/上下文的助手消息）并传给输入框。
- 实现（后端）：`v3Service.js` 的 usage 累计补 `cached_tokens`（缓存命中）与 `reasoning_tokens`（思考），供明细面板展示构成。
- 顺带修好一处既有缺口：消息级用量此前**因字段名不匹配（服务端蛇形 / 前端驼峰）从未显示过**；本轮统一归一化后，消息活动日志的完成行会显示「完成 · 1.2s · 18,339 tokens · 上下文 13 条」。
- 回归：新增 `web/tests/aiCardTransactionsDisplay.test.mjs` 3 项（Tokens 胶囊两种字段形态、消耗明细构成、无数据不出现）；**web AI 契约 582 项 0 失败**（两个组件套的 imports 映射表需补 `@/utils/aiUsageDisplay`，否则动态编译组件失败）；web 隔离构建通过；**API 全量 304 套 6815 项 0 失败**。
- 未做：**积分**（后端没有 AI 折算口径，`costStatus: provider_pricing_not_configured` → 不编造数字）与**耗时**（用户明确不做）。
## 消耗数据进聊天记录（刷新后仍在）

- 需求（用户）：「这个数据也记录在聊天记录里的对吧？」→ 核查发现：**数据早就在库里，但历史接口不吐、前端恢复时也不读** → 刷新页面后 Tokens 胶囊与输入框下方的消耗入口都会消失。
- 事实核对（真实库）：`ai_message.meta.business.request` 里已经有 `usage`（prompt/completion/total/cached tokens）与 `context`（messageCount/messageBytes/bodyBytes/estimatedTokens/providerCalls）——是**本轮**写的，数据一直有。
- 后端（`conversations.js`）：
  - 新增 `sanitizeUsageNumbers` / `sanitizeMessageUsage`：按**固定键白名单**投影纯数值字段（只含规模，不含任何内容）并限幅（≤1e12，取整）。
  - `mapMessageRow`（聊天记录读取 `messages` / 跨端增量 `messagesSince` 的共用映射）与 `loadHistory`（模型上下文窗口）**两条读取路径都投影** `usage` / `context`。
- 前端（`web/src/utils/aiHistory.js`）：历史恢复是**手工挑字段**重建消息的（usage/context 被丢掉）→ 现在经 `aiUsageScale(entry)` 带上（同样只留数值字段）；`aiUsageDisplay.js` 新增 `aiUsageScale`。
- 回归：后端新增 2 项（历史恢复带 usage/context；没有就不带）；前端新增 1 项（恢复聊天记录后 Tokens 与上下文条目仍可展示）。**API 全量 304 套 6817 项 0 失败**；**web AI 契约 583 项 0 失败**；web 隔离构建通过。
- 注意口径：聊天记录里存的是**该轮**的消耗（不是会话累计）；历史消息的 `usage` 是蛇形（服务端原样），展示层两种字段名都读。
## 上下文压缩（两阶段）+ 请求体压缩 + 用量量化（2026-11-17；一次性执行）

- 计划与执行记录：`PLAN_AI_CONTEXT_SUMMARY.md`（第 6 节）。提示词 **v4.42 → v4.43**。
- **阶段一（确定性事实摘要，零额外模型调用）**：`modelContext.js` 的 `buildContextSummary` 从「问句掐头 320 字」升级为「问句（>160 字时前 100 + … + 后 50，按码点切，emoji 不截断）+ 完成态答案摘录（前 100 字）+ 失败码 + 工具足迹（≤3 个 name(datasetId)）」，总长 ≤320，先脱敏再截断，导出签名不变；提示词同步声明其性质。既有断言按新形状**显式更新**。
- **阶段二（模型语义摘要，默认关闭）**：新增 `contextDigest.js`（懒生成队列：进程内、并发 1、失败静默、不阻塞 SSE；摘要写回 `meta.turnDigest`，用 `JSON_SET` 只改一个键——MySQL 5.7.40 无 `JSON_MERGE_PATCH`）；开关 `AI_CONTEXT_SUMMARY_MODEL_ENABLED`（默认关，走 env 免 DDL，`.env.example` 已登记）；读取链路（`conversations.js` 两条历史路径 + `historyContext.js` 透传 + `modelContext.js` 优先用 digest）已接通；digest 清洗丢弃 ID/ref/uuid 形态。**生产启用待授权**。
- **请求体压缩**（依据实测：89KB 失败请求中 tool 回执 86KB，同一数据集 4 页分页占 29KB；缓存命中 98.6% → 前缀不动）：
  - 明细默认一次取全：`largeQuery.js` 的 detail 默认 20 → 100（仅逐笔明细数据集；聚合类保持 20；模型显式 limit 仍 1~50）。
  - 中间分页折叠：新增 `contextCompaction.js`，同一查询的分页序列保留首页与末页，中间页折叠成**与真实回执同构的 JSON**（任何按 JSON 解析回执的下游都不崩）。**只影响模型可见性，服务端仍持有全部真实行 → 数字证据门无需放宽**。
  - 请求体字节预算：`compactToBudget`（96KB）逐级折叠；不做「同页重复折叠」与「全部回执折叠」（会破坏按 `tool_call_id` 解析的下游）。
- **用量量化（可对账）**：新增 `deriveCacheUsage`（缓存命中 tokens、命中率、未命中 tokens → `usage.derived`，供应商原字段不动）；`callLog.metrics` 增加加权命中率与平均/最大请求体字节；新增只读接口 `GET /v3/usage-ledger?days=&requestId=`（按请求聚合：输入/缓存命中/输出 tokens、请求体字节、上下文规模、模型与供应商）。
- **路由层补测试**：此前**没有任何测试 require 过 `api/src/modules/ai/api/index.js`**（本轮一处语法错误 jest 完全没抓到，服务会整体起不来）→ 新增加载冒烟用例。
- 回归：API 全量 **306 套 6842 项 0 失败**（新增 4 个套 + 既有套更新）；Web 未改代码，**575 项 0 失败**。实机/UI 未做（需负责人重启 API 后执行 S1.4/S2.5 在线实测；生产启用 S2.6 待授权）。
## 上下文摘要开关：落库 + 前端可切（2026-11-17；用户授权并拍板存储/交互形态）

- 决策：用户对「阶段二开关怎么处理」拍板——「开，然后这个开关写进设置里 由数据库提供存储变更状态 然后前端的设置-AI个性化里提供这个开关」。
- **双层存储（数据库为唯一事实源）**：
  - 站点默认：`ai_config.context_summary_model_enabled`（TINYINT NULL；NULL=跟随 env，显式 0/1=强制关/开）→ 本次迁移已置 **1（开）**；
  - 本人覆盖：`ai_user_preference.context_summary_model_enabled`（同形）→ 走既有 `/ai/preferences` 端点（与思考/联网开关同款），**未设置落 NULL=回落站点默认**，显式 true/false 才落 1/0。
- 迁移：`mysql/migrations/022_ai_context_summary_switch.sql` + `tools/ai-context-summary-migrate.js`（与既有迁移同规格：信息快照→幂等应用（容忍 ER_DUP_FIELDNAME）→列校验→原值未动→登记 `_migrations`）；已在 `live_mock_20261112` 执行并幂等复跑验证（`columnExistedBefore: false→true`、siteDefault 恒 1、不触碰既有偏好行）。
- 生效顺序：**本人显式设置 > 站点默认（ai_config）> env 缺省**。`service/index.js` 的 `providerEnv(userId)` 按用户注入槽位（本人覆盖注入必须排在站点默认之后，否则站点值会盖掉本人选择）；v3Service 经 `getRuntime(userId)` 拿到的 `initial.config.contextSummaryModelEnabled` 天然是 per-user 有效值。
- 兼容：`aiConfigStore` 读取对缺列降级（全列 → 去新列 → 次数列前 7 → 原 6 列）；`preferences` 读写对缺列回落两列写法（老库仍可保存思考/联网偏好）；三态语义——`getFlags` 的 `contextSummary` 为 `undefined` 表示本人未设置，与显式 false 区分，`aiUserBudgetSettings`/`aiWebSearchGate` 既有断言按三态同步。
- 前端：`web/src/views/AI/Personalization.vue` 新增 **「上下文」tab**——开关（van-switch，同「使用记忆」范式）+ 说明（额外模型调用、摘要不是执行证据、金额以重新查询为准）+ 站点默认/本人是否手动选择的展示；数据走 `getAiPreferences/putAiPreference`（`ai.js` 的 `putAiPreference` 扩展可选第三参，既有调用不变）。失败回滚为原值。
- 回归：API 全量 **308 套 6849 项 0 失败**（新增 `aiContextSummaryPreference.test.js` 7 项：三态合并、三态落库（NULL=未设置）、老库两列回落、迁移幂等与原值保护）；Web AI 契约 **583 项 0 失败**；Web 隔离构建通过。
- 待办：负责人重启 API（加载 v4.43 + 开关链路）后，阶段二即生效；实机/UI 结论不签。
## 「立即压缩」按钮（2026-11-17；用户拍板「在前端的 输入框 下方 模型右侧的 数据弹出面板里底部追加一个按钮【立即压缩】 仅在当前会话且无交流状态下允许点击触发上下文压缩」）

- **会话压缩水位线**：`ai_conversation.context_compacted_message_id`（BIGINT NULL；迁移 `023_ai_conversation_compaction.sql` + `tools/ai-conversation-compaction-migrate.js`，已在库执行；NULL=未压缩，行为与既有逐字节一致）。水位线**不删除、不改写任何消息**，仅是读取口径游标，且**只前进不后退**（幂等）。
- **语义**：压缩后，水位线之前的轮次不再占 `historyTokens` 原文预算，只以摘要出现在 contextSummary（阶段一确定性拼装；开关开时异步补生成 `turnDigest`）。效果：后续请求的历史原文立即变小，长会话不再累积旧轮原文。
- **端点**：`POST /ai/v3/conversations/:conversationId/compact`（本人会话归属在 service 层校验；限流 5 次/分/人）。行为：轮次 ≤3 → 「无需压缩」；保留**最近 3 轮**原文，其余推到水位线；已压缩过且水位线未前进 → `alreadyCompacted`（幂等）；开关开时对缺 digest 的旧轮入队生成。
- **装配**：`modelContext.selectBudgetedHistory` 新增 `compactedBefore` 参数——水位线之前的轮次直接进 omitted（不占预算，形状与既有 omitted 一致，摘要机制天然覆盖）；`v3Service` 每轮读取水位线并传参。无水位线时行为与既有**逐字节一致**（既有断言全保持）。
- **前端**：消耗面板（输入框下方、模型选择左侧）底部新增**【立即压缩】**按钮——仅在**当前会话**（有会话标识）且**无交流状态**（非生成中/请求中/传输中/初始化/连接异常）可点；点击后面板内显示结果（已压缩 N 轮 / 无需压缩 / 已压缩过），失败回显错误；`Assistant.vue` 传入 `conversationId`。
- 回归：新增 `aiConversationCompaction.test.js` 7 项（水位线切分、无水位线行为不变、omitted 形状、保留最近 3 轮、轮次不足拒绝、幂等不回退、digest 入队跟随开关）；API 排除并行功能线后全量 **306 套 6665 项 0 失败**；Web AI 契约 **583 项 0 失败**；Web 隔离构建通过。
- **并行开发说明**：本工作区同时存在另一条功能线（分类管理，`category.create/update`，prompt 已升 v4.44）——`aiCategoryManagement`/`aiBusinessOutputSchema`/`aiBusinessActionContracts`/`aiV3Service`（版本断言）4 个套的失败属于该线的计数断言未同步，与本压缩改动无交集，未代改以避免冲突。