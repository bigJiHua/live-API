# CHANGELOG 2026-11-22：V3 对话内记账链路改造为 V4 确定性管道（对话内嵌卡片）

> PLAN_AI_V4_CHAT_CAPTURE_20261122（负责人指令「将当前V3的记账链路改造成这个链路试试看」）
> 基线：AI_V4_CAPTURE_ARCHITECTURE.md（2026-11-21 V4 三端点已上线，V3 门循环并行）

## 追加：实机 258cc419 轮「不及预期」取证与修复（同日晚）

负责人实测原话「买菜花了 3.8；喝茶花了 38；买水果 2.5 记下去；都是用的工商银行信用卡 6036付的」（会话 258cc419-fa8b-436a-be62-c1023a4b19be）三轮全部 AI_VALIDATION_EXHAUSTED，且 ai_call_log **无任何 v4-capture phase**——根本没进 V4 短路。取证（`api/temp/probe-258cc419-20261122.js`）定位两个缺陷：

1. **短路口径漏放无单位金额**：金额数字没带单位（「花了 3.8」「花了38」），`hasExplicitTransactionAmount`（只认数字+单位）为 false → 落回 V3 门循环 → 弱模型（商汤 SenseNova）六层门耗尽。修复：`chatCapture.js` 新增 `hasAmountCandidate`——剥掉日期/时间数字形态（N月/N号/N日/N点）后原话仍含数字字面即视为金额候选；日期剥除保住 ask_user 保底（「帮我记一下 4 号那笔钱」「11月4号」不含金额候选，继续走澄清卡）。
2. **V4 卡片绕过授权面**：短路轮此前不调 grants——未授权用户也能拿到卡片（choices 直查 card_base/bus_category）。修复：短路分支开头 `await authorize(['finance'])`，未授权抛 AI_GRANT_REQUIRED → 降级 V3 → 授权卡，行为与 V3 一致且不白耗 provider 调用。

**基线甄别深化（重要教训）**：此前「共同失败=纯并行基线」的判断不精确——**套件级 FAIL 不等于套件内失败数相同**。aiV3Service 开关关闭 8 failed vs 开启 51 failed：43 项是「带金额记账被 V4 接管」的 V3 机制用例（evidence 门/纠正链），被误归为基线。处理：V3 行为锁定套件从 4 个扩容到 **12 个**（+aiV3Service / aiDomain7ReportEvidence / aiV3AmountContextIsolationReplay / aiV3AmountFailureReplay / aiV3ContextStateReplay / aiV3MemoryReplay / aiV3PendingAmountReplay / aiV3ReasoningQualityReplay），全部套件级 `AI_V4_CAPTURE_IN_CHAT='0'`；锁定后八套合计 34 failed ≤ 开关关闭基线 39（并行会话在途漂移），确认零新增。甄别纪律更正：**对比必须下钻到套件内失败数，不能只看套件级 FAIL 清单**。

新回归：aiV4ChatCapture 增 ③b（实机原话接管出卡）/③c（「4 号」日期数字不触发，ask-issue 审计兜底）共 7 项；八套锁定套件 205 过 34 失败（=基线）。

## 追加（更晚）：V4 短路「闸门不可达 + 候选截断」复盘与修复——同一条原话在重启后仍失败

负责人再次反馈：同一句「买菜花了 3.8；喝茶花了 38；买水果 2.5 记下去；都是用的工商银行信用卡 6036付的」仍然 `AI_VALIDATION_EXHAUSTED`。取证（一次性只读探针，已归位 `temp/api-tools-oneoff/v4-chat-capture-gate-20261122/`）结论——**不是上一段的修复没生效，而是短路这条路的三个前置条件都坏了**：

| # | 事实 | 证据 |
|---|---|---|
| 1 | API 进程 14:31:24 启动，晚于 14:05:30 的代码修改 → 运行的确实是含修复的代码 | `Get-Process node` + 文件 mtime + `api/temp/api-restart-v4fix2-20261122.log` 启动横幅 |
| 2 | 该轮 `meta.mode = operate`（生活助手·操作模式），前端 `useAssistantTurn.js:134` 恒定发送 `mode` | `ai_message.meta.mode` = operate（连续 4 轮均是） |
| 3 | 短路闸门含 `!openMode`，而 `openMode = Boolean(request.mode)`（v3Service.js:349）→ operate 被整体排除 | v3Service.js:1425 |
| 4 | 闸门其余 7 项用真实模块 + 真实库复算**全部 PASS**（含上一段修的 `hasAmountCandidate`） | `probe-v4-capture-reachability-20261122.js` 输出 8 项 PASS |
| 5 | 全库 `ai_call_log` phase='v4-capture' **0 条**、`ai_message.meta.business.captureCard` **0 条** → 该特性自上线起一次都没生效过 | 同上脚本第④节 |
| 6 | 当天 8 次 record 轮全在 operate/analysis 模式，没有一次落在 business 模式 | 同上脚本第⑤节 |
| 7 | 失败本质：operate 模式仍走 V3 六层门，最后一轮报 `interpretation.tasks[0..2].currency.decisionEvidence 应为对象`——服务器锚定（`captureAnchor.js`）只锚 amount/date/direction，**currency 证据仍要模型自己写**，弱模型（sensenova-6.8-flash-lite）5 轮纠正耗尽 | `ai_message.meta.failure.issues` + `ai_call_log` phase=output-recovery |
| 8 | **V4 候选查询 `LIMIT 50`（且无 ORDER BY）把用户的 81 张可见卡截到 50 张**——尾号 6036 的「超惠真金」（信用卡，`id=EXAMPLE_CARD_ID`，`status=正常`，`sort=13`）被截掉；V3 的 `list_choices`（`ORDER BY sort,id LIMIT 101`）能取到全部 81 张 | `probe-v4-choice-truncation-20261122.js` |
| 9 | V4 候选行 `bankName` 恒为空字符串 → 「工商银行信用卡 6036」这类**按银行名**的提示词无法匹配 | `api/src/modules/ai/v4/choices.js`（改前） |
| 10 | V4 的尾号匹配用子串包含（`normalized.includes(tail)`），而候选尾号可是 1~4 位 → 「尾号 6036」有被「尾号 563」抢先命中的风险 | `api/src/modules/ai/v4/validate.js`（改前） |
| 11 | V4 语义提取提示词没有「一句多笔」的拆分规则与「句尾账户适用于每笔」的规则 → 弱模型倾向把多笔金额合并成一笔 | `api/src/modules/ai/v4/parse.js`（改前） |

### 修复（4 处，全部零新增资金执行面）

| 文件 | 改动 |
|---|---|
| `api/src/modules/ai/service/v3Service.js:1425` | 闸门第⑥条：`!openMode` → `!relaxedMode && (!openMode \|\| request.mode === 'operate')`，只排除纯闲聊/分析（chat/analysis），放行 business（无 mode）与 operate。语义入口（`taskContext.mode === 'record'`）、授权前置（`authorize(['finance'])`，未授权仍降级 V3 出授权卡）、fail-open 降级全部不变 |
| `api/src/modules/ai/v4/choices.js` | 候选口径与 V3（`readRepository.choices`，即 confirm 端点最终接受的口径）完全对齐：卡片 `status='正常'` + `ORDER BY c.sort, c.id` + `LIMIT 101`（超 100 报错）、名称/银行名走共享表达式 `cardNameSql`/`cardBankJoin`、同名卡片 `dedupeCardNames` 去重；分类 `isSupportedDraftCategory` 过滤 + `ORDER BY sort, id` + `LIMIT 101`。**消除 LIMIT 50 截断** |
| `api/src/modules/ai/v4/validate.js` | `matchAccount` 改为「尾号数字（3~4 位，长尾优先）精确命中 → 卡名包含 → 银行名包含」，避免 1~4 位尾号互相误配 |
| `api/src/modules/ai/v4/parse.js` + `chatCapture.js` | 语义提取提示词补「一个金额一笔、不合并不拆分」「句尾统一账户/支付方式适用于每笔」「没说日期就填 null」三条规则；`CAPTURE_PROMPT_VERSION` v4-capture-v1 → **v4-capture-v2**（提示词版本钉同步更新） |

### 回归

- `api/tests/unit/aiV4ChatCapture.test.js`：⑥（operate 模式记账原话 → 一次 provider 调用出 3 笔 captureCard，审计 phase='v4-capture' ok）、⑦（analysis 模式不接管，provider 用的是 V3 提示词而非 V4 提取提示词）、⑧（候选 SQL 不再 `LIMIT 50` 且带 `ORDER BY`/`status='正常'`）、⑨（尾号 3~4 位精确命中）、⑩（提示词保留多笔规则）——**套件 11/11 全绿**；`aiCaptureReplay` 4/4 全绿。
- 全量 `npm run test:ai`（最终代码，第三轮干净跑）：**6769 项，8 套 34 项失败**，失败套件与既有「并行会话在途基线」完全一致（aiV3Service / aiV3ContextStateReplay / aiV3ReasoningQualityReplay / aiV3AmountFailureReplay / aiV3PendingAmountReplay / aiV3AmountContextIsolationReplay / aiV3MemoryReplay / aiDomain7ReportEvidence，基线记 39 项，本次 34 项）→ **零新增失败**。web `npm run test:ai`：**654/654 全绿**（本次未改 web 代码，仅回归确认）。
- **遗留测试盲区**：全仓 `api/tests` 无任何用例带 `mode: 'chat'|'analysis'|'operate'`（grep 0 命中）——open 模式在测试里长期是盲区，这是本次缺陷能通过「全量全绿」的原因。

### 次生发现（未修，留待拍板）

1. `/ai/v4/capture/confirm` 端点只做 `requireAccess`，**未校验 finance 授权覆盖**（`dataGrant.requireCoverage`），即独立入口可在无会话授权的情况下准备交易草稿；V3 原链要求会话级 finance 覆盖，operate 模式还额外要求 `access='operate'`。该缺口为 V4 上线时既有，非本次引入；本次改动只让 operate 模式的记账卡片开始使用该端点。
2. V3 侧 `currency.decisionEvidence` 仍需模型自写 → 漏过短路的记账轮仍可能在同一处耗尽。

## 追加（更晚·三）：数据策略改造——卡识别口径改为「银行/尾号优先」、候选数据转化、LIMIT 白名单

负责人口径（2026-11-22）：「不再设定卡别名为主要识别；而是采用 XX银行 或者尾号；别名才是最后的选择；xx银行 或者借记卡信用卡是有分类的；且分类ID和实际名称区分开来了 你查阅数据格式 做好数据转化 提供给AI；然后数据限制问题 LImit对部分数据开白名单不受限」。

### 审计（真库只读取证）

- 表结构：`card_base` 34 列（`bank_id`/`card_type`/`last4_no` 必填，`alias` 非必填）、`bus_category` 8 列（`type` ∈ income/expense/asset/fixed/**bank**）→ **银行本身就是一条分类记录**；「借记卡/信用卡」是 `card_type` 取值。
- 用户 fCpgAWpachTtF64F51FjG：有效卡 81 张（debit 59 / credit 20 / 虚拟 2），**48 张没有别名（59%）**，81 张全部有 4 位尾号（`0000`×2 为占位），全部有 `bank_id`（39 个银行分类）；银行分类 47 条；收支分类 35 条，其中**「转账」「提现」各 2 条同名不同 ID**；别名同名「电子二类户」「电子账户」各 2 条；库里银行名前缀不统一（「中国工商银行」与「农业银行」并存）。
- 结论：**别名不具备主识别资格**（一半以上卡没有），尾号 100% 存在且 4 位，银行是现成分类维度 → 口径定为「尾号 > 银行(+卡类型) > 别名」。
- **旁证**：网站自己的卡片展示一直是「银行名 + 尾号（+信用卡）」，别名只在没有银行/尾号时兜底（如 `web/src/views/Finance/flow/List.vue`、`CardFlow.vue`）——本次改造等于把 AI 侧的口径**对齐到网站既有口径**，而不是另立一套。

### 改动（后端 7 处 + 前端 2 处 + 测试 2 套）

| 文件 | 改动 |
|---|---|
| `api/src/modules/ai/service/cardIdentity.js`（新建） | 共享身份口径：卡类型中文名、身份名 `银行·卡类型·尾号`、候选行转换 `toCardIdentityRows`（`ref`/`name`/`bankRef`/`bankName`/`cardType`/`cardTypeName`/`tail`/`alias` 分列）、匹配 `matchByIdentity`（尾号 3~4 位精确 > 银行+类型唯一 > 别名兜底；说出尾号但对不上则**不猜**；一次说两个尾号=指认了两张卡，**不猜其中一张**，交上层要求澄清） |
| `api/src/modules/ai/service/candidateSelection.js` | 新增 `bankSurnames`（库里「中国工商银行」与口头「工商银行/工行」归一）；候选匹配纳入别名（`hitText`），别名里的「用/选/是」不再被当成选择标记 |
| `api/src/modules/ai/service/businessRead.js` | list_choices 的 cards 候选改新结构；filter 同时匹配卡名/别名/**尾号**；**银行筛选按归一口径落到 `bank_id`**（修「用户说工商银行、库里存中国工商银行 → 查空」）；分类查询窗口 101→501（字典类白名单）；卡消费与卡流水的卡定位改用新识别口径；失败文案改为「用尾号，或用『银行+卡类型』说明」 |
| `api/src/modules/ai/service/v3Tools.js` | list_choices 描述写明识别主键与「别名只是最后兜底」；**字典类候选组（categories）不再被模型 limit 截断**（此前默认只给 30 行、上限 50 → 81 张卡时目标卡根本不在候选里，这正是「模型说没找到那张卡」的直接原因）；工具定义冻结基线同步 |
| `api/src/modules/ai/service/businessTargetSelection.js` | 卡片目标证明改为「用户用新口径指认了它」，不再要求原话包含整串展示名；候选合并时保留别名字段 |
| `api/src/modules/ai/v4/choices.js` | V4 候选：cards 新结构 + 新增 `banks`（银行分类，ref=分类 ID）/ `cardTypes` 两组；分类与银行走白名单窗口，卡明细保留 101 行护栏 |
| `api/src/modules/ai/v4/validate.js` | `matchAccount` 改为共享 `matchByIdentity`（V3/V4 同口径） |
| `web/src/components/ai/AiCaptureCard.vue`、`web/src/views/AI/V4Capture.vue` | 账户下拉展示「银行·类型·尾号（别名 …）」，不再重复拼尾号 |

### 回归

- 新增 `api/tests/unit/aiCardIdentity.test.js` 6 项（身份名 / 候选行转换 / 匹配优先级 / 银行别名口径 / LIMIT 白名单 / 候选分组）；`aiV4ChatCapture` 增至 11 项。
- `aiBusinessRead` 3 项旧断言按新口径改写（银行过滤从原始字符串 `bank.name IN` 改为归一口径 `c.bank_id IN`；filter 增加尾号匹配参数；分类候选的「超 100 行报错」改为「字典类白名单：200 行完整给出，>500 才报错」），并新增 1 项「用户说工商银行/工行 → 命中库里存的中国工商银行」。
- **测试契约调整一处**：`aiBusinessRead.onlyCandidateTables` 由「逐 SQL 表引用数组相等」改为「表集合相等」——银行筛选要先读银行分类拿标准 `bank_id`，同一组内多读一次已授权表不改变「只触碰本组允许的表」这一契约意图（`tests/helpers/sqlTables.js` 的 `CANDIDATE_SOURCE_TABLES` 未变）。
- 定向 5 套 **136 项全绿**（aiCardIdentity / aiV4ChatCapture / aiBusinessRead / aiCandidateSelection / aiDatasetCapabilities）；web `npm run test:ai` **654/654 全绿**（改了 2 处卡片展示）。
- 全量 `npm run test:ai`（最终代码）：**6777 项 / 8 套 34 项失败**，失败套件与既有「并行会话在途基线」逐套一致（aiV3Service / aiV3ContextStateReplay / aiV3ReasoningQualityReplay / aiV3AmountFailureReplay / aiV3PendingAmountReplay / aiV3AmountContextIsolationReplay / aiV3MemoryReplay / aiDomain7ReportEvidence，基线记 39 项）→ **零新增失败**。
- 回归中自查出并修掉一处**自造回归**：新匹配口径在「用户一次说两个尾号」时曾取第一张卡（会静默把两张卡的查询缩成一张）→ 已改为「两个不同尾号 = 指认不唯一，不猜」，交上层要求澄清（`aiCardTransactionsDataset` 既有断言覆盖）。

### 边界（待拍板）

1. 只读数据集（`card-cards` 卡片清单、`account-balances`）的列结构**未动**（仍是 name=卡别名 + bankName/tail，其提示词已写明「不凭别名断定是哪张卡」）；改成新口径需同步数据集列契约 + 前端表格 + 预览白名单，另立一轮。
2. `list_choices` 的**卡片明细仍受 limit 截断**（默认 30 / 上限 50）：白名单只给字典类；模型可用 `bankName`/`cardType`/`filter`（含尾号与别名）收窄后再取。卡片明细全量给出需另议上下文预算。
3. V3 侧 `currency.decisionEvidence` 仍需模型自写（历史遗留，与本轮无关）。

## 追加（更晚·四）：V4 记账卡片「生成了却送不到」——回执落库失败的根因与修复

负责人实机（16:53→17:02）反馈：同一句记账原话仍然「账户选不明白」——卡片里"候选 卡片选项 0/1/1 项"，模型却说"我已找到这张信用卡"，待补齐卡只写"待补齐：账户"。取证结论：**V4 卡片其实每次都生成成功了，但落库回执失败被整笔回滚**，所以用户看到的永远是 V3 的待补齐通道。

### 证据（真库只读）

| 事实 | 证据 |
|---|---|
| 16:53:44 短路**成功**生成卡片 | `ai_call_log` phase='v4-capture' status=ok，captureId=7ea44fdb，**count=1** |
| 同一毫秒回执保存失败 | phase='v4-capture' status=error，errorCode=**AI_RECEIPT_UNAVAILABLE**「AI 草稿回执未保存，本次创建已回滚」 |
| 随后整轮降级回 V3 模型循环 | 该轮 provider 跑了 5 轮、3 分钟（16:53:44 → 16:56:47），产出"待补齐：账户"的 pending 卡 |
| 旧会话 258cc419 同样如此 | capture ok（count=3）→ 紧接着 AI_RECEIPT_UNAVAILABLE → 回滚 |
| 17:02 那轮为何走 V3 | 16:53 已建 pending 批次 → 闸门 `!pendingContext` 生效（续接轮必须走 V3 语义链），并调 list_choices(card) 得 0/1/1 行 |

### 根因

`requestGuard.saveV3Recovery` 的落库条件是 `... AND provider_calls=? AND status='running'`，参数取回执里的 `request.providerCalls`；而 `ai_request_run.provider_calls` **只有经过预算闸门 `budget.invoke` 才会 +1**。V4 的语义提取调用此前是**裸 provider 调用**（绕过闸门）：

- 库里 `provider_calls` 仍为 **0**，回执里却写死 **1** → UPDATE 匹配 0 行 → `AI_RECEIPT_UNAVAILABLE` → 事务回滚 → **captureCard 从未落库、从未送达用户**，还被 fail-open 吞掉降级回 V3（这正是"账户选不明白"的观感来源）。
- 附带问题：这次**真实付费调用没有计入每日模型额度**（`budget.invoke` 才做额度预占与 `provider_calls` 递增）。

### 修复

| 文件 | 改动 |
|---|---|
| `api/src/modules/ai/v4/parse.js` | 语义提取支持经 `invoke`（预算闸门包装）发起调用 |
| `api/src/modules/ai/v4/chatCapture.js` | `tryCapture` 接受 `invokeProvider` 并透传给解析器 |
| `api/src/modules/ai/service/v3Service.js` | 短路调用传 `invokeProvider: fn => budget.invoke(fn)`（计入 provider_calls 与每日额度）；回执 `providerCalls` 改用闸门真实计数 `budget.calls`（与 V3 主链 `v3ResultAssembly` 同一口径，不再写死 1） |
| `api/src/modules/ai/v4/parse.js` | **另一处同源缺陷**：模型把数组包在对象里（`{"items":[...]}`）时，只认顶层数组会把 3 笔并成 1 笔（实机 count=1）→ 现在会从 items/transactions/records/list/data/result 里取出数组；提示词补「只输出 JSON 数组本身，不要包在对象里」 |

### 回归（含"守卫确实能抓住这个 bug"的验证）

- `aiV4ChatCapture` 测试夹具改为**忠实模拟真实回执条件**：`saveV3Recovery` 现在校验「回执里的 providerCalls == 闸门真实计数」，不满足就抛 `AI_RECEIPT_UNAVAILABLE`（与真实 UPDATE 同条件）——旧代码在这条夹具下必然失败。
- 新增 ⑪（语义提取必须经过闸门：闸门计数=1、回执 providerCalls=1、卡片真的送达）与 ⑫（对象包裹数组仍能取出多笔）。套件 **14/14 全绿**。
- **守卫有效性实测**：临时把修复回退（去掉 `invokeProvider`）→ ① 与 ⑪ 两项立刻变红；恢复修复 → 14/14 全绿（证明这条用例真的盯着这个 bug，不是摆设）。

## 追加（更晚·五）：实机 8aa5bbb5 复盘——卡片送达了，但"3 笔只认出 1 笔、方向还判成收入"

负责人提供新会话 ID `8aa5bbb5-0792-401a-b135-cbc635cf3aed`。真库取证结论：**上一轮的三个修复全部生效**（卡片真的落库并送达、账户自动命中「中国工商银行·信用卡·尾号6036」、banks 候选组有数据），但暴露两个新问题：

| 现象 | 证据 | 根因 |
|---|---|---|
| 只识别出 **1 笔**（应为 3 笔） | 17:45:17 的 capture 审计 `count=1`；卡片答复"已识别 1 笔收支……1. 收入 3.8 元" | 弱模型把 3 笔并成 1 笔；且模型把数组包在对象里时，解析器只认顶层数组（已在上条修复） |
| 方向判成**收入**（应为支出） | 卡片文字"1. **收入** 3.8 元"（原话是"花了"） | 语义提取提示词只写了 `direction:0或1`，**没说 0 是支出、1 是收入** |

### 修复（服务器端切笔，不指望模型数数）

| 文件 | 改动 |
|---|---|
| `api/src/modules/ai/v4/split.js`（新建） | ① `extractTransactionAmounts`：从原话取交易金额序列，排除日期数字（11月22号）、卡尾号/卡号、余额/额度语境数字、以及"其余金额之和"这种合计数；② `rebuildItemsByAmounts`：**金额序列是权威**，笔数由服务器定，模型给的字段按位置借用（分类只保留模型明确给出的那几笔，其余留空让用户在卡片上选——宁可问、不猜）；③ `anchorDirections`：方向按**金额所在小句**的收支动词锚定（原话"花了/买了" → 0 支出），小句与整句都没有动词时才采信模型方向 |
| `api/src/modules/ai/v4/chatCapture.js` | 解析后按上述三步重整条目；切笔后仍受 `MAX_CAPTURE_ITEMS=5` 护栏 |
| `api/src/modules/ai/v4/parse.js` | 提示词补 `direction：0=支出（花了/买了/付了/消费），1=收入（收到/赚了/进账）` |

### 回归

- 新增 ⑬（模型并成 1 笔 + 方向判成收入 → 服务器切出 3 笔、方向全为支出、尾号 6036 自动命中、分类不猜）与 ⑭（合计数不算一笔、日期数字与卡尾号不算金额、余额语境不算一笔）。套件 **16/16 全绿**。

### 连带说明（未修，有明确绕法）

17:46 那轮用户补了句"总共有三笔哦" → 走 V3 待补齐通道 → 待补齐项仍写"缺账户"（该通道要求**本轮原话**里有明确账户指认，且模型那轮取候选时只取了分类、没取卡片）。这是"V4 卡片已出、用户却又打字"的岔路；正确用法是**直接在卡片上补日期/分类并确认**。若已落到该通道，再补一句「用工商银行信用卡6036付的」即可补上账户。

## 追加（更晚·六）：按负责人 21:48 指示清理 V4 死代码 + confirm 补授权前置

负责人对遗留表逐条批示（原文见 `workflow.md` §12.2）。本条落地第 1 项：

| 处置 | 对象 | 依据 |
|---|---|---|
| **删除** | 独立试玩页 `/ai/v4`（`web/src/views/AI/V4Capture.vue` + `web/src/router/map.js` 路由） | 不在产品流程内；全仓无第二个引用者（APP 是 webview 打包，删页面即随之移除） |
| **删除** | `POST /ai/v4/capture/parse`、`POST /ai/v4/capture/fill`（`api/src/modules/ai/v4/routes.js` 的 `handleParse`/`handleFill` + `api/src/modules/ai/api/index.js` 两条路由） | **只被那个试玩页调用** |
| **保留 + 加固** | `POST /ai/v4/capture/confirm` | 它是**对话内记账卡的唯一出草稿通道**（前端 `web/src/utils/api/ai.js:confirmAiCapture`），删不得 |

**加固内容**：原实现的顺序是「登录/模型可用性校验 → **直接查本人卡与分类候选** → 最后才走 `prepareTransactionProposal`（那里只校验"财务能力是否开放"，**不是数据授权**）」——等于登录后就能让该端点读用户卡清单并准备记账草稿。现改为**读候选之前**先做授权前置，与 V3 原链同一把尺子（`dataGrant.requireCoverage`）：

- open 模式（chat/analysis/operate）→ 要求**会话级 operate 授权**（准备草稿是写入级动作）；
- 业务模式（无 mode）→ 要求**站点级白名单含 finance 域**。

为此：`api/src/modules/ai/service/index.js` 新增并暴露 `requireFinanceGrant(userId, {conversationId, access, domains, reason})`；`api/src/modules/ai/api/index.js` 把它注入 V4 路由；前端 `confirmAiCapture(fields, conversationId, mode)` 随请求带上 `mode`（`web/src/utils/api/ai.js`、`web/src/views/AI/assistant/composables/useAssistantArtifacts.js`）。

**回归**：`aiV4ChatCapture` 17/17、web `test:ai` 654/654、api 全量 **6782 项 / 8 套 34 项失败**（与既有并行在途基线逐套一致 → 零新增失败）。

其余四项（#2 currency 证据口径、#3 补充绑定到指定那一笔、#4 数据集开放、#5 候选全量可达）的逐条事实、方案与待拍板项见 `workflow.md` §12.2。

## 变更概览

V3 业务模式对话中，用户说记账语句（`taskContext.mode === 'record'` + 短路口径）时，**短路模型证据循环（5 轮 provider + 六层门）**，改走 V4 确定性管道：

```
用户原话 → V4 parse（一次模型调用提取语义值，无 evidence/无门）
        → 服务器校验+候选匹配（与 /v4/capture/parse 端点同口径）
        → result.captureCard 随 SSE done 下发；卡片本体随 meta.business.captureCard 落库
        → 前端对话内渲染 AiCaptureCard（多笔子卡，填空/选候选）
        → 用户确认 → POST /ai/v4/capture/confirm（既有端点：重复检测→prepareTransactionProposal 出草稿）
        → 草稿卡渲染（复用 AiDraftCard + commitDraft 链入账，授权/资金核验全复用，零新增资金执行面）
```

降级方向（fail-open）：语义提取失败/开关关闭/口径外 → 记 `phase='v4-capture'` 审计后落回 V3 原模型循环，不比现状差。

## 短路口径（三轮收窄，真机已验收行为全部保持）

1. `taskContext.mode === 'record'`（isNewTransactionStatement 判定，查询文本前置排除）
2. `!pendingContext`——会话有未完成批次时补充/续接走 V3 语义链（aiCaptureReplay 重放③④带金额补充轮）
3. `!businessContinuation`——预算分项续接进行中时预算管道优先（aiBudgetNativePrepare 的「把刚才那一笔购物预算算进去」）
4. `!/预算/`——预算意图轮（「购物预算 1500 元」会被 isNewTransactionStatement 判 record——「购」+显式金额——但语义是预算，prepare_budget 管道必须接管）
5. `hasExplicitTransactionAmount`——无金额的模糊指令（「帮我记一下 4 号那笔钱」）继续走 V3 澄清卡链（重放①，ask_user 真机验收行为）
6. `!openMode && !relaxedMode && !capabilityOnly && !memoryRequest && !topicReset`——闲聊/分析/能力问答/记忆/换题不接管

开关：env `AI_V4_CAPTURE_IN_CHAT`（默认开，`=0` 一行回退）。

## 文件清单

### api（后端）

| 文件 | 改动 |
|---|---|
| `api/src/modules/ai/v4/chatCapture.js`（新建） | createChatCaptureBridge：parse→choices→match→validate→captureCard 构造（fields 统一 11 键 shape）+确定性 answer 文案；enabled()（kill switch）；CAPTURE_PROMPT_VERSION='v4-capture-v1' |
| `api/src/modules/ai/v4/parse.js` | parse 返回 `{ items, usage }`（短路轮 provider 用量记账） |
| `api/src/modules/ai/v4/routes.js` | 适配 parse 新返回形态（解构 items） |
| `api/src/modules/ai/service/v3Service.js` | import chatCaptureBridge + hasExplicitTransactionAmount、attachQueryCoverage；createV3Service 内构造 bridge；模型循环前插入短路分支（try-catch 降级）+ persistCaptureResult（事务：append+saveV3Recovery+commit，appendPayload 带 taskContexts/queryCoverage 推进会话记忆） |
| `api/.env.example` | 7.4 灰度段补 `AI_V4_CAPTURE_IN_CHAT` 注释条目（env-check templateIssues 要求：代码引用的 env 键必须在模板有注释说明，否则启动 fail-fast——实机启动报错后补齐） |
| `api/tests/unit/aiV4ChatCapture.test.js`（新建） | 5 项：短路成功卡片结构/缺字段/多笔/降级走原链/开关关闭 |
| `api/tests/unit/aiCaptureReplay.test.js` | fixture append mock 补 business 透传（pendingContext 投影依赖它，测试基建修复非断言变化） |
| `api/tests/unit/aiAskUserClarify.test.js` | 修A 用例迁移：带金额记账原话改断言 captureCard（missing 含「方向」）+ fixture 补 choices SQL 分支；其余 21 项不变 |
| `api/tests/unit/aiSemanticTaskMultiTurn.test.js` 等 4 套件 | 套件级 `process.env.AI_V4_CAPTURE_IN_CHAT='0'`（V3 机制锁定：semantic 提单/summary 调度/校验失败链/黄金评测集——其带金额记账场景现由 V4 接管，V3 机制回归照旧锁定，实机验收后按「旧断言迁移」计划逐步改写） |

### web（前端）

| 文件 | 改动 |
|---|---|
| `web/src/components/ai/AiCaptureCard.vue`（新建） | 对话内多笔子卡（金额/方向/日期/分类/账户/支付方式/备注），本地编辑副本，确认 emit fields |
| `web/src/utils/aiBusinessContract.js` | validateAiCaptureCard（键集白名单+金额/方向/日期值域+候选行校验）+ validateAiBusinessResult 挂校验 + 历史行校验（askUser 同款 top/nested 快照一致） |
| `web/src/utils/api/ai.js` | confirmAiCapture（POST /ai/v4/capture/confirm，校验 results[].draft.id/version）+ phase 白名单加 'v4-capture' |
| `web/src/views/AI/assistant/components/AssistantMessage.vue` | AiCaptureCard 分派渲染（仅最新 open 卡）+ emit confirmCapture |
| `web/src/views/AI/assistant/composables/useAssistantArtifacts.js` | applyBusinessReply 投影 captureCard + captureCardVisible（最新 open 卡）+ confirmCapture（confirm→draft 落 entry→复用草稿卡；多笔拆续卡；失败保留 open） |
| `web/src/views/AI/Assistant.vue` | :capture-card-visible + @confirm-capture 接线 |
| `web/src/views/AI/assistant/assistantServices.js` | 注入 confirmAiCapture |
| `web/src/utils/aiBusinessHistory.js` | 历史恢复投影 captureCard（business 本体随 mapMessageRow 整体透传，零后端改动） |
| `web/src/components/ai/AiTraceLogDrawer.vue` | PHASE_LABELS 加 'v4-capture': 'V4 记账'（phase 前后端契约同步） |
| `web/tests/aiCaptureCard.test.mjs`（新建） | 6 项：契约校验/SSE 回执挂校验/历史行协议/可见性/确认动作（含多笔拆卡+失败保留）/SFC 编译 |
| `web/tests/aiAssistantUi.test.mjs` | AiCaptureCard.vue 注册进 UI 依赖映射（真实组件编译加载） |
| `web/tests/aiReplyReveal.test.mjs` | AiCaptureCard stub 加进组件 stub 列表 |

## 契约要点

- **captureCard 结构**：`{version:1, captureId, conversationId, turnId, status:'open'|'confirmed', createdAt, transactions:[{fields(11键), missing, errors, complete}], choices:{categories, cards}}`；result 与 business 本体同构（choices 为用户自有卡/分类，无敏感分层需求）。
- **确认事实由其后 draft 卡承载**（卡片本地置 confirmed 仅展示态，服务端不落第二份状态——与澄清卡「状态由消息行派生」同哲学）。
- **fields 11 键**：amount/direction/transDate/categoryRef/accountRef/payMethod/remark/categoryHint/accountHint/categoryName/accountName——chatCapture 构造时统一 shape，前端契约按键集恒等校验。

## 验证

- api 定向：aiV4ChatCapture 5/5、aiCaptureReplay 4/4、aiAskUserClarify 21/21（修A 迁移后含 V4 用例）、aiBudgetNativePrepare 16/16、aiAllFeatureMixedGoals 4/4、aiV3BusinessIntentSourceIsolation 9/9、四套 V3 锁定套件 94/94
- api 全量（开关开启）：**6762 项，除 8 套 39 项并行会话在途基线（aiDomain7ReportEvidence/aiV3Amount*/aiV3ContextState*/aiV3Memory*/aiV3Pending*/aiV3Reasoning*/aiV3Service——AI_V4_CAPTURE_IN_CHAT=0 下同样失败，与本改造无关）外全绿**
- web 全量：**654/654 全绿**（含 aiCaptureCard 6 项新用例）
- 实机验证留负责人：API 重启后对话内发「买了鸭子 38.62 元」类原话 → 应出卡片（正文含「请在下方卡片核对后确认入账」）→ 填空确认 → 草稿卡 → commit 入账。

## 边界与遗留

- V4 parse 只看本轮原话（不跨轮自动合并旧轮字段）——跨轮缺字段用户在卡片上手动补，天然规避「跨窗口金额洗白」。
- V4 卡片确认只到「出草稿」，最终入账仍走草稿 commit（两段确认）。
- V4 重复检测 SQL 仍未验证（try-catch 降级，AI_V4_CAPTURE_ARCHITECTURE 已知限制，不在本次范围）。
- 4 个 V3 机制锁定套件（semantic 提单/summary 调度/校验失败链/黄金评测集）已套件级关闭短路——实机验收 V4 后按「旧断言迁移」计划逐步改写为 V4 形态（黄金集加 V4 记账用例为待做项）。
- 多笔确认拆续卡的续卡为轻量占位（仅 draft 卡，无独立 captureCard 副本）。
- 币种仅 CNY（V4 既有限制不变）。
## 追加（最晚）：APP WebView 资产同步 + prodDebug APK 打包

负责人指令「同步 APP的WebView 然后打包debug包」。PLAN_AI_WEBVIEW_SYNC_20261122（已归档 temp/ALL_PLAN_md/）。

- **过时判定**：17 个 web 源码文件晚于 `APP/app/src/main/assets/ai/index.html`（最新 21:39——本日 V4 卡片全系列：AiCaptureCard 平铺分类/账户弹层、AiPendingTransactionCard 滑动、AssistantMessage pendingDrafts 渲染、契约/历史/日志抽屉、AiTraceLogDrawer phase 标签等）。
- **分步构建**（勿直跑 bat，bat 尾部有 pause）：`npx vite build --config vite.config.webview-ai.js --mode webview`（3.21s）→ 产物在**根目录** `temp/webview-ai-dist/`（outDir 相对 web 是 `../temp/`——首查误走 web/temp 已纠）→ 46 文件=基准 ✓ → 删除重建 `APP/app/src/main/assets/ai`（46 文件）。
- **打包**：`./gradlew :app:assembleProdDebug --console=plain` → BUILD SUCCESSFUL 34s EXIT=0。
- **三重验收**：①APK `APP/app/build/outputs/apk/prod/debug/app-prod-debug.apk` 21,145,908B @ 21:46（≈基准 ~21MB）②unzip 抽查 `assets/ai/index.html`(8701B)+主 chunk 入包 ③chunk hash `index-o1mzCUJe.js` 与本次 vite 输出一致（内容确实更新）。
- 边界：release 包未动（负责人签字产物，未要求）；真机实测留负责人（装 debug 包验证 V4 卡片：多笔滑动/分类平铺/账户弹层/续接原卡内展开）。
### 追加（11-23）：APP 弹层异常修复——裸 vh 在 WebView 内核恒 0

负责人实机反馈「APP 的分类和账户弹出异常」。根因：APP WebView 内核 vh/dvh **恒 0**（webview-ai/index.html 既有注释已记录该内核 bug：AVD WebView 149，主站弹窗靠 main.js 的 `--embed-vh` 兜底）——而本轮新写的弹层样式用了**裸 vh**（`.category-sheet{max-height:70vh}`/`.account-sheet{74vh}`/`.sheet-body{40vh}`），vh=0 → 弹层高度塌陷。日期弹层正常（van-date-picker 内联样式由 main.js 守卫改 px 覆盖），自绘弹层不在守卫范围。

修复：三处改 `calc(var(--embed-vh, 100vh) * x)` 模式（正常内核等价、问题内核兜底）→ 重跑构建+同步+打包（BUILD SUCCESSFUL 25s，APK 21,145,908B @ 11-23 16:01，产物 CSS embed-vh 确认入包）。纪律已写回 app-webview-packaging 技能：webview-ai 里新写弹层/容器高度禁用裸 vh。
### 追加（11-24）：同批次草稿卡改左右滑动单行 + 底部编号，提交保持单项

负责人指令（会话 bfeeaf5c）：「这三个对账卡如果是同一批次的统一采用并排 1 2 3 的排布方式；但是提交支持单项提交不要合并提交」。改造 AssistantMessage.vue 的 pendingDrafts 渲染段：

- **多张（>1）**：滑动容器（draft-swiper/swiper-track/draft-slide）+ 底部编号 dots——与记账确认卡/续接卡同形态；pointer 手势排除卡片内按钮/输入（草稿卡内容高，非交互区滑动，卡片内点击不受干扰）
- **单张**：保持直渲染不套滑动
- **提交零改动**：AiDraftCard 本就自治提交（actOnAiDraft/commitAiDraft 按卡片自己的 draft.id 走）——天然单项提交，无合并逻辑
- 回归：四套件 74/74 + web 全量 **654/654 全绿**；WebView 同步打包（vite 2.35s → 46 文件 → gradle BUILD SUCCESSFUL 2m39s，APK 21,145,889B @ 11-24 10:24，产物 JS 含 draft-swiper/pendingDrafts 确认入包）。
### 撤销（11-24 10:45）：草稿卡滑动排布整轮撤回（负责人反馈「改坏了」）

负责人指令「撤销你的修改」「昨天的不删；撤回今天的」。撤销范围=仅 11-24 的草稿卡滑动排布（AssistantMessage.vue 三处：渲染段恢复 v-for 直渲染三张卡、手势逻辑删除、draft-swiper 样式删除）；**11-23 的续接卡滑动/原卡内展开（pendingDrafts 累积）/vh 修复全部保留**。回归四套件 74/74 + web 全量 654/654 全绿；重打包 BUILD SUCCESSFUL 20s，APK 21,145,889B @ 11-24 10:45——包内 `draft-swiper` 0 处（已移除）、`pending-swiper` 1 处（昨天的续接卡滑动保留）。待负责人反馈「改坏」的具体表现后另行排查重做。