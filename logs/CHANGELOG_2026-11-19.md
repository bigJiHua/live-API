# 2026-11-19 变更日志

## AI 上下文摘要「站点默认」开关前端化（本地实施，在线与生产待验）

- 立项：[PLAN_AI_CONTEXT_SUMMARY_SITE_SWITCH_20261119.md](../../temp/ALL_PLAN_md/PLAN_AI_CONTEXT_SUMMARY_SITE_SWITCH_20261119.md)；负责人拍板原话：「直接无差别开放 这个站点没有管理员 是单用户应用来的然后只有两个选项 开和关 不要选默认 没有默认默认就是开」。
- 需求：「设置 → AI 个性化 → 上下文」界面**并列两个开关**——第一个是既有的「旧对话摘要（模型语义摘要）」（本人层），第二个紧随其后是**站点默认**（全站层，此前只有一行不可点的文字提示）。
- 缺省即开：`AI_CONTEXT_SUMMARY_MODEL_ENABLED` 的 env 缺省由**关**改为**开**（显式 '0'/'false' 才关）。如此 `ai_config` 该列 NULL、老库缺列、env 未设三种情况一律读作**开**，与前端显示一致，且不破坏 aiConfigStore 通用「NULL=跟随 env」约定。`.env.example` 同步改注（默认即开、置 0 强制关）。
- 站点默认可写（`aiConfigStore.setContextSummaryModelEnabled`）：INSERT IGNORE 兜底缺行 + UPDATE 该列 + **写后立即 `load()` 刷新 L1 缓存**（否则 60s 惰性 SWR 内「前端显示已改」而真实行为未变）；老库缺列抛 `AI_CONFIG_REQUIRED` 提示需迁移；纯内存模式（单测注入）抛错，不假装写入成功。只改本槽位，其余 8 个站点预算/超时项仍只由运维改库。
- service 与路由：新增 `setSiteContextSummary(userId, enabled)` 与独立端点 `PUT /ai/site-config/context-summary`（与本人层 `/ai/preferences` 职责分离，避免两种语义混在一个入口；沿用偏好端点的 10 次/分/人限流口径）。
- **修正既有缺陷**：`getPreferences` 的 `siteDefault` 原取自 `getConfig(effectiveEnv(userId))`，而 `effectiveEnv` **含本人覆盖**——本人显式关闭摘要时会把「站点默认」误显示为「关闭」。改为取**不含本人覆盖**的站点 env `getConfig({ ...env, ...(aiConfigStore.get?.() || {}) })`，与 `providerEnv` 注入顺序一致。
- 前端：新增 `putAiSiteContextSummary(enabled)` + 响应契约校验；「上下文」tab 增加第二个开关与文案（写明**影响全站**、关闭后所有人回落确定性摘录且**零额外调用/零费用**、**已手动选择过的用户不受此项影响**）。两个开关均为开/关两态，无「跟随默认」第三态。
- 真库验证：`ai_config.context_summary_model_enabled` 当前为 1（开），列型 `tinyint(1) NULL`；写入探针「写 0 → 读回 0 且缓存立即生效 → 写回原值 1」通过，**现场已恢复**（原值 1）。探针只读或写后即恢复，无残留。
- 回归：新增 `tests/unit/aiContextSummarySiteSwitch.test.js`（4 项）+ `aiConfigStore.test.js`（3 项）；前端 `aiPersonalizationUi.test.mjs` 新增 1 项（两开关并存、文案、点击只打站点默认端点）。test:ai **296套6660项**、test:unit **309套6937项**、test:ai:v3 **62套1446项**、Web test:ai **642项**，全部 0 失败。
- **未做/待授权**：未重启负责人 API（改动需重启后前端第二个开关才可用）、未改本人层为三态（负责人明确「只有开和关」）、未执行真实数据库迁移（本次零 DDL）、未调用真实付费供应商、未生产部署/APP 打包/提交推送。
- 风险留痕：无差别开放意味着任何登录用户可改全站默认（单用户部署已由负责人确认接受）；最坏影响是他人上下文质量下降（回落确定性摘录），**不影响正确性、安全与资金**；本开关本身不产生费用，开启才产生模型调用。多进程部署时其它进程经 ≤60s 惰性 SWR 刷新（与 ai_config 其余槽位同一既有口径）。

## AI 上下文压缩审计问题修复（本地实施，在线与生产待验）

- 立项：[PLAN_AI_CONTEXT_COMPRESSION_AUDIT_FIX_20261119.md](../../temp/ALL_PLAN_md/PLAN_AI_CONTEXT_COMPRESSION_AUDIT_FIX_20261119.md)（已完成归档）；审计报告 `temp/ai-temp/api-logs-archive/context-compression-audit-20261119/audit-report.md`（15 项红线逐条核对通过，架构方向无异议）。
- **P0（真库必现，已修）**：`v3-summary` lane 的 requestId 原为 64 字符（`summary-`+56hex），而 `ai_request_run.id` 与 `ai_call_log.request_id` 均为 CHAR(36)，真库 sql_mode 含 STRICT_ALL_TABLES → 建闸落库阶段直接 ER_DATA_TOO_LONG，**阶段二模型语义摘要在真库上 100% 静默失效**（且因同一 requestId 连审计日志也写不进，供应商从不被调用故无额外费用）。真库实证：真库 `v3-summary` 闸记录与审计日志均 0 条，其它 lane 的 id 长度全为 36。修复：**哈希输入不变**（重放墓碑语义不变，224bit→112bit 仍满足唯一性）仅缩短输出长度至 36（`summary-`+28hex）；新增 `SUMMARY_REQUEST_ID_MAX=36` 列宽契约常量与入队长度自检（契约破坏变为可归因的应用层跳过，而非无声失效）；补契约单测（长度≤36、字符集合法、同轮次稳定/异轮次相异）。零 DDL、零迁移——真库无历史 64 字符记录需迁移。
- **P1-1（已修）**：origin 取值来源统一为**单一事实来源** `ORIGIN_META_KEYS`，同时生成 SQL（`originSql`）与 JS（`origin()`）两侧；SQL 侧用 `NULLIF(...,'')` 与 JS 一致地跳过空串（原先 JS 短路与 SQL COALESCE 在空串场景取到不同字段，会让 sources() 校验与 writeDigest 写入条件判定漂移）。测试 fixture 的回写判定同步改为统一 origin 语义。
- **P1-2（审计建议经真库推翻）**：原建议「统一为 `CAST(? AS JSON)`」错误且会引入回归——真库实测 `CAST(? AS JSON)` 对纯文本摘要直接抛 ER_INVALID_JSON_TEXT_IN_PARAM，并把 `"123"` 存成 INTEGER、`"{\"a\":1}"` 存成 OBJECT，读回后不再是字符串、会被 `sanitizeTurnDigest` 整条丢弃。正确处置：**保持直传字符串参数**（隐式存为 JSON STRING，5 种样本实测均为 STRING）并加注释固化「为何此处不能用 CAST(? AS JSON)」；`conversations.js` 的 `contextSummaryCoverage` 用 CAST 是因其存真正的 JSON 对象，两者语义不同，不可强行统一。审计报告已同步更正该条结论。
- **P2 三项（已修）**：`createDigestQueue` 补注释明确真实语义为「owner 隔离后台摘要服务」并指向正确入口（保留导出向后兼容）；删除 `contextCompaction.PLACEHOLDER_PREFIX` 死常量及导出（全仓确认无引用）；`buildContextSummaryState` 排序比较器改为全序（缺游标者视为更早），补排序确定性单测。
- **真库复验（关键验收门）**：修复后摘要 requestId 长度 36，真实 requestGuard 端到端**建闸成功、provider 被调用 = true**（与 36 字符 UUID 对照组表现一致）；修复前 64 字符对照组仍在建闸阶段被挡下、provider 从不被调用。探针全部只读或显式清理，`ai_request_run`/`ai_request_lane` 残留均为 0。
- **重启后真机验证（负责人已重启 API，2026-11-19 15:44）**：① 运行时磁盘代码确认产出 36 字符 requestId（同轮次稳定、异轮次相异），重启后进程加载的即修复版本；② 真库完整链路验证（真实 `createContextSummaryService` + 真实 `requestGuard` + 真库，provider 换本地假实现、**不产生任何真实付费调用**）全链路贯通：`ai_request_run` 落 `v3-summary` 且 status=completed（id 长度 36）、`ai_message.meta.turnDigest` **真实写入**中文摘要、审计两条（provider/ok、meta/ok）requestId 长度均为 36；64 字符对照组复现修复前故障（建闸即挡下、provider 从不调用）；探针数据显式清理且四表残留均为 0。③ 探针方法学自我更正：首轮曾用「commit 改写为 rollback」包装来保零残留，破坏了 claim 与 budget 的跨事务可见性而误报 `AI_PROVIDER_CALL_LIMIT`——**不能用破坏事务语义的包装验证依赖事务语义的链路**，已改为真实提交 + 显式 DELETE 清理并逐表核对残留。④ 重启后真库 `v3-summary` 仍为 0 条，原因是**重启后尚无新的长对话**、摘要触发前提未出现（链路可用性已由②证明），待真实长会话后按「调用日志 → v3-summary」观察线上记录。
- **回归终态**：压缩/摘要/闸定向 **9套225项**；test:ai **294套6648项**；test:ai:v3 **62套1446项**；test:unit **307套6925项**；Web test:ai **638项**，全部 0 失败。
- **未做/待授权**：未改站点或本人开关（`ai_config.context_summary_model_enabled` 仍为 1）、未执行真实数据库迁移、未调用真实付费供应商、未生产部署/APP 打包/提交推送。在线真库与生产仍待授权。
- 归档：一次性探针与审计报告按 AGENT.md 归口 `temp/ai-temp/api-tools-oneoff/context-compression-audit-20261119/` 与 `temp/ai-temp/api-logs-archive/context-compression-audit-20261119/`；PLAN 完成后转 `temp/ALL_PLAN_md/`。

## AI 上下文压缩独立复核问题修复（本地实施，在线与生产待验）

- 批准与续接：[PLAN_AI_CONTEXT_COMPRESSION_REPAIR_20261119.md](../../temp/ALL_PLAN_md/PLAN_AI_CONTEXT_COMPRESSION_REPAIR_20261119.md)；依 AGENT/AI_DEV_AGENTS 执行。撤回旧「22条构造脚本=真实链路/语义准确」「回退无损」「占位同构」结论，历史证据保留。
- 历史与手动压缩：真实 store 透传 USER来源/assistant回写身份；按 sentAt+USER-ID 的同一排序游标判完整轮，锁内单调推进、服务端检查活动；现有消息meta保存内部游标及每源覆盖，零DDL。超过12轮的淘汰源分批补背景摘要，同源摘要版本替换、不追加重复；topic reset、owner、晚到回复与失败/工具事实保留。
- 分页折叠：签名v2 OFFSET游标带完整有效参数与查询代际，旧v1仍可续页但不折；只有完整连续唯一分页序列可折，非分页/条件不明/重复/多dataset/错误/部分结果不折。外发dataset sidecar只作用克隆视图，保留完整回执/元数据/tool_call_id，省略行明确不是空数据；原账本证据不改。
- 模型摘要：修悬空initial接线，独立owner任务队列只保留定位信息和连接指纹；外发前后清洗、逐次重读配置/授权/真源、关闭/撤回/删除/换连接及迟到结果拒绝。20秒真实Abort、有界去重/TTL/冷却/关闭，稳定requestId禁止重放付费。只在成功提交且guard完成后触发，交易分支同接，rollback与chat receipt replay零新增任务。
- 额度/台账：v3-summary lane沿用provider/meta phase，与v3-chat共用原子日调用额度；真实usage含已观测失败用量进日志/账单，chat/summary分列且总量汇总；缺诊断的legacy记录不参与byte/duration平均权重。正文Tokens仍是原主轮消耗，不伪造已完成答复的后台用量。
- 请求体：独立纯providerRequestBody统一预处理，按适配后的完整JSON（tools/arguments/reasoning/framing）测量；96KiB软折叠目标、保留1MiB硬上限，固定前缀/工具schema超过软目标不误拒；硬超限在HTTP前明确停止。参数卡ref反解cardId同时接到真实读侧与回放键，不外泄ID。
- 前端：个性化说明改为按缺摘要旧轮及预算触发、可能多调用、摘要有损/原文保留；日志新增摘要筛选和调用标识，不新增phase破坏白名单；压缩结果显示剩余覆盖数与分批整理。围栏digest解析与长原文头尾/Unicode边界已补。
- 离线终态：test:ai:v3 **62套1446项**；test:ai **293套6641项**；test:unit **306套6918项**；Web test:ai **621项**，全部0失败。钱款边界、隔离Web构建和最终子步结果见PLAN执行记录；不同命令口径不合算。修复定向6套85项、S1真行投影5套82项、S2分页62项、S3六套169项均绿。
- 本地浏览器：实际AiTraceLogDrawer+假数据验证摘要筛选、错误标识与60tokens详情，未连接业务API；真实store/guard/provider编排回归采用行驱动/内存executor与假模型。**未重启负责人API、未改开关、未执行迁移/真实供应商/真库写入/生产/APP打包/提交推送**。在线真库、真实收费与生产待授权，PLAN保持活动不归档。
- 证据归口 `temp/api-logs-archive/context-summary-verification-20261118/repair-20261119/`；一次性本地UI工具复用 `temp/api-tools-oneoff/context-summary-verify-20261118/ui-20261119/`；完整文件清单/验收门/遗留见PLAN，README/总览同步。

## 柱状折线全屏预览完整内容大画布纠偏

- 负责人纠偏：全屏预览专为柱状/折线的小图放不下长X/Y内容；首版仍按屏幕大小绘图再抽稀标签，未实现目的。撤销“首版修复已满足需求”的口径，上一轮608/608仅历史回归。
- 活动计划续写 `PLAN_AI_CHART_VIEWER_FIX_20261118.md` C1–C4；本轮不改消息小图460×300/22–18，不升级Mermaid、不改后端/业务数据、不付费调用、不部署/打APK/提交。
- 查看器接线：XY请求 `{sizing:'content',legend:true}`，画布与SVG为真实内在像素宽高，初始可读1倍；大图从左上查看，较小画布居中。窗口不参与XY布局，不重排或压回屏宽。双指0.4–5缩放、松手/tab/resize保持、单指与桌面鼠标平移、旧图/尺寸版本隔离；饼图/结构图保持原路径。
- 渲染核心：`sizing:'content'` 绕过消息缓存，官方parser保留标题/数值X，内容测量→有界递增宽高→官方重渲染；显式宽度隐藏容器避免屏幕参与测量；完整分类/刻度/标题不抽稀，图例追加高度，实际像素SVG与最终消毒。多柱分组/零基线/折线置顶保留。
- 最终回归：**定向31/31、查看器SFC11/11、组件联合55/55、test:ai619/619均退出0**。真实字体横向末标签固定0.203px溢出导致不收敛已修：真实2px外缘留白+完整几何平移，实际SVG1337×346，6分类/11刻度全部在画布内，无碰撞/泄漏；追加模拟初始化/最终字体微差回归。证据 `content-render-tests.txt`、`content-components-tests.txt`、`content-test-ai-final.txt`。
- 浏览器最终：十二月984×502首轮、最终外缘+4，12X/13Y全保留；36长月份最终6864×464，36分类/柱/点完整且可平移末端；长Y整数11完整刻度、长标题完整；数字X9刻度5点。36图缩至0.4松手保持、tab与窗口390→1200不重排/重置，桌面拖动有效，重开scale1。详细证据 `temp/api-logs-archive/ai-chart-viewer-fix-20261118/content-browser-evidence.md`。
- 验收边界：本地实际组件假数据，无真实业务请求；浏览器DOM与几何验收已做，手势为合成Touch/PointerEvent，按钮为DOM click，不冒充APP原生实机。当前模型图像输入不可用，视觉/APP实机/生产未验，不提前归档。证据与临时工具复用 `temp/api-logs-archive/ai-chart-viewer-fix-20261118/`、`temp/api-tools-oneoff/ai-chart-viewer-fix-20261118/`。

## chat-demo 模式借鉴 P1 统一过程时间线（已验收转正）

- 立项 `PLAN_AI_CHAT_DEMO_PATTERN_BORROW_20261119.md`：审完 chat-demo（DeepSeek 官方 React 纯前端壳）与本仓 Vue+服务端 agent 契约三处硬冲突，结论不换框架只借模式；负责人确认范围 P1（①统一过程时间线 ②思考 Markdown 化 ③流式节流+缓存），P4 消息分支暂不纳入，P2/P3 未开工。
- 新增 `web/src/views/AI/assistant/components/AssistantProcessArea.vue`：思考+activities 合一折叠区；动态标题（正在思考/正在联网搜索/正在处理/已深度思考/思考已中断）+shimmer+阶段词轮播（只播服务端真实下发的 activities，不造数据）+用时；折叠按钮常驻、aria-expanded 同步、移动端 min-height 40px；思考文本走 marked→sanitizeHtml 同一管道（列表/表格/粗体渲染，script/img 注入负例通过）；live 跟随滚动与「尚未核验」提示保留。
- `AssistantMessage.vue` 加 `patternLab` opt-in prop（默认 false，/ai 逐件保留旧渲染）；`Assistant.vue` 经路由 meta 复用同页同控制器，页头「试验」标记；临时路由 `/ai-pattern-lab`（router/map.js，验收后删除）。
- `utils/aiMarkdown.js` 加 256 条文本缓存（render/代码行/mermaid 块），终态与无缓存逐字节一致、容量淘汰无脏读、不绕过清洗；新增 `composables/useThrottledText.js`：reveal 逐字期 ~80ms 合并重渲染，终态立即直通（本仓答复为 done 整段+客户端 reveal 动画，非服务端逐字流，节流目标据此校准）。
- 回归：web `test:ai` **626/626**（新增试点 4 例+缓存 1 例；aiReplyReveal harness 补新依赖映射后 17/17）；真实浏览器实开 `/ai-pattern-lab` 与 `/ai` 均无 console 错误、守卫/历史恢复链路正常；历史恢复不回传 thinking/activities 属既有口径（过程区仅实时轮出现）。
- 浏览器渲染探针：独立 Vue 实例挂载真实组件+样本数据（不触控制器/journal/任何存储），404 与 320 宽无溢出、双向开合与收起后按钮常驻验证通过；证据 `temp/api-logs-archive/p1-pattern-lab-probe-404.png`、`p1-pattern-lab-probe-320.png`。
- 边界：未改后端/SSE 契约、未付费调用、未写业务数据、未打包/提交/推送；dev 服务器留跑供验收。负责人真机验收点头后才替换 /ai 主页面并删演示路由；PLAN 保持活动不归档。
- 真实发送实测（负责人授权）：试点路由①数据问命中读授权门控（未代授权），过程区实时呈现思考 Markdown+步骤流；②纯对话问走完整生命周期（正在思考+shimmer+轮播+自动展开 → 已深度思考 10.4s 自动收起、正文节流直通完整、展开见核验思考与完成行），全程零 console 错误。
- 转正收尾（负责人验收「P1没问题了 收尾吧」）：AssistantProcessArea 成为 /ai 默认渲染；删除 patternLab prop/路由 meta/页头「试验」标记、临时路由 /ai-pattern-lab（catch-all 回落 /home 已实测）、旧 thinking-block details 与 act-toggle/activity-stream 模板+脚本+样式整段移除（思考开合/跟随滚动/未核验提示语义由过程区承接，按钮改为自持开合+上抛事件）。
- 转正回归：tests 全量 **687 项 684 过**，AI 范围全绿（aiAssistantUi 旧思考 3 例+活动开合 1 例改写为过程区口径、试点 2 例转默认、基线例翻转为「旧 DOM 彻底移除」；aiReplyReveal 换真实过程区组件、思考生命周期 3 例改写）。3 项失败均为并行会话在途文件（aiChartOptions.js 11-15 改月份序 vs 11-09 旧测试 2 项；Login.vue 11-15 预填 vs uiSafety 旧口径 1 项），与本轮无关。
- 转正实测：/ai 免授权纯对话问完整生命周期（正在思考+shimmer+轮播 → 已深度思考 3.8s 自动收起、Tokens 14,701、展开见 `<p>` Markdown 思考+完整步骤含完成行、按钮常驻可收起），console 零错误；同源 iframe 真实宽度探针 390/320：头部 40px 触控、无横溢、思考列表正常（探针即拆）。证据 `temp/api-logs-archive/p1-promotion-verify-20261119.json`。PLAN 标已完成归档 `temp/ALL_PLAN_md/`；P2/P3 仍待负责人发令。
## chat-demo 模式借鉴 P2 引用角标+来源面板（实施回测归档）

- 立项 `PLAN_AI_CHAT_DEMO_P2_CITATIONS_20261119.md`（负责人 2026-11-19「嗯；写完执行；然后回测 按 AGENT.md 归档」一次到位）。审计结论：webSearchTools.project 已产出清洗 `{title,url,snippet,date}`、v3Service searchSources 已收集、scrubWithCitations 已保答复 URL 穿透清洗——缺的只是 done 回执暴露与前端消费。
- 后端只增不改：v3Service facts 传 `webSources` 快照 + web_search trace 加已清洗 `query`（SSE 与回执同受益）；v3ResultAssembly result 加 `...(webSources?.length ? { sources } : {})`——无搜索轮不带键；PROMPT_VERSION 不动，CONTRACT_DIGEST 自动生效。
- 前端：aiMessages `normalizeWebSources`（≤5 条/http(s)/四字段/截断归一/无值清旧防 retry 残留）；aiMarkdown `mapAiCitationMarks`+`renderAiMarkdownWithSources`（markdown 链接保留 label 加 `<sup>[n]</sup>` 角标、裸 URL 角标、代码围栏不误伤、前缀 URL 不误伤、含空格/括号 URL 用 CommonMark 尖括号目标防 marked 截断、无匹配与 renderAiMarkdown 逐字节一致，仍走 marked→sanitizeHtml 同管道）；新增 AiSourcePanel.vue（VanPopup bottom+round 半屏、noopener 外链、角标唤起 scrollIntoView 定位）；AssistantMessage 正文入口按 sources 切换+reply-content 点击拦截统一弹面板定位+「来源 · N」入口（无 sources 不显示）；trackTool 消费 trace.query（过程区轮播自动播真实搜索词）。
- 回归：api test:ai **6648/6648**（294 套件；新增 aiWebSearchSources 3 例：sources 逐项投影/无搜索轮无键/空快照无键）+ 定向 27/27；web test:ai **629/629**（新增 aiCitations 9 例+aiContract sources 1 例+aiAssistantUi 面板/角标 2 例；aiReplyReveal harness 补 AiSourcePanel 映射后 17/17；test:ai 清单纳入 aiCitations）；web 全目录 699 项 696 过（3 失败=既有基线：aiChartOptions 月份序 2 项、uiSafety Login 预填 1 项，零新增失败）。
- 组件级断言（jsdom 真实组件）：角标序号=服务端顺序、角标点击弹底部面板并定位（li.active 唯一）、入口「来源 2」、无 sources 无入口、外链 href=服务端清洗原值+rel noopener、onerror 注入负例 DOM 层验证非独立属性（href 值实体化+percent-encode 解码还原）。
- 边界（如实）：vite build 编译核对通过、/ai 实开成功；真视口 390/320 截图受内置浏览器工具能力限制（open-only，P1 已知限制）未执行——真机验收脚本已备 `temp/api-tools-oneoff/p2-citations-20261119/probe.mjs`；在线真供应商联网搜索全链路未执行（web_search 默认关+需会话授权+计费，不代授权），sources 契约由离线正负例锁定；历史恢复不回传 sources（第一版拍板，与过程区「历史不回传」同口径）。证据 `temp/api-logs-archive/p2-citations-20261119/evidence.md`。PLAN 归档 `temp/ALL_PLAN_md/`。
## chat-demo 模式借鉴第三批：P3-A 规则表化 + 代码块标题栏（实施回测归档）

- 立项 `PLAN_AI_CHAT_DEMO_P3A_AND_UI_20261119.md`（负责人 2026-11-19「按你的来；然后加入刚刚那两个UI设计」）。P3 定性：**方案 A 规则表化防漂移，不做真续写**（方案 B 需动 v3 编排/journal，另行评审）。
- ① P3-A：新建 `turnContinuationPolicy.js`（D 类纯函数）——CONTINUATION_RULES 表（6 码：INTERRUPTED/TIMEOUT/CANCELLED resumable✅retry✅；TOKEN_BUDGET_EXCEEDED/RATE_LIMIT 只可重试；LOOP_BLOCKED 双❌）+ 未知码 fail-closed 双❌ + 表/行 Object.freeze + canContinueTurn(isLast 约束)；`interruptedTurnRecovery.js` 码集改取 RESUMABLE_CODES（行为不变式：与原 INTERRUPTED 白名单逐项一致含 CANCELLED）；前端 `aiInterception.js` RECOVERY→action 映射表化（READ_RECEIPT→read、SYSTEM_RECOVERY/LIMIT_STOP→retry、其余枚举 none、无 recovery retry、uncertain 强制 read、retry 无 turn.message 降级 read——与原 if-else 链逐字节一致）。liveTurns.js 为纯 registry 零散点零改动。
- ② UI-1：新增 `AiCodeBlock.vue`（语言名+复制标题栏，代码 textContent 插值零注入面）；`aiMarkdown.js` 加 `getAiMarkdownCodeBlocks`（与 mermaid blocks 同款 lexer 计行法）；`AssistantMessage.vue` 按 mermaid 同款抽段模式渲染代码块（未闭合围栏流式期留 markdown 流）；`AiMermaid.vue` 加用户图⇄代码双态开关（仅 svg 已渲染可切，新渲染强制回图态）。
- ③ UI-2 会话草稿改判：**执行中核实为既有功能**——journal 层统一 watcher（useAssistantJournal.js:158-176）已全覆盖会话草稿（conversationId 变化 flushDraft+readDraft 恢复、input 300ms 防抖落盘、discardDraft 删除清理、pagehide flushDraft），首轮侦察 rg 漏检 journal。撤销本人重复实现（aiComposerDrafts 内存 Map + 四处接线 + 对应测试，双重机制会互相覆盖：内存空值冲掉 localStorage 草稿）；既有用例已锁定（重问保留草稿/历史恢复载入草稿/pagehide 落盘）。教训：动输入框链路前先搜 useAssistantJournal。
- 回归：api test:ai **6656/6656**（295 套件，新增 aiTurnContinuationPolicy 5 例：已知码资格/未知码 fail-closed/RESUMABLE_CODES 行为不变式/冻结修改抛 TypeError/isLast 约束）+ 定向 20/20；web test:ai **641/641**（新增 aiAssistantUi 代码块抽段+mermaid 双态 2 例、aiContract aiInterception 语义锁定 1 例；aiReplyReveal harness 补 AiCodeBlock stub）；web 全目录 702 项 699 过（3 失败=既有基线零新增）；vite build 通过。
- 边界（如实）：P3-A 无用户可见新功能（资格判定单源防漂移）；dev 服务器实开未做截图（内置浏览器工具 open-only，同 P1/P2 口径），jsdom 真实组件断言已覆盖。证据 `temp/api-logs-archive/p3a-ui-20261119/evidence.md`。PLAN 归档 `temp/ALL_PLAN_md/`。

## PLAN 文档全量审计与归档（2026-11-19；根目录 PLAN_AI_* 15 份）

- 任务：派发 5 组只读代码审计子代理，对根目录 15 份 `PLAN_AI_*.md` 逐条核对「文档声明」与「代码实况」，再按 agent.md「PLAN 执行并验收标记完成后统一转移到 `temp/ALL_PLAN_md` 归档」处理收尾。
- 审计结论：**9 份本次归档、4 份保持活动、2 份在审计期间已由并行会话归档**（`PLAN_AI_CHAT_DEMO_P3A_AND_UI_20261119`、`PLAN_AI_CONTEXT_SUMMARY_SITE_SWITCH_20261119`）。**未发现「自称完成实则没有」的实质虚标项**；主要问题集中在文档口径过期、证据路径错位、同步产物缺失。
- 本次归档至 `temp/ALL_PLAN_md/`（9 份，均已在文首写入「状态/状态完成度：已完成」并补「归档审计注记」章节，含逐条代码证据与遗留项）：EVIDENCE_TRANSCRIPTION_INVERSION、TOOL_BOUNDARY_FEEDBACK、VALIDATION_FOLLOWUPS_20261115、VALIDATION_AND_INTERACTION_REMEDIATION、CONTEXT_COMPRESSION_REPAIR_20261119、CONTEXT_SUMMARY、FIELDMATCH_DIRECTION_ALIGNMENT_20261115、LIVE_TURN_RESUME_20261115、BACKGROUND_TURNS。
- 保持活动（4 份，已补「归档审计注记」登记未完成门与下一接点）：ALL_FEATURE_BUSINESS_OPTIMIZATION（P2–P5 未完成）、BUDGET_NATIVE_PREPARE（wire 格式脱敏诊断未完成）、CHART_VIEWER_FIX_20261118（视觉/APP 实机待复验）、SEMANTIC_TASK_POLICY（完整原样事故在线回放 + 付费/生产/App 未完成）。`PLAN_AI_CHAT_DEMO_P4_MIN_BRANCHOF_20261119` 为并行会话新建未开工 PLAN，不在本次审计范围。
- 审计中修正的文档口径（不涉及业务代码）：①BACKGROUND_TURNS 头部「规划稿，未实施」与正文自相矛盾 → 改为实施记录，第二节盘点表标注「实施前快照」，C3 补勾（代码已实现 queued/running+stage 活动行渲染），C1 打包快照更正为 11-15 覆盖后的 bundle hash/APK 体积；②CONTEXT_SUMMARY 头部「进度：未开始」→ 已完成并标为历史记录（§6.3 env-only 口径已被站点开关 PLAN 超越、§7 缺陷已在 REPAIR PLAN 修复）；③CONTEXT_COMPRESSION_REPAIR「不得归档」→ 归档并更正「真库未验」口径（requestId 列宽 P0 已修至 36 字符且有单测，真库实际生成记录待真实长会话观察）；④LIVE_TURN_RESUME、VALIDATION_AND_INTERACTION_REMEDIATION 的「不提前归档」→ 按项目既有惯例（离线完成+实机留负责人复验）归档并保留负责人待验项；⑤FIELDMATCH D1 落档补勾，变更条目并入 `CHANGELOG_2026-11-15.md`。
- 目录与日志合规修正（agent.md「同一天不能新增 N 个 CHANGELOG，必须融合成同一个」）：同日新增的 3 份分文件 CHANGELOG（`CHANGELOG_2026-11-15_AI_EVIDENCE_TRANSCRIPTION.md`、`..._AI_LIVE_TURN_RESUME.md`、`..._AI_VALIDATION_FOLLOWUPS.md`）内容已合并进 `CHANGELOG_2026-11-15.md`（新增 4 个章节，含 fieldMatch D1 条目），分文件移存 `temp/api-logs-archive/legacy-changelog-2026-11-15/`，`api/logs` 下 11-15 只剩单一文件。
- 证据路径错位（系统性问题，待修）：大量 PLAN/CHANGELOG/总览引用的 `temp/api-logs-archive/…`、`temp/api-tools-oneoff/…` 实际位于 `temp/ai-temp/` 之下（`temp/api-logs-archive` 仅 4 个文件、`temp/api-tools-oneoff` 下多个目录为空壳），取证须按实际路径；已在本次涉及的 13 份文档内以「归档审计注记」逐条注明。
- 同步：根目录 `AI_系统功能接入总览.md` 补登 11-15 两条漏登记条目（语义层证据重建与校验链路整改 S0–S6、fieldMatch direction 词表与语义对齐）。
- 未做（不属本轮范围）：真库/真供应商/生产/APP 实机验收、ALL_FEATURE P2–P5、wire 格式诊断、语义策略泛化与原样回放——均登记为负责人待办。
## chat-demo 模式借鉴第四批：P4 折中重生成同组并存 + 版本切换器（实施回测归档）

- 立项 `PLAN_AI_CHAT_DEMO_P4_MIN_BRANCHOF_20261119.md`（负责人 2026-11-19「嗯；试试看」——P4 折中口径：**重生成同组并存 + `<1/N>` 切换器**，跳过编辑提问改字与全量树形化）。审计发现现状重生成走完整发送、旧行保留落库但投影无组过滤——**重生成后同问两轮都进上下文**，本批同时修掉该隐性重复。
- 后端只增不改（conversations.js 三处 + v3ResultAssembly 一处）：`append` 加 `regeneratedOf`（事务内轻校验：格式/同会话归属/role=assistant；**校验失败 fail-open 降级**无组正常落库，不阻塞重生成）→ assistant 行 meta；`projectHistoryRows` 按**指针链**剔除被重生成的旧行（链式重生成天然收敛到链尾），无组时投影逐字节不变，下游 turnIds/sourceUserMessageId/topicBoundary/压缩边界线性假设零改动；恢复契约 mapMessageRow 透传 regeneratedOf；`v3ResultAssembly.appendPayload` 经 `request.regenerateOf`（retryOf 同款附加字段通道）透传。
- 前端三处：`useAssistantTurn` regen 分支——当前态最小快照（requestId/messageId/text/sentAt/usage）进 `entry.regenVersions`、**regen 路径不再 dropTurn**（失败重试路径逐字节不变）、`turn.request.regenerateOf=原 assistant 行 messageId`；`AssistantMessage.vue` 加 `.regen-switch` 切换器（regenView 纯组件内展示态，-1=最新，历史版走同一 messageSegments 管道静态渲染，**历史视图隐藏复制/重试/重问**）；`aiBusinessHistory.js` 恢复按**链尾分组**（messageId 不被指向的最新行为主 entry，链上旧行按 messageId 升序归入 regenVersions 并从平铺剔除；链断裂平铺保留降级；restoreAiHistory 重建对象后显式透传 regenVersions）。
- 分组语义中途修正留痕：初版把「根」当成被指向行，实为**链尾（最新）为主行**——测试先行暴露后按新语义对齐；restoreAiHistory 重建对象丢失附加字段亦由测试暴露（source→item 显式透传）。
- 回归：api test:ai **6666/6666**（297 套件，新增 aiRegenGroups 6 例：组收敛/链式收敛/无组行为不变/恢复契约透传/append 拒绝会话外指针 fail-open/append 接受会话内指针）；web test:ai **646/646**（新增 aiAssistantUi 切换器 2 例 + aiContract 恢复分组 2 例）；web 全目录 707 项 704 过（3 失败=既有基线零新增）；vite build 通过。
- MVP 边界（如实）：切换器纯前端展示态（主设备重生成后立即可用，刷新/恢复后链尾主行+regenVersions 形态仍在）；第二设备同步平铺不分组（现状等价无回归）；历史版本快照只保 text/sentAt/usage（卡片/thinking 不入快照）；真机验收留负责人。证据 `temp/api-logs-archive/p4-min-branchof-20261119/evidence.md`。PLAN 归档 `temp/ALL_PLAN_md/`。
## 参考文件夹 chat-demo 清退（工程卫生）

- 负责人 2026-11-19 拍板删除 `D:\Code\live\chat-demo`（DeepSeek 官方聊天 demo，四批照搬的价值已榨取完毕，剩余唯一增量「桌面 hover 悬浮卡」负责人未点头）。删前核查：主项目源码/包清单/测试对 chat-demo **零运行时依赖**（api/src、web/src 等 8 处命中均为注释性出处标注「chat-demo 模式⑤'⑥⑦」，属历史参照记录不受删除影响）；temp/ 一次性脚本零引用。删除含 node_modules/.git（>100MB 超检查点跟踪上限，不可恢复；官方仓库 DeepSeek 官网/GitHub 可随时重新获取）。四批照搬的实现/测试/文档均已入库，删除不影响任何功能。
