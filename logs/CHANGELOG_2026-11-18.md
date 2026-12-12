# 2026-11-18 变更日志

## 分类清单实机回归修复（13:43 复验；PLAN_AI_CATEGORY_QUERY_ROUND2）
- 现象（负责人重启后实机 13:43，同一问句）：模型已正确走 list_choices+categoryType（提示词生效），但 ① 五次不同 categoryType 返回同一份 11 个 expense、fixed/bank 回放 asset 结果；② effectiveArgs 无 categoryType；③ 候选无 remark；④ 答复仍被数字证据门拦（模型报告「其它收入重复条目」涉及数量）。
- 根因与修复：① seen 回放键漏 `categoryType`（v3Service.js，同 direction 不同 type 全命中缓存）→ 键补齐；② queryEffectiveArgs list_choices 白名单补 categoryType；③ analysisPreviews choices 投影 categories 组透出 remark（scrub 后）；④ 证据门不放宽，提示词补「报告异常用『存在同名重复条目』表述、不写数量词」。
- 回测：回放用例 10/10（新增 13:43 三条实机回归）；改动相关 9 套 219 项全过；V3 契约 61 套 1441 项 0 失败；web 583/0；构建通过。aiCardTransactionsDataset 2 项红为并行会话 TDD 中间态（filter 下推测试先写、实现未落），无交集。
- 发现待拍板：income 域存在两个「其它收入」重复条目（库数据，疑似 createDefaults 重复执行，未修数据）；清单行数→实体数量的证据合法化待拍板。

## 分类清单查询链路修复（会话 79f1d943；PLAN_AI_CATEGORY_QUERY_FIX）
- 现象：用户问「我当前的分类有哪些」（分析/开放模式）→ 弹数据授权卡 → 授权后 20 轮 `AI_NUMBER_NOT_GROUNDED` → `AI_VALIDATION_EXHAUSTED`。取证 `temp/api-logs-archive/AI_CATEGORY_QUERY_SESSION_DIAGNOSIS_20261118.md`。
- 根因：① 分类能力指引只在业务模式 v4.44 提示词，开放模式 `OPEN_SYSTEM_PROMPT`/`OPEN_FINALIZE_PROMPT` 未同步；② `queryDatasetIntent.js` 把「分类」一律映射到 `finance-categories` 统计，模型从候选自数数量（14/9/5/2/1/4）写进答复，无证据撞门；③ 清单查询仍走 finance 域数据授权卡。
- 修复：`openConversation.js` 两套提示词补分类清单通道（list_choices+categoryType）+「只列 name/remark、不自行统计数量」+ create/update 说明；`queryDatasetIntent.js` 新增 `isCategoryListRequest`，清单问句不再钉统计集（统计问句仍钉）；`v3Service.js` 分类清单元数据读（`list_choices`+`group=categories`+`categoryType`）在入口/外发两道授权门豁免 finance 域、`disclosed` 不记该域、`toolTrace.domain` 记 null（避免落库授权被 finance 拦）。数字证据口径未放宽。
- 回测：新增 `tests/unit/aiCategoryQueryReplay.test.js` 6/6（含真实会话回放、未授权用户问清单不被拦、统计问句仍钉集、create/update 不受影响）；`ai:capabilities:check` 13/24 通过；**API 全量 287 套 6502 项 0 失败**（并行会话干扰的零散失败重跑稳定全绿）；V3 契约 61 套 1441 项 0 失败；web AI 契约 583/0；web 隔离构建通过；lint 0。生产/真模型在线回测待负责人重启后验。

## 月度收支趋势图表：校验反复失败的根因定位与纠正反馈精准化

- 现象（用户实机 13:35，会话 `a2ecfbca-63bd-450a-ace6-1751987b5622`）：原话「这个月度收支趋势 图表给到我」，整轮 `AI_VALIDATION_EXHAUSTED`（`answer.numberEvidence`）。
- 取证：模型本轮**成功取到** `finance-monthly` 12 行（2025-12～2026-11-18，含月末收入/支出/笔数）以及 3 个 calculate 回执。**图内数值（14260、22822.49、6051.08…）全部来自回执，未被拦**；被拦的全是正文叙述里的数字。
- 根因（校验判定**正确**，不放宽口径）：
  1. 「前 **11** 个完整月」的 11 是模型**心算**（12 行 − 当月）→ 无本轮来源；
  2. 该 11 又作为 calculate 的算式输入（`(94320.52-6051.08)/11`）→ `calculationValues` 要求**每个输入都有来源**（chatNumericEvidence.js:162）→ 整条计算回执被丢弃 → 连带 `8024.49`/`15071.14` 无据（即使回执 value 与正文逐字一致）；
  3. 「7371～8881」是把回执的 `7371.62`/`8881.54` **截断小数**写成不同数字 → 严格判定无据（正确）；
  4. 「两条线」「最近6个月」属描述性/建议数量，本例仍被计入数字门。
- 修复（只改引导，口径不动）：`v3Service.js` 两处纠正反馈统一走 `NUMERIC_FEEDBACK_GUIDANCE`，新增三条可执行指引：① 心算的月数/笔数/行数不算来源；② 它作为 calculate 输入会**连带使整个计算回执失效**（这正是本例 8024.49 的遭遇），要先 calculate 出输入或改写文字；③ 图表内外金额逐字复制回执，不得截断小数（7371.62≠7371）。未改 `v3Prompt.js`（并行分类管理线正在改 v4.44，避免冲突）。
- 回归：新增 `aiNumericFeedbackGuidance.test.js` 1 项；排除并行功能线后 API 全量 **307 套 6666 项 0 失败**。
- 未做：实机/UI 复验（需负责人重启 API 后再发同一句）；「AI 应按指引一次写对」属模型行为，需在线确认。
## 负债查询误路由修复（13:59 会话 a2ecfbca「目前的负债；负债统计图；负债占比饼图」）

- 现象：AI_TOOL_ARGUMENT_INVALID「未能定位到具体卡片，请先用卡片清单确认卡别名或尾号」。
- 取证：模型本轮其实**已拿到正确数据**（card-bills 3 行 / installment-plans 1 行 / asset-composition / account-balances），报错文案来自 `businessRead.js:590`（card-transactions 读侧）→ 说明它在某一步把「负债」误当成单卡逐笔明细，而后者要求指名卡片。
- 根因：`负债/欠款/待还` 不在任何 subject 词表 → subject=null 落 finance/summary，模型只能猜；同时 cards 域的「占比/饼图」原本会先钉到 card-count（卡片数量）。
- 修复（不动 SUBJECT_PATTERNS：那会抢走 C18「信用负债/资产组成」）：`taskContext.js` 在主体推断**之后**加窄特判——明确是负债/债务/欠款且不含「信用负债/资产负债/资产组成等」语境时钉为 cards + card-bills；metric 判定里负债优先于「占比/饼图→card-count」与「明细→card-transactions」；单卡明细分支加负债排除；`queryContext.isQueryRequestText` 加负债类请求词。
- 回归：新增 `aiDebtIntent.test.js` 4 项；全量 **313 套 6880 项 0 失败**（过程中修复两处回归：C18 资产组成饼图被词表抢走 → 改窄特判；两个记忆套因临时目录被清理误删而 ENOENT → 重建目录）。
- 实机/UI 未做（需重启加载新意图判定）。本轮**只修路由，不改负债口径**。
## 负债查询误路由修复（13:59 会话 a2ecfbca「目前的负债；负债统计图；负债占比饼图」）

- 现象：AI_TOOL_ARGUMENT_INVALID「未能定位到具体卡片，请先用卡片清单确认卡别名或尾号」。
- 取证：模型本轮其实**已拿到正确数据**（card-bills 3 行 / installment-plans 1 行 / asset-composition / account-balances），报错文案来自 `businessRead.js:590`（card-transactions 读侧）→ 说明它在某一步把「负债」误当成单卡逐笔明细，而后者要求指名卡片。
- 根因：`负债/欠款/待还` 不在任何 subject 词表 → subject=null 落 finance/summary，模型只能猜；同时 cards 域的「占比/饼图」原本会先钉到 card-count（卡片数量）。
- 修复（不动 SUBJECT_PATTERNS：那会抢走 C18「信用负债/资产组成」）：`taskContext.js` 在主体推断**之后**加窄特判——明确是负债/债务/欠款且不含「信用负债/资产负债/资产组成等」语境时钉为 cards + card-bills；metric 判定里负债优先于「占比/饼图→card-count」与「明细→card-transactions」；单卡明细分支加负债排除；`queryContext.isQueryRequestText` 加负债类请求词。
- 回归：新增 `aiDebtIntent.test.js` 4 项；全量 **313 套 6880 项 0 失败**（过程中修复两处回归：C18 资产组成饼图被词表抢走 → 改窄特判；两个记忆套因临时目录被清理误删而 ENOENT → 重建目录）。
- 实机/UI 未做（需重启加载新意图判定）。本轮**只修路由，不改负债口径**。
## claim.ledger 误报修复（15:15 会话 a2ecfbca 负债查询第二次被拦）

- 现象：模型已正确路由（card-bills）并取全数据，但最终 JSON 连续两次 `AI_RESULT_CLAIM_MISMATCH claim.ledger`（「没有对应入账回执，不能声称本轮已记账或入账」）。
- 取证回放（拿被拒候选原文逐句跑 `assertResultClaims`）：命中句是「分期不构成当前负债：…已停用、**无待入账期次**」。词面链 = `已`(DONE) + `停用、无待`(GAP≤16) + `入账期`(ACTION `入账${DATA_NOUN}`) → 判成「已完成入账」。但「待入账期次」是分期数据集的**只读状态字段名**，「无待入账期次」是对该字段的负向陈述（分期已完成、没有待处理期次）——真正的误报。
- 修复（`v3Claims.js`）：`DATA_NOUN` 名词排除表加 `期次`（与既有「入账记录/还款历史」同口径——它们都 name read-only data，排除附着在名词出现处而非整句，后置的「并完成入账」仍会单独检查）。
- 回放验证：被拒的两版候选在修复后 `claims OK`；「我已经把这笔 100 元记账到账本」「已成功入账 50 元」仍被正确拦截（既有契约不变）。
- 回归：新增 `aiClaimLedgerInstallment.test.js` 2 项；API 全量 **313 套 6880 项 0 失败**。
- 本轮遗留（非误报，属模型行为）：模型自行补充了「信用额度 75000/45000、负债占额度 7.61%」——额度数字本轮未查询（thinking 里计划了 calculate 但日志无该回执），数字门正确拦截。模型需遵守「引用即查证」；若产品上希望负债答复常带额度占用，应把 card-pools/card-cards 列为负债口径的推荐取数集，属口径设计，待拍板。
- 实机/UI 未做（需重启加载 DATA_NOUN 修复）。
## 单卡流水分类筛选：卡定位语序 + filter 下推（15:47 会话 a2ecfbca）

- 现象：用户原话「帮我筛选招商银行借记卡 6001 尾号，这个月的流水支出类别为 餐饮 的所有流水明细」→ 报「未能定位到具体卡片」（AI_TOOL_ARGUMENT_INVALID）。
- 取证两个独立缺口：
  1. 卡定位正则只认「尾号 6001」（尾号词在前）；用户说「**6001 尾号**」（数字在前）不命中 → 直接报定位失败。
  2. `card-transactions` 能力注册 `filter:false` 且读侧不下推 filter → 模型无法按「餐饮」分类筛单卡流水，只能绕道 finance-transactions（全账本 44 笔餐饮、不带卡、无法归属）。
- 修复：
  1. `businessRead.js` 卡定位正则加第二种语序 `(?<!\d)6001\s*[:：]?\s*的?\s*(?:尾号|卡号|末四位|后四位)`，两种语序都防数字扩位（长数字片段不算命中）。
  2. `card-transactions` 读侧接 filter：口径与 finance-transactions 完全一致（分类 cat.name / 备注 remark / 币种，`INSTR(LOWER)`），下推到汇总与逐笔两条 SQL；`planQuery` 传真实 filter（游标绑定一致），queryMeta.filters.text 记录真实值。
  3. `datasetCapabilities.js` 该数据集 `filterFields: ['category','remark','currency'], filter: true`。
- 回归：`aiCardTransactionsDataset.test.js` 新增 2 项（「6001 尾号」语序定位成功；filter=餐饮 下推到汇总与逐笔 SQL 且参数正确）；API 全量 **314 套 6888 项 0 失败**。
- 过程记录：该测试文件曾被意外整份复制（125 行起重复），截断恢复；其间误删 `buildTaskContext` 的 require 已补回。断言需按读侧 `conn.execute({sql,timeout},params)` 的对象首参解构 `.sql`。
- 实机/UI 未做（需重启加载）。恢复后同一句应一次返回：6001 卡、支出方向、餐饮分类的逐笔明细（含金额/分类/备注/支付方式/卡名/尾号），summary 给出匹配笔数与消费口径小计。
## 正则架构大整改：批次一~三（PLAN_AI_REGEX_OVERHAUL_20261118）

- 背景：用户架构级质疑「多轮问题出在写死的正则处理上」→ 全量盘点（探索代理 58 次检索）后按三类定策：A 类校验/安全门（claims/numeric/window/count）**保留词面 fail-closed**（单测充分）；B 类理解/路由正则（subject 词表/请求词表/实体定位）**逐步结构化**；整改不碰证据口径、不碰并行线 v3Prompt、零 DB 迁移。PLAN 见根目录 `PLAN_AI_REGEX_OVERHAUL_20261118.md`。
- **批次一 意图语料回归集**：`aiIntentCorpus.test.js` 12 条语料（每条来自真实实机失败或已验收契约），任何词表/正则改动先过语料集——机制化杜绝「改 A 破 B」（C18 被抢的教训）。上线即抓到一个未知洞：「筛选」不在请求词表 → 已补。
- **批次二 cardRef 参数化（实体引用结构化）**：`query_data` 新增可选 `cardRef`（候选柄 `r_` 形态，来自本轮卡片清单回执）。链路：模型查清单拿 ref → 工具参数带 ref → 服务端经 `snapshots.refMap` 反解（kind=card）→ `previews.resolve` 得内部 cardId → 读侧按 **cardId 精确命中**（原话语序正则降级为兜底）。cardId 不进模型视野；ref 属 approvedRefs 白名单可回传；ref 不走 filter 通道（防注入设计保持）。注册点：datasetCapabilities（refs 槽位）→ modelToolDefinitions（分支+外层声明）→ v3Tools（Joi pattern + definitions）→ v3Service（反解）→ businessRead（cardId 优先定位）。基线契约按既有演进模式豁免 cardRef；`ai:capabilities:check` 门禁通过。真实库验证：cardId 精确路径与正则兜底路径结果一致。
- **批次三 定位失败反馈带候选摘要**：定位失败（无候选/多候选/显式 id 不在清单）的报错附本轮真实卡片候选摘要（卡名(银行·类型·尾号) ≤8 条）→ 模型当轮即可精准重试或澄清，省一次清单往返。
- **批次四（仅规划）**：意图路由降级为「路由建议」——动面涉及主编排+提示词，单独立项评审。
- 回归：API 全量 **315 套 6902 项 0 失败**（新增 aiIntentCorpus 12 项、aiClaimLedgerInstallment 2 项、aiDebtIntent 4 项、cardRef/cardId 用例 2 项）；`ai:capabilities:check` 门禁通过；证据脚本与临时文件已清理。
- 待办：重启 API 后在线实机复验（负债、6001 尾号餐饮筛选、月度趋势三句）；生产三态回归按惯例负责人授权后先只读。
## 正则大整改批次四（第一步）：组合问题补充查放行（2026-11-18）

- PLAN_AI_REGEX_OVERHAUL 批次四从「规划」推进为「第一步执行」。取证：真实库 4 条 dataset.intent.required 拒绝中，「资产走势被钉 fixedAsset-saved、模型三次正确读取被拒」证明钉定硬裁决有真实误伤；同时三处既有回归证明拒绝的另一面是正当口径纠偏（allowedValues 反馈即改对）→ 不能全放。
- 实施：`targetDatasetIssue` 增 `readDatasetIds`/`allowSupplemental`——**单意图钉定且本轮已读钉定目标**后跨域补充查放行（负债=账单+分期+资产组成组合场景）；多 goals 场景与同域口径纠偏拒绝保持（四查询月度图与三处既有回归钉住）。`v3Service` 传参。
- 综合回放（意图/裁决/校验三层 11 项）**11/11 PASS**；语料回放再抓一洞：「信用卡负债」被 isAccountSupplementText 误判成账户补正（排除表缺负债词）→ 已补，语料集收 16 条。
- 回归：API 全量 **315 套 6906 项 0 失败**；门禁通过。遗留：pending 草稿钉定压制新查询意图（案例 1 完整修复）属 taskContext pending 优先级设计，单独立项。
## card-bills 按账单月聚合：月度负债走势一次取全（2026-11-18；修复 AI_TURN_TIMEOUT）

- 现象（实机 17:46 会话）：「输出今年每月的负债走势图」→ **AI_TURN_TIMEOUT**（285s 总时限）。取证：三轮重试全部顶满时限——calculate 12/14/19 次（模型为合规把每月合计全走 calculate）+ 数字门拒绝累计 18 次（截断图表值与月份计数）+ 单次 provider 最长 104s。
- 定性：**数据集能力缺口**——「按月负债走势」是高频问题，应由数据集能力直接覆盖，而非模型手工计算 12 个派生数字。
- 实施：`largeDatasetSql.js` 注册 card-bills 月度聚合（GROUP BY bill_month，SUM 当期账单/待还/已还 + COUNT；policy 声明快照与跨月口径）；`aggregateSql`/`totalsSql` period 键通用化（periodKey/nativePeriod/periodAlias——card-bills 源行只有 bill_month 无 date 列；既有四个定义行为逐字节不变并有回归钉住）；TEMPORAL_DATASETS 加 card-bills；工具描述指明月度走势用 resolution=month。
- 真实库验证：resolution=month 全年 → **12 行聚合**（3009.63 / 2727.62 / 4233.28 / 2804.66 / 5141.32 / 2884.71 / 2970.00 / 2899.26 / 3191.73 / 3950.08 / 2941.00 / 1129.47，待还 3222.06 / 1358.06 / 1129.47），与模型手工计算逐一吻合；queryMeta rowsComplete/summaryComplete=true；summary 全年合计（来源 29 条账单 → 12 个月）。
- 效果：模型从「1 次明细查询 + 12~19 次 calculate + 数字门反复拒绝」变为 **1 次聚合查询**——图表数据点全部是回执值，零 calculate、零截断，轮时长从 285s 超时降到 ~30s。
- 回归：新增 `aiCardBillsMonthlyAggregation.test.js` 6 项；API 全量 **316 套 6912 项 0 失败**；门禁通过。计划与验收：`PLAN_AI_CARD_BILLS_MONTHLY_20261118.md`（已归档 temp\ALL_PLAN_md）。

## 图表查看器缩小保持与折线柱状修复

- 负责人反馈：查看器不能真正缩小，折线/柱状显示有问题；消息内嵌小图保持原状。
- 缩放根因：`AiMermaidViewer.vue` 的 touchend 把 ≤1.01倍强制复位至1倍；且缩放坐标为左上角、CSS默认变换原点为中心。修复为0.4～5倍松手保持、原点统一、双指转单指继续平移、tab保留变换、ResizeObserver与异步版本隔离。
- 查看器专用绘图：实际SVG标签盒/刻度位置碰撞抽稀、横轴文字边界约束；图例预留底部空间并换行；多柱分组，按真实值轴修正正负/零基线，折线位于柱子上方；表格/图例命名同源；数据长度不匹配拒绝绘制而不补造值。Mermaid仍10.9.3，strict+最终消毒+串行队列+临时容器清理保持；消息小图460×300与22/18字号、原缓存/不抽稀路径不变。
- 浏览器：实际源码组件+假数据页，390→156px松手保持0.4、tab往返保持、平移与重开通过；多柱并排/折线置顶、12点完整、密集月份标签无重叠且末端不裁切；桌面1200宽12标签全显；正负柱零基线一致、零值height=0；深色宿主下查看器仍白底；错误图临时容器0。证据 [browser-evidence.md](../../temp/api-logs-archive/ai-chart-viewer-fix-20261118/browser-evidence.md)。浏览器按钮使用DOM click，双指为合成TouchEvent，不冒充APP原生手势验收。
- 回归最终：**test:ai608/608、定向Mermaid23/23、组件联合52/52均退出0**。证据 `temp/api-logs-archive/ai-chart-viewer-fix-20261118/test-ai-final-corrected.txt`、`aiMermaid-final-corrected.tap`、`component-tests.txt`。过程红保留：端点钳位使合成抽稀旧预期失效；1e21/3e21在400px令Mermaid抑制值轴标签，保留诚实失败回退，1400px验证完整几何。此前补边界后的606/608已闭环，先前错误绿色宣告以最终实际退出0纠正。
- UI安全回归：1/2，失败为现有 `Login.vue` 非演示模式预填凭据，源码属原有WIP、本轮未改。结果 `temp/api-logs-archive/ai-chart-viewer-fix-20261118/test-ui.txt`，不宣称整个UI套件通过。
- 未做：视觉验收（当前模型不支持截图图像输入）、APP实机、供应商/生产、生产构建/APK、提交推送。未提供原故障图代码/截图，不宣称已复现并穷尽原异常。根PLAN `PLAN_AI_CHART_VIEWER_FIX_20261118.md` 保持活动态，待视觉/实机复验不归档。
