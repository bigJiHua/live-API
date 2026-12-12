# 2026-11-15 变更日志

## SSE 续流与双端思考同步重新验收（替代此前未验收完成结论）

- 负责人实际反馈旧包：返回聊天仍显示“核对最终结果”；A 思考中而 B 仅省略号。旧 `557/6693` 回归和 16:00 Debug 包不证明续流可用，本次撤销其功能完成结论，不删除失败历史。
- 确认入口断点：`useAssistantTurn` 使用 `resumeTurnStream` 却未从 services 解构，入口永远返回 false；重放误跳过 `reasoning_delta` 累计快照；接通仍保留 uncertain；journal 等整轮结束才完成初始化。现统一真实服务注入、每 requestId 独立 observer、接通即恢复 sending/pending/思考，初始化仅等待身份帧。
- 后端 `liveTurns` 改 owner+requestId 和执行句柄，不允许重复 POST 覆盖原流/取消器；running duplicate 明确 409。保留活动尾环及每轮最新思考快照，附 `streamSequence/streamAt`，GET `since` 重放保持序号，15s ping/60s轮换，完成后 TTL；归属确认后发可靠 turn metadata，背压/异常/离页清理订阅不取消后台轮次。
- GET 客户端复用 Cookie/安全头/PIN；终帧即完成、断线有限退避+游标重挂。snapshot 按序号替换而非追加，允许后端 1–20 轮；sync 静态进度和迟到 processing 回执不降级已接通思考。离页/刷新解绑旁观，只有主动停止调用 cancel。
- **GUI 真正通过**：完整生产 `Assistant.vue`/controller/API helper + 实际 Express router + 可控延迟假模型，非替身消费逻辑。[trial 1](../../temp/api-tools-oneoff/ai-live-turn-resume-20261115/runtime/gui-evidence.json)：A 未完成时 B 晚加入显示相同思考；B 刷新、离页重进、GET 断线后收到后续快照 2–5；最终两端答复一致，每轮 POST/agent/假流各 1、真实模型/DB/外网 0、A/B回执读取0。[trial 2](../../temp/api-tools-oneoff/ai-live-turn-resume-20261115/runtime/gui-evidence-trial2.json)：发起端 A 自刷新，journal 接活流后正常初始化，收到后续快照且回执读取0。不把隔离 GUI 等同付费供应商/APP实机/生产验收。
- 回归：[API全量](../../temp/api-tools-oneoff/ai-live-turn-resume-20261115/api-regression-final.log)294套6749项通过；[Web AI](../../temp/api-tools-oneoff/ai-live-turn-resume-20261115/web-tests-final.log)575项通过；Web及WebView构建通过。额外 `test:ui` 登录页默认值断言1项失败，关联既有 `Auth/Login.vue` WIP，本轮未修改或删除断言，结果保留。
- APP：重新同步46个WebView资源并打 `:app:assembleProdDebug`；[解包逐文件核验](../../temp/api-tools-oneoff/ai-live-turn-resume-20261115/apk-verification.json)通过，包内 `index-gfz-x3Z6.js` 含 cursor续流，Debug包 `APP/app/build/outputs/apk/prod/debug/app-prod-debug.apk`。未安装/实机验证/Release/生产/Git操作。
- 生效：本地只读检查 running/active lane/activity均0后定向重启33612→17012，7788 health200；随后17012退出，当前30060（17:56:33启动，node app.js）接管且health200，代理未再次重启。新 Web须刷新、新 APP须安装此包，已结束或进程重启的旧轮次不能复活。活动[PLAN](../../temp/ALL_PLAN_md/PLAN_AI_LIVE_TURN_RESUME_20261115.md)保留供应商/实机/生产待验边界，不提前归档。

## 启用 json_schema 输出偏好
- 负责人明确要求启用，仅在开发API `.env` 增加 `AI_RESPONSE_FORMAT=json_schema`，保留其它配置、模型、密钥和额度；`env:check`通过，原开发配置告警未改。
- 确认无活跃AI请求后仅定向重启26208→19572，[加载记录](../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/schema-config-stdout.log)确认新进程读取json_schema偏好。
- 当前GLM/商汤Flash能力适配仍标记严格schema不支持，本地实际body适配检查仍为json_object；没有切模型或覆盖能力标记，没有调用付费模型。配置启用不等于供应商严格schema已生效，后续真实协议以日志为准。

## ALL_FEATURE 能力问答最终复验（v4.38；仅本例）
- API定向重启10368→23776，[实际日志](../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/api-capability-v438-stdout.log)已加载v4.38，CAP说明-only纳入prompt digest；[全API](../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/capability-v438-all.json)266套6257项及[定向158项](../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/capability-v438-focused.log)0失败/跳过。
- [三轮原页/只读确证](../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/capability-live-proof.md)：第一能力句`31a0409a`（v4.37）1调用/0工具/0回流通过；第二深入句`8ee9e10a`（v4.37）2/0/1（`claim.draft`），能力门过但同名新预算邀约/币种重问质量未过，保留失败，不称两句全面通过或全部0回流。
- 第三原页同深入句`67e49dc5`（v4.38，实际`glm-5.3-flash`）能力门及本例答复质量通过，1调用/0工具/0回流，assistant708已持久化且GUI刷新中文正常；明确原生有明细、AI未接，不邀约同名新预算、不索取创建参数或重问币种。
- [最终DB证明](../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/capability-live-proof.json)：原3预算已采字段未变、三轮新增proposal0。通过的是能力解释边界，不是深入登记功能已实现；P4 details/已保存预算更新仍未接，13工具/23数据集/15kind不变，非全计划完成。以下实机待验等均保留为当时快照。

## ALL_FEATURE 能力问答与深入登记边界（v4.37源码；实机待验）
- [旧轮取证](../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/budget-capability-depth-20261115.md)：13:10纯能力问误读6条私人预算、6次模型调用；13:19深入登记问误入旧查询、5次调用后queryclaims重复停止，两轮均无prepare/新增提案，不改写失败历史。
- 共享`operationCapabilityQuestion`区分带日期/名称的操作能力讨论与具体礼貌请求；mixed实际查询保留独立任务，既有历史工具能力问法仍用正常上下文，不一刀切屏蔽。
- `capabilityContext`由15动作合同派生enabled/字段/守卫及读取目录；此类纯问答首轮即`tools:[]`最终answer JSON，不恢复私有历史/索引/个性化/旧任务，不触发后台画像；操作/chart与能力来源prepare均拒绝。
- 原生预算已有餐饮/购物/出行明细，AI尚未接details或已保存预算更新；深入登记/使用额回原生入口，现有提案卡重新核对不等于编辑已保存记录，禁止重复创建替代原预算补明细。
- [定向证明](../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/capability-gate-proof.log)15能力+8上下文+68意图=91项通过；[当前全API](../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/capability-final-all.json)266套6257项0失败/跳过（新增23能力/上下文项）。旧core224为prompt改动前结果，旧6249/6234各按历史保留、不合计；v4.37未实际重启/实机复验，仍13工具/23数据集/15kind，P4及全计划未完成。以下保留各轮历史快照。

## AI 工具边界报错回灌模型 + prepare_budget 币种锚点修复

负责人反馈「系统报错返回给 AI 处理，为什么还给我看」。按[PLAN_AI_TOOL_BOUNDARY_FEEDBACK](../../temp/ALL_PLAN_md/PLAN_AI_TOOL_BOUNDARY_FEEDBACK.md)实施三处修复；纯 api 侧，web/APP 未动，无付费/生产/Git 提交。

**事故取证（ai_call_log，live_mock_20261112）**：id 1161/1163（2026-11-15 00:29/00:30，phase=tool，tool=prepare_budget，status=error，AI_INVALID_RESULT，issues=`interpretation.tasks[0].currency.source`/`semantic.currencySource`）。用户重试「好，帮我登记这一笔交通预算 2280。你说的没错，就按你的来。」，模型正确调用 prepare_budget（sourceRef=bsrc_7e5da3cae1ab009d），工具内部 `resolveSemanticInterpretation` 要求币种词出现在**金额子句**（当前轮只有「2280」无币种词，币种在历史目录锚定轮「（HKD 2280.00…）」），拒绝错误未经任何恢复标记直接杀死轮次，写给模型的指令原文（「请纠正解释，不要要求用户改成固定口令」）透给用户。另 id 1135（00:07）为最终解释 20 轮 semantic.source 耗尽，走既有 AI_VALIDATION_EXHAUSTED 友好终态，非本次缺陷；「20 轮同因空转」列为观察项待拍板。

**修复①根因（semanticTaskPolicy.js）**：`sourceForCurrency` 在原币锚未命中金额子句时，兜底扫描任务自有已通过 sourceEvidence 校验的字段源（如目录标题行），锚定后写入 `task.originalCurrencySource`。不变量不弱化：币种词仍必须逐字出现在真实用户原话里；所有字段源均无该币种仍 `invalid('semantic.currencySource')`（有反例测试）。

**修复②边界回灌（toolRecovery.js + v3Service.js）**：新增 `markToolBoundaryFeedback`——服务端工具边界自带 validationDiagnostic 且无保留路径的错误（AI_BUDGET_PREPARE_INVALID / 语义 AI_INVALID_RESULT / AI_REF_INVALID 等）标记为可预算内纠正（parameterErrors + AI_REVISE/tools），`runBudgetPrepareTool` catch 接入。此前这些错误走 `if (!isToolParameterError(error)) throw error` 直接杀轮次。`toolErrorFeedback` 路径正则允许 `[ ]` 括号（保留字段级 issue 路径），semantic./source./intent. 规则族给专用文案「工具输入与本轮用户原话或目录来源不一致，请按标明字段纠正；不能编造用户原话，不能挪用其他条目。」；query_data 等既有工具反馈契约只增不改。基础设施错误（无 diagnostic）与保留路径永不获得改写许可。回灌后模型在 provider 预算内纠正：纠正参数、或放弃本次准备并在 answer 优雅收尾；预算耗尽才 AI_VALIDATION_EXHAUSTED 友好终态。

**修复③终态兜底（v3Service.js 外层 catch）**：未分类、未持久化、无 interception、status≠500 的 `AI_INVALID_RESULT` 在 `stopAtBoundary` 前改写为用户文案「AI 返回的内容未通过格式校验，本轮没有生成可保存的结果；请重试或调整问法。」——模型指令原文不再可能成为用户可见文案（原始文案仍在 ai_call_log/日志）。持久化后（effects=uncertain）不改写。

**测试**：aiBudgetPrepareTools 3 新项（事故回放：金额轮+目录锚定轮 → needs_specific_review + originalCurrencySource=锚定轮；策略反例；边界标记/反馈形态/保留路径/基础设施不标记）；aiBudgetNativePrepare 2 新项（v3 事故回放：一次 provider 调用出「预算计划没有港币字段…是否采用这个具体方案？」；回灌链：两次边界拒绝 → 反馈 retryAllowed true→false → 第三轮优雅答复，轮次成功、零 proposal、零 rollback、assertDurable 过）。三个旧「工具拒绝=轮次终止」契约测试（same batch transport first / forged_ref / wrong_amount）按新契约改写：拒绝回灌、购物 prepare 不被隐藏、全程无持久写入——断言从「轮死」升级为「回灌+优雅收敛+零副作用」。**单测全量 263 套 6150 项 0 失败；全量 jest（含 integration）276 套 6249 项 0 失败 0 跳过。**

**明确限制/未做**：同标记暂只接 prepare_budget 边界，business/ocr 等自研工具边界未推广（PLAN 续接说明）；20 轮 semantic.source 空转未优化（观察项）；requestGuard 回执路径 failureMessage 覆盖 RECEIPT_ERRORS 的行为未动（活轮次 SSE 文案已由③兜住）；真实模型在线重试未验（需重启 api 后真环境复测）；未改 web/APP/生产/.env，未打包，未提交。

## 真环境首验（部分）+ 进程更替

**真环境已过原失败点（非完整闭环验收）**：00:59 requestId `9fcb94bf-3a0d-4011-8b7a-2d704ec25f81`（修复后代码）真实重试走过原死点——prepare_budget 以目录锚定轮（sourceTurn 4「（HKD 2280.00…）」）成功 → needs_specific_review 询问 → 用户「是」（sourceTurn 13）→ 模型带 `decisionEvidence:"是"` 以 CNY basis 再 prepare；该轮后段被负责人主动取消（`POST /v3/turns/:requestId/cancel` 200，AI_REQUEST_CANCELLED，providerCalls 6），草稿卡/正式提交未验收，不把走到确认环节当全链通过。

**进程更替**：代理后台实例 33432 于 ~01:00 退出（exit 1，应用日志无崩溃栈/无未捕获错误，定性为外部终止）；负责人侧 01:00:21 拉起 **PID 2108**（晚于修复 mtime 00:42:17，必含修复），LAN 192.168.0.190 活跃连接在用。代理不再持有 API 进程；后续验收在负责人实例上进行。

## ALL_FEATURE 全功能业务优化首期（非全计划完成）

- 按[活动PLAN](../../PLAN_AI_ALL_FEATURE_BUSINESS_OPTIMIZATION.md)推进18域79项；[P0库存](../../temp/ai-temp/api-logs-archive/AI_全功能业务优化执行库存_2026-11-15.md)359行/79唯一项，边界仍13工具/23数据集/15kind，日期语义14/8/1；未开放新工具或kind。
- P1接入共享artifactProjection（当前观察与原CAS分离）、只读`/conversations/:id/artifacts`及独立历史观察展示；query-only answer/chart按实际可信取数选路，原卡操作状态不被观察摘要覆盖。
- 有界无进展纠正同因一次/总两次，安全查询回退保留证据但仍拒虚假写声明/非法chart；mixed预算/查询/记忆4回放、来源隔离及分角色完整原话归因已接，不设全局数字白名单，单条假设草案“一条”不作查得数量。
- P2全23个version1读取含义合同附受控toolResult，目录非实际读取证明；P3原卡真实resolver/内部锁/private一次policy绑定及当前明确决定保持原ID/version/sourceDigest、重新核对（39测试），其余操作族/P4明细未完成。实际适配请求protocol回调只记脱敏摘要/schema hash。
- 最终[shared-wave3全API](../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/shared-wave3-all.json)262套6178项0失败/跳过，含最新角色证据与protocol回调；[Web](../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/web-shared-state-final.log)555/0。此前wave2 260/6141及本页工具边界修复结果各保留独立历史，不合计。
- 源码prompt v4.36；本计划未重启API（最近核实负责人实例PID24668），新增实机验收0，未生产/APP部署打包。P0完成不等于79项完成；后续逐域验收与许可见PLAN及[文档合同](../../Docs/docs/ai/validation-interaction-remediation.md)。

- **最终追加复验（2026-11-15）**：原失败只读查询已在实际页面重新发送并通过，新request `84e88079-6ccc-4dc7-b5e5-7adc9f30dbd3`；[只读确证](../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/live-query-proof-20261115-7d21716b/live-query-proof.md)。
- 主请求3模型调用/0 output-recovery/69157 tokens，query_data 1/calculate 0；SQL摘要3项/4900。交通一笔是用户夜间已保存记录，三项均在此次查询前保存，此次未新增业务记录；持久assistant676实际status=completed、observedStatus=committed、observedVersion=3，产物GET200及页面refresh恢复通过。
- API在running0时定向重启30208→32420并核实加载v4.36；实际最终protocol诊断为json_object/空tools，不称供应商用了json_schema或取得完整原wire。
- 最新[全API结果](../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/final-all-api.json)264套6234项0失败/跳过；Web555/0。shared-wave3 262/6178与上述未重启/实机0为此前快照，保留历史、不合计。
- [Web隔离构建](../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/web-build.log)及[WebView隔离构建](../../temp/api-tools-oneoff/ai-all-feature-business-optimization-20261115/webview-build.log)通过；未覆盖APP assets、未打包或部署生产。
- 仅P1首期原query实机通过，非全计划完成；全族P2–P5、新details、后台全服务调用/usage总账仍待完成，3次主调用不冒称全服务总量，续接以活动PLAN为准。

## 域 3 账本收支复现修复（2026-11-15；源码 prompt v4.41）

- 复现来源：真实页面会话 `0cb30372-3ace-43ab-abdc-ffd601951587`（20:32:04–20:43:57，首条原话【明天下午三点提醒我拿快递】，30 条消息 / 116 条 `ai_call_log` 事件）；取证落 `temp/api-tools-oneoff/ai-domain3-reproduction-20261115/`（conversation-dump / calllog-dump / api-all.json / web-build.log）。
- 3.5 账户余额 `AI_PREVIEW_INVALID`：`account-balances` 输出 bankName/tail 而预览白名单 `analysisPreviews.js:21` 漏列 → 逐列校验抛「分析预览数据格式无效」。2026-11-15 补列（仍走既有 scrub/尾号校验）；回归 `aiAnalysisPreviewAccountAllowlist.test.js`。
- 3.6 范围上界「到今天」未解析：`explicitPeriod`（`queryContext.js:123`）日历日分支 tail 只接受数字日，兜底 `endDate=startDate` → 查询被 `resolveQueryArgs`（`queryContext.js:354-355`）夹成单日 → 多日数字无证据 → 反复 `AI_QUERY_CLAIM_MISMATCH` → `AI_VALIDATION_EXHAUSTED`。2026-11-15 支持「到今天/至今/截至今天」上界，「这个月截至今日」不再塌成单日；回归 `aiQueryScopeTodayUpperBound.test.js`。
- 3.4/3.6 逐日 bar/line 图：服务端兜底图与图表证据门此前只认 finance-monthly，「每天」意图命中 finance-daily 时恒不可证明 → 反复补查且无图。2026-11-15 `queryEvidenceGate.js` 改为按粒度证明 monthly/daily 两种形状（横轴 month/date，函数更名 knownFinanceChart），`v3Service.js` 调用点与兜底图同步，提示词改为「收支图表按任务粒度取数」并补逐日图示例，`PROMPT_VERSION` 升 v4.41；回归 `aiFinanceDailyChartCompletion.test.js`。
- 3.3 分批续接被当成重复交易：旧判定只比对原话覆盖，同一句原话里的多笔互相判重。2026-11-15 新增 `transactionDuplicateGuard.js`，重复落到「同源原话+同金额+同方向+同日期」，`getDraftState`/`draftContext` 补交易身份，老会话缺身份仍按重复处理；提示词补「一批最多三笔 + 其余笔后续准备」；回归 `aiTransactionDuplicateGuard.test.js`。
- 前端：`web/src/utils/aiChartOptions.js` 对 date/month 横轴的 bar/line 按时间正序绘制（读取层默认倒序），不改数值。
- 回归：API 全量 **298 套 6768 项 0 失败**（新增 4 文件 18 项）；Web AI 契约 **575 项 0 失败**；Web 隔离构建通过；lint 0。抓包夹具 `api/tests/fixtures/aiFinancialRankFixture.json` 的 providerCalls 3→2（逐日图可证明后少一轮工具阶段空转）。
- 未做：实机/UI 验收（API 仍在跑旧代码，需负责人重启加载 v4.41 后复跑同一段对话），本会话不签 UI 结论。详见 `Docs/docs/ai/domain3-finance-reproduction-fixes-20261115.md` 与 `AI_系统功能接入总览.md` 域 3。
## 域 6 固定资产复现修复（2026-11-15；源码 prompt v4.41 未变）

- 复现来源：真实页面会话 `34f0c3e4-61eb-447b-949d-4d121a64775a`（20:49:37–20:58:28），起点原话「我的资产总览。列出我看看，你分析这些数据，然后以一个图表的形式给我。」；取证落 `temp/api-tools-oneoff/ai-domain6-reproduction-20261115/`。
- 资产总览整轮 `AI_PREVIEW_INVALID`：该轮模型并行发 4 个查询，第 2 个 `account-balances` 在外发预览校验命中 invalid()（bankName/tail 漏在白名单），预览失败按既有判定为终止级 → 整轮作废。域 3 已补白名单两列，本轮加逐域守卫 `aiAnalysisPreviewAllowlistCoverage.test.js`（真实读出的每个列都必须在外发白名单内）。
- 主体推断不看否定：「不是固定资产，是资产走势」仍判 fixedAsset → 资产流水/快照被 dataset.intent.required 钉死拒绝（AI_TOOL_ARGUMENT_INVALID×2）。2026-11-15 `taskContext.js` 改为否定感知（否定词含 不是/别/搞错…，「分别」的别用负向后顾排除），并补齐资产主体词汇（走势/趋势/流水/总览/概览/历史/曲线）。
- 回收站语义：查回收站原来把在用与回收站混着返回，且移入回收站后 status 仍为使用中（与在回收站标记矛盾）。2026-11-15 `businessRead.js` 按意图分三种口径（移入→只看在用；查回收站/恢复/彻底删除→只看回收站；明确要全部→两者），status 列反映回收站实际归属。
- 能力询问整轮 400：把「重新取数」反馈以 system 消息追加在 assistant 内容消息之后，OpenAI 兼容供应商（DeepSeek/Qwen 网关）直接 ERR_BAD_REQUEST（商汤宽松故此前未暴露；ai_call_log 证据：同形状在 api.deepseek.com/maas.qianwenaiapi.com 全 400，token.sensenova.cn 全成功）。2026-11-15 `providerCapabilities.js` 传输层统一把这类 system 反馈降级为 user 角色，`v3Service.js` 两处反馈推送点同步改 user 角色。
- 仍待拍板：固定资产状态不可写（业务契约 `fixedAsset.update` 为 info-tag-only），属业务写语义变更，未擅自放开。
- 回归：API 全量 **300 套 6775 项 0 失败**（新增 2 文件 7 项，更新 1 个既有用例的回收站口径断言）。Web 本轮未改动。实机/UI 未做（API 仍跑旧代码，需负责人重启后复跑同一段对话）。
## 域 7 报表分析复现修复（2026-11-15；源码 prompt v4.41 未变）

- 复现来源：真实页面会话 `211445c4-fb3b-458a-9b83-1a262d449d2c`（21:19:02–21:37:06），入口原话「收支总额、结余统计，给我输出一个统计图。」；取证落 `temp/api-tools-oneoff/ai-domain7-reproduction-20261115/`。该会话 44 次 AI_NUMBER_NOT_GROUNDED，除类目占比外全部耗尽。
- 纠正反馈不可执行（7.1/7.3/7.5/7.6）：数字纠正此前只允许一次且之后只给「数字缺少本轮可信依据」这类无数字反馈 → 模型盲改直到 AI_VALIDATION_EXHAUSTED。2026-11-15 改为每次纠正都带当次具体无证据数字（受控字段/受控提示回传，反馈文案仍只来自注册表），最后一轮兜底与外层恢复同样带数字。
- 卡尾号等标识数字没有证据（7.4/7.4.1）：尾号是 text 列，既不进数值证据也不进标签 → 6001/6002/7001… 一律判无证据（10 次失败里 9 次是尾号）。2026-11-15 `chatNumericEvidence.js` 把 tail/last4/cardTail/cardNo/accountNo 的纯数字值按本轮读到的卡片事实发布为证据；本轮没读到的尾号仍判无证据。
- 日期写法被当成金额（7.1/7.3/7.5）：`11 月 1—15 日` 未被日历遮蔽、`11-12 的 8500.00` 进不了已验证短日期入口、一句话多个「日期+金额」互相拖累。2026-11-15 补中文月日区间遮蔽、短日期「的+金额」后缀、匹配窗口只取就近金额（口径不放宽）。
- 真实失败答复回放（provider id=1961 原文 + 真实取数/计算回执）：无证据数字由 `15、36.3、-15、11、70、450、403.41、100、12、6` 收敛为 `3448.92、36.3、70、450`（正是必须走 calculate 或改写成真实值的派生结论）。
- 未放宽：按天数求日均、卡片张数需 card-counts、差额→比例派生链须先 calculate 差额（反馈已给指引，服务端不代算）。
- 回归：API 全量 **301 套 6782 项 0 失败**（新增 1 个回归文件 7 项）。Web 本轮未改动。实机/UI 未做（API 仍跑旧代码，需负责人重启后复跑同一段对话）。

## AI 证据转写责任反转 + 失败反馈注入已验证值（合并自同日分文件 `CHANGELOG_2026-11-15_AI_EVIDENCE_TRANSCRIPTION.md`）

计划：`PLAN_AI_EVIDENCE_TRANSCRIPTION_INVERSION.md`（已归档至 `temp/ALL_PLAN_md`）。按 agent.md「同一天的多条变更合并进同一文件」本次合入本文件，原分文件移存 `temp/api-logs-archive/legacy-changelog-2026-11-15/`。

- 为什么改：三笔记账草稿连续 AI_VALIDATION_EXHAUSTED 的归因链——模型是复述器不是复制器，`evidence.quote` 逐字协议让它必输（加空格转述即 AI_AMOUNT_NOT_EXPLICIT）；重试反馈只给规则名不给正确值，5 轮预算耗尽即中断。服务器本就握有全部转写材料（userTurns 原文、snapshot refMap 候选柄），现行 `recoverMissingAmountEvidence`（null-evidence 时服务器自建 quote）已证明服务器转写通路可靠。
- 改了什么（api，4 源文件 + 2 测试文件）：
  1. `src/modules/ai/service/v3Evidence.js`：新增 `repairTransactionAmountEvidence`——仅 transaction.create/CNY/金额字面在模型已指认的轮内时，把转述 quote 重建为整轮原文；**绝不改 sourceTurn、绝不跨轮补救**；fast path 逐字节返回原引用（严格超集）。既有 `validateAmountEvidence`/`recoverMissingAmountEvidence` 语义与导出契约零变化（`pendingTransactions.js:71` 下游复用点不受影响）。
  2. `src/modules/ai/service/v3Service.js`：提案环 recover 之后组合 repair（仅此一个接入点）；catch 对 AI_REF_INVALID 注入 `feedback.hints`。
  3. `src/modules/ai/service/modelRecovery.js`：新增 `refFeedbackHints`（r_ 柄+kind，去重封顶 50，只含模型本就可见的已验证数据）；AI_REF_INVALID 指引文案补一句 hints 用法。
  4. 协议零漂移：Joi/JSON/provider 三层 schema、v3Prompt、PROMPT_VERSION/CONTRACT_DIGEST 全部未动。
- 验证：新增 15 项单测（repair 11 + hints 4，含内部ID不外泄、16 轮协议边界、重复金额同轮不阻断修复）；全量 jest 291 套/6648 项全绿，现有套件零断言改动；web/APP 零改动（web 无 evidence.quote 消费点，已核实）。
- 生效与验收：须手动重启 api dev 进程（2026-11-14 起 nodemon 已移除，改代码不自动重载）；真环境验收建议重发三笔场景（转述 quote 应不再拦截、ref 写错时反馈带真实候选柄）。
- 未做（续接 Stage B / 长期）：非交易 kind 同构修复、dateQuote 同构、occurrence 消歧协议化、意图词面层迁移（interpretation 路线）、json_schema（须切 sensenova+deepseek 系才生效）。

## AI 校验链路后续整改 S0–S6 全步收官（合并自同日分文件 `CHANGELOG_2026-11-15_AI_VALIDATION_FOLLOWUPS.md`）

计划：`PLAN_AI_VALIDATION_FOLLOWUPS_20261115.md`（已归档至 `temp/ALL_PLAN_md`）。上游：`PLAN_AI_EVIDENCE_TRANSCRIPTION_INVERSION.md`（同日Ⅰ+Ⅱ）。原分文件移存 `temp/api-logs-archive/legacy-changelog-2026-11-15/`。

- 触发与取证：负责人 1234 项全做授权。S0 取证（ai_call_log 只读直查，dev 库 live_mock_20261112）实锤：14:26「登记额外支出 2.68 和平台奖金 364.82」失败链=意图门（裸数字无单位→mode=chat）→模型切 interpretation 求生→**semantic.source 连拒耗尽**——语义层 requestEvidence/fieldEvidence 存在同款逐字转写陷阱，为当时 TOP 耗尽原因；实际模型 glm-5.3-flash @ open.bigmodel.cn。
- 改了什么（api，7 源文件 + 4 测试文件）：
  1. **S1** v3Evidence `repairTransactionDateEvidence`：dateQuote 转述在模型已指认轮内重建，边界/配对违规不救。
  2. **S2** v3Evidence `repairScopedAmountEvidence`：budget/fixedAsset 金额证据相对 businessMessage 转述重建；sourceTurn 越界照旧拒。
  3. **S2b** semanticTaskPolicy `sourceEvidence` 重建 + `semantic.currentRequest` 用锚定值比较；**防伪造收紧**——金额字段原引用携带异额字面、或政策证据（decision/note）一律不救援。
  4. **S3** modelRecovery `amountTurnHints`：AI_AMOUNT_NOT_EXPLICIT 反馈附各笔金额实际出现的用户轮；GUIDANCE 同步。
  5. **S4** v3Service 意图门软落库：证据门全过的提案落 awaiting_confirmation（result.pendingTask→客户端确认卡→`/v3/transaction/pending/resume` 直接出草稿，不经模型）；查询轮/抑制轮/窗口外/已有挂起维持硬抛；**意图正则零改动**。
  6. **S4b** queryContext `isNewTransactionStatement` 第三分支（负责人批准的唯一正则窄改）：记账动词+短距方向词+裸十进制数（尾随排除 `\d.\-`）→ 记账语句，单位按元推断。
  7. **S5d** v3Prompt FINALIZE_PROMPT 补两句（裸数字按元口径；quote 由服务器按 sourceTurn 对齐）；PROMPT_VERSION v4.38→v4.39。
  8. **S5b 修复④**（原暂停待点头项，本轮获批实施）：semanticTaskPolicy `bareAffirmativeReply`——bookingPolicy `awaiting_selection`（服务器已发问）状态下的裸肯定答复=确认；无 awaiting_selection 的伪造批准照旧拒。
  9. **S5c** conversations.messages() LIMIT 200 由「最早」改「最近」，输出仍升序；OCR 分页断言随行为更新。
  10. **S5a** 三 dataset bankName/tail：核实为前轮已实施（businessRead.js 三处），本轮零改动。
- 验证：新增 24 项单测；全量 jest 291 套/6690 项全绿；唯一断言改动=aiOcrPersistence 分页预期（S5c 预期行为变化），其余既有测试零改动。修复过程中两次收紧防「修一错百」：S2b 伪造证据不救援、S4 已有挂起不软落。
- 生效与验收：最终重启 api dev 后生效（本轮已执行）；真环境复测建议：①裸数字应直接出两张卡；②语义层转述不再耗尽；③HKD 预算「是」确认一轮选中。
- 未做：意图正则整体迁移（interpretation 层长期路线）、json_schema（GLM/商汤原生均不支持）、生产站三件（负责人明确不管）。

## AI 轮次活流重挂载：原分文件合并说明（`CHANGELOG_2026-11-15_AI_LIVE_TURN_RESUME.md`）

- 原分文件内容已被本文件首节「SSE 续流与双端思考同步重新验收」整体覆盖并超越（`service/liveTurns.js` 轮次活流注册表、`GET /v3/turns/:requestId/stream` 只读旁观端点、web 5 文件改动、回归与 APK 逐文件核验均在首节），故此处不重复正文；原分文件按 agent.md「同日合并为一个」移存 `temp/api-logs-archive/legacy-changelog-2026-11-15/`。

## AI fieldMatch direction 词表与语义对齐（D1 落档；`PLAN_AI_FIELDMATCH_DIRECTION_ALIGNMENT_20261115`）

计划：`PLAN_AI_FIELDMATCH_DIRECTION_ALIGNMENT_20261115.md`（已归档至 `temp/ALL_PLAN_md`）。触发：request `186b9703…` 反复卡 `semantic.fieldSource`；根因 `semanticTaskPolicy.js` 的 `fieldMatches` 对 direction（数字枚举 0=支出/1=收入）走兜底 `String(value)`，实际验收变成「quote 含字面字符 "0"/"1"」，怎么写都过不了。

- F1 fieldMatches 全对齐：direction 词表分支 + currency 分支（防洗币）+ 日期分支（ISO/相对词×5 字段全 kind）+ payMethod accountRef 投影 + identity 守卫 `identity &&` + sourceEvidence 精准路径——`semanticTaskPolicy.js`。
- F2 previousFailures 升级：`modelRecovery.modelValidationExhaustedIssues` → 2107 附带 → appendFailure → conversations 落库/读映射 → historyContext（`providerDetail.sanitizeValidationIssues` 统一清洗）。
- F3 directionSourceHints：`DIRECTION_WORDS` 单一来源导出 + v3Service semantic-plan direction 失败分支注入。
- 第二批次（负责人「修」批复，审计 4+1 条全实施）：F4 数字字段按值语义验收（chineseQuantityMatches 单位表+百分之前缀 + PRIORITY_WORDS）；F5 currency 裸数字弱支撑（金额字面+全文无币种字面→CNY，外币字面仍一律拒）；F6 日期当日金额字面锚定；F7 `semantic.evidenceRequired` 精准规则+空串无证据跳过；F8 direction 枚举双层收紧（Joi valid(0,1) + wire schema enum）；F9 FINALIZE_PROMPT 矛盾修复（顶层键补 interpretation+互斥说明+每字段证据硬提醒）+ PROMPT_VERSION v4.40。
- 验证：新增 `tests/unit/aiSemanticTaskFieldMatches.test.js` 20 项；全量 jest 292 套 6713→6720 项全绿；2 处既有断言按新契约更新（耗尽失败允许白名单三键 issues，裸诊断/控制台标记仍禁）。
- 实测：真实页面会话 `3880bc47`「登记额外支出 2.68 和平台奖金 364.82」→ 授权卡 → 同意 → 最终 JSON → **两张「待补充」卡出卡**（41.1s）；修复前同话术=direction 门连环拒 + AI_VALIDATION_EXHAUSTED 整轮拦截、零卡片。补齐续接 3 次纠正未收敛、fail-closed 正确；暴露 2 条新边界（跨轮裸数字 currency 支撑缺口、FINALIZE_PROMPT 五键 vs interpretation 矛盾）如实记录未修。
- 证据：留痕文件夹 `temp/ai-fieldmatch-fix-20261115/`（实际位于 `temp/ai-temp/` 之下）、预勘验脚本 `probe-fieldmatch.js`、同类审计 `02-audit-same-class.md`、ai_call_log 报文 dump。