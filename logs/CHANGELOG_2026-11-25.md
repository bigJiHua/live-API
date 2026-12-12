# 2026-11-25 变更记录（目录拆分 + V3 快路径增量）

> 本文件记 2026-11-25 的**全部**改动（同日合并，不另建分文件）：
> 一~四节 = `api/src/modules/ai/service` 从 170 个平铺文件改为职能子目录并同步引用（未改业务逻辑）；
> 五节 = V3 确定性快路径增量（PLAN_AI_V3_FASTPATH_EXTENSION_20261125）。

## 一、目录拆分

| 子目录 | 文件数 | 职责 |
|---|---|---|
| `core/` | 19 | 配置、错误、诊断、拦截、调用日志、限流/请求守卫、供应商适配、模型列表缓存、mock 仓储 |
| `conversation/` | 26 | 会话、历史、上下文压缩/游标/摘要、话题边界、轮次目标与续接、推理阶段、澄清卡片 |
| `orchestration/` | 19 | V3 主流程与提示词、schema、工具注册/调度/恢复、结果组装与答复呈现、产物投影 |
| `query/` | 24 | 数据集能力与读取合同、查询意图/参数/窗口/元数据、大数据集 SQL、只读仓储、财务读取、计算工具 |
| `claims/` | 18 | 数值/来源证据、锚点、范围金额、资金批次、各类 query*Claims、证据门 |
| `prose/` | 14 | 各类查询文案生成（日期/月度/区间/资金/还款/空表/时间）、图表意图与提示、显式约束 |
| `business/` | 30 | 业务读取/意图/策略/提案、待补交易、草稿、交易入参/风险/查重、预算准备、卡身份、校验、OCR |
| `memory/` | 16 | 记忆存取/工具/证据/管理/正则 Worker、个性化存储与上下文、画像、偏好 |
| `search/` | 4 | 联网搜索预算、引用、客户端、工具 |

`service/index.js` 仍是唯一聚合出口，位置不变；`api/`（HTTP 路由）与 `v4/`（抓取/解析管线）本次不动。旧平铺路径全部移除，未保留软链接或转发壳文件。

## 二、引用更新

| 范围 | 处理 |
|---|---|
| 模块内部 | 所有 `require('./x')` 按新位置重算为 `./<同级>` 或 `../<分组>/x`，并逐文件校验可解析 |
| `service/index.js` | 聚合导出改为 `./core/...`、`./business/...` 等准确路径 |
| `api/index.js`、`src/common/**` | 外部引用统一改为 `../service/<分组>/<文件>` |
| `tests/`、`tools/` | 163 条深路径与 `jest.mock` 目标同步更新；两处 `require('.../service/' + name)` 动态加载改为显式分组映射表；`readFileSync` 静态路径与注释中的旧路径一并更正 |
| 路径依赖 | `memory/memoryStore.js`、`memory/personalizationStore.js` 的 `__dirname` 数据目录上调一级为 `../../../../../data/...`；`memoryRegexWorker.js` 与 store 同目录，无需改 |

拆分明细与完整文件清单见 `src/modules/ai/README.md` 顶部「目录结构（2026-11-25 按职能拆分）」；`api/README.md` 中 `cardIdentity.js` 的说明路径已同步。

## 三、验证

- 全仓（`src`/`tests`/`tools`）相对引用可解析性扫描：0 处失效（仅 3 处 JSDoc 示例文本属误报）。
- 全部变更 JS 通过 `node --check` 语法检查。
- `npm run test:ai:v3`：62 套 1446 项，7 套 31 项失败；对同内容、仅平铺路径的反向快照运行同样 31 项失败 → **零新增失败**（既有失败与本节无关）。
- `npm run test:ai:shared`：11 套 372 项全绿。
- `webSearch` + `calcTools` + `tests/integration/ai`：15 套 132 项全绿。

## 四、边界

- 仅移动文件与更新引用，未改任何业务分支、提示词与接口契约；`v4/` 与 `api/` 未拆分。
- `Docs/docs/ai/` 下的历史设计文档保留当时路径描述，不回改；以本日志与模块 README 为准。

## 五、V3 确定性快路径增量（PLAN_AI_V3_FASTPATH_EXTENSION_20261125）

### 5.1 新增模块 `service/fastpath/`（10 个子目录之一，主编排只加一个调用点）

| 文件 | 内容 |
|---|---|
| `registry.js` | 快路径注册表：`tryRun(ctx)` 唯一调用点；命中→runner；`null`→静默回落；抛错→按路径 `auditPhase` 记 error 后回落。总开关 `AI_FASTPATH_ALL=0` |
| `capture.js` | FP-1 判定纯函数（原 V4 的 10 项条件原样 + **第 11 项外币排除**） |
| `queryGrounded.js` | FP-3 查询免生成白名单（`finance-monthly` / `card-monthlyConsumption` / `finance-transactions` 极值 / `finance-daily`）+ 完整性旗标 + 原话字面筛选 |
| `supplement.js` | FP-2 待补补充轮：选笔/金额/日期/方向/支付方式确定性回填；先 pin 再 build；账户/分类**不接管** |
| `finalize.js` | FP-5 记忆写/删成稿话术（只陈述回执真实变更） |

### 5.2 行为变更

1. **V4 记账外币修复（D4，默认生效）**：原判定无外币排除，`v4/validate.js` 不校验币种、confirm 写死 `currency:'CNY'` → 「在香港花了 100 港币」会被接管成「支出 100 元」并按人民币入账。现由 `capture.js` 第 11 条排除（`[$€£]`/USD/HKD/港币/美元…），回落 V3 外币策略。`¥/￥/元/块` 不受影响。
2. **V4 短路改为注册表调用**：判定/执行收进 `fastpath/`，`v3Service` 只保留 `fastpaths.tryRun(...)` 一个调用点；审计 phase 沿用 `v4-capture`（前端白名单不变）。
3. **FP-3 查询免生成（默认关闭）**：`AI_FASTPATH_QUERY_GROUNDED=1` 时，首轮工具即完整且无纠错标记的单数据集查询，由服务器直接成文，省掉最终化调用。`round===0` 限制避免绕过纠错流程。
4. **FP-2 待补补充轮（默认关闭）**：`AI_FASTPATH_SUPPLEMENT=1` 时，「昨天」「是 42 块」「用微信付的」这类**无需 ID 的字段**由服务器确定性回填，`providerCalls=0`；账户/分类因 `pendingTask` 契约不保存可执行 ID，仍交 V3。
5. **FP-5 记忆工具即终态（默认关闭）**：`AI_FASTPATH_MEMORY_FINALIZE=1` 时，仅"记忆写/删且独占本轮"成功即由服务器成稿，省掉最终化调用；读/写混轮不接管。
6. **`turnGoals` 新增 `canFinalizeMemory()`**：仅一个 memory goal 已 `fulfilled`、无 query/prepare goal、且操作是 write/delete。

### 5.3 默认关闭的原因

全量回归显示 FP-3/FP-5 开启会改变既有"生成→纠错"流程的调用次数与部分正文口径（既有测试契约失败）。为满足"不允许中低级差错"，新路径一律 opt-in，负责人逐场景验收后再开启。

### 5.4 验证

- `tests/unit/aiV3FastPath.test.js`（新增，46 项）：FP-1 条件逐项负例、外币/人民币边界、FP-3 白名单与旗标、FP-2 回填/合并/多笔/降级、FP-5 话术与目标、注册表开关与 fail-open。
- 待补 + V4 既有 7 套：113 项全绿。
- `npm run ai:capabilities:check`：13 tools / 24 datasets，passed。
- `npm run test:ai`：308 套 6850 项 → 9 套 49 项失败；对失败套件设 `AI_FASTPATH_ALL=0` 复跑仍失败（并行会话目录重构 mock 旧路径、PROMPT_VERSION v4.47→v4.48 等既有基线）→ **零新增失败**。
### 5.5 真机回测（2026-11-25，真实供应商 `sensenova-6.8-flash-lite` + 真实库）

| 场景 | 实测 |
|---|---|
| FP-1 capture「买菜花了 3.8；喝茶 38；停车 2.5」 | 1 次调用、0 工具、5.7s；3 笔卡全部支出、首笔分类命中；审计 `v4-capture ok count=3` |
| 外币「在香港花了 100 港币」 | 审计无 `v4-capture`（排除生效）；走 V3，弱模型 105s provider 超时（既有问题） |
| FP-3 关 / 开（「上个月支出多少」） | 3 次/188s → **1 次/7.3s**，数字同为 218.38，审计 `grounded-done` reason=`complete-simple-query-evidence` |
| FP-5 开（「记住：FASTPATH 验收标记 A1」） | 3 次 → **2 次**（首轮+工具），正文来自服务器模板，审计 `meta/memory-finalize ok` |
| FP-2 待补补充轮 | **未验**：需先有 pendingTask，而关 V4 后 V3 弱模型 105s 超时未产出批次 |

- 附带事实：`ai_call_log.created_at` 为 **bigint epoch 毫秒**，按时间过滤须用毫秒数。
- 回测写入的测试记忆 `fastpath-check.md` 已删除；测试对话留在 manual 会话内。
- 未做生产验收；新路径默认关闭，生产行为不变。

### 5.6 续做：FP-4 零模型查询 / FP-6 预算直通 / FP-3 第二批（同日第二轮）

**实现方式**：FP-4 与 FP-6 不建旁路，而是**代替模型发出本轮唯一一次工具调用**（`query_data` / `prepare_budget`），随后授权、参数校验、工具执行、成文、claims 与持久化全部复用既有链路，结果形状与模型路径同源。

| 改动 | 说明 |
|---|---|
| `service/fastpath/zeroModel.js`（新增） | `queryZeroMode`（off/shadow/on）、`queryZeroDatasets`、`planQueryZero`（接管要求显式钉定数据集；shadow 允许 fallback 假设）、`planBudgetRegex`（本轮唯一完整预算 source）、`makeToolCall`、`diffQueryArgs` |
| `service/fastpath/queryGrounded.js` | FP-3 第二批 11 个数据集（按 `matchedRowCount` 安全整数判定）+ `groundedSecondBatchAnswer` 通用条数句（只陈述条数/范围，不陈述金额） |
| `service/orchestration/v3Service.js` | 循环前算 `zeroCall/zeroShadow`；provider 调用处 0 模型短路；工具段写影子比对；grounded 分支写第二批正文；FP-4 接管隐含免生成 |
| `service/core/requestGuard.js` | `v3RecoveryValid` 允许 `request.zeroModel` 的 0 调用轮（恰 1 次工具轨迹、无草稿/候选、提案仅 budget.create、usage 全 0） |
| `service/orchestration/v3ResultAssembly.js` | 回执 `request.zeroModel` 标记（服务端写、随回执加密存储） |
| `web/src/utils/aiBusinessContract.js` | 前端回执校验同步放宽 zeroModel；标记自相矛盾直接拒绝 |
| `.env.example` | 补 `AI_FASTPATH_BUDGET_REGEX` / `AI_FASTPATH_QUERY_ZERO_MODE` / `AI_FASTPATH_QUERY_ZERO_DATASETS` |
| `api/tests/unit/aiV3FastPath.test.js` | 46 项（新增 FP-4/FP-6/第二批用例） |
| `web/tests/aiFastPathContract.test.mjs` | 4 项，已加入 `npm run test:ai` |

**真机回测**（真实供应商 + 真实库）：

| 场景 | 实测 |
|---|---|
| FP-4 on「这个月信用卡消费多少」 | **0 调用 / 0 token / 295ms**；服务器成文「2026-11-01 至 2026-11-25…超惠真金：已定价支出 CNY 39.91（1 笔）」；审计 `meta/query-zero` |
| FP-4 shadow「上个月支出多少」 | 走模型 4 次；审计 `meta/query-zero-shadow` `same=false`，diff=`direction`/`sort`（计划更宽）→ fallback 假设会改语义，接管必须显式数据集 |
| FP-6 结构化预算行 | **0 调用 / 256ms / proposal=budget.create**；审计 `meta/budget-regex` |
| FP-3 第二批「列出我的待办」 | 1 次调用 / 11.9s；「共 2 条记录」+ 表格；审计 `grounded-done` |

**过程缺陷（已修）**：0 模型轮首次实测报 `AI_RECEIPT_UNAVAILABLE`——`v3RecoveryValid` 的 `calls===0` 只允许「预算续接」形状。已同时放宽后端回执与前端校验，并用服务端标记 `zeroModel` 区分；缺标记的 0 调用仍按旧契约拒绝。

**边界（如实说明）**：FP-6 只对符合 `budgetPrepareTools.parseItem` 的结构化预算行生效（标题「…预算」+ 类型：吃/买/行 + 周期 + ISO 日期 + 币种词）；普通口语仍走模型。FP-4 接管只对显式钉定数据集生效；`finance:summary` 等 fallback 假设仅在 shadow 记证据。

**回归**：`aiV3FastPath` 46/46；API 全量 308 套 6858 项 → 9 套 49 项（与 `AI_FASTPATH_ALL=0` 基线一致，零新增失败）；Web 新契约 4/4，其余 4 个失败为既有旧路径 import（并行目录重构遗留）。

### 5.7 默认策略改为「全开」（同日第三轮，负责人拍板）

**改动**：六条快路径全部改为**默认启用**，只有显式写 `0` 才关闭；`AI_FASTPATH_ALL=0` 保留为一键逃生阀。

| 文件 | 改动 |
|---|---|
| `service/fastpath/registry.js` | 删除 `DEFAULT_ON` 白名单，`pathEnabled` 改为 `!== '0'` 即启用 |
| `service/fastpath/zeroModel.js` | `queryZeroMode` 默认 `on`（显式 `off`/`shadow` 才改变）；`queryZeroDatasets` 默认=全部规则数据集，写空/全非法回落默认（避免笔误静默关闭） |
| `service/orchestration/v3Service.js` | FP-3/FP-5/FP-6 判定由 `=== '1'` 改为 `!== '0'` |
| `.env.example` | 注释改为「默认全开，写 0 关闭」，示例值同步 |
| `api/.env` | 六行显式打开（与代码默认一致，便于人工查看/回退） |
| `tests/setup.js` | **测试环境例外**：jest 默认把新增 4 条写成 `0`、零模型查询写成 `off` |
| `tests/unit/aiV3FastPath.test.js` | 开关断言改为「默认开/显式 0 关」；新增 `afterAll` 恢复测试默认值，避免污染后续回归集 |

**为什么测试环境要例外（关键判断，不是保守）**：全开跑全量得到 177 项失败，与关闭态（68 项）做差集后确认 **127 项是全开独有**。抽样核实后确认它们**不是断言过时**，而是既有安全测试**测不到目标代码**了：

- `aiV3QueryWindowClaimsReplay`（29 项）、`aiV3FinancialRankClaimsIntegration`、`aiV3DirectionalCoverageReplay`、`aiV3SourceCurrencyClaimsIntegration` 等，都是「刻意让模型说错数字/编造尾号，断言服务端证据门能拦住」。FP-3 免生成后这些查询不再经过模型，测试变成空转。
- `aiV3ToolRecoveryReplay`、`aiV3DatasetIntent`、`aiEvalOffline` 同理。

若为了让测试变绿而改这些断言，等于**把证据门的覆盖删掉**。因此测试环境显式关闭新增路径，保持模型路径的覆盖有效；全开行为由 `aiV3FastPath`（纯函数/注册表）与真机回测覆盖。

**结果**：`aiV3FastPath` 46/46；全量回到 **308 套 6858 项 → 9 套 49 项**（= 既有基线，零新增失败）。

**真机抽验（全开态，重启 API 后）**：「上个月支出多少」**1 次调用 / 11.4s**（原 3 次 / 188s）；「这个月信用卡消费多少」**0 次调用 / 277ms**；「记住：…」**1 次调用 / 9.3s**。全部数字与关闭态一致。

### 5.8 审计反馈修复（P0 + P1 日志白名单，2026-11-25 第四轮）

外部审计（`temp/api-logs-archive/ai-v4-architecture-audit-20261125/`）指出两项必须立即修的问题，均已确认为真：

**P0：FP-2 启用即失败（每次命中都 409 回滚）**

- 根因：`zeroModel` 回执契约按 FP-4/FP-6 形态实现（`toolCalls=1`），而 FP-2 是「0 工具」的 0 模型轮（`toolCalls=0`、`toolTrace=[]`）；`persistPendingSupplement` 又没写 `request.zeroModel`，于是 `v3RecoveryValid` 走 `calls===0` 的旧分支（只认 `businessContinuation`）→ false → `AI_RECEIPT_UNAVAILABLE` → 回滚。
- 修复三处：`requestGuard.v3RecoveryValid` 的 zeroModel 分支允许 `toolCalls ∈ {0,1}` 且要求 `toolTrace.length === toolCalls`；`persistPendingSupplement` 在 `budget.calls===0` 时写 `request.zeroModel=true`；`web/src/utils/aiBusinessContract.js` 同步放宽并保留「标记自相矛盾即拒绝」。
- 真机验证（构造合法待补批次后发「用现金付的，昨天」）：`providerCalls=0 / toolCalls=0 / zeroModel=true / error=null`，`payMethod=现金`、`transDate=2026-11-24`（"昨天"）、`missing=[账户,分类]`，answer「已补齐200 元的日期、支付方式，还缺：账户、分类」。测试批次已写 `status='cleared'` 清理。
- 前端契约新增两条：FP-2 形态（`toolCalls=0`）通过；`toolCalls` 与轨迹条数不一致拒绝（`web/tests/aiFastPathContract.test.mjs` 6/6）。

**P1：日志抽屉 phase 白名单缺 `ask-issue` / `ask-resolve`**

- 后端 `v3Service` 2489/2860 会写这两个 phase，前端 `web/src/utils/api/ai.js` 白名单没有 → 含澄清卡的会话打开日志抽屉直接抛「日志行不符合协议」，整页打不开。
- 修复：白名单补齐两值，`AiTraceLogDrawer.vue` 补中文标签「澄清出卡 / 澄清作答」。

**数字更正（审计指出）**：`tests/unit/aiV3FastPath.test.js` 实为 **46 项**（38 是第二轮前旧值）；`tests/setup.js` 是 **4 条写 `0` + 零模型查询写 `off`**（原文误写为「5 条写成 0」）。

**回归**：`aiV3FastPath` 46/46；API 全量 **308 套 6858 项 → 9 套 49 项**（= 既有基线，零新增失败）；web 契约 6/6。

### 5.9 V4 记账边界收口（PLAN_AI_V4_CAPTURE_BOUNDARY_HARDENING_20261125）

审计 P1 三项，均已实施并验证：

| 项 | 改动 | 验收 |
|---|---|---|
| D1 候选窗口不一致（卡片分类 501 / confirm 接受侧 101 → 选到第 101~501 个分类必 409） | `readRepository.choices`：分类窗口 `LIMIT 101→${CATEGORY_LIMIT+1}=502`、上限 501，账户保持 100；超限带 `code:'AI_SCOPE_TOO_LARGE'`；两侧常量互相引用并导出 | 单测断言 `V4_CHOICE_LIMITS.dictionary === V3_CHOICE_LIMITS.categories === 501`、`cards === accounts === 100`；真机核对当前用户 35 分类/81 卡无超限、两侧口径一致 |
| D2 授权软依赖（`typeof requireFinanceGrant === 'function'` 守卫，漏传即静默跳过） | `createV4Routes` 装配期硬校验，非法即抛 `AI_GRANT_REQUIRED`；删守卫、授权必经 | 单测 + 真机：不传 → `AI_GRANT_REQUIRED`；传函数正常装配 |
| D3 币种写死 CNY 且不校验 | `validateFields` 增加币种校验（显式非 CNY → errors）；confirm 改 `currency: fields.currency \|\| 'CNY'` | 真机：传 USD → 400「普通收支只支持人民币；外币请在资产账户中登记」；省略 currency 不因币种被拒 |

**连带修复（本轮发现）**：confirm 的错误信息原只拼 `missing`，`errors` 非空时会显示「缺 」（空列表）——币种校验正好命中这一类。已改为 missing 与 errors 一起报，并结构化返回 `errors`。

**回归**：V4 相关 5 套 49 项全绿；API 全量 **309 套 6861 项 → 9 套 49 项**（= 基线，零新增失败）。

### 5.10 收尾两件（同日第四轮续）

1. **开关读取单点化**：新增 `service/fastpath/flags.js`（`fastPathFlags()` 快照 + `pathEnabled`），`registry`/`zeroModel`/`v3Service`（FP-3/FP-5/FP-6 四处判定）全部改走单点，不再各自 `process.env`——修复审计指出的「`AI_FASTPATH_ALL` 判定散落 4 处，现在恰好一致只是巧合」。同时把 `grounded-done` 审计的成文来源显式拆分：`groundedSource: 'fastpath-zero' | 'whitelist'`——关掉 FP-3 关的是"白名单免生成"，不影响零模型查询自身的成文能力（消除「`AI_FASTPATH_QUERY_GROUNDED=0` 被旁路」的表述歧义，两者语义本就不同）。`aiV3FastPath` 新增 flags 单测 2 项（合计 48 项）。
2. **`AI_V4_CAPTURE_ARCHITECTURE.md` 整体重写**：按现状描述——单端点 `POST /v4/capture/confirm` + 聊天内卡片（`fastpaths.tryRun` → capture runner）+ 7 个文件的有效索引 + 口径契约（候选窗口/授权/币种/审计/回执）+ 测试与取证（`ai_call_log` 是 epoch 毫秒）；旧版已删设计（三端点、`/ai/v4` 路由、`V4Capture.vue`、重复检测）移入「历史设计（已删除）」存档。同时核实 `parse.js`/`extract.js`/`split.js` **不是死代码**（分别被聊天卡片与 FP-2 复用），不要按审计描述误删。

**回归**：`aiV3FastPath` 48/48、`aiV4Boundary` 3/3；API 全量 **309 套 6863 项 → 9 套 49 项**（= 既有基线，零新增失败）。

**踩坑（通用，记录防再犯）**：`tools/env-check.js` 用正则 `\b(?:process\.env|env)\.([A-Z][A-Z0-9_]*)` 扫源码**字面量**，注释里出现 `process.env.AI_FASTPATH_*` 这种写法也会被当成真实引用（`*` 被截断成 `AI_FASTPATH_`），导致 API 起不来。注释里引用环境变量名时不要带 `process.env.` 前缀。

### 5.11 第三轮审计修复（金额量级 P0 / 必填定义分裂 / 外币落库口径）

第三轮审计（`temp/api-logs-archive/ai-v4-architecture-audit-20261125/AI_V4_AUDIT_THIRD_20261125.md`）报 1 个 P0 + 2 个 P1 + 6 个 P2，本轮修完**第一批三件真实错误 + 第二批两项**。

#### P0：金额量级丢失（「今天买家具花了2万」→「支出 2 元」并按 2 元入账）

取证脚本实跑复现：`2万→2`、`1.5万→1.5`、`2万元→2`、`2万块→2`、`3千→31000`、`2亿→2`（真值 20000/15000/20000/20000/3000/2 亿）。

| 根因 | 修复 |
|---|---|
| `v4/extract.js` 金额正则单位组只有「元/块/人民币/CNY/RMB」，「2万」只取到 2 | 正则加 `亿/万/千` 倍率组；`MAGNITUDE` 常量换算；量词排除改看**货币单位字**（「2万元」是金额、「2万个苹果」不是） |
| 省略单位分支把中文量级字当独立数字（「3千」→「千」→1000 → 拼成 31000） | 纯量级字（不含数字）不再当金额 |
| `cnToNumber` 孤立量级字用 `number || 1` 兜底（`cnToNumber('千')` = 1000） | 孤立「百/千/万」返回 null；「十」保留（中文省略前导 1，「十元」=10） |
| 服务器金额无条件覆盖模型金额，字段校验只查「正数+两位小数」→ 「2」完全合法 | 新增兜底 `serverMissedMagnitude`：原话小句含量级词而服务器金额低于该量级最小值（「2万」→2）→ **金额留空让用户填**，并记审计 `v4-capture/capture-amount-magnitude`；仅与模型量级冲突时**仍以服务器（原话）为准**并留痕 |

新增 `tests/unit/aiV4AmountUnits.test.js`（8 项）锁死量级语义；取证脚本复跑 10/10 通过。

#### P1：必填定义分裂成三份 → 卡片说「✓ 可确认」、点确认必 409

`v4/validate.js`（payMethod 标「可选」）、`web/.../AiCaptureCard.vue`（REQUIRED 无 payMethod）、`financialWorkflow.js`（缺项判定含支付方式）三处不一致。

- 决策：**支付方式必填**（与 V3 原链路一致）。
- 新增 `service/business/payMethods.js` 作为支付方式集合**单一来源**（三方共用，避免 `v4/` 反向依赖重模块造成循环）。
- `v4/validate.js` REQUIRED 加 `payMethod`；前端卡片 REQUIRED 加 `payMethod`（缺项提示本来就存在，第 12 行「还缺：…」）。
- 新增**跨端契约测试**（`aiV4Boundary.test.js`）：后端 REQUIRED == 前端 Vue 里的 REQUIRED、支付方式集合三方一致、**「卡片判定可确认 ⇒ confirm 的缺项判定为空」**（不会 409）。

#### P1-3：外币只盖住聊天入口，落库侧仍按人民币入账

`transactionInput`（两处）、`financialWorkflow` 各写一份小词表（只认 6~7 个币种）→ 「在泰国花了 500 泰铢」不被拦 → 按**人民币 500** 入账。

- 新增 `service/business/currencyWords.js` 作为币种词表**单一来源**（聊天入口 FP-1/FP-2 与三处落库判定同源），补齐泰铢/瑞士法郎/越南盾/印度卢比/土耳其里拉/林吉特/卢布/比索等。
- 语义分两类：**明确外币（代码/词）→ 不支持**（拒绝入账）；**币种符号（`$€£…`）→ 含义不明**（needs_input 澄清币种）——原实现只判裸 `$`，`€£` 完全漏掉。
- `fastpath/currencyWords.js` 已删除（不建转发壳），`fastpath/capture.js`/`supplement.js` 改引用业务层。

#### P2 两项

- **超限判定统一按原始行数**（`readRepository.choices` 与 `v4/choices.js`）：此前两侧口径不同 → 要么「选得到却 409」，要么「静默截断给残缺候选」。现两侧都按原始行数判定并报 `AI_SCOPE_TOO_LARGE`——宁可明确拒绝，不给残缺候选。
- **FP-5 剥离正则漏「，」**（「记住我住北京，顺便说说北京天气」整段被吃掉 → 只回「已保存记忆」，吞掉提问）：判据提成纯函数 `fastpath/finalize.js` 的 `isMemoryOnlyRequest`，剥离字符类加入「，」；新增单测锁死。

#### 回归

`aiV3FastPath` + `aiV4Boundary` + `aiReadRepository` + `aiV4AmountUnits` + `aiV4ChatCapture` 共 **104/104**；API 全量 **310 套 6883 项 → 8 套 34 项失败，与本轮改动前基线逐套一致（零新增失败）**。

### 5.12 第三轮第二批：可达性三项（409 死结 / 草稿读保护 / setup 守卫）

| 项 | 改动 |
|---|---|
| **多笔卡部分成功后改字段 → 永久 409 死结** | ① confirm 改为**先全量校验、再落库**：任一笔不完整就一次返回（`incomplete[]` 列出所有不完整笔），**一笔都不落库**——这消除了「前几笔已落库、后一笔失败 → 重试时前笔命中幂等阻断后笔」的主要死结源。② 落库阶段某笔命中幂等（`AI_RECEIPT_UNAVAILABLE`）→ **跳过该笔并继续处理后面的笔**，响应带 `replayed[]`；前端 `confirmAiCapture` 相应放宽（results 为空但 `replayed` 非空 = 已生成过，不是协议错误） |
| **账户多的用户打不开自己的历史草稿** | `enrichDraft` 读路径不再受候选窗口限制：`repo.choices` 抛 `AI_SCOPE_TOO_LARGE` 时降级为 `repo.choicesByIds(userId, {categoryIds, accountIds})`（**按 id 精确取**，不受窗口限制）；其它错误照旧抛出。新增 `readRepository.choicesByIds`（参数化 SQL，无注入面） |
| **`tests/setup.js` 的 env 守卫** | **试过在 `afterEach` 自动恢复快路径开关 → 反而制造 52 项新失败**（`aiV3ValidationFailureReplay` 3→4 次、`aiV3ContextSummaryIntegration` provider 未被调用、`aiEvalOffline`）：某些回归集在 `beforeAll` 里显式开启快路径（用来验证「接管后少一次调用」），afterEach 把值重置后，同文件后续用例的调用次数就变了。**已撤回自动恢复**，改为注释约定：文件级隔离由 setup.js（jest 每文件加载一次）保证；文件内部改开关必须在自己的 `afterAll` 恢复 |

**回归**：定向 6 套 71/71（含新增的 confirm 死结两个用例）；API 全量 **310 套 6885 项 → 8 套 34 项**（= 基线，零新增失败）。

**本轮之后仍未处理**：同小句混合收支时第二笔方向按位置借用；501 分类必撞模型侧 16KiB 单工具预算；R1 rollout 闸是否纳入 `/v4/capture/confirm` 与 drafts commit；R4 的 31 项旧 evidence 断言迁移；N6/N7 文档口径（confirm 不受 `AI_FASTPATH_ALL` 覆盖、关闭值语义 0/false/off/no）。
