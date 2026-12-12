# CHANGELOG 2026-11-21

## 2026-11-21 transaction-intent 纠错 hints：窗口内 record 金额轮指路（「确认类短句」死循环的机制级补强）

### 触发

负责人实机复测（13:43-13:44）：guidance 指引生效（模型主动请用户重发完整原话并给出句式模板）→ 用户照做「今天买了两只小鸭，支出 6 元，用主刷卡，购物分类。」→ **记账草稿成功生成**（待核对卡：¥6 / 购物 / 主刷卡 / 两只小鸭，资金核验通过，拟登记 CNY 6.00 / 可用余额 CNY 5509.00）——13:20 起的记账流程首次全链路走通。负责人追问「Why？难道你没看出问题吗？」——指出产品缺陷：**用户在 11 轮里早已把金额、卡、分类亲口说全（分散多轮），系统却要求一口气重说，「教用户说话」不是修复终点**。深挖 13:33-13:44 失败轮发现真正的机制级断点。

### 根因（机制级，比「窗口」更精确）

「用主刷卡」轮模型 proposal.evidence.sourceTurn=1 指向**昨天的原始凭证轮**（「下午好，买了两只小鸭，6 块钱。」，mode=record），而**窗口内（最近 4 轮）有 3 个 record 金额轮**（当天重发的「重新来；登记…支出6元…」sourceTurn=5/6/7）——模型不知道 4 轮窗口约束的存在、没有反馈告诉它「窗口内有更好的证据轮」→ 引用窗口外轮 → sourceRecord=false → 必拒。实证：userTurns.length=9、窗口下界 5，模型引用 1 < 5 窗口外；窗口内 record 金额轮命中 3 个。此前评估 transaction-intent hints「价值有限」（以为模型都指对轮死在窗口）——实机证据推翻：模型确实会引用窗口外旧凭证，hints 有真实价值。

### 变更（`2026-11-21（7f79d795 13:33-13:44 复现）` 注释）

- `chatNumericEvidence.js`：抽 `recordAmountLiterals(message)`（返回 `[{literal, value}]`，含中文形态），recordMessageAmounts 复用并导出。
- `v3Service.js`：hints 分支新增 AI_TRANSACTION_INTENT_REQUIRED——扫描窗口内（最近 4 轮）`buildTaskContext=record` 且含金额字面的轮，附 `recordAmountSources`（sourceTurn+金额字面+quote）与指路文案（「把 proposal.evidence.sourceTurn/quote 改引对应轮；其他字段 fieldEvidence 各自引用其真实原话轮；都不存在时请用户重发完整记账原话」）。裁定规则零变化：窗口、record 判定、逐字引用全不动。

### 验证

- 回放（`temp/ai-temp/session-7f79d795-20261121/verify-tx-hints.js`，真实 userTurns）：hints 指向 sourceTurn=7（当天重发原话）/金额「6元」/quote 逐字，窗口外旧凭证轮（sourceTurn=1）不在 hints 中，5 断言全 PASS。
- 回归：`aiDomain7ReportEvidence.test.js` 新增 1 项（recordAmountLiterals 阿拉伯/中文/无单位/零值形态），34/34 全绿；修复链条 4 套 149 项全绿。全量中出现 9 项失败经核对全部属并行会话在途改动（PROMPT_VERSION v4.45 升级、askId [历史标识] 脱敏），与本轮无关。

### 边界与遗留

- hints 仍是「只指路」：模型仍可引用错轮被拒（反馈循环再指路），若 deepseek 遵循度仍不足，下一步才是「窗口内同金额 record 轮自动聚合」（系统确定性替换证据轮）——本轮不做。
- 用户重发完整原话的口径保留：跨窗口场景的最稳路径仍是「本轮 record → currentRecord → pendingSupplement」。

## 2026-11-21 记账续接「确认类短句死循环」双反馈指引修复（会话 7f79d795 13:33-13:35 段取证）

### 触发

负责人实机重测（13:33-13:35，API 已重启加载全部当日修复）：①13:33「重新来；登记…支出6元…」**数字门过了**（record 金额修复实机生效，正文「支出 6 元」不再被拦）但模型输出**纯文本**声称「草稿已经准备好」而未携带 proposal 字段 → `AI_RESULT_CLAIM_MISMATCH` 正确拒绝 → 模型连续两轮纯文本澄清 → 草稿建成机会流失；②13:33「用主刷卡」与 13:34「确认」带 proposal 被 `AI_TRANSACTION_INTENT_REQUIRED` 拒（ai_call_log 5786/5788/5807/5809，msg 2886/2890）——模型上一轮明确说「回一句确认即可」，用户回了又被拒，死循环升级。

### 根因

- **证据轮指对了，死在窗口**：模型 proposal.evidence.sourceTurn=0 指向 **userTurns[0]「下午好，买了两只小鸭，6 块钱。」**（msg 2841，11-20 13:20:51 的原始记账凭证轮，mode=record）——引用完全正确，但 `sourceTurn >= userTurns.length - 4` 的续接窗口（追加180 S4 设计，防旧金额洗白）在跨天 20+ 轮后必然不成立 → sourceRecord=false → proposal 必拒。
- **声称与实际不符**：5766 纯文本无 proposal 字段（prompt 55/64 行已有要求，模型遵循度违规），AI_RESULT_CLAIM_MISMATCH 门行为正确，但旧指引未告诉模型「必须携带 proposal 字段」→ 模型两轮纯文本 → 断点未闭合。
- **机制盲区**：草稿一旦建成，续接走 pendingSupplement（无窗口）——**13:33 轮是唯一无窗口的建草稿机会**（金额在本轮原话，currentRecord 通道），模型没带 proposal 就流失了；此后的「确认」类短句轮只能走 softContinuation，被窗口卡死。模型 5810 reasoning 判断正确（「用户回确认就是明确续接意图」）但 evidence 链过不了窗口——门与模型意图均无错，错在缺少「窗口外重建通道」的指引。

### 变更（`2026-11-21（7f79d795 复现）` 注释，仅反馈层文案，裁定规则零变化）

- `modelRecovery.js` GUIDANCE.AI_RESULT_CLAIM_MISMATCH：补「若本轮确要准备草稿，必须携带 proposal 字段（kind/fields/evidence），只声称『已准备好』而不带 proposal 会被继续拒绝」。
- `modelRecovery.js` GUIDANCE.AI_TRANSACTION_INTENT_REQUIRED：补「若金额原话不在最近四轮续接窗口内（如跨天补卡名/分类），请在 answer 中请用户重发完整记账原话（金额+账户+分类），不要让用户只回复『确认』类短句」——修复「模型反问→用户确认→再拒」死循环，把续接引导到「本轮 record 通道」（金额在本轮原话即凭证，无窗口）。

### 验证

- 全量 `npx jest tests/unit` **313 套 7001 项 0 失败**（反馈文案无测试锁定，裁定规则未动）。
- 取证链：userTurns 全序列核对（msg 2841=金额凭证轮）+ 5766/5784/5805/5808 的 proposal.evidence 逐个检查。

### 边界与遗留

- **窗口设计未动**：4 轮窗口防旧金额洗白的契约保持；「跨窗口重建」统一走「用户重发完整原话 → 本轮 record → currentRecord 建草稿 → pendingSupplement 续接」链路，不再依赖历史轮引用。
- 5766/5784 的「草稿已准备好/已生成在你那边」表述违反 prompt 64 行（不能声称已生成），属模型遵循度；guidance 指路后纠错轮应能闭合。
- 「确认」裸肯定的服务器锚定（S5b bookingPolicy awaiting_selection）仍要求模型走 bookingPolicy 状态机；模型自然语言问「回一句确认」不进状态机，此轮拒是设计内行为，靠 guidance 让模型改引导方式。

## 2026-11-21 record 轮原话金额进数字证据（会话 7f79d795「重新来；登记…支出6元」五连拦修复）

### 触发

负责人实机重发完整记账指令「重新来；登记 工商银行借记卡 6042 买鸭子 支出6元 购物分类」——字段齐全却整轮 `AI_VALIDATION_EXHAUSTED`，重试与原句再发共 **5 轮全部死在同一个数字**：numeric-recovery `unsupportedNumbers=["6"]`（ai_call_log 5731/5733/5742/5744/5756，msg 2878/2880/2882）。负责人反馈「似乎更不可用了呢」。

### 根因：两个门对「本轮原话金额」的口径打架

上午的修复全部实机生效（6042 走 choices tail 通道有证据、19 走 coverage、mode=record 解析正确）——唯一残留是 **6**：record 轮用户原话即记账凭证（本轮明确说了「支出6元」），`proposal.evidence` 门认可原话金额（AI_AMOUNT_NOT_EXPLICIT 机制），但 `answer.numberEvidence` 门不认可（values 不含用户原话，「user's question never enlarge the set of financial values」的查询轮原则被带进了记账轮）——模型答复正文写「6 元」必被拦。模型穷尽规避：删金额、向用户复要金额（「请你回复一句金额，比如『就是 6 块』」——用户本轮明明说了）、调 `calculate`（expression='6'，被正确拒绝——纯字面不产生派生事实，156 行设计）——全部无效后耗尽。定性变化：此前「跨轮上下文金额不进证据」的口径针对 **chat/query 轮引用历史金额**；本轮金额在**本轮原话**且系统已判 record——原话即凭证，拦它破坏记账流程本义。

### 变更（`2026-11-21（7f79d795 记账段复现）` 注释）

- **record 轮原话金额进证据**（`chatNumericEvidence.js`：新增 `recordMessageAmounts` + publishedEvidence 第 4 参 + createResponseEvidence 转发）：提取本轮原话中**带货币单位**的金额字面（阿拉伯与中文数字形态「6 元/六块」，与 `hasExplicitTransactionAmount` 同口径正则 `RECORD_AMOUNT`），加入 values；零值不计。
- **接线**（`v3Service.js`）：主校验 verifyChatNumbers（1625）与 buildResult 的 createResponseEvidence（2072，sanitize 链经 evidence snapshot 自动继承）在 `taskContext?.mode === 'record'` 时传 `recordMessage: request.message`——**只在 record 轮启用，查询轮不传、口径不变**。

### 验证

- 回放（`temp/ai-temp/session-7f79d795-20261121/verify-record-amount.js`，真实回执+真实被拦答复）：生产最终被拦轮 5749 修复后 `valid=true`（修复前 ["6"]）；中文形态「六块」放行；原话没有的金额（99 元）仍拒；查询轮不传 recordMessage 时 6 仍拒（既有口径保留）。
- 回归：`aiDomain7ReportEvidence.test.js` 新增 2 项（record 原话金额两种形态进证据 + 原话外金额仍拒/查询轮口径不变），33/33 全绿；全量 `npx jest tests/unit` **313 套 7001 项 0 失败**。

### 边界与遗留

- 只放行「带货币单位的原话金额字面」；record 轮原话里的裸数字（如卡尾号 6042）不经此通道（它由 choices tail 通道覆盖）。
- 5747 轮答复「借记卡一共 4 张」的计数断言残留（coverage 无 cardType 细分数量）——模型后续轮已自行改述（5749 起不再触发），如需彻底支持需 coverage 按卡类型细分计数，暂不做。
- 顺带观察：`list_choices` 的 filter 不支持按尾号筛（5751 filter=6042 返回 0），模型已自行绕过（bankName+cardType），未修。

## 2026-11-21 F3 direction 反馈指引扩展到历史轮（会话 7f79d795「选信用卡」死局增强）

### 触发

负责人追问「fieldEvidence.direction 死局由系统裁定还是 AI 裁定？系统不是智能系统怎么裁定？」——深挖代码后定性修正：**方向值由 AI 裁定**（模型理解语义填 0/1），**系统只裁定证据可追溯性**（`fieldMatches` 用 `DIRECTION_WORDS` 词表做 quote 逐字比对，零智能）。且死局比此前定性更轻：词表里「购物」本来就在（semanticTaskPolicy:91）、跨轮引用机制本来就在（`sourceEvidence` 的 sourceTurn 支持任意历史轮）——12:56「选信用卡」轮真正卡点是**模型把 direction 证据引用到了本轮原话**（无方向词），而 F3 纠错反馈的 `directionSourceHints` **只扫当前轮**→ 本轮无方向词 → hints 为空 → 模型不知道证据在历史轮 → 盲改耗尽。

### 变更（`2026-11-21（7f79d795 复现）` 注释）

- **F3 反馈指引扩展**（`v3Service.js` F3 分支）：hints 扫描范围从「当前轮」扩到 transaction-intent 同款窗口（当前轮 + 最近 4 轮），每方向取最近命中轮并附 `sourceTurn`（userTurns 序号），提示文案指引模型「把 fieldEvidence.sourceTurn 改到对应轮」。`directionSourceHints` 单轮函数与裁定规则零变化——系统新增的只是「把词表已命中的位置指给模型」，与追加179 amountTurnHints（金额来源轮提示）同构。

### 验证

- 回放（`temp/ai-temp/session-7f79d795-20261121/verify-f3-hints.js`，真实失败场景 userTurns）：当前轮「选信用卡」无方向词时 hints 非空、支出方向命中 `word=购物 / sourceTurn=1 / quote=「那就把两只小鸭 6 块钱，工商银行借记卡分类选择购物吧」`，5 项断言全 PASS。
- 回归：`aiSemanticTaskFieldMatches.test.js` 新增 1 项（把字句记账原话的词表命中与片段形态），28/28 全绿；全量 `npx jest tests/unit` **313 套 6999 项 0 失败**。

### 边界

- 裁定分工不变：AI 管方向值，系统管证据可追溯性（词表逐字比对），错误的 direction 值仍被词表拒绝，草稿核对卡兜底。
- hints 只是「只指路」：quote 仍须逐字来自用户原话，不做任何白名单放行。

## 2026-11-21 记账续接「选卡后仍建不成草稿」：意图解析方向词表补「购」（会话 7f79d795 记账段复现）

### 触发

负责人实机续测记账流程（12:55-12:57）：12:55「那就把两只小鸭 6 块钱，工商银行借记卡分类选择购物吧」→ 模型澄清「4 张工行借记卡选哪张」（候选卡 1 分类 + 4 卡片，**上一轮 choices 修复实机生效**）；12:56「选信用卡」→ 整轮 `AI_VALIDATION_EXHAUSTED`（semantic-plan：`interpretation.tasks[0].fieldEvidence.direction` fieldSource「字段必须与真实原话对应」）；12:57「选工商银行借记卡 6042。」→ 重试两轮分别死于 `json.syntax`（模型 JSON 转义错误）与 `AI_TRANSACTION_INTENT_REQUIRED`（ai_call_log 5713-5723）。用户明确给了卡，模型反复尝试带 proposal 建草稿全部被拒，死循环。

### 根因

`transaction-intent` 门（v3Service:1938-1956）的 softContinuation 要求**金额来源轮 `buildTaskContext` 判为 record**；实测本地解析器把「那就把两只小鸭 6 块钱，工商银行借记卡分类选择购物吧」判成 **chat**——用户省略了「买/花」动词、方向语义落在「购物」上，而 `isNewTransactionStatement` 的方向词表（`/支出|收入|消费|支付|付|买|收/`）没有「购」→ 来源轮 mode≠record → 三个前置通道（currentRecord/pendingSupplement/legacySupplement）与 softContinuation 全不命中 → proposal 必拒。草稿永远建不成 → 无 pending 可续接 → 用户每补一项信息都被再次追问/拒绝。「选信用卡」轮另撞 semantic-plan 的 fieldEvidence.direction 死局（本轮原话无方向词、原话链上也没有），**该门只在模型输出 interpretation 字段时触发（v3Service:1750）**——模型不输出 interpretation 即可绕开，属模型侧行为，未改门。

### 变更

- **方向词表补「购」**（`queryContext.js` isNewTransactionStatement 分支 2，`2026-11-21（7f79d795 复现）` 注释）：`/支出|收入|消费|支付|付|买|收|购/`——「把两只小鸭 6 块钱…购物吧」判 record；查询原话仍由 isQueryRequestText 前置兜底（与追加180 S4b 既有窄改同风格）。

### 验证

- 实测：来源轮 `buildTaskContext` → `record` ✓；12:57 轮 softContinuation 判定链模拟 `sourceRecord=true → softContinuation=true` ✓；防误挂探针（「把上月支出按日排序」「把 100 元的东西查一下」→ chat）✓。
- 回归：`aiTaskContext.test.js` 新增 2 项（把字句记账指令判 record + 查询把字句不翻转），42/42 全绿；全量 `npx jest tests/unit` **313 套 6996 项 0 失败**。

### 边界与遗留

- **semantic-plan 的 fieldEvidence.direction 死局未修**：续接轮（「选信用卡」）原话链上无任何方向词时，模型带 interpretation 必被 fieldSource 拒——需要把 direction 的 fieldEvidence 支持历史轮引用或记账上下文默认方向（语义设计变更，待负责人拍板）。规避路径：模型不输出 interpretation 直接出 proposal。
- 模型侧 json.syntax（5713 的 JSON 转义错误）为 provider 生成质量，门本身行为正确。

## 2026-11-21 分类清单答复整轮校验失败：list_choices 候选不进数字证据修复（会话 7f79d795 复现）

### 触发

负责人问「分类能力开放了为何 AI 说查不到」。取证会话 7f79d795 两段事实：①11-20 13:21 查不到是因为**切库窗口内 AI 只读通道打错库**（11-20 13:09 迁移前备份 133MB 物证：该用户 85 行分类/81 张卡全在 live_dev；同刻会话写路径正常写 live_dev 而读路径全 0；MySQL 存在同名表 0 行的旧库 `live`）——11-21 11:20 AI 只读账号引导（建号+授 18 表+ready 验证）后读路径已恢复，11-21 12:20 同会话实测查到分类 19/卡片 81；②**查到了但答复整轮被拦**（`AI_VALIDATION_EXHAUSTED` / `AI_NUMBER_NOT_GROUNDED`，ai_call_log 5662/5664：`unsupportedNumbers=["19","6","1","6036","6042","6236","6750","6050","81","50"]`）——`list_choices` 候选完全不进数字证据集，模型如实报告候选内容反而耗尽。本轮修复②。

### 根因与变更（`2026-11-21（7f79d795 复现）` 注释）

- **候选证据通道**（`chatNumericEvidence.js` publishedEvidence + createResponseEvidence）：choices 的卡尾号（tail，与 dataset 通道 IDENTIFIER_NUMBER_KEYS 同口径）、choiceCoverage 的 total/returned 数量、候选名称/银行名标签发布为证据；候选不含金额，不放大财务数值集。
- **接线**（`v3Service.js`）：snapshots 已存 rawChoices/choiceCoverage（1085-1086），新增 `choiceEvidences()` 聚合并在三处注入——relaxedMode 主校验 verifyChatNumbers（1625）、buildResult 的 createResponseEvidence（2072）、外层恢复 buildVerifiedQueryFallback（2277）；`queryRecoveryResult.js` 签名同步转发。
- **叙述量词「一张/一笔」**（NON_LEDGER_QUANTIFIER 加 `张|笔`）：「符合条件的有一张 ——」「准备一笔 6 元支出草稿」token 化成 1 后必判无证据；LEDGER_QUANTIFIER_NOUN 补「尾号|编号」——「一张，尾号 6001」的卡片数量断言仍受校验（既有用例钉住回归）。

### 验证

- 回放验收（`temp/ai-temp/session-7f79d795-20261121/`，真实回执+真实答复）：四轮被拦答复（5663/5665/5667/5669）修复后 unsupported 全部收敛到只剩 "6"——该 6 元是**用户历史原话里的金额**，按「用户原话不放大证据集」既有口径不进证据（模型侧说「这笔支出」可规避，回放 5667 的正文已自然避开）。
- 回归：`aiDomain7ReportEvidence.test.js` 新增 4 项（候选清单事实、叙述量词豁免与账务计数保留、候选外数字仍拒、跨轮金额口径），31/31 全绿；全量 `npx jest tests/unit` **6996 项 0 失败**（期间自查出并修复「张」豁免导致「一张，尾号 6001」数量断言逃逸的回归，用例钉住）。

### 边界与遗留

- 11-20 13:21「查不到」的根因是切库窗口读通道指错库，**今天引导后已自愈**——但建议负责人留意 `.env` 的 `AI_DB_NAME` 与 `DB_NAME` 必须同库（本次事故形态：写路径 live_dev、读路径旧库）。
- 候选 choices 只发布 tail/coverage/名称标签；候选里的金额类字段（如 fund 持仓额）未发布——真要引用应走 query_data 取数。
- 跨轮上下文金额（用户历史轮说过的金额）在 chat/query 轮不进证据，维持既有口径未放宽。

## 2026-11-21 支出走势图整轮校验失败：数字证据门 7/8 误判修复（会话 cb2cc83d 复现）

### 触发

负责人 2026-11-21 11:30 在财务助手问「查看我今年 4-6月的支出走势图」：取数正确（finance-monthly 4-6 月：17005.48 / 6644.73 / 5784.61，合计 29434.82 / 472 笔），但 3 轮正文全部被数字证据门拒绝，`maxProviderCalls=5` 预算耗尽抛 `AI_VALIDATION_EXHAUSTED`「本轮纠正已停止…数字仍缺少本轮可信证据」。取证 `ai_call_log` 5631-5646（turn 18c34b70），第一轮 unsupportedNumbers=`["4","10360.75","60.9","860.12","12.9","9811.61","5","1"]`，复现脚本逐 token 命中（`temp/ai-temp/session-cb2cc83d-20261121/`）。8 个数字里 7 个是系统误判，唯一真违规是纯派生的月均 9811.61（未走 calculate）。

### 根因与变更（全部带 `2026-11-21（cb2cc83d 复现）` 注释）

- **①月-月区间 dash 变体**（`chatNumericEvidence.js` maskDates）：「4–6月」的 en-dash 不在 `[-/]`，「6月」被按月份遮蔽后「4」落单。匹配核心 dash 集扩展 `[-/–—~～]`（en-dash/em-dash/波浪线）；边界断言保持 ASCII 集，「2026-11-01～11-16」里「～11-16」的短日期遮蔽不受影响（既有用例钉住）。
- **②顿号并列月份**（maskDates 新增）：「比 5、6月都少」里「6月」被遮蔽后「5」落单。`(?:\d{1,2}\s*[、,，]\s*)+\d{1,2}\s*月` 整段遮蔽；首项 lookbehind 排除 `[\d\-/.]`、结尾 lookahead 排除 `(?!\s*\d)`——防止 stripVerifiedShortDates 把「2026年6月1日至30日」还原成 ISO 后「30，6月」被误吞、破坏「2026-06-30」的完整日期遮蔽（rank 回归用例钉住）。
- **③叙述泛指「一个」**（`numberTokens`）：「一个值得注意的地方」的「一个」token 化成 1 后数字门必判无证据。非账务量词（条/个/次/位/种/项/款/套）的中文数量不进数字门（与语义门 isNonLedgerQuantity 同口径）；「一个账户」等账务计数仍产出 token 受语义门校验。
- **④方向词+正数 与 行级负值变化列等价**（`responseEvidence.js` directionalNumberEvidence）：数据集行级 `changeAmt/changePct` 是 `-10360.75/-60.9`，模型写「环比减少 10360.75 元/下降 60.9%」此前三重失配（只查 summary 字段不查行级、月序只认「5月比4月」不认「4月→5月」、只认单月 scope）。现支持：行级 changeAmt/changePct（行序前一行必须正是参照月，changeAmt 存在时须与两行金额差自洽，防冒充）；时间线月序（「A月比B月」比较序仍要求叙述序=日历序，反常表述拒绝）；多月区间数据集；口径回退（正文未提收入/支出时按数据集 filters.direction 唯一口径）；单字方向动词（再减/增/涨/升）与名词形态（降幅为/增幅为）；「环比 + 单月份」形态（参照月=该行前一展示月份）；「N 月」带空格写法。
- **⑤月-月区间不进短日期校验**（`queryDateProse.js` SHORT_DATE）：「4-6月」被短日期入口吞掉后行级匹配必失败 → prepared.unsupported → 整句 query.number。SHORT_DATE 加 `(?!\s*月)`；「4-6个月」数量区间仍由 maskDates 日历量遮蔽负责。

### 验证

- 复现回放：第一轮真实答复 unsupported 从 8 个降到只剩 `9811.61`（删掉月均后数字门全净）；第三轮真实答复+真实 calculate 回执 **valid=true 全过**——本轮修复下该会话不会耗尽。7 个措辞形态探针（减少/再减/降幅为/环比单月份/带空格月序/负号原样/顿号月份）全绿。
- 回归：`aiDomain7ReportEvidence.test.js` 新增 9 项（月-月区间与顿号月份、泛指「一个」、方向词等价与反常拒绝、真实第一/第三轮答复回放），27/27 全绿；全量 `npx jest tests/unit` **312 套 6979 项 0 失败**（期间发现并修复修复①/②的两个回归：`～11-16` 短日期遮蔽、`30，6月` 吞完整日期，均被既有/新增用例钉住）。
- 取证与复现物：`temp/ai-temp/session-cb2cc83d-20261121/`（reproduce.js / locate-tokens.js / 真实回执导出）。

### 边界与遗留

- 月均 9811.61 这类纯派生值仍必须走 calculate 或省略结论——证据口径未放宽，本次只消灭误判。
- 「一个+账务名词」（一个账户/一张卡）仍受数字门与语义门校验；「A月比B月减少」且 A<B 的方向错误表述仍被拒绝。
- 修只涉及判定层；API 重启后建议负责人复跑同一段对话确认实机表现。

## 2026-11-21 AI 只读账号自动引导：一次性管理员凭据 → 自动建号 → 自动删凭据（PLAN_AI_DB_ACCOUNT_BOOTSTRAP_20261121）

### 触发

负责人 2026-11-21 指令：「你在 AI_DB 上加两个参数呗 ROOT 账密；直接检测这个授权 拿到并且创建完成 直接删掉 env 里的 ROOT 账密」。
背景：前一日报「运行时从不建号」——`src/modules/ai/service/config.js:73-77` 只校验不建号，建号只存在于运维工具（要人显式敲命令）。项目已有先例：`src/init/index.js` 步骤 6 `cleanupEnvFile()` 在深度初始化后自动改写 `.env` 删掉一次性引导配置。

### 变更

- **新增两个环境变量**（`.env` / `.env.example` 同名，`.env` 中由程序引导后自动删除）：
  - `AI_DB_ROOT_USER`：建号用的数据库管理员账号（通常是 root），一次性引导用。
  - `AI_DB_ROOT_PASSWORD`：该管理员密码，一次性引导用。
- **新增 `src/common/config/aiReadTables.js`**：白名单**单一来源** —— `TABLES`(18 张业务表) / `forbidden`(5 张敏感表) / `parseGrantLine` / `evaluateReadGrants`。运行时引导与 `tools/ai-business-read-grants.js`、`tools/ai-db-account-provision.js` 全部改为从这里取，消灭「工具授一份、运行时按另一份校验」的漂移风险。
- **新增 `src/common/config/aiDbAccount.js`**：`ensureAiReadAccount` / `checkReadOnlyUsable` / `stripAdminCredentials` / `writeEnvFile`。
  - 就绪判定：用只读凭据实连，18 张业务表逐一 `SELECT 1 … LIMIT 0` 必须成功、5 张敏感表必须被拒。
  - 引导：用管理员连接建号（**账号已存在则只补授权，绝不改密码**）+ 授 18 表 + 回收敏感表授权 → 再用只读凭据实连验证 → 通过后按标记块整段（或按键值行）把管理员凭据从 `.env` 删除，并从 `process.env` 清除。
  - 账号 host 取 `SELECT USER()` 里服务端看到的客户端主机名 + `localhost`。
- **接线**：`app.js` 启动回调中（数据库连通性检查之后、init 之前）调用；`tools/env-check.js` 增加两个槽位的成对性校验与引导提示；`.env.example` 增加带 `# === AI_DB_ROOT bootstrap begin/end ===` 标记块的说明。
- **失败语义**：不就绪且无管理员凭据 → 只告警不阻塞启动（生产 `DB_*` 常为最小权限账号，不能因 AI 账号问题拖住整站）；有管理员凭据却失败 → **fail-fast 拒绝启动**，错误信息说明「未改动任何已存在的账号」。

### 验证

- **真库回归**（`temp/api-tools-oneoff/db-env-audit-20261120/bootstrap-regression.js`）：删掉 `ai_readonly@localhost` / `@127.0.0.1` → 跑引导 → `status: provisioned`、`accountCreated: true`、授 18 表、`verification.ready: true`；`.env` 里 `AI_DB_ROOT_USER` / `AI_DB_ROOT_PASSWORD` / 标记块**全部消失**（`envCleanMethod: marker`），其余键完好。
- 授权面：19 条（`USAGE` + 18 条 `SELECT`），**无任何写权限**；只读账号 18/18 业务表可读、5 张敏感表不可读。
- **幂等**：API 重启后日志 `🗄️ AI 只读账号已就绪（跳过引导）`，不再触碰数据库账号。
- 单测：新增 `tests/unit/aiDbAccountBootstrap.test.js`（13 项：`.env` 凭据剥离 3 项 / 授权评估 5 项 / 早退分支 3 项 / 键名约定 1 项 + 1 项）；`envCheck` + `aiDbAccountProvision` 共 37 项；全量 `npx jest tests/unit` **312 套 / 6967 项全绿**。
- `node tools/env-check.js --db` 通过（DB 与 AI_DB 双连接探活）；`--example` 模板覆盖源码 88 键。
- API 重启：停掉占用 7788 的旧实例（PID 14180）后干净重启，日志见 `temp/api-logs-archive/api-restart-20261121.log`。

### 边界与遗留

- 本机 `.env` 的管理员凭据**已被程序自动删除**（即当前 `.env` 里没有 `AI_DB_ROOT_*`）；日后账号被误删时，按 `ENV_SETUP.md` 的标记块写回两行再重启即可重新引导。
- 生产库未操作；生产 `DB_*` 若无 CREATE USER/GRANT 权限，引导会 fail-fast，需改用 `tools/ai-db-account-provision.js apply` 显式执行。
- 未触碰 AI 业务逻辑与运行时默认值；白名单内容与授权范围与此前完全一致（18 表 SELECT）。
- 计划文档：`../PLAN_AI_DB_ACCOUNT_BOOTSTRAP_20261121.md`（归档至 `../temp/ALL_PLAN_md/`）。