# 2026-11-23 变更记录（AI 数据策略与补充绑定）

> 依据 `workflow.md` §12.2（负责人 21:48 五条指示）与 §12.3（#2 口径拍板）。本文件只记当日改动；
> 2026-11-22 的改动见 `CHANGELOG_2026-11-22.md`。

## 一、#2 币种口径（负责人拍板：没点名就 CNY，不猜）

**口径**：用户原话里没有点名外币 → 一律 CNY；模型自己写的币种与其证据一律作废（服务器填）。
用户点名了外币（美元/港币/…）→ **不改写**，交给既有策略判定（普通记账不支持外币会明确报错）。

**改动**：

| 文件 | 改动 |
|---|---|
| `api/src/modules/ai/service/semanticTaskPolicy.js` | 新增 `normalizeInterpretationCurrency(output)` + `foreignCurrencyIn(text)`：普通收支（非 `budget.create`）任务的 `currency` 由服务器填成 `{source:'CNY', basis:'CNY', decisionEvidence:<金额那轮的服务器锚定>}`；模型给的垃圾值（如 decisionEvidence 写成字符串）被丢弃；预算链完全不动 |
| `api/src/modules/ai/service/v3Service.js` | 解析模型输出后、schema 校验前调用该归一（`parseSingleJsonObject` → `normalizeInterpretationCurrency`） |

**为什么**：`currency.decisionEvidence` 是**语义任务契约**里的币种决策证据（为外币与预算折算设计），记账只有人民币却也被要求写它 → 弱模型写错就耗尽纠正轮（`interpretation.tasks[0].currency.decisionEvidence 应为对象` → `AI_VALIDATION_EXHAUSTED`）。

**回归**：`aiSemanticTaskSchema` 增 1 项（模型垃圾值被归一、点名外币不改写、预算链不动）→ 9/9 全绿。

## 二、#3 补充必须绑定到指定的那一笔

**事实**：点待补齐卡上某笔的按钮，本来就带 `itemIndex` 到 `/ai/v3/transaction/pending/resume`（那一条路本来就绑定到指定那一笔）；**缺口在"聊天里打字补充"**——服务器靠「方向+币种+来源轮+金额」去猜，两笔同方向就分不清。

**改动**：

| 文件 | 改动 |
|---|---|
| `api/src/modules/ai/service/pendingTransactions.js` | 新增 `resolvePendingItemIndex(task, message, explicitIndex)`：① 前端点的序号 ② 原话「第N笔」③ 原话「A/B/C + 收支方向」④ 原话里该笔的备注/分类名；**指认不出来返回 null（不猜）** |
| `api/src/modules/ai/service/v3Service.js` | 请求体新增 `pendingItemIndex`（0..2）；待补齐轮解析出目标笔后，把本轮补齐的字段**并进那一笔**的待补项（金额/方向/币种保持该笔原值，账户/分类/支付方式/日期取本轮补充），证据沿用该笔原始来源；金额不同视为"更正"而非"补充"，不并 |
| `web/src/.../useAssistantArtifacts.js`、`createAssistantState.js`、`useAssistantTurn.js`、`utils/api/ai.js` | 待补齐卡点某笔 → 记住该序号 → 下一轮聊天请求带上 `pendingItemIndex` |

**回归**：`aiPendingTransactions` 增 1 项（序号/序数/字母/备注四种指认 + 越界与指认不出都不猜）→ 34/34 全绿。

## 三、#4 数据集开放给 AI 看完整结构（内部索引仍然混淆）

**事实**：内部索引**早已**不外发（`analysisPreviews` 的字段白名单逐列过滤，`cardId`/`sort` 出站即丢，模型只用 `r_xxx` 候选柄）；但数据集的 `name` 是**别名优先**，而别名根本不在白名单里 → 模型看到的是"用户自取的别名"（常常无意义还撞名），看不到"银行·卡类型·尾号"。**问题不是给太少，是给错了字段。**

**改动**：

| 文件 | 改动 |
|---|---|
| `api/src/modules/ai/service/cardIdentity.js` | 新增 `withCardIdentity(row)`：在保留原有列的同时补上身份字段（name = 银行·卡类型·尾号） |
| `api/src/modules/ai/service/businessRead.js` | `card-cards` / `account-balances` 改用 `withCardIdentity`；新增 `alias`、`cardTypeName` 两列；提示词说明"name 是识别主键、alias 只作最后兜底" |
| `api/src/modules/ai/service/analysisPreviews.js` | 白名单加 `alias`、`cardTypeName`（card 与 account 两个域） |
| `api/src/modules/ai/service/datasetCapabilities.js` | `FILTER_FIELD_KEYS` 加 `alias`；`card-cards` / `account-balances` 的 filterFields 加 `alias`（能按别名过滤） |

**回归**：`aiBusinessRead` 增 1 项（两个数据集的 name 都是身份名、别名单独给出、白名单含 alias）→ 38/38 全绿。前端表格按 `dataset.columns` 动态渲染，无需改动。

## 四、#5 候选可按区间取到第 58 张

**事实**：此前是**两层窗口叠着**——工具 `limit` 默认 30/上限 50，候选 SQL 自己还有 `LIMIT 101`；81 张卡时目标卡可能落在窗口外 → 模型只能说"没找到"。

**改动**：

| 文件 | 改动 |
|---|---|
| `api/src/modules/ai/service/v3Tools.js` | `list_choices` 新增 `offset`（0..1000）、`limit` 上限 30→**200**；事实类候选按 `offset + limit` 开窗；字典类仍白名单完整给出；工具描述写明"先用 filter/bankName/cardType 收窄，收窄不了就 offset 翻页，回执 totalCount 是过滤后的总条数" |
| `api/src/modules/ai/service/businessRead.js` | 卡片候选 SQL 窗口 101 → **1000**（`CARD_CANDIDATE_LIMIT`）；超过 1000 张要求用筛选条件收窄（不做无上限全量） |
| `api/tests/fixtures/aiDatasetDefinitionsBefore.json` | 工具定义冻结基线同步（新描述 + 新参数） |

**回归**：`aiCandidateSelection` 增 1 项（300 张卡里 offset=57 取到第 58 张、回执 totalCount=300、按尾号收窄后 total=1）→ 40/40 全绿；`aiBusinessRead` 的"候选不得静默截断"断言改为 1001 张触发（窗口口径变更）。

## 五、本轮总回归

- api 定向：`aiSemanticTaskSchema` 9/9、`aiPendingTransactions` 34/34、`aiBusinessRead` 38/38、`aiCandidateSelection` 40/40、`aiGenericFullRangeRead` + `aiV3FilterReaderIntent` 101/101、`aiDatasetCapabilities` + `aiCardIdentity` + `aiV4ChatCapture` 全绿。
- web `npm run test:ai`：**654/654 全绿**（前端新增 `pendingItemIndex` 与 confirm 带 mode 两处；期间 `aiPendingTask` 曾因测试夹具缺 `pendingTargetIndex` 而红 2 项 → 补空值保护后恢复）。
- api 全量 `npm run test:ai`（最终代码）：**6786 项 / 8 套 34 项失败**，与既有「并行会话在途基线」逐套一致（基线记 39 项）→ **零新增失败**。

### 本轮自己制造的一次事故（留档）

新增的 `pendingTargetIndex` 变量作用域写错（声明在提案循环内层的嵌套块、使用在循环外层），导致**所有走提案路径的套件抛 `ReferenceError`**：一轮全量 22 套 173 项变红。修好作用域后回到基线（8 套 34 项）。
**教训**：改公共编排层（`v3Service`）后**必须跑全量**——定向套件只覆盖自己那条路径，看不见这类"所有路径一起挂"的事故。

## 七、实机 12:2x：`POST /ai/v4/capture/confirm` 失败（AI_SETTINGS_LOADING）

负责人报：`POST /api/v1/ai/v4/capture/confirm 500 49.667 ms - 111`（两次）。

### 7.1 定位方法（响应体字节数反推）

响应体只有 **111 字节**，而这个端点的错误体形如 `{"status":N,"error":{"code":...,"message":...}}` → 按字节数逐个候选反推：

| 候选响应体 | 字节数 |
|---|---|
| `{"status":500,"error":{"code":"AI_V4_ERROR","message":"内部错误"}}` | 70 |
| `{"status":503,"error":{"code":"AI_SETTINGS_LOADING","message":"AI 连接配置正在恢复，请稍后重试"}}` | **111 ← 命中** |
| `{"status":500,"error":{"code":"AI_V4_ERROR","message":"Cannot read properties of undefined (reading 'requireCoverage')"}}` | 121 |
| `{"status":500,"error":{"code":"AI_V4_ERROR","message":"prepareTransactionProposal is not a function"}}` | 102 |

→ 业务异常是 **`AI_SETTINGS_LOADING`（503）「AI 连接配置正在恢复，请稍后重试」**。

### 7.2 根因

连接设置（加密 Key + 模型）是**惰性暖机**的（`service/index.js: warmupSettings()` / `requireWarmupReady()`）：用户刚在设置里换过接入商与模型（当轮审计显示 `baseUrl=https://open.bigmodel.cn/api/paas/v4`、模型 `glm-5.3-flash`）时，设置还在重载；此时任何**读配置**的接口都会抛 `AI_SETTINGS_LOADING`。
`/ai/v4/capture/confirm` 此前只做 `requireAccess`（= 读配置）就往下走 → 点"确认"必然失败；正式路由的既有口径是**先 `await service.warmupSettings()` 再读配置**（如 `/ai/budget-settings`），本端点漏了这一步。

### 7.3 修复

| 文件 | 改动 |
|---|---|
| `api/src/modules/ai/v4/routes.js` | ① 端点开头 `await legacyService.warmupSettings?.()`（把瞬时态变成一次等待，与其它正式路由同口径）；② **失败与成功都写审计**（`phase='v4-capture'`、`toolName='confirm'`、状态/错误码/HTTP 状态）——此前该端点失败时全库无任何痕迹，只能靠响应体反推；③ 重复检测与字段未填齐两条早退路径也补审计 |
| `api/src/modules/ai/service/index.js` | `requireFinanceGrant` 用共享 `providerHost(config)` 取 host（`baseUrl` 不合法时不再抛 TypeError→500）；并注明调用方需先暖机 |
| `api/src/modules/ai/api/index.js` | 把 `callLog` 注入 V4 路由（审计落库） |

### 7.4 回归

- 新增 `api/tests/unit/aiV4CaptureConfirm.test.js` 3 项：① **先暖机再读配置**（顺序断言 `warmup → access → grant → candidates → draft`）；② **授权前置在读候选之前**（未授权时 executor 一次都没被调用 → 读不到本人卡清单）；③ **失败/成功都留审计**（失败断言 503 + `AI_SETTINGS_LOADING` + 审计行）。
- 定向：`aiV4CaptureConfirm` 3/3、`aiV4ChatCapture` 17/17。

### 7.5 实机状态（确认卡片本身是好的）

同一轮对话的卡片（消息 3018）内容正确：**3 笔**（17.35 / 72 / …），账户自动命中「建设银行·信用卡·尾号1016」，分类「买菜」自动命中，`status=open` —— 重启 API 后直接再点"确认"即可出草稿。

## 八、实机 15:5x~16:0x（APP 端）：confirm 仍 500 —— 上一轮只修到表层，真凶在**写路径**

负责人再报：`POST /api/v1/ai/v4/capture/confirm 500 54.850 ms - 111`（APP【确认生成草稿】），并问"哪里没对接上"。

### 8.1 这次为什么能一眼定位

上一轮补的**审计**立刻派上用场：`ai_call_log` 里 `phase='v4-capture' / toolName='confirm'` 两行 `status=error`，`response.message` 直接写着：

```
Cannot read properties of undefined (reading 'check')
```

——**不用再靠响应体字节数猜**了（有审计 = 有现场；上一轮没有审计时我只能靠 111 字节反推）。

### 8.2 三个真凶（同一轮暴露，互相独立）

| # | 问题 | 事实 | 修法 |
|---|---|---|---|
| ① | **写路径打的是 V3 内部函数** | 端点调 `legacyService.prepareTransactionProposal(userId, fields, { message, conversationId })`，而该函数签名是 `{ message, conversationId, budget }`，内部直接 `budget.check()` → `budget` 是 undefined → TypeError → 500。**这条写路径自 V4 上线起从未跑通过**（此前两次分别卡在回执与设置加载） | 改走**公开且已被 V3 待补齐/财务核查表单验证过**的本地草稿入口 `createLocalTransactionDraft`（资金核验 → 建候选 → 存草稿 → 落回执 → 挂原对话；入账仍走 `/ai/v3/drafts/:id/commit`） |
| ② | **授权口径依赖客户端的 `mode`** | 我上一轮让前端带 `mode` 来区分"会话级 operate"与"站点级 finance 域"；但 **APP 的安装包是旧的，不会带 `mode`** → 落到站点级口径 → 而该用户站点白名单 `domains=[]` → 必然 403。**"哪里没对接上"就是这里** | 口径改为**服务器权威**：服务端用 `peekSessionGrant(userId, conversationId)` 读该会话的会话级授权现状——有会话授权 → 按 `access='operate'` 校验；没有 → 按站点级白名单校验。客户端带不带 `mode` 都一样（APP 旧包也能用） |
| ③ | **重复点击会重复出草稿** | 端点自己生成请求号 → 每次点击都是新请求号 → 回执重放保护失效 | 端点接受"卡片级请求号"，按笔**确定性派生** uuid（`sha256(base:index)` → uuidv4 形态）；前端为每张卡片记住一个请求号（`entry.captureRequestId`）→ 同一张卡片重复点"确认"命中同一批请求号 → 不会重复出草稿 |

### 8.3 顺带查清的事实（授权现状）

- 该用户授权行：站点级 `domains=[]`（空 → 业务模式没有 finance 域授权）、会话级 15 条。
- 会话 `2410f380`（APP 那一轮）：`access=operate`，但 **providerHost 仍是旧接入商 `token.sensenova.cn`**（用户 15:41 授权，之后换了接入商到 `open.bigmodel.cn`）→ 换过接入商后，该会话的会话授权按既有规则**失效**，需要重新授权（与 V3 原链同一把尺子，服务端会明确报"AI 连接已更换，请重新确认数据授权白名单"）。
- 会话 `e9a2ca14`（web 那一轮）：`access=operate`、host 与当前接入商一致 → 授权这一关是通的。

### 8.4 回归

- `api/tests/unit/aiV4CaptureConfirm.test.js` 增至 **6 项**：① 先暖机再读配置；② 授权前置在读候选之前（未授权时数据库一次都没被查）；③ 失败/成功都留审计；④ **写路径走公开本地草稿入口**（不再调用需要 V3 budget 的内部函数）；⑤ **同一张卡片重复确认 → 请求号按笔稳定派生**（幂等，uuid 形态断言）；⑥ **授权口径按会话授权现状判定**（客户端无 `mode` 也走会话级口径）。
- 定向：`aiV4CaptureConfirm` 6/6、`aiV4ChatCapture` 17/17；web `npm run test:ai` **654/654 全绿**。
- api 全量：见本文件末尾当日汇总（对照基线 8 套 34 项并行在途失败）。

### 8.5 实机建议

1. 重启 API。
2. web 那一轮（会话 e9a2ca14，授权 host 与当前接入商一致）→ 直接点"确认"即可出草稿。
3. APP 那一轮（会话 2410f380）：若提示"AI 连接已更换，请重新确认数据授权白名单"，**在该会话里重新授权一次**即可（换过接入商后旧会话授权本就该失效，与 V3 原链一致）。

## 九、实机 16:0x：confirm 403 —— 授权失效（换了接入商）+ 前端拿不到授权卡

负责人再报：`POST /api/v1/ai/v4/capture/confirm 403 10.277 ms - 109`（会话 `e9a2ca14`，109 字节 = `{"status":403,"code":"AI_GRANT_REQUIRED","message":"需要你的授权后才能使用这项能力"}`）。

### 9.1 定位

审计里 `phase=v4-capture / tool=confirm` 的 error 行直接给出错误；再看授权行与当轮 provider：

| 事实 | 数值 |
|---|---|
| 最近一轮对话实际用的接入商（15:55:26，产出卡片的那轮） | **`token.sensenova.cn` / `sensenova-6.8-flash-lite`**（负责人换回去了） |
| 该会话的会话级授权（12:23 授予） | `access=operate`，**providerHost=`open.bigmodel.cn`** |
| 站点级白名单 | `domains=[]`（空 → 业务模式没有 finance 域授权） |

→ **接入商换了，会话授权还绑在旧接入商上 → host 不匹配 → 按既有规则拒绝（正确行为）**。问题在于：**前端拿不到授权卡**，用户只能看到 403 报错，卡死在"选不明白"的体验里。

### 9.2 修复（三处，构成"就地重新授权→自动重试"闭环）

| 文件 | 改动 |
|---|---|
| `api/src/modules/ai/v4/routes.js` | 错误体改**扁平形态**（`{status, code, message}` 同级——前端错误归一器只认同级字段，嵌套形态会让用户看到"请求失败（403）"而不是真实原因）；授权失败时带上 `authorizationRequest`（含 `access='operate'` 与过期时间） |
| `web/.../useAssistantAuthorization.js` | `openGrantDialog` 支持**卡片动作**的 `{ retryAction, authorizationRequest }`（此前只认轮次 entry）；授权成功后原样重试该动作 |
| `web/.../useAssistantArtifacts.js` | `confirmCapture` 捕获 `AI_GRANT_REQUIRED` / `AI_DOMAIN_NOT_GRANTED` → **就地弹授权卡**（按服务端给的 `access='operate'` 申请写入级档位）→ 授权成功自动重试确认 |

### 9.3 上一轮（APP 会话 2410f380）的写路径也已验证打通

同一份审计显示：APP 那轮（会话 `2410f380`）的 confirm 已经走到**资金核验**并返回 `409 AI_FINANCIAL_CHECK_BLOCKED`「信用账户额度、币种或账期配置异常，无法可靠核验」——**写路径本身已通**，被挡是那张信用卡（建设银行·信用卡·尾号1016）的**额度/币种/账期配置缺失**（数据问题，需在卡片入口补配置后重试）。

### 9.4 回归

- `aiV4CaptureConfirm` 增至 **7 项**（新增：授权失败带 authorizationRequest、错误体扁平形态断言）；定向 7/7 + `aiV4ChatCapture` 17/17；web **654/654**；api 全量见当日汇总（对照基线 8 套 34 项）。

### 9.5 实机验收

重启 API → web 那轮点"确认"→ **应弹出授权卡（写入级）** → 授权 → 自动重试 → 出草稿。APP 旧安装包不发 `mode` 也不影响（授权口径由服务端按会话现状判定）。

## 十、实机 16:5x：`AI_FINANCIAL_CHECK_BLOCKED`「信用账户额度、币种或账期配置异常」——核验范围口径 bug

### 10.1 取证（真库只读）

用户 20 张信用卡的配置完整度：

| 事实 | 数值 |
|---|---|
| 配置完好（CNY + 额度 + 账单日/还款日齐全） | **17 / 20** |
| **外币卡（`currency=USD`：大力神杯 / 环保卡副卡 / 浦发Visa / 南航副卡visa）** | **4 / 20** |
| 被使用的卡（建行正青春 尾号1016） | **配置完好 ✓**（额度 8000.00 / 账单日 18 / 还款日 7 / CNY） |

→ 核验逻辑 `creditAvailable` 扫描的是**用户全部信用卡**：**任何一张**外币卡都会触发 `CREDIT_CONFIG_INVALID`，把**所有** CNY 信用卡消费挡死。被使用的卡（1016）配置完好，是被无关外币卡**连坐**的。

且项目自己的口径就是「不同币种不能直接相加」——把 USD 卡的额度并进同一组 CNY 核验**本来就是错的**。

### 10.2 修复

`api/src/common/services/financialPreflight.js` 的 `creditAvailable`：核验范围改为「**被使用的卡 + 与它共享额度池的卡**」——

- 单卡（无共享池）→ 只核验被使用的卡；
- 共享池 → 池成员一起核验（池内其它卡的占用会吃掉本卡可用额度，这是必须的）；
- 被使用的卡自己配置不完整 → 文案指向该卡：「**这张信用卡的额度、币种或账期配置不完整，请先在卡片入口补齐**」（而不是泛泛的"配置异常"）；
- 外币卡（currency≠CNY）本身已被更早的 `ACCOUNT_CURRENCY_MISMATCH` 拦截（"AI 普通记账仅支持人民币，不自动换汇"），不受本轮影响。

### 10.3 回归

- 新增 `api/tests/unit/aiFinancialPreflightScope.test.js` **3 项**：① 外币卡不能连坐（其它卡是 USD → 配置完好的 CNY 卡核验通过，且核验 SQL 带 `id=?` 锚定）；② 被用卡自己配置不完整 → 指向该卡的文案；③ 共享池成员一起核验（SQL 带 `share_pool_id=?`）。
- 定向 3/3 全绿；api 全量见当日汇总（对照基线 8 套 34 项）。

### 10.4 实机验收

重启 API → 点"确认" → 资金核验应通过（1016 配置完好）→ 出草稿 → 核对 → 入账。

## 十一、实机验收口径

1. 重启 API。
2. **补充绑定**：在待补齐卡上点第二笔 → 在聊天里说「用招行卡付的」→ 这一笔的账户应被补上，**不会落到第一笔**；也可以直接在原话里说「第2笔用招行卡付的」「B支出用招行卡」「买鸭肉那笔用招行卡」。指认不出来时系统会**问一次**，不替你猜。
3. **候选全量**：问一张第 58 张开外的卡，模型应能先 `filter` 收窄、收窄不了就 `offset` 翻页取到，不再说"没找到"。
4. **数据集口径**：问「我有哪些卡」，模型看到的是「银行·卡类型·尾号」+ 别名列（不再只有别名）。
5. **币种**：说「买菜花了 3.8」不写币种 → 记 CNY；说「买了 20 美元的东西」→ 不静默按人民币记账，会明确报错/按既有外币策略处理。

## 十二、审计归档（workflow.md 链路复核，2026-11-23）

对 `workflow.md` 描述的对话内记账链路逐层复核（入口闸门 → 语义提取 → 服务器校验 → 候选 → confirm → 幂等 → 落库），查实 9 个实现层问题并修复。

### 12.1 入口与语义

| # | 发现 | 文件 | 修复 |
|---|---|---|---|
| 1 | V4 短路闸门只排除了预算/闲聊，没排除**特殊账务**（分期/退款/还款/购汇/提现…）→「分期买手机 3000 元」会被包成普通支出草稿，绕过 V3 的 `AI_ACTION_NOT_ALLOWED` 红线 | `api/src/modules/ai/service/v3Service.js` | 闸门加 `!SPECIAL_ACCOUNTING.test(request.message)`；这类请求留在 V3 明确拒绝 |
| 2 | `split.js`：裸四位金额被当卡号丢弃（「交房租 3500」少一笔）；`2026-11-22` / `10:30` 的数字被当金额；方向用小句子串定位（金额 `8` 命中 `3.8` 所在小句） | `api/src/modules/ai/v4/split.js`、`chatCapture.js` | 日期/时间/卡号掩码（保长度）；`clauseAt` 按字符索引；方向按金额序列对位 |
| 3 | `parse.js`：`new Date().toISOString()` 取「今天」→ Asia/Shanghai 00:00-08:00 错一天；模型只回 `[]` 时因 `indexOf('{') = -1` 解析失败 | `api/src/modules/ai/v4/parse.js` | 改用共享 `todayShanghai`；修正数组解析分支 |
| 4 | 币种归一只扫描模型写的 quote；用户说「20 美元」但模型漏引「美元」→ 被静默改成 CNY | `api/src/modules/ai/service/semanticTaskPolicy.js`、`v3Service.js` | `normalizeInterpretationCurrency(output, message)` 同时扫描本轮用户原话 |
| 5 | 待补齐补充合并硬写 `currency:'CNY'`，与函数注释「币种保持该笔原值」及「点名外币不改写」拍板相悖 | `api/src/modules/ai/service/v3Service.js` | 改为 `targetFields.currency ?? 'CNY'` |

### 12.2 confirm 端点与幂等

| # | 发现 | 文件 | 修复 |
|---|---|---|---|
| 6 | 重复检测 SQL 引用 `bus_ai_draft.is_deleted`（列不存在）与 `candidate_id`（列/表关系都不存在），每次抛错被 `.catch` 吞掉 → **从未生效**；若按字面修好还会误杀不同卡的合法同额消费 | `api/src/modules/ai/v4/routes.js` | 删除死代码；重复点击由「卡片请求号 + 按笔派生」在 `requestGuard` 层挡住 |
| 7 | 「字段未填齐」早退仍用嵌套 `error` 错误体，前端归一器读不到 code/message | `api/src/modules/ai/v4/routes.js` | 改扁平 `{status, code, message, missing}` |
| 8 | 本地草稿失败即写永久 tombstone（含拦截诊断 payload）→ 用户修好授权/卡片配置后再点同一张卡片永远 409「此请求已结束」 | `api/src/modules/ai/service/requestGuard.js`、`service/index.js`、`web/.../useAssistantArtifacts.js` | guard 对「local-draft + failed + provider_calls=0 + 未过期 + 无可恢复草稿」返回 `AI_LOCAL_DRAFT_RETRYABLE`；`createLocalTransactionDraft` 收到该码后 `clearLocalDraftFailure` 清掉零副作用回执并重跑一次。已落草稿的失败仍走回执恢复；前端请求号优先用 `captureId`（刷新/重登后仍是同一号） |

### 12.3 候选窗口

| # | 发现 | 文件 | 修复 |
|---|---|---|---|
| 9 | 超限护栏不可达：`businessRead` 卡片 `LIMIT 1000` 判 `>1000`、分类 `LIMIT 501` 判 `>501`，真实库最多返回等于上限的行 → 永不触发，静默截断；V4 `choices` 同类问题 | `api/src/modules/ai/service/businessRead.js`、`api/src/modules/ai/v4/choices.js` | SQL 统一取 `上限+1`（1001 / 502 / 101），超限真实报 `AI_SCOPE_TOO_LARGE` |

### 12.4 回归

- 定向：`aiV4ChatCapture` **20/20**、`aiV4CaptureConfirm` **8/8**、`aiRequestGuard` 全绿、`aiFinancialFinalReview` 全绿（含「失败回执清理后重试一次、重复点不重复出草稿」）；`aiBusinessRead` / `aiCardIdentity` / `aiSemanticTaskSchema` / `aiPendingTransactions` / `aiFinancialPreflightScope` / `aiCandidateSelection` / `aiGenericFullRangeRead` / `aiV3FilterReaderIntent` 全绿——合计 **378/378**。
- V3 编排套件（`aiV3Service` / `aiV3PendingAmountReplay` 等）15 项失败 = 既有并行在途基线（本文件 §五 已记录），逐项核对非本轮引入。
- api 全量：**6801 项 / 8 套 34 项失败 = 既有基线，零新增**；web `npm run test:ai` **654/654**。
- 文档：`workflow.md` §6/§7/§10 已按当前实现校正，并新增 §13 审计归档。

