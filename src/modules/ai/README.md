# AI 财务与生活助手（V3）

## 目录结构（2026-11-25 按职能拆分）

`service/` 原 170 个平铺文件（不含 `index.js`）已按职能拆为 10 个子目录（`fastpath/` 为 2026-11-25 快路径新增），`service/index.js` 仍是唯一聚合出口；旧平铺路径已全部移除，**未使用软链接或转发壳文件**。内部引用、`api/index.js`、`tests/`、`tools/` 全部改为准确新路径 `src/modules/ai/service/<group>/<name>.js`。

| 子目录 | 文件数 | 文件 |
|---|---|---|
| `core/` | 19 | config、errors、diagnostics、interception、callLog、egressPolicy、rolloutPolicy、requestGuard、requestBodyStats、aiConfigStore、settings、userBudgetSettings、providerCapabilities、providerDetail、providerRequestBody、providerStream、deepseek、modelListCache、mock |
| `conversation/` | 26 | conversations、conversationSync、conversationArtifacts、liveTurns、historyReader、historyContext、historyTools、historyToolsSummary、openConversation、topicBoundary、currentTurnIntent、taskContext、contextState、contextCursor、contextDigest、contextCompaction、contextSummaryService、interruptedTurnRecovery、turnGoals、turnContinuationPolicy、thinkingLifecycle、liveReasoning、verifiedReasoning、responseStages、responseLanguage、clarifyCards |
| `orchestration/` | 19 | v3Service、v3Prompt、v3Schema、v3Tools、v3ResultAssembly、v3AnswerPresentation、modelContext、modelToolDefinitions、modelRecovery、toolRegistry、toolRecovery、recoveryController、capabilityContext、artifactProjection、operationOutcome、feedbackSlots、validationFeedbackRules、responseValidation、queryRecoveryResult |
| `query/` | 24 | datasetCapabilities、datasetReadContracts、queryContext、queryDatasetIntent、queryEffectiveArgs、queryWindow、queryMetadata、queryMetadataProse、queryCoverageProse、queryFilterSemantics、queryDisplayOrder、queryChartCoverage、queryTaskBindings、largeQuery、largeDatasetSql、readRepository、financialRead、financeDatasetRead、financeQueryMoney、analysisFacts、analysisPreviews、calcTools、tools、assetCompositionIntent |
| `claims/` | 18 | v3Claims、v3Evidence、chatNumericEvidence、claimSourceEvidence、captureAnchor、scopedAmountEvidence、fundBatchEvidence、responseEvidence、queryCountClaims、queryCountRankClaims、queryRowCountClaims、queryWindowClaims、queryFinancialRankClaims、queryDailyConditionClaims、queryFinanceSavedStateClaims、queryInstallmentStateClaims、querySourceCurrencyClaims、queryEvidenceGate |
| `prose/` | 14 | queryDateProse、queryMonthlyProse、queryRangeProse、queryFundProse、queryRepaymentProse、queryEmptyTableProse、queryTemporalProse、queryTimestampDisplay、queryEmptyFacts、queryCardLimitChartNotice、queryCardBillChartIntent、queryAssetCompositionChartIntent、explicitQueryConstraints、futureFinanceQueryNotice |
| `business/` | 30 | businessRead、businessService、businessIntent、businessPolicy、businessProposals、businessActionContracts、businessOutputSchema、businessContinuation、businessCurrencyEvidence、businessTargetSelection、semanticTaskPolicy、semanticUserSources、pendingTransactions、pendingTransactionRecovery、drafts、draftContext、draftPolicy、transactionCandidates、transactionContinuation、transactionDuplicateGuard、transactionInput、transactionRisk、financialWorkflow、budgetPrepareTools、cardIdentity、cardNames、candidateSelection、dataGrant、validation、ocr |
| `memory/` | 16 | memoryClaims、memoryClaimVocabulary、memoryDeleteClaims、memoryDeleteTools、memoryEvidence、memoryManagement、memoryReadStateClaims、memoryRegexWorker、memorySearchCompletion、memoryStore、memoryTextEvidence、memoryTools、personalizationStore、personalizationContext、profileGeneration、preferences |
| `search/` | 4 | webSearchBudget、webSearchCitations、webSearchClient、webSearchTools |
| `fastpath/` | 8 | 确定性快路径（2026-11-25）：registry（注册表）、flags（开关**唯一读取点**+零模型标记）、capture（FP-1 记账判定，含外币排除）、queryGrounded（FP-3 两批白名单+通用条数句）、supplement（FP-2 待补补充轮）、finalize（FP-5 记忆成稿）、zeroModel（FP-4 零模型查询 / FP-6 预算直通 / 影子比对）、currencyWords（外币词表单一来源） |

- 文件命名去掉 `.js` 显示；实际路径为 `service/<子目录>/<文件名>.js`，如 `service/business/businessRead.js`。
- `memory/memoryStore.js`、`memory/personalizationStore.js` 的 `__dirname` 数据目录已同步上调一级（`../../../../../data/...`）；正则 Worker 与 store 同目录，路径不变。
- `api/`（HTTP 路由）与 `v4/`（抓取/解析管线）本次不拆分，保持原位。

## 确定性快路径（2026-11-25，PLAN_AI_V3_FASTPATH_EXTENSION_20261125）

把 V4 记账的分工（模型只"听懂"、服务器"算准"、卡片"补全"、失败 fail-open）抽成可注册的快路径。主编排 `orchestration/v3Service.js` 只保留**一个**调用点 `fastpaths.tryRun(...)`，判定与执行都在 `service/fastpath/`。

| 路径 | 作用 | 调用次数 | 开关（**默认全开**，写 0 关闭） |
|---|---|---|---|
| FP-1 `capture` | 新建交易陈述 → 记账确认卡 | 1 | `AI_V4_CAPTURE_IN_CHAT`（既有 V4） |
| FP-2 `supplement` | 待补批次补充金额/日期/方向/支付方式 | 0 | `AI_FASTPATH_SUPPLEMENT` |
| FP-3 `queryGrounded` | 首轮即完整、单数据集查询由服务器成文（第一批 4 个专用模板 + 第二批 11 个通用条数句） | 1（省最终化） | `AI_FASTPATH_QUERY_GROUNDED` |
| FP-4 `queryZero` | 显式钉定数据集的查询由服务器直接发 query_data（影子 `query-zero-shadow` 只比对不接管） | **0** | `AI_FASTPATH_QUERY_ZERO_MODE`（`on` 默认 / `shadow` / `off`）+ `AI_FASTPATH_QUERY_ZERO_DATASETS` |
| FP-5 `memoryFinalize` | 记忆写/删成功即由服务器成稿 | 1（省最终化） | `AI_FASTPATH_MEMORY_FINALIZE` |
| FP-6 `budgetRegex` | 结构化预算行由服务器直接发 prepare_budget | **0** | `AI_FASTPATH_BUDGET_REGEX` |
| FP-7 `reissue` | 过期未入账草稿重新发起：用户说「重新发起/补录/忘记算了」且本会话能唯一选定一笔 → 用草稿原字段再出一张记账卡（2026-12-12，PLAN_AI_EXPIRED_DRAFT_REISSUE_20261212） | **0** | `AI_FASTPATH_REISSUE` |
| FP-8 `recordSwitch` | 分析/闲聊模式下的明确记账指令（「帮我记一下…」）→ 服务器确定性请求切换操作模式（授权框），不再依赖模型调用 `request_authorization` | **0** | `AI_FASTPATH_RECORD_SWITCH` |

**注册顺序**：`reissue` → `capture` → `recordSwitch` → `supplement`。FP-7 排在 FP-1 之前——「把过期那笔 5 块的重新发起」带金额，先轮到 FP-1 会被当成一句新记账；FP-7 选不出过期草稿时返回 null，FP-1 照常接管。FP-8 只在分析/闲聊模式命中，与 FP-1 互斥。

**默认策略（2026-11-25 负责人拍板）**：生产**全开**——不写即启用，只有显式写 `0` 才关闭该条；`AI_FASTPATH_ALL=0` 一键全关（含记账 V4）。任何一步判定不满足/抛错都会记审计后回落 V3（fail-open）。

**测试环境例外（`tests/setup.js`）**：jest 默认把新增 4 条写成 `0`、零模型查询写成 `off`。原因不是保守，而是既有 V3 回归集验证的是**模型路径**上的证据门/纠错/claims 契约（刻意让模型说错数字，断言服务端拦得住）；被免生成短路后这些测试就测不到目标代码，等于覆盖被绕过。要验全开行为的用例需在自己的 `beforeAll` 里显式写回 `1`（见 `tests/unit/aiV3FastPath.test.js`）。

**0 模型轮的回执契约（2026-11-25，复查修正）**：`providerCalls=0` 且回执带服务端标记 `request.zeroModel=true`，两种合法形态——`toolCalls=0`（FP-2 纯确定性回填，`toolTrace=[]`）或 `toolCalls=1`（FP-4/FP-6 服务器代发一次工具）；工具轨迹条数必须等于 `toolCalls`。后端 `requestGuard.v3RecoveryValid` 与前端 `validateAiRequestBudget` 同时校验，缺标记仍按旧契约拒绝（防止伪造）。标记统一由 `flags.js` 的 `zeroModelMarker(providerCalls)` 产生。

**FP-4 接管范围**：只对 `taskContext.targetDatasetId` 显式钉定的数据集生效（如「这个月信用卡消费多少」→ `card-monthlyConsumption`）。`finance:summary` 这类规则层未钉定的情形只在 `shadow` 用 fallback 假设比对；实测 shadow 显示计划比模型更宽（direction/sort 缺失），故不接管。
- **FP-1 外币排除（2026-11-25 缺陷修复）**：原判定无外币排除，而 `v4/validate.js` 不校验币种、confirm 端点写死 `currency:'CNY'` → 「在香港花了 100 港币」会被记成 100 元人民币。现由 `capture.js` 第 11 条排除，回落 V3 外币策略。
- **FP-2 边界**：`pendingTask` 契约不保存任何可执行 ID（`accountRef`/`categoryRef`），因此账户/分类不接管，仍走 V3 语义链；只接管金额/日期/方向/支付方式。
- 审计 phase 不新增协议值：capture 沿用 `v4-capture`，FP-2/FP-5 用 `meta`（均在前端日志白名单内）。
- 回归：`tests/unit/aiV3FastPath.test.js` 46 项；全量 308 套 6858 项 → 9 套 49 项失败，与「关闭全部快路径」基线逐套一致（零新增失败）。


## 能力问答最终复验（2026-11-15；v4.38已加载，仅本例）
- API定向重启10368→23776，[日志](../../../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/api-capability-v438-stdout.log)核实v4.38及CAP digest；[全API266套6257项](../../../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/capability-v438-all.json)与[定向158项](../../../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/capability-v438-focused.log)0失败/跳过。
- [三轮实际证据](../../../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/capability-live-proof.md)：第一能力句v4.37 `31a0409a` 1调用/0工具/0回流通过；第二深入句v4.37 `8ee9e10a` 2/0/1（claim.draft）能力门通过但重复创建邀约/币种重问质量未过，历史不改写。
- 第三原页同深入句v4.38 `67e49dc5`（实际glm-5.3-flash，assistant708）1调用/0工具/0回流，本例能力门及答复质量通过：原生有明细而AI未接，不邀约同名新预算、不索取创建参数、不重问币种。
- 最终DB确证原3预算已采字段未变、三轮新增proposal0。仅能力解释复验，P4 details及已保存预算更新仍未接，不是深入登记功能已实现，不扩大为全功能验收；13工具/23数据集/15kind不变。[当天日志](../../../logs/CHANGELOG_2026-11-15.md#all_feature-能力问答最终复验v438仅本例)；以下待验等按当轮历史保留。

## 能力问答与深入登记边界（2026-11-15；v4.37源码）
- 纯能力问答首轮即无工具最终answer JSON，不恢复私人历史/索引/个性化/旧任务、不触发后台画像；操作/chart与能力来源prepare均拒绝，目录说明不是对象存在或完成证明。
- 共享`operationCapabilityQuestion`区分带日期/名称的能力讨论与具体礼貌请求；mixed实际查询保留独立任务，既有历史工具能力问法仍保留正常上下文。`capabilityContext`从15动作合同派生开关、字段、守卫和读取目录。
- 原生预算支持餐饮/购物/出行明细，AI尚未接details及已保存预算更新；深入登记/使用额回原生预算入口，提案卡新方案重新核对不等于更新已保存记录，不能重复创建替代补明细。
- [旧轮证据](../../../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/budget-capability-depth-20261115.md)：13:10误读6条私人预算/6模型调用；13:19误入旧查询/5调用后queryclaims停止，两轮无prepare/新增提案，失败保留。
- [定向91项](../../../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/capability-gate-proof.log)及[当前全API266套6257项](../../../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/capability-final-all.json)0失败/跳过；本版未实际重启/实机复验，13工具/23数据集/15kind不变，P4及全计划未完成。以下旧6234/6249等按历史范围保留，见[当天日志](../../../logs/CHANGELOG_2026-11-15.md#all_feature-能力问答与深入登记边界v437源码实机待验)。

## 全功能业务优化首期（2026-11-15；v4.36源码，非全计划完成）

- **最终追加复验（2026-11-15）**：原失败只读查询已在实际页面重新发送并通过，新request `84e88079-6ccc-4dc7-b5e5-7adc9f30dbd3`；[只读确证](../../../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/live-query-proof-20261115-7d21716b/live-query-proof.md)。
- 主请求3模型调用/0 output-recovery/69157 tokens，query_data 1/calculate 0；SQL摘要3项/4900。交通一笔是用户夜间已保存记录，三项均在此次查询前保存，此次未新增业务记录；持久assistant676实际status=completed、observedStatus=committed、observedVersion=3，产物GET200及页面refresh恢复通过。
- API在running0时定向重启30208→32420并核实加载v4.36；实际最终protocol诊断为json_object/空tools，不称供应商用了json_schema或取得完整原wire。
- 最新[全API结果](../../../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/final-all-api.json)264套6234项0失败/跳过；Web555/0。以下shared-wave3 262/6178及未重启/实机0为此前快照，保留历史、不合计。
- [Web隔离构建](../../../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/web-build.log)及[WebView隔离构建](../../../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/webview-build.log)通过；未覆盖APP assets、未打包或部署生产。
- 仅P1首期原query实机通过，非全计划完成；全族P2–P5、新details、后台全服务调用/usage总账仍待完成，3次主调用不冒称全服务总量，续接以活动PLAN为准。

[活动PLAN](../../../../PLAN_AI_ALL_FEATURE_BUSINESS_OPTIMIZATION.md)覆盖18域79项，[P0执行库存](../../../../temp/ai-temp/api-logs-archive/AI_全功能业务优化执行库存_2026-11-15.md)已核验359行/79唯一项；能力仍13工具/23数据集/15模型kind，日期语义date-range14/saved-state8/mixed-plan-state1，不新增开放工具/kind、不把库存逐行标成完成。

- **当前状态与阶段**：共享`artifactProjection`将owner-bound当前status/version/expiry/receipt/asOf提供给模型及只读`GET /conversations/:id/artifacts`；历史生成结果和原CAS绑定保留，UI观察摘要另列，不覆盖原卡操作状态或代替正式核对。query-only最终小DTO为answer/chart，按当前目标、实际可信读取及动作门选路，不靠“找一下”等关键词；非法写包或chart仍拒绝。
- **完成与纠错**：显式mixed预算/查询/记忆不因prepare成功提前结束（4生产编排离线回放），业务来源与记忆正文隔离；私有来源/阶段/效果资格下同因纠正一次、总两次且共享冻结预算。无进展仅允许保留已验证查询事实的安全回退，不洗白虚假写入。角色证据逐段完整原话归因，查询/用户输入/计算/假设/回执分开，单条假设草案“一条”不授权查得数量或全局数字白名单。
- **P2/P3窄路径**：23数据集version1读取含义合同附实际受控toolResult，静态含义不是取数证明；原预算卡新方案在store内部锁后重跑真实resolver，通过private一次policy绑定保持原ID/当前version/sourceDigest并要求重新核对（39生命周期测试，主链hook已接）。其余操作族typed迁移、P2逐域口径与P4预算details/提醒结构仍未完成。
- **协议与验证**：provider适配后的真实请求通过protocol回调记录脱敏response_format/工具/模型/schema hash摘要，不保存schema正文或凭据。最终[shared-wave3全API](../../../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/shared-wave3-all.json)262套6178项0失败/跳过，已含最新角色证据和protocol回调；[Web](../../../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/web-shared-state-final.log)555/0为离线结果，不是新UI实机验收。此前wave2 260/6141与以下旧轮结果分别保留、不合计。

**运行边界**：本计划未重启API；最近核实负责人实例PID24668，不据旧PID操作进程。v4.36源码不等于运行服务已加载，新增真实模型/页面验收0，生产/APP部署、资源覆盖及打包未做。合同见[校验与交互](../../../../Docs/docs/ai/validation-interaction-remediation.md)，记录见[当天日志](../../../logs/CHANGELOG_2026-11-15.md#all_feature-全功能业务优化首期非全计划完成)。以下按当轮历史保留，当前首期状态以上述与活动PLAN为准。

## 原生预算准备（2026-11-14；v4.35此次购物闭环通过）

原12工具新增 `prepare_budget`，当前13工具、23 datasets不变。预算ITEM `sourceRef + canonicalFields` 由服务器绑定真实title/type/cycle/date/originalCurrency，模型title不作身份键；typed完整USER item parser无完整item不猜，同类型多项需具体选择，不是泛语义能力。v4.35提示词限定当前单项，`v3Service` 成功得到 `nativeBudgetPrepared` 后 `break`，不执行同batch额外tool/副作用，不追加模型最终JSON；工具 `saved:false` 只是prepare阶段，随后原create＋append＋recovery同事务产pending卡，正式核对执行仍原ID/version。

原三次 `cb916fc5-0076-4797-9984-7f272c57297b`、`71bb6ec7-bbdc-4eeb-957b-0a16a138536d`、`07d04c8e-d5d6-44c6-9648-46e6258f29ae` FAILED保留（首issue未打印不补断，第2次source.taskAmbiguous、第3次source.taskIdentity，当时无卡/购物预算）。原3次授权用尽的停止记录保留，后续已有用户追加必要实机授权。v4.34追加 `0fd89e9f-fdc9-4d52-ab6f-07574ded055d` AI_GRANT_REQUIRED；`638097b2-b2a8-4990-a722-8cc1c6c8d42a` AI_REQUEST_CANCELLED、非代理确证发起的新发送；`4eafe060-3a42-409d-91ff-46dbf22f6a8c` 同batch购物1500＋未请求交通一笔，第一输入合法prepared_input/saved:false，第二冲突整轮AI_PROPOSAL_CONFLICT、无持久卡。不推定后两请求或授权点击归属。

主代理定向重启API **20928→12892**，实际加载 `life-assistant-v4.35-auth-v1`：[日志](../../../../temp/api-tools-oneoff/ai-budget-native-prepare-20261114/runtime/api-v435-stdout.log)。原实际页面原样send购物1500/无HKD则CNY数值并备注港币，request **`ff981353-a58e-453f-9cec-ac0034aefe4b`** completed。实际SenseNova / `token.sensenova.cn` / `sensenova-6.8-flash`，不是UI旧Qwen，代理未切；1主生成call、1购物prepare tool，pending **`ea726024-952e-48db-96c6-eb83e11fd562` v1**，GUI核对→reviewed v2→确认执行/最终弹窗→**committed v3**，receipt recordId **`89b84843-d4bd-45b9-b28c-d7cd28c7aa5f`**。

mock `live_mock_20261112` 实际记录 `2026-11 测试出游-购物预算` / 买 / 1000.00 / 月 / 2026-11-20 / used0，notes `原币种 HKD；按人民币预算数值登记，未进行汇率换算。`，policy HKD/CNY/1000/noConversion；购物record1/proposal1、餐饮预算不变、无trip交通新增。主代理refresh原会话同卡详细“操作已完成 · 回执89b84843-d4bd-45b9-b28c-d7cd28c7aa5f”且无执行按钮；finance真实菜单预算表→`/finance/budget`并refresh，唯一购物/date2026-11-20/购物/月度/¥1000.00/used0。**两处GUI通过**，预算页非直接API取数替代。

调用口径：guard主聊天call1 usage23817，同request另有非stream call usage3107，服务日志共2 provider starts、**26924 tokens**；第二用途不明，不编造画像或说全服务只有1次。review/execute之后无新provider调用证据，无货币费用回执。见[后续证据](../../../../temp/api-tools-oneoff/ai-budget-native-prepare-20261114/native-live-followup.md)、[落库/调用确证](../../../../temp/api-tools-oneoff/ai-budget-native-prepare-20261114/native-v435-commit-proof.json)。

新增5回归、native **14项全绿**、core **259项通过**；最终全API **251套5871项0failed/skip**：[结果](../../../../temp/api-tools-oneoff/ai-budget-native-prepare-20261114/runtime/api-v435-all.json)、[core日志](../../../../temp/api-tools-oneoff/ai-budget-native-prepare-20261114/runtime/v435-core-regression.log)。此前251/5866等计数保留为历史，不与定向相加。Web **591项**及[隔离构建](../../../../temp/api-tools-oneoff/ai-budget-native-prepare-20261114/runtime/web-build.log)是本轮此前结果，[Web日志](../../../../temp/api-tools-oneoff/ai-budget-native-prepare-20261114/runtime/web-final.log)，本次未再次运行，未覆盖web dist/APP assets。

三层证据（访问许可、具体方案决定、正式提交确认）分离；owner/来源/TTL/CAS/取消/幂等门保留。仅预算数值重述、不换汇；`budget.details`未接，旧原卡实质编辑后新批准静态缺口未修，新卡成功不保证旧卡编辑闭环。无Web业务改动、生产/APP部署或打包。本次仅文档，不操作测试/进程/浏览器/模型/SQL，不改PLAN/actual-acceptance/closeout/memory。见[现行合同](../../../../Docs/docs/ai/semantic-task-policy.md)、[原生PLAN](../../../../PLAN_AI_BUDGET_NATIVE_PREPARE.md)、[完整实机记录](../../../../temp/ai-temp/api-tools-oneoff/ai-budget-native-prepare-20261114/actual-acceptance.md)、[当日变更](../../../logs/CHANGELOG_2026-11-14.md#ai-原生预算准备prepare_budget失败保留与v435购物闭环)。以下首期/历史按当轮保留，不作全系统验收。

## 语义任务与具体业务方案（2026-11-14）

模型可返回 `interpretation` 理解自然表达、任务指代、字段与条件决定；服务器核验真实来源、当前任务和策略，正式执行仍走原ID/版本核对。当前注册策略是 `budget.numericBasisRestatement`：用户已明确“港币不支持就采用人民币预算数值、备注港币”时直接生成待核对卡，不要求固定登记口令，也不重复询问该选择；未给方案才询一次具体方案。备注和原币背景不代表发生兑换。

内部任务状态为会话 `semanticTasks`，公开只返回 `semanticSummary` / `proposal.bookingPolicy`；来源pin保留同任务真实用户原话，旧任务不豁免新的查询取数，原卡被手工编辑后不能用最新版本静默覆盖。旧proposal兼容词面逻辑仍保留；不是所有业务规则都已成为可授权豁免。首期本地API249套5732项、Web591项通过，Web/WebView构建和隔离GUI通过，**未调用真实模型或验证当前运行环境**。完整范围、限制及在线门槛见[语义策略合同](../../../../Docs/docs/ai/semantic-task-policy.md)、[活PLAN](../../../../PLAN_AI_SEMANTIC_TASK_POLICY.md)。

## 校验反馈、证据分域与预算续接（2026-11-14）

实施与验收进度见[本轮PLAN](../../../../temp/ALL_PLAN_md/PLAN_AI_VALIDATION_AND_INTERACTION_REMEDIATION.md)；全业务审计见[校验与数据交互审计](../../../../AI_校验反馈与数据交互全场景审计.md)。

- 模型反馈只使用服务器静态规则说明、受限字段类型与批准值；动态异常、凭据、原字段值不外发。纠错仍按私有来源/阶段/副作用和请求冻结预算决定，不按错误文本批准。
- 最终非交易提案只接受真实业务片段，记忆正文、引用和历史猜测不能成为动作指令。基金收益逐基金/日期/金额配对，保留正负零和四位精度。
- 查询事实、经预检的当前提案输入与计算/情景证据分域，同一服务器快照贯穿校验和最终呈现；用户说过或模型提过的同值不能证明当前账务。
- 预算分项续接保留一轮一张提案：源分项先展示选择，不自动挑第一项；具体 `continuation:{taskId,revision,itemId}` 选择才准备待核对卡。原卡优先、取消/过期/旧版本不复活，预算通道无币种字段，不默转HKD预算。
- `GET /v3/business/continuation?conversationId=...` 返回本人当前聊天的非执行分项摘要。内部状态保存在会话元数据，GET/SSE/历史/回执仅返回摘要；原用户消息及补充来源重新核验。
- 确定性分项选择不调用模型，回执仅在带续接标记、工具轨迹/次数及Token为零的限定路径允许 `providerCalls:0`，普通V3回执规则不放宽；正式登记仍用户核对原提案版本后执行。

## 用户额度与超时（2026-11-14）

入口为「聊天设置 → 额度与超时」，位于「模型设置」与「深度思考」之间，点击打开独立调节页。所有登录用户可提高或降低本人额度，配置跟账号保存，各接入商共用。页面逐项解释用途、单位、默认值、允许范围和费用影响，输出上限支持 `max`、数字或跟随站点默认；恢复默认清空本人七项覆盖。

| 参数 | 数据库初始默认值 | 用户可调范围 |
|---|---|---|
| 每日真实模型调用额度 | 10000 次 | 1～100000 次，上海日界重置 |
| 每轮模型调用上限 | 5 次 | 1～20 次；首次、推理、最终化、纠错共用，最后一次禁工具 |
| 每轮工具调用上限 | 8 次 | 1～50 次；按尝试计数，失败也消耗额度 |
| 单轮累计 Token | 1000000 | 1000～10000000 |
| 每次模型输出 Token | max | max 或 1～393216，按接入商与模型收窄 |
| 单次模型请求超时 | 105000 ms | 1000～105000 ms，页面使用秒 |
| 整轮处理超时 | 300000 ms | 30000～300000 ms，页面使用秒，排队另计 |

优先级：`ai_user_preference` 本人非空值 > `ai_config` 站点默认 > `.env` > 代码缺省。`GET/PUT /ai/budget-settings` 仅使用认证身份，拒绝额外字段与越界值；写库成功后更新缓存，失败保留旧值。模型输出上限和单轮期限用于下一请求的配置快照，前端请求期限、V3 执行守卫和跨设备活动期限共享整轮时限。本轮模型/工具上限在请求入口冻结，模型设1时直接最终化，不能先执行工具取数。旧客户端省略新增两项时保留本人既有覆盖；显式NULL才恢复继承。新回执保存 `maxToolCalls/toolCalls` 成对字段，实际尝试数不等于工具轨迹长度；旧V3按5/8恢复，历史不拿当前设置校验。

增量迁移为 `mysql/migrations/018_consolidated_20261212.sql` 的 020 段（原 `020_ai_user_budget_settings.sql`），将站点输出列改成支持 `max` 的 VARCHAR，填补原五项空值，并在用户偏好表新增五项覆盖列，保留既有非空配置与思考/联网开关。正常启动会自动迁移；`INIT_SKIP=true` 的环境使用 `node tools/ai-budget-settings-migrate.js <明确数据库名>`。当前本地 `live_mock_20261112` 已执行。保存立即更新当前进程，其他进程按请求触发约 60 秒缓存刷新。

2026-11-14 新增 021 段（原 `021_ai_turn_call_limits.sql`，现并入 `018_consolidated_20261212.sql`）为两表追加模型/工具次数列，不改原五项或已有本人偏好。`INIT_SKIP=true` 时定向运行 `node tools/ai-budget-settings-migrate.js <明确开发数据库名> --turn-call-limits`；当前本地 `live_mock_20261112` 已备份配置、执行并验证旧值不变。新增环境回退槽位在 `.env.example` 注释声明，`npm run env:check:example` 必须通过。

## 记忆、用户画像与自定义规则

前端入口为「聊天设置 → AI 个性化」，页面有「记忆」「AI 对我的了解」「自定义规则」三个页签。记忆可搜索、查看、新建、编辑、停用、删除和恢复历史版本，也可在聊天中明确要求 AI 修改或删除。用户画像按背景、喜欢、不喜欢、目标、沟通、工作方式分类，AI 整理的条目带可核对的用户原话，初始为未确认；用户可确认、修正、新增或删除。启用的规则作为后续模型请求中的明确用户要求，例如先给结论、避免无意义赞美和回答语言。

固定说明在提示词前缀，变化的规则、画像和记忆索引放入 `TASK_INPUT.personalization`。本轮明确要求优先于已保存偏好，用户维护或确认的画像优先于未确认推断；规则不提供工具执行授权。无条件语言规则支持确定性处理，条件或多句语言规则交给模型理解，避免默认提问语言覆盖已定义的条件。现有私有资料访问与供应商授权边界继续复验。用户可分别关闭记忆、画像及自动画像整理。

画像从本人跨聊天的用户消息与启用的记忆整理，不把助手猜测作为来源。自动整理在成功聊天后异步触发，默认至少有 8 条新用户消息且距上次整理 30 分钟；同一进程内失败的自动尝试也进入冷却，记录最多 2000 个用户，重启不保留该失败冷却。每批最多 80 条历史消息、一次模型调用，计入现有日调用额度。手工「更新」增量处理，「重建」仍只查看最近 80 条用户消息和本次容量内的资料，保留尚未检查来源的旧推断及用户维护、确认项，只替换本次明确更正的推断，不能视为清空后全历史重算。来源裁剪后，可信重建调用通过内部 `allowHistoryRewind` 保存实际处理位置，后续增量继续余下历史；公开请求不接收该选项，普通 AI 更新禁止回退，用户维护也不能改写游标。手动生成不受自动尝试冷却限制。删除的画像及记忆来源会被抑制，旧历史不能自动复活同一内容；用户显式恢复或重新添加某条记忆可解除对应内容的抑制，恢复版本中未包含的旧已忘内容保持抑制。

画像模型超时遵循 `AI_PROVIDER_TIMEOUT_MS`（1000～105000 毫秒，默认 60000），总处理额外预留 10 秒；不再固定截断为 30 秒。前端画像生成等待上限为 180 秒，包含排队与持久化余量。部署模板为 `/api/v1/ai/personalization/profile/generate` 单独设置 180 秒读取超时；模板修改不会自动部署到实际反代服务器。每批至多 12 项、每项正文 120 字、证据至多 2 段且每段逐字原话 100 字，任务输出上限 8192 tokens，按真实模型能力、显式较小的 `maxOutputTokens` 及总预算继续收窄；输入估算计入提示词及 schema，裁剪资料后保留续处理游标。当前未知网关实际 4096 tokens 对应最多 6 项。存储最多 100 项，模型既有条目窗口为 30 项；已有用户画像不按新生成上限删除。不完整或超预算结果保留已有画像，明确报错且不自动重试。

2026-11-13 实机排障发现，精确网关 `https://maas.qianwenaiapi.com` 的 `deepseek-v4-flash-0731` 在应用配置 `thinking:false`、请求却未发送关闭字段时，4096 个输出 tokens 全部用于思考，正文为空。现在仅该 HTTPS origin、精确型号且 `config.thinking === false` 的组合发送 `thinking:{type:'disabled'}`，未知模型的通用能力及 4096 上限继续保留。真实 HTTP 最终验收以 72 条合成原话、23404 字符生成 6 项待确认画像，耗时 3524 毫秒，正文 903 字符、输出 330 tokens、无思考字段；逐字证据、持久化及现有预算回执均通过。HTTP 排障与验收累计 5 次真实调用，三次长度失败及最终成功独立留证；详见[最终变更与全部证据](../../../logs/CHANGELOG_2026-11-13.md#ai-画像实机修复与最终验收)和[最终实机结果](../../../../temp/api-logs-archive/personalization-profile-http-thinking-disabled-final-result.json)。

最终 API 228 套 / 5227 项、Web 451/451 及构建通过；本地 Vite `5173` 与 Nodemon API `7788` 已自动加载。反代模板未远端部署，生产完整登录／握手与手机页面仍未实机验收；本次没有新增权限配置功能。

记忆仍以 Markdown 保存在 `data/memory/<SHA256(userId)>/`；规则、画像、开关、删除抑制和最多 100 条记忆修改记录保存在 `data/personalization/<SHA256(userId)>/state.json`。此 JSON 是服务管理状态，应通过接口编辑。记忆记录包含版本快照以支持恢复；删除当前记忆不等于清除历史快照。管理更新使用 `expectedRevision`，并发冲突返回 409，前端保留草稿并刷新当前版本，不自动重放写请求。

| 方法 | 路径 | 用途 |
|---|---|---|
| GET / PUT | `/personalization` | 本人规则、画像、开关和状态；更新须带 `expectedRevision` |
| POST | `/personalization/profile/generate` | `{expectedRevision, mode:'incremental'|'rebuild'}`，调用模型整理画像 |
| GET / POST | `/memories` | 列出 / 新建本人记忆 |
| GET / PUT / DELETE | `/memories/:path` | 读取 / 修改 / 删除；修改和删除须带当前记忆版本 |
| GET | `/memories/history?path=...` | 本人记忆修改记录，可省略路径 |
| POST | `/memories/:path/restore` | 按 `historyId` 恢复指定快照，并核对当前版本 |

以上沿用 `/api/v1/ai` 鉴权入口，管理写操作限每人每分钟 30 次。AI 的 `memory_delete` 工具和删除记录的空内容 `memory_write.patch` 必须由本轮用户原话明确请求，先在同轮读取当前版本；删除声明与实际回执核对，后续模型或业务步骤失败时仍如实提示已发生的变更。没有新增权限配置功能。

实现与验证见[2026-11-13 变更记录](../../../logs/CHANGELOG_2026-11-13.md)。默认 API AI 回归和 Web `test:ai` 均包含新增个性化用例。

## 待补记账与账户纠正

聊天和历史消息中的 `pendingTask` 仅展示已核验来源的金额、日期、缺项及任务编号／版本。`GET /v3/transaction/pending?conversationId=...` 读取当前聊天最新任务；过期任务可展示，但不能自动续接。用户在待补卡明确操作后，`POST /v3/transaction/pending/resume` 接受 `{conversationId,taskId,revision,itemIndex}`，重新核验并恢复同一候选，已有草稿则返回原草稿。账户、分类、支付方式在原财务核查表单补全，不调用模型。

恢复接口不接收金额或日期。被绑定的候选不能修改原金额、方向、币种及日期；最新任务、用户、会话、版本和候选状态在服务端核验。候选仍按原短期生命周期运行，显式恢复刷新同一身份；已取消候选不能复活，完成整批本地成稿后结束对应待补任务。无新增数据库迁移。

2026-11-12（用户追加）：思考正文也需要实时可见。新增 `reasoning_delta` SSE 事件，provider 的 reasoning 增量经过累计脱敏后，每约120ms发布一份临时快照 `{requestId,round,sequence,mode:'snapshot',provisional:true,text}`；模型暂停时也按节流时限发送已收到的新增内容，转入正文时刷新尾段。分片中的不完整ASCII凭据／标识先缓冲，Key和内部标识不外发。正文content仍走原终态核验，不混入思考通道。实时思考为暂态过程；最终 `reasoning` 继续发布核验版本，前端默认展开并正确处理停止、失败、重试和跨会话。

2026-11-12：思考生命周期新增 SSE `reasoning_status`，模型开始、实际思考增量、转入正文／结束时立即发布轮次与耗时；事件不包含原始思考或正文。完整思考仍经原事务成功、敏感文本和执行事实核验后发布 `reasoning`。前端思考状态在等待期间即可显示，新回复正文随后按阅读节奏渐进展开。见[当日变更与验证](../../../logs/CHANGELOG_2026-11-12.md)。

2026-11-12：`query_data` 已封装大范围读取。保留完整日期范围，最多十年，不再把三年查询裁成最近一年。新增 `resolution:auto/detail/month/year` 与签名 `cursor`：统计和趋势由 SQL 聚合，有限明细可续查；实际粒度、原始记录数量、展示数量及续页信息随 `queryMeta` 返回。资产历史选择每期末最后保存记录，不跨期累加存量。详见下方大范围查询说明和[当日变更与验证](../../../logs/CHANGELOG_2026-11-12.md)。

## 大范围查询

沿用 V3 原生工具 `query_data`，不增加可执行任意 SQL 的接口。`datasetId` 仍从现有 23 个数据集中选择，日期、筛选和用户权限在服务端核验。

```json
{"datasetId":"finance-monthly","startDate":"2023-11-12","endDate":"2026-11-12","resolution":"auto"}
```

- `auto`：按数据集和范围选择粒度；三年收支可完整返回 37 个月。分基金、工作、事件状态等维度的月组过多时可改为年度，实际粒度明确返回。统计通常省略 `limit`，聚合窗口最多 50 行。
- `month/year`：保持明确指定的粒度，结果多时提供续页，不暗中换粒度。
- `detail`：保持逐笔或逐日明细；金额极值仍在 SQL 全范围筛选排序后确定。金额和笔数不由模型从明细页加总。
- `cursor`：续查时复制上一结果 `queryMeta.page.nextCursor`。凭据绑定用户、数据集、日期、筛选、排序和粒度，15 分钟有效；改变范围或篡改凭据会被拒绝。最大续查偏移 100000。

支持时间聚合的数据集：收支月度／每日、卡消费、还款、工资、基金收益、预算、待办、资产快照和手动登记。余额、卡片配置、工资规则、持仓等当前保存状态仍按各自语义读取，日期不能重建过去状态。

返回信息：`requestedScope/effectiveScope` 表示原请求及实际范围；`resolution` 表示实际粒度；`sourceRecordCount` 表示查询来源数量，`matchedRowCount` 表示匹配的明细或分组数量，`returnedRowCount` 表示本次展示行数。`page` 包含 `offset/limit/hasMore/nextCursor`。`rowsComplete` 只在第一页返回全部匹配行时成立，尾页没有下一页并不等于该页包含全部历史。`summaryComplete` 单独说明 SQL 摘要覆盖情况。

大明细先压缩展示窗口再经过原预览和授权链；完整摘要及日期不缩水，续页从实际披露的最后一行继续。单工具 16 KiB、整轮 64 KiB 和本轮模型/工具预算（默认5/8，可调1～20/1～50）保留。各页为实时只读查询，不保证多次请求间数据库不变。

“下一页”会承接上一查询主体、日期、筛选、粒度和有效凭据。分页及粒度纳入查询去重身份，第二页不会误用第一页缓存。基金全范围收益和本金增持可进入最终答复，保留四位精度；单只基金与整个组合的总额分别核验。

2026-11-12（追加172纠偏，**v4.26**）：**正文图表与业务 chart 并存**。所有模式的 Markdown 答复可输出七种 Mermaid 结构图及 `xychart-beta` / `pie` 数值图，提示词要求说明数字来自本轮取数、用户提供或假设示例，前端标注“AI 正文图表”。业务 `result.chart` 仍绑定本轮真实取数、标题服务端重建并经 `validateChart` fail-closed；open 模式保持纯文本 finalize，模型不提交顶层 chart。原禁止正文数值图的限制已被用户本轮要求覆盖。详见[当日变更与验证](../../../logs/CHANGELOG_2026-11-12.md)及[当前图表契约](../../../../Docs/docs/ai/contract.md#8-图表契约2026-11-12-追加172及本轮正文图表纠偏contractversion-不变)。

2026-11-07：负责人授权将新文字聊天统一为 V3。AI 理解原话、自主选择受限工具、按需取数并继续推理，生成待人工核对的草稿。Web 没有版本选择、关键词范围预判、本地自然语言补项或旧聊天回退。旧 `/chat`、`/ocr`、`/v2/*` 返回 `410 AI_VERSION_RETIRED`；历史记录通过 V3 共享存储与执行接口恢复。

当前规划：[V3 单一主流程](../../../../Docs/docs/ai/PLAN/v3/README.md)。实际状态、失败与复测计数：[V3 交付日志](../../../logs/CHANGELOG_2026-11-07_AI_V3.md)。旧接口全文已保存为 [历史文档](./README_LEGACY_V1_V2.md)，不能用旧单次模型限制描述当前聊天。

## V3 当前流程与边界

2026-11-12：本轮意图由 `currentTurnIntent` 提供实际业务原话与辅助要求，保存偏好、讨论图表工具或确认反馈不重新查询旧数据。显式新话题在已有消息 JSON 保存可信话题断点，模型历史及任务/查询/摘要/待补意图恢复不跨界；真实草稿与已入账状态仍按原业务回执核验。混合业务和记忆请求分别保留结果；历史工具摘要只说明已有实际调用，缺失时不推断。详见[上下文隔离变更与验证](../../../logs/CHANGELOG_2026-11-12.md)。

2026-11-11：场景与本轮原话同包交给模型选择原生工具，服务器根据实际工具尝试与成果确定校验范围。无数据查询的闲聊/分析可直接写普通 Markdown，保留链接、邮箱、长数字及换行；复制使用 Markdown 源文。显式入账、改余额、删除业务对象或保存长期记忆仍需对应真实回执。纯文章超过 12000 字符明确报错，不静默保存截断结果，token/工具/额度预算保留。详见[对话校验路由与 Markdown 修复](../../../logs/CHANGELOG_2026-11-11_AI_CHAT_VALIDATION_ROUTING.md)。

2026-11-10：新前端默认分析，可切换闲聊／操作。所有模式先提供完整能力目录，实际使用数据读取或草稿操作能力时由模型请求会话或限时授权；前端提供同意／拒绝，授权全业务域开放，不限定后续查询月份。闲聊和分析直接输出自然正文，允许计算、假设及建议，不走下文操作模式的提案结构与正文数字集合过滤。真实数据读取与外发仍复验本人归属、授权和净化。详见[开放对话与会话能力授权](../../../logs/CHANGELOG_2026-11-10_AI_OPEN_CONVERSATION.md)。

2026-11-08 `v4.3`：最终交易 JSON 漏金额引用时，仅能从原始用户原话的唯一金额来源恢复；已给出的错误引用不改，金额不补猜。多笔缺账户改为正常追问，保存最多三笔已核验意图及原日期供后续补卡，十五分钟有效；该状态没有执行能力。三笔口语消费的真实失败包已离线回放验证，补答唯一尾号后生成三张待确认草稿，本轮没有新增付费模型调用。详见[金额引用与账户续接修复](../../../logs/CHANGELOG_2026-11-08_AI_AMOUNT_EVIDENCE.md)。

1. 前端只发送 `requestId/message/conversationId/consent`。第一次模型接收原话、同一会话近期原话与可信日期、能力目录，不预交账本。
2. 模型选择 `list_choices`（所需候选组）或 `query_data`（一个指定数据集）。服务端检查参数、本人归属和可撤回业务域授权，执行独立只读池固定 SELECT。
3. 必要数据经过随机引用/凭据及联系方式隐藏后回灌模型。scope、时间、估算、缺币种、截断和 `choiceCoverage` 随结果提供；模型不能把截断候选当唯一账户。
4. AI 继续推理、归类、追问或返回提案。缺账户由 AI 追问，“余额支付”不等于微信。金额/日期字面验证只核查 AI 已选结果，不负责业务意图或分类。普通财务查询直接展示经证据校验的模型正文，收入、支出、净收支和笔数不再作为强制前缀，明细表也不重复追加；完整摘要和记录保留在数据卡。`scrubModelProse` 按本轮获准数据核验金额、笔数、日期、范围及相关结论，无法核验的句子删除；没有可用正文时才提供服务端已发布事实作为备用回答。排名、逐卡月度事实、多主体独立事实和卡片数量的部分覆盖表仍有专用处理。详见[自然表达补齐](../../../logs/CHANGELOG_2026-11-10_AI_QUERY_SUMMARY_UNIFY.md)。
5. 结构、原话依据、账户、权限及资金检查通过后，草稿/提案、聊天和恢复回执同事务保存。核对、修改和正式提交由用户操作；执行器只接收库存档 ID 与版本，事务复验并返回幂等回执。

每请求模型/工具次数默认5/8，可在额度与超时调至整数1～20/1～50；Token与超时按本人/站点/env有效配置执行。重复工具仍停止。每日额度与整轮时限的代码缺省不等于已部署数据库默认，当前新库默认见上表。持久 `requestId` 去重继续有效；V3 文本 `/v3/chat*` 无额外 HTTP 频率拦截。2026-11-10 起，DB 护栏各环境默认每人 30 次/分钟、并发 1；短时竞争先等待空位（默认 30 秒，每进程/用户最多 8 个等待者），超限返回 `503 AI_REQUEST_BUSY`，窗口耗尽返回 `429 AI_RATE_LIMIT` 与等待秒数。等待阶段通过 SSE `status.stage=queued` 显示，不调用模型，不写入请求回执或占用编号；取消/临时拒绝后可手动重新提交。执行时限从接纳时开始，等待仅重新检查空位，不重试模型。窗口、并发、等待时限与容量可通过 `.env.example` 的对应配置调整。OCR 的 HTTP 6 次/分窗口及设置、草稿等辅助接口策略本次保留。单工具外发最多 16KiB、整轮 64KiB，最多 50 行。每次外发/持久化复查授权、连接和动作开关。未配置供应商定价时不伪报人民币成本。

当前 SenseNova 原生工具阶段使用 `json:false`，最终阶段才用 JSON object；显式支持的供应商可配置 `AI_RESPONSE_FORMAT=json_schema`。原生阶段无工具调用的回复统一作为中间结果，进入一次无工具 JSON 收尾；**prepare_budget成功是当前明确例外**：服务器直接使用已核验输入完成提案/存档/恢复事务，不追加模型最终JSON调用，不等于正式业务执行。其它最终阶段才允许校验和生成草稿，整轮调用预算仍沿用本请求冻结的有效值（默认5，可调1～20）。无数据聊天通常 2 次模型，一次工具后通常 3 次；该步骤是协议阶段，不是 HTTP 失败重试。唯一完整 JSON 的文字封装可严格解封；代码不改写金额、方向、日期、账户、分类等业务字段，但会做两处有限规范化（2026-11-07 校准）：`direction` 的精确字符串「0」/「1」转数值（`v3Service.js:223-224`）、必填字段缺失时以服务端提示替换答复文字（`v3Service.js:304`）；账户歧义时会清空 `accountId`（`:250-251`）；最终坏 JSON、非法业务字段或凭空金额/引用立即拒绝。

跨天相对日期使用对应用户原话的服务端日期；后续明确补日期可单独引用。阿拉伯数字、全角、中文金额和万/千单位仅作字面等价验证；尾号、年份或商户“一鸣/七喜”等不能当金额。历史金融/工资/收益本月结束日超出今天时明确收窄到今天；合法查询超过十二个月时只读最近十二个月，并通过 `queryNotice/rangeIncomplete/summary.incomplete` 明示未包含更早历史。未来起点、非法日期、身份/SQL 参数拒绝。

模板版本/摘要在 `v3Prompt.js`，调用、工具、字节量、实际 scope、usage、时长与错误落审计。API 标准输出记录 traceId、供应商 HTTP 状态、错误码和脱敏错误信息。公开列名与凭据字段分开处理，便于工具结果与加密授权证物精确对账。

中间结果回灌只保留本轮已授权 `refMap` 中的随机引用；旧引用、未知引用、UUID 和凭据仍隐藏，不重建或扩大全局引用权限。最终答复的明确当前完成声明须与本轮实际草稿/提案或执行回执一致，否则 `502 AI_RESULT_CLAIM_MISMATCH` 并回滚整个结果事务；用户既有付款描述、未来/否定、历史汇总和引用状态保留。该检查是有限的结果一致性验证，不能证明任意自然语言事实；实际草稿卡和入账回执是最终状态依据。

## V3 接口

前缀 `/api/v1/ai` 是项目公共命名空间，不表示旧 AI V1 编排启用。沿用正式鉴权、请求安全头、AES/PIN 和禁止缓存；不存在生产测试身份白名单。

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/v3/chat`、`/v3/chat/stream` | 原话与会话，一条受控 AI 主流程；最终结果 `contractVersion:3` |
| GET / POST | `/v3/session` | 当天默认会话；POST 仅 `{kind:'manual'}` |
| GET | `/v3/requests/:requestId` | 仅读回执，绝不重新发 AI |
| GET | `/v3/metrics` | 本人当日文字请求、调用/失败、usage、平均时长、剩余预算、prompt 版本 |
| GET / PUT | `/v3/proposals/:id`、`/v3/drafts/:id` | 读取/修改存档提案或收支草稿 |
| POST | `/v3/proposals/:id/action`、`/execute` | 人工核对/取消/执行 |
| POST | `/v3/drafts/:id/action`、`/commit` | 人工核对/取消/入账，ID+version |
| POST | `/v3/ocr` | 共享图片识别，最多一次模型；内部识别 schema 不构成文字分流 |
| POST | `/v3/transaction/preflight`、`/draft` | 卡片手工字段或 OCR 补项核查，不作为自然语言主流程 |
| GET / DELETE | `/v3/transaction/candidates/:id` | 读取/取消历史或 OCR 候选 |
| GET / PUT / DELETE | `/grant`、`/settings` | 可撤回分域授权、加密连接配置；Key 不回传前端 |
| GET | `/logs`、`/conversations`、`/conversations/:id/messages` | 本人处理记录与历史 |
| GET | `/conversations/:id/artifacts` | 本人当前会话产物只读观察（status/version/expiry/receipt/asOf），不改生成历史/原CAS或授予卡片动作权限 |
| GET | `/conversations/:id/events?since=编号` | 同账号当前会话的只读 SSE 状态订阅 |
| GET | `/conversations/:id/sync?since=编号` | 消息增量、请求活动及当前卡片版本的恢复快照 |

`npm run test:ai:v3` 重跑 V3 编排、预算、HTTP 与独立安全测试。真实验收通过 `tools/ai-v3-*`，每场景独立合成 owner/manual 会话，真实供应商、HTTP、SQL 读回、人工入库和重复回执分别留证。正式库不用于验收写入。具体结果以 V3 交付日志为准，旧服务测试只在显式 fixture 归档运行。

## A/B 设备访问同一聊天

2026-11-10 起，可见的当前会话保持一个鉴权 GET SSE 订阅，后端每 2 秒读取数据库状态，仅在有变化时推送；连接 55 秒到期后重新订阅，浏览器另每 15 秒 GET 快照兜底。切会话、隐藏页面或离开时关闭旧订阅。它不是永久事件日志；落库消息的自增编号负责恢复缺失消息，每次连接都重新发送活动及实体版本快照。

- A 端发送后，B 端同步原话、排队/处理阶段和最终消息；草稿、提案、候选的修改、核对、取消、入账和转换状态通过当前存档读取刷新。处理阶段可见，模型逐字输出与思考片段暂不跨端推送。
- 消息按角色、请求/消息编号及卡片 ID 合并，相同原话的两次请求都保留；最终多卡结果占用原等待气泡。应用成功后推进游标，恢复失败或旧会话的异步结果不能造成漏取或混入新会话。永久协议异常停止自动重连/轮询并显示提示，网络异常继续退避恢复。
- 可选图表异常单独显示不可用提示，保留已经通过校验的正文与数据；旧双指标饼图也可只读恢复，不修改原记录。后端仅允许单指标且不含负数的饼图，柱状/折线图可包含多个指标。见 [图表与重复恢复修复](../../../logs/CHANGELOG_2026-11-10_AI_CHART_SYNC_LOOP.md)。
- 本机进行中的卡片操作和更高版本不被同步快照覆盖；历史查询/图表保持原快照，输入框草稿按设备保存。远端删除当前聊天时停止订阅、清空旧会话并显示新建提示。
- 新增 [018 合并迁移](../../../mysql/migrations/018_consolidated_20261212.sql)（原 019 合并脚本及原 024 聊天活动表均已并入）；运行 `npm run ai:chat-sync:migrate` 专项升级。同步端点只读取，不重放 POST、模型调用或业务执行。活动由执行 token 与终态条件更新，重复请求与晚到阶段不能覆盖原执行。创建与删除共享会话行锁，删除同事务清理活动原话；列表沿用 90 天会话清理并清理孤立活动。

实现和测试证据见 [跨设备同步变更日志](../../../logs/CHANGELOG_2026-11-10_AI_CHAT_DEVICE_SYNC.md)，原问题记录见 [同步审查](../../../logs/REVIEW_2026-11-10_AI_CHAT_DEVICE_SYNC.md)。

## 当前验证与工具入口

`npm run test:ai` 执行当前 AI 与公共边界的离线回归；`npm run test:ai:v3` 聚焦 V3 编排、预算与路由；`npm run test:ai:shared` 覆盖共享读层、预览、动作与 guard，以及显式隔离的历史协议 fixture。旧 fixture 的成功结果不代表生产旧入口仍开放。OCR、草稿和提案的共享安全边界仍在默认离线回归中验证。

真实 MySQL / 供应商套件通过 `npm run test:ai:real` 独立门控，当前场景使用 V3；按 `tests/real` 的隔离库和供应商开关要求准备环境。`aiRealChain.v2-retired.realtest.js.skip` 是历史留档，不被该命令匹配。真实验收的结果以对应最新变更日志和回执为准，不沿用旧 V1/V2 的通过计数。

`ai:real:verify`、`ai:business:verify` 保留公共读层与权限检查；`ai:real:server` 保留实际应用启动。当前 019 合并迁移入口和 AI_BUSINESS_* 运维开关继续有效。上述真实工具可能访问数据库，本次遗留清理没有执行它们。

## V1/V2 历史留档

旧设计、接口、预算与当时验收记录集中保存在 [历史文档](./README_LEGACY_V1_V2.md)，不再重复放入当前使用说明。

2026-11-11 清理后，旧 V1/V2 验收工具及其专用依赖从 `api/tools` 移到 [脚本归档](../../../../temp/ai-v1-v2-cleanup-20261111/archive/scripts/README.md)，原文保存为 `.js.txt`，原路径与 SHA-256 见归档 manifest。`ai:real:acceptance`、混合旧聊天步骤的 `ai:real:ocr`、`ai:business:provider` 已移出 npm 入口；需要重跑的业务场景应按当前 V3 契约验证。

旧 HTTP 入口继续返回 410；`/v3/ocr` 与历史消息恢复仍使用共享 contractVersion 1 识别格式。当前 V3 非流式与 SSE 路由继续保留。
