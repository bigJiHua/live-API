# 2026-11-14 变更日志

## AI 原生预算准备prepare_budget：失败保留与v4.35购物闭环

按[PLAN_AI_BUDGET_NATIVE_PREPARE](../../PLAN_AI_BUDGET_NATIVE_PREPARE.md)实施；用户随后追加授权必要实机测试，**此次购物预算实机闭环通过**，不扩大为全系统、生产或APP验收。原12工具新增 `prepare_budget` 为当前13工具，23 datasets、业务提案kind和正式写通道未变；此前各轮计数与失败保留。

**本地实现**：v4.34预算ITEM目录公开 `sourceRef/text/sourceDate/canonicalFields`，服务器按ref绑定真实完整title/type/cycle/date/originalCurrency，模型title不作身份键。v4.35提示词限定当前单项；`v3Service` 成功得到 `nativeBudgetPrepared` 后立即 `break`，不执行同batch后续tool或其副作用，也不追加模型最终JSON。工具的 `prepared_input/saved:false` 只证明准备阶段；服务器随后接原proposal create＋append＋request recovery同事务生成单pending卡，正式执行仍原ID/version核对。授权/来源/owner/TTL/CAS/取消/幂等门不放宽。

**原三次真实页面失败保留**：`cb916fc5-0076-4797-9984-7f272c57297b` 为AI_BUDGET_PREPARE_INVALID，首issue未打印、不补断；`71bb6ec7-bbdc-4eeb-957b-0a16a138536d` 为source.taskAmbiguous；`07d04c8e-d5d6-44c6-9648-46e6258f29ae` 为source.taskIdentity。三次各1主生成调用，累计usage79126 tokens；当时无proposal/购物预算，餐饮预算不变，review/execute/receipt/reload未验收。v4.34在第3次后修改，captured回放不能替代实机。此前3次授权用尽的停止记录不删；后续测试依据用户追加授权。

**v4.34追加请求（分别记录，不归并）**：`0fd89e9f-fdc9-4d52-ab6f-07574ded055d` 为AI_GRANT_REQUIRED，新实际provider需要operate授权，未执行prepare或写入；`638097b2-b2a8-4990-a722-8cc1c6c8d42a` 为AI_REQUEST_CANCELLED，仅有授权按钮超时点击报告，非代理确证发起的新发送；`4eafe060-3a42-409d-91ff-46dbf22f6a8c` 当前只要求购物1500，模型同batch却给购物＋交通住宿门票2280，第一输入已合法prepared_input/saved:false，第二冲突使整轮AI_PROPOSAL_CONFLICT，无持久卡/账本写入。后两请求的发起者及新授权点击归属不能由DB时间推定。

**v4.35实际加载与发送**：主代理定向重启API **20928→12892**，实际加载 `life-assistant-v4.35-auth-v1`，见[服务日志](../../temp/api-tools-oneoff/ai-budget-native-prepare-20261114/runtime/api-v435-stdout.log)。主代理在原实际页面原样send： “现在重新来，把刚才那一笔购物预算算进去，登记 1500 元港币。如果没有港币选择，那就以人民币入账，备注显示港币即可。生成预算草稿给我。” request **`ff981353-a58e-453f-9cec-ac0034aefe4b`** completed，实际SenseNova / `token.sensenova.cn` / `sensenova-6.8-flash`，不是UI旧Qwen标签，代理未切模型。1主生成call、1购物prepare tool，pending **`ea726024-952e-48db-96c6-eb83e11fd562` v1**；GUI核对→reviewed v2→确认执行及最终弹窗确认→**committed v3**，receipt recordId **`89b84843-d4bd-45b9-b28c-d7cd28c7aa5f`**。

**落库与GUI验收**：mock `live_mock_20261112` 真实购物记录为 `2026-11 测试出游-购物预算` / 买 / 1000.00 / 月 / 2026-11-20 / used0，notes为 `原币种 HKD；按人民币预算数值登记，未进行汇率换算。`，bookingPolicy保留HKD/CNY/1000/noConversion，非换汇。购物record1/proposal1、餐饮预算不变、无trip交通新增。主代理刷新原会话，同卡详细显示“操作已完成 · 回执89b84843-d4bd-45b9-b28c-d7cd28c7aa5f”，无执行按钮；随后经finance真实菜单预算表→`/finance/budget`并refresh，列表唯一购物预算，日期2026-11-20/购物/月度/¥1000.00/used0。两处刷新GUI均通过，预算页不是直接API取数替代。

**调用计数口径**：guard主聊天provider_calls=1，主stream usage23817；同request服务日志另有非stream call usage3107，日志可见共2 provider starts、**26924 tokens**。第二调用用途证据不明，不编造画像等用途，不声称全服务只有1次；review/execute之后没有新provider调用证据。无货币费用回执，不估算金额。见[后续实机证据](../../temp/api-tools-oneoff/ai-budget-native-prepare-20261114/native-live-followup.md)、[落库/调用确证](../../temp/api-tools-oneoff/ai-budget-native-prepare-20261114/native-v435-commit-proof.json)、[完整实机记录](../../temp/ai-temp/api-tools-oneoff/ai-budget-native-prepare-20261114/actual-acceptance.md)。

**最新本地回归**：新增5回归、native编排 **14项全绿**，core **259项通过**；最终全API **251套5871项0failed/skip**：[最终JSON](../../temp/api-tools-oneoff/ai-budget-native-prepare-20261114/runtime/api-v435-all.json)、[最终日志](../../temp/api-tools-oneoff/ai-budget-native-prepare-20261114/runtime/api-v435-all.log)、[core日志](../../temp/api-tools-oneoff/ai-budget-native-prepare-20261114/runtime/v435-core-regression.log)。此前251/5866及更早计数只作历史，不与定向项相加。Web **591项**及[隔离构建](../../temp/api-tools-oneoff/ai-budget-native-prepare-20261114/runtime/web-build.log)是本轮此前已有结果，本次未再次运行；[Web日志](../../temp/api-tools-oneoff/ai-budget-native-prepare-20261114/runtime/web-final.log)，产物仅runtime/web-build，未覆盖web dist/APP assets，既有警告保留。

**明确限制/未做**：三层证据（read/operate访问许可、具体预算口径决定、正式提交确认）分离；typed完整USER item parser不是泛语义能力，无完整item不猜身份/月份/日期，同类型多项需具体选择。仅预算数值重述，不换汇，无明确CNY/fallback不强行转换；`budget.details`未接，旧原卡实质编辑后新批准静态缺口未修，不能用此次新卡成功保证旧卡编辑闭环。无Web业务改动、生产部署/写入或APP资源同步/打包。本次仅文档同步，不改业务代码，不运行测试、启停服务、浏览器、模型或SQL；不编辑主代理负责的PLAN/actual-acceptance/closeout/memory，不提交推送。见[语义/原生预算合同](../../Docs/docs/ai/semantic-task-policy.md)、[校验交互合同](../../Docs/docs/ai/validation-interaction-remediation.md)、[总览](../../AI_系统功能接入总览.md)。

## AI 语义任务与预算具体方案首期

负责人要求不再靠固定关键词决定业务意图，按[PLAN_AI_SEMANTIC_TASK_POLICY](../../PLAN_AI_SEMANTIC_TASK_POLICY.md)实施。旧校验修复的全绿未覆盖用户HKD购物预算条件方案，本轮明确纠正交付范围。

**实现**：v4.32提示词与版本化interpretation（kind/action/fields/真实requestEvidence/fieldEvidence/taskRef/currency/alternatives），服务器语义任务和 `budget.numericBasisRestatement` 策略。用户已明确“无港币则人民币数值、备注原港币”直接采用生成购物1500pending卡；未提供方案才询一次。字段、最新金额、原币背景及用户选择来源分开，保留真实同task历史/超过18轮来源pin；summary与bookingPolicy贯穿原卡/SSE/历史/回执。原卡版本和policy摘要有效性复验，旧任务不整体豁免新的fresh查询，查询/取消原卡恢复不重复创建，已撤销方案不自行升级。

**验证**：最终API AI全量 **249套5732项全通过**（含offline黄金评测），Web全量及环境验证 **591/591通过**；语义46+sourcepin6项定向 **52/52无skip**，关键新回放没有correctClaims。Web/WebView隔离目录构建通过。实际Browser Use页面对完整fallback直接购物单卡/同ID恢复/取消终态及“无fallback不建卡→一次具体CNY选择即出卡”验证通过；明确模型为离线脚本替身，真实业务编排/提案store/Vue组件，存储内存，无付费/生产网络。

证据：[最终API](../../temp/api-tools-oneoff/ai-semantic-task-policy-20261114/runtime/api-final.json)、[Web](../../temp/api-tools-oneoff/ai-semantic-task-policy-20261114/runtime/web-final.log)、[语义来源target](../../temp/api-tools-oneoff/ai-semantic-task-policy-20261114/runtime/semantic-pin-target-results.json)、[GUI记录](../../temp/api-tools-oneoff/ai-semantic-task-policy-20261114/browser/acceptance.md)。详细合同：[semantic-task-policy.md](../../Docs/docs/ai/semantic-task-policy.md)。中间失败（测试harness新增具名export/import加载、quote裁剪/币种省略/待选状态升级、query broad bypass、版本覆盖等）已留证并修后验证。

**边界/剩余**：语义解释合同及任务基础通用，但已注册可协商规则仅预算口径；旧proposal关键词兼容与部分否定/引用检测仍在，不宣称LLM任意语言完备或所有规则已可授权突破。反问可能增加既有native查询恢复尝试（3调用而主例2），调用优化未全部完成。原事故每句在线完整顺序、真实模型成功率/供应商兼容/当前手机或服务加载情况未验；未付费、未改.env/权限、未读写当前真实聊天账本、未同步APP assets或打APK、未部署、未提交推送。PLAN保持活文档，剩余在线/泛化门槛不提前归档为全完成。

## AI 全场景校验与数据交互修复（本地实施验收）

用户要求接手全场景问题，按 [PLAN_AI_VALIDATION_AND_INTERACTION_REMEDIATION](../../temp/ALL_PLAN_md/PLAN_AI_VALIDATION_AND_INTERACTION_REMEDIATION.md)实施，保留并行工作树与全部授权/来源/正式执行边界。旧审计的全局用户金额白名单、动态异常透传、taskContext+裸确认放行等建议已撤销；记忆source已有恢复、output-recovery已有落库、预算plan_date/JSON标记等旧误判已纠正。

**改动**：静态规则人话反馈+私有parse原因+safe耗尽原因；真实businessMessage隔离最终提案；金额预检后私有scoped证据快照贯穿strict/chat/analysis与最终显示，计算验证操作数和来源域，保留真实派生正文；基金逐基金/日期/金额配对与完整批次；编码JSON凭据清洗；提示词v4.31及固定资产模型两字段预填一致。预算新增可信非执行分项选择，具体item后仅单卡、零模型调用、原卡优先/同事务/CAS，来源sentAt/TTL及原卡sourceDigest复验，取消/过期/旧版本不复活；Web DTO/SSE/历史/回执与实际选择卡接通，正式登记仍原卡核对execute，外币预算不得默转人民币。

**验收**：最终API AI全量 **246套/5670项全部通过**（含offline黄金评测）；Web完整 **577/577通过**；Web及WebView隔离输出构建通过。新关键回放使用真实生产编排+内存SQL/显式模型响应，不靠自动claims修正；验证分域金额/实际计算3660.32最终与append/recovery保留，以及同值余额洗白、基金串值、纯记忆误提、外币/全角、来源日期/digest篡改、旧prepared换批反例。GUI实际Browser Use验证选择、原卡编辑/核对、取消执行弹窗、内存假执行回执、剩余项恢复、取消/过期/旧版本拒绝，模型/DB/出站计数0。

证据：[最终API结果](../../temp/api-tools-oneoff/ai-interaction-remediation-20261114/regression/api-all-verified.json)、[Web全量](../../temp/api-tools-oneoff/ai-interaction-remediation-20261114/regression/web-all-final.tap)、[GUI记录](../../temp/api-tools-oneoff/ai-interaction-remediation-20261114/browser/acceptance.md)。完整范围及合同：[实现说明](../../Docs/docs/ai/validation-interaction-remediation.md)、[纠偏审计](../../AI_校验反馈与数据交互全场景审计.md)。首次API6套29失败、测试跨realm/日期呈现回归、Vite目录配置失败等中間结果保留，修后再次全量，未冒称失败轮通过。

**未做**：未调用真实付费供应商，未写真实业务/生产库，未修改.env/权限，未同步APP内嵌资产、未打APK、未部署、未提交或推送。PLAN保留在线/生产门槛及语言/画图分类观察；不把本地绿称生产全场景已验。

## AI 卡指代可识别化：bankName/tail 进查数 dataset（PLAN_AI_CARD_DISAMBIGUATION）

**问题**：负责人反馈 AI 提卡只说别名「工资储蓄卡」，认不出是哪张卡；仅记账找卡轮（list_choices 候选行带 bankName/tail）能说全「招商银行借记卡（工资储蓄卡，尾号6001）」。

**根因**：① 命名单源 cardNames.js 别名恒胜出（name=COALESCE(alias,bank+tail)）；② 查数 dataset（account-balances/card-cards/card-monthlyConsumption）行不吐银行与尾号，模型在查数轮次无识别材料，编造会被 claims 拦。

**改动**（纯加法，name 本体与 web 端零改动）：
- `src/modules/ai/service/businessRead.js`：三 dataset SELECT 行 + `add()` 列声明末尾补 `bankName`/`tail`（REGEXP 守卫 CASE，与 choices.cards:374 同款，不触碰「裸 last4_no 投影禁令」）；三条 dataset policy 各加卡指代提示句。
- `src/modules/ai/service/v3Prompt.js`：SYSTEM_PROMPT 新增「卡片与账户指代」段（提卡格式「别名（银行名·卡类型·尾号后四位）」，缺失不编造、同名候选以 bankName/tail 区分）；PROMPT_VERSION v4.28→v4.29。
- `src/modules/ai/service/openConversation.js`：OPEN_SYSTEM_PROMPT 同步同一规范。
- `tests/unit/aiBusinessRead.test.js`：三处既有用例扩断言（行值/列声明/SQL 守卫），守卫注释同步；未新建测试文件。

**验收**：aiBusinessRead 35/35；涉卡批次 8 套 256/256；全量 263 套/5701 项中 13 套/27 项失败与无本改动基线逐字一致（含失败用例名 diff），全部属并行在途 claims/recovery 手术既有失败（eval offline 3 红：card-monthly-trend/card-bills-distinction/account-balance-snapshot，AI_QUERY_CLAIM_MISMATCH→脚本耗尽，同属基线）。本次零新增失败。

**边界确认**：datasetCapabilities 无输出列白名单不动；rowsTable 新列排声明末尾不进前两列，答案表格结构不变；claims 数字接地不受影响（尾号无货币单位）；临时取证脚本按规范入 temp/api-tools-oneoff/。

**遗留观察**：真实答复格式需真源联调复核（当前 .env 指 live_mock）。

## AI 拦截恢复定稿后的实施收尾

按用户“好，执行”落实主聊天保存前模型纠错、同请求五次总调用预算和恢复分流。服务器掌握规则、来源、阶段、恢复方式及副作用；模型格式/参数/原话引用/必要结论错误先反馈 AI，缺事实追问，权限、资金、系统、提交和未定结果继续走各自边界。最终纠错禁用工具；受控补证仅允许只读查询。成功记忆工具与既有草稿/入账回执不重放。

麻辣烫补“17 块 8 毛 6，信用卡”续接为同笔 17.86 元，跨天保留原日期；旧聊天缺可信待补状态时展示具体交易确认。前端恢复状态覆盖流式响应、历史和回执；取消、版本变化及卸载不提交旧确认。完整回归后移除续接合并原话时的 1500 字符截断，并完成恢复补测。

最终无缓存 API 回归 **238 套 / 5332 项全部通过**；Web **478 项全部通过**，构建成功；来源完整性补测 **2 套 / 10 项通过**，计数与完整回归不相加。测试为离线模型、模拟数据库、真实服务和 Vue/jsdom；本次未调用真实供应商、未做真实浏览器视觉验收、未提交 Git、未部署生产，不宣称 199 个码的每个运行分支均独立实测。

详细范围及最终日志见 [实施与离线验收](../../Docs/docs/ai/interception-implementation.md)。定稿阶段的静态快照与早期实施日志保留；当前实施结果以该记录链接的最终日志为准。

## Web / App AI 恢复协议复核与离线资源同步

用户追问前端两侧协议后，发现 Web 已接统一恢复字段，App 入口也复用同一套页面，但 `APP/app/src/main/assets/ai` 仍为 2026-11-13 20:56 的旧包，缺本次恢复处理。已备份旧资源，使用 `vite.config.webview-ai.js` 重新构建，同步 46 文件并逐项 SHA-256 核对一致。原生代理保留 HTTP 状态及 JSON/SSE 响应流，不新增 Kotlin 业务解析器。

新增实际后端恢复对象经 HTTP JSON 归一化、分块 SSE、回执与实际历史恢复的契约测试，覆盖恢复字段、原请求/原话与同一交互结果，并拒绝伪造控制字段；结合聊天组件、生命周期、错误诊断和 App 路由，定向 **124/124 通过**。前端测试继续按现有约定仅本地保留，计数不与此前全量回归相加。

协议与证据见 [Web / App 统一恢复协议](../../Docs/docs/ai/interception-client-contract.md)。App 专用构建成功，未打 APK、未安装设备、未调用真实供应商、未做本次真实 WebView 界面验收、未部署；已安装 App 需重新打包安装后生效。

## AI 每轮模型工具调用上限落库与用户调测

用户要求将每请求模型/工具5/8硬限制纳入「额度与超时」。沿用现有五项本人设置，新增 `maxProviderCalls`（默认5，整数1～20）与 `maxToolCalls`（默认8，整数1～50）：`ai_config` 存站点默认、`ai_user_preference` 存NULL继承的本人覆盖，优先级本人 > 站点 > env > 代码。恢复默认清空七项；旧五字段客户端省略新字段时保留已有覆盖。保存先成功写库再更新缓存，INSERT按实际字段生成，缺新列仍读旧预算，新增保存失败明确报错。

V3请求入口冻结预算，贯通循环、最后一轮禁工具、参数/结果纠错剩余、工具尝试/批量容量及guard去重上限，不再被旧5/8/12拦住；首次、推理、最终化与纠错共用本预算。模型设1直接最终化，无法先取数。每日额度、Token、超时、并发、授权、字节及搜索两次约束不变；OCR/画像/本地草稿不扩容。提示词 `life-assistant-v4.30` 固定前缀引用 `TASK_INPUT.requestBudget`，动态值不污染长期缓存前缀。历史工具摘要有界容量改50。

新V3回执保存 `maxToolCalls/toolCalls` 成对字段，后者是实际尝试数、含失败、不等于轨迹长度；恢复SQL动态匹配已有 `ai_request_run.max_provider_calls`，新旧结果按自身存档预算校验。旧V3保持5/8、V2一次、同请求重放不再付费、不用当前用户设置否定旧回执。

数据库新增顺序迁移 [021](../mysql/migrations/021_ai_turn_call_limits.sql)，新库live.sql同步；定向升级 `node tools/ai-budget-settings-migrate.js <明确数据库名> --turn-call-limits` 不运行020或无关旧迁移。已核实本机 `127.0.0.1:3306/live_mock_20261112`、备份配置并执行：原五项与用户偏好逐列不变，站点新增5/8、本人新增NULL。隔离真库发现“新列已存在但无站点行”初始化误判，已改为仅核对原有行的字段，新增站点行合法、原NULL/非NULL仍不覆盖，并补回归。

**启动接入遗漏及修复**：实施中漏写 `.env.example` 的两项env声明，用户报告app.js启动覆盖检查失败；未关闭校验，补齐注释默认/范围及ENV_SETUP说明，并新增针对启动模板的测试。模板、实际配置、DB/AI_DB SELECT1通过；API已在7788启动、健康端点通过。真实.env、密码、密钥及INIT_SKIP未修改。

### 验收与证据

| 检查 | 结果 | 证据 |
|---|---|---|
| API完整AI无缓存回归 | **239套 / 5437项通过**，0失败/跳过 | [JSON](../../temp/api-tools-oneoff/ai-turn-call-limits-20261114/api-results.json)、[日志](../../temp/api-tools-oneoff/ai-turn-call-limits-20261114/api-tests.log) |
| Web完整 `test:ai` | **513/513通过**，0失败/取消/跳过 | [日志](../../temp/api-tools-oneoff/ai-turn-call-limits-20261114/web-tests.log) |
| 迁移+env定向 | **31/31通过**（18迁移+13环境检查；不与全量相加） | [日志](../../temp/api-tools-oneoff/ai-turn-call-limits-20261114/migration-env-tests.log) |
| 隔离真MySQL | **10/10通过**；固定live_ai_test，root/ai_readonly，5条V3共13次本地脚本provider请求，零费用 | [日志](../../temp/api-tools-oneoff/ai-turn-call-limits-20261114/real-tests.log) |
| 真实浏览器设置 | 保存7/13→SQL回读→刷新7/13→恢复默认七项NULL，原思考/联网偏好不变 | [结果](../../temp/api-tools-oneoff/ai-turn-call-limits-20261114/browser-budget-verification.json) |
| 开发库迁移 | 旧配置不变、默认5/8 | [结果](../../temp/api-tools-oneoff/ai-turn-call-limits-20261114/development-budget-migration.json) |
| 主站/WebView构建 | 成功；原有chunk大小/Browserslist警告仍保留 | [主站](../../temp/api-tools-oneoff/ai-turn-call-limits-20261114/web-build.log)、[WebView](../../temp/api-tools-oneoff/ai-turn-call-limits-20261114/webview-build.log) |
| APP内置资源 | 备份后同步46文件，逐项SHA256一致；入口index-Vsx7WBQN.js | [核验](../../temp/api-tools-oneoff/ai-turn-call-limits-20261114/app-assets-verification.json) |

真库成功退出后有一条已有异步画像刷新审计与关闭连接池竞态告警，未把它隐藏或宣称无告警；预算断言全部通过。浏览器恢复按钮常规click超时后重新读DOM、确认唯一可见，使用元素click完成实际PUT，不改页面逻辑。上述子批次计数有交集不相加。现行边界/策略/客户端契约、总览、API/Web/APP说明同步；历史定稿和先前验收原文保留。

**未做**：真实付费模型与搜索源验收、生产迁移/部署、APK打包/安装/真机WebView体验、Git提交。APP已安装旧Debug包不包含本次资源，需另行打包安装。当前开发库不是生产live。前端tests和tests/real遵循既有ignore仅本地留存。本轮实施完成、上述未授权项目明确待验收；可续接计划见 [PLAN_AI_TURN_CALL_LIMITS](../../temp/ALL_PLAN_md/PLAN_AI_TURN_CALL_LIMITS.md)。

### D盘测试路径整改与最终复验（用户追加）

用户指出测试数据不能C盘，已重新阅读新增agent.md规则。API三Jest配置在启动时加载 `tests/helpers/testPaths.js`，统一TEMP/TMP/TMPDIR到 `temp/api-tools-oneoff/test-runtime/api/temp`，显式转换缓存到 `api/jest-cache`（`--no-cache`仍会写转换缓存，不能代替配置）。记忆/画像等8组临时数据生产者及envCheck统一使用tempRoot、安全限定清理；真库harness注入隔离memory/personalization目录，避免默认开发data。Web各测试命令预加载 `tools/test-temp.mjs`，env模式测试直接引用同一D路径。未修改生产运行配置或系统全局TEMP。

D盘最终复验：**API240套5438项、Web513项、真库10项全部通过**，0失败/跳过；新增路径+env14项和Web env6项通过（交集不相加），健康端点200。限定 `C:/Users/jihua/AppData/Local/Temp` 的已知测试目录前缀未发现残留，未删除未知目录、不宣称整个C盘清空。工具宿主自行保留的C盘会话/输出元数据不能通过项目测试配置迁移；所有主动测试数据、缓存及验收证据均已D盘。此前真库日志也已归档D盘。

最终证据：[API JSON](../../temp/api-tools-oneoff/ai-turn-call-limits-20261114/api-d-drive-results.json)、[API日志](../../temp/api-tools-oneoff/ai-turn-call-limits-20261114/api-d-drive-tests.log)、[Web](../../temp/api-tools-oneoff/ai-turn-call-limits-20261114/web-d-drive-tests.log)、[真库](../../temp/api-tools-oneoff/ai-turn-call-limits-20261114/real-d-drive-tests.log)、[目录核验](../../temp/api-tools-oneoff/ai-turn-call-limits-20261114/d-drive-path-verification.json)。真库异步画像审计关闭竞态告警仍如实保留。路径整改只改测试/工具及说明，不改变已通过的Web/App生产资产，无需重新打包。本轮PLAN结果补记并归档完成。

## AI 恢复 Debug APK 交付

用户明确要求“打包debug包 我试试看”后，使用工程既有 `D:\Google\Android-gradle` 缓存离线执行 `:app:assembleProdDebug --console=plain --offline`，构建成功（59 tasks，5 执行、54 up-to-date）。交付 [Gold 2.1.0 AI 恢复 Debug APK](../../temp/ai-interception-app-protocol-20261114/Gold-2.1.0-ai-recovery-debug-20261114.apk)，包名 `com.live.finance`、版本 `2.1.0 / 20100`、21,487,593 字节。Debug 标志与 Android Debug 签名核验通过，APK 内 46 个 AI 资源与本次同步清单逐项 SHA-256 一致。

证据：[成功构建](../../temp/ai-interception-app-protocol-20261114/apk-debug-build-cached.log)、[安装包核验](../../temp/ai-interception-app-protocol-20261114/apk-debug-verification.json)、[签名](../../temp/ai-interception-app-protocol-20261114/apk-debug-signature.log)、[元数据](../../temp/ai-interception-app-protocol-20261114/apk-debug-badging.log)。未自动安装设备、未发布 Release、未部署后端；设备体验由用户继续测试。
