# 2026-11-24 变更记录（AI 同批次草稿卡滑动排版）

> 本文件只记 2026-11-24 的改动。当日早间的草稿卡滑动实现与撤销记录在 `CHANGELOG_2026-11-22.md` 的「追加/撤销（11-24）」段；本次是**另行封装重做**，不是恢复早间那版 `AssistantMessage.vue` 内联滑动。

## 一、同批次草稿卡改「滑动一行 + 底部编号」（方案 A）

负责人先在 HTML 预览（`temp/ai-draft-layout-preview-20261124/index.html`）中对比 A/B/C 三方案并拍板 A：与记账确认卡、续接卡同形态，一次看一张、左右滑或点 1 2 3 切换，**每张独立提交、不合并**。

| 文件 | 改动 |
|---|---|
| `web/src/components/ai/AiDraftBatch.vue`（新增） | 多张 `pendingDrafts` 的批次容器：批次头（同一批次 N 笔 / 已入账 x/N）→ 单行滑动 → 底部 1..N 编号 + 说明。单张直渲染 `AiDraftCard`，不渲染批次头/滑动/编号。手势在 `pointerdown` 时排除按钮、输入、下拉、链接、`[role=button]`，纵向手势不切换；卡片进入 `committed`/`discarded` 后自动切到下一张未处理卡（前向优先、无则回绕），索引随草稿增减回位 |
| `web/src/components/ai/AiDraftCard.vue` | 新增可选 `sequence` 序号徽章（仅批次模式传入；单张不渲染，原视觉与单卡行为不变） |
| `web/src/views/AI/assistant/components/AssistantMessage.vue` | `pendingDrafts` 的 `v-for` 直渲染改为 `<AiDraftBatch>` 接线；`updatePendingDraft`/`cardWorking` 事件与数据层不动 |
| `web/tests/aiDraftBatch.test.mjs`（新增） | 3 项：多张批次头/1·2·3 编号/序号徽章与单张直渲染；点编号与左右手势切换、交互控件与纵向手势不误触；终态自动切下一张及回绕 |
| `web/tests/aiAssistantUi.test.mjs`、`web/tests/aiReplyReveal.test.mjs` | harness 依赖映射/stub 列表补 `AiDraftBatch`（漏加会分别导致同步崩溃与异步 uncaughtException） |
| `web/package.json` | `test:ai` 清单加入 `tests/aiDraftBatch.test.mjs` |

**提交仍是单项**：`AiDraftCard` 继续自治调用 `actOnAiDraft` / `commitAiDraft`（按各自 `draft.id`），批次组件只做布局与索引，没有任何合并提交逻辑。

**边界**：不改 `pendingDrafts` 数据层、不改 V4 多笔拆续卡链路、不改续接卡（`AiPendingTransactionCard`）与确认卡（`AiCaptureCard`）；代码落地时未同步 APP WebView、未打 APK（后续按负责人「web 和 APP 同步」要求已补，见第四节）。

## 二、验证

- 新增 `aiDraftBatch` 3/3 全绿。
- 四套定向（aiDraftBatch + aiAssistantUi + aiReplyReveal + aiPendingTask）：**71/71 全绿**。
- web 全量 `npm run test:ai`：**657/657 全绿**（654 基线 + 新增 3），EXIT=0，日志 `temp/ai-draft-layout-preview-20261124/web-test-ai-full.log`。
- 前端未执行 `npm run build`（项目约定；实机/WebView 同步留待负责人要求）。
- HTML 预览在 390px 下 `scrollWidth=390` 无横向溢出；A 方案已实测「第 1 笔核对→仅 1 号变已核对，2/3 仍待核对」「入账只提交第 1 笔、批次进度 1/3 并自动切下一张」。

## 三、追溯

PLAN：`PLAN_AI_DRAFT_BATCH_SWIPER_20261124.md`（完成后归档到 `temp/ALL_PLAN_md/`）。预览与截图：`temp/ai-draft-layout-preview-20261124/`。
## 四、web / APP 产物同步（11-24 11:15–11:17，负责人要求「web 和 APP 同步」）

- **dev 查看端已确认**（两跳 curl）：5173 的 `AssistantMessage.vue` 编译模块已引用 `AiDraftBatch`（3 处），其 style 子模块含 `.draft-swiper/.draft-dots` 实际 CSS。dev 端刷新即生效，无需构建。
- **WebView 构建**：`npx vite build --config vite.config.webview-ai.js --mode webview` 3.26s → `temp/webview-ai-dist` **46 文件**（基准一致），index.html 11:15:51。
- **APP 同步**：删除重建 `APP/app/src/main/assets/ai` → 复制 dist 46 文件，index.html 11:16:14；`gradlew :app:assembleProdDebug` **BUILD SUCCESSFUL in 24s** → APK 11:16:49、**21,145,889B**。
- **APK 包内验收**：`assets/ai/index.html` 8701B、`assets/ai/assets/index-BI_Nb46c.js` 1,677,183B、`index-BMtmjRkv.css` 388,598B，均与 dist 同名同字节；CSS 内 `draft-swiper` **1 处**、JS 内「同一批次」**1 处**（新样式/文案确实入包）。
- **主站 dist**：`npm run build` EXIT=0 → `web/dist/index.html` 11:17:08，PWA precache 295 entries（10736.62 KiB）。
- **边界**：主站部署未执行——仓库无主站部署脚本，80 端口为 WAMP 默认页（与项目无关）；主站更新需负责人按现有部署方式投递 dist。真机安装/验收留负责人（adb 未连真机）。
## 五、作用点修正：确认卡多笔草稿才是「同一批次」（11-24 11:20 起负责人实抓 DOM 取证）

负责人反馈「web 没看到效果」并给出实抓 DOM（`temp/A-temp/财务助手.html`）：页面上 3 张对账卡分属 **3 条独立消息**（V4 记账确认卡确认后按笔拆出，历史恢复无续标），而第四节之前的批次只做在 `pendingDrafts`（续接补账累积）场景——对负责人页面零效果。修正：

| 文件 | 改动 |
|---|---|
| `useAssistantArtifacts.confirmCapture` | 多笔确认不再 splice 拆续卡消息，N 笔草稿全部并入首条消息 `entry.pendingDrafts`（`entry.draft` 仍为首笔，供版本对齐） |
| `updatePendingDraft` | 同步更新 `entry.draft`（id 相同且版本更新时），避免批次首笔旧版本残留 |
| `aiMessages.collapseAiDraftBatches`（新增） | 相邻「纯草稿卡」消息行折叠回首条 `pendingDrafts`；纯草稿=有 draft、无正文/无 proposal/候选/待补/续接/澄清/确认卡/OCR/证据/错误提示/续标；requestId 双方都存在且不同时不折（防跨轮误折）。V4 confirm 落库行 request_id 为 null（`append` 未传且 message 空 → turnId null），相邻即同批 |
| `aiBusinessHistory.restoreAiBusinessHistory` | 末尾 `collapseAiDraftBatches(collapseAiDraftCards(restored))`——历史刷新后同样呈现批次 |
| `AssistantMessage.vue` | `item.draft` 单卡渲染加 `!(item.pendingDrafts||[]).length` 条件，批次场景不重复渲染首笔 |
| 测试 | aiCaptureCard「确认动作」改批次断言（1 条消息、pendingDrafts=2、单笔不设批次）；aiAgent「远端等待气泡转多草稿」「挂起本地流同步 N 个持久草稿」两个用例改折叠断言（assistant 1 条 + pendingDrafts）；aiDraftBatch 新增折叠用例 1 项 |

**回归**：web 全量 `npm run test:ai` **658/658 全绿**（657 + 新增折叠用例），EXIT=0（日志 `temp/ai-draft-layout-preview-20261124/web-test-ai-full3.log`）。
**语义保持**：提交仍逐张独立（AiDraftCard 自治，无合并）；已入账/已取消卡折叠为一行、编号状态着色与自动切下一张不变；V3 `applyBusinessReply` 内存拆卡链路未动（候选卡与正文消息不受折叠影响），其历史行恢复后同样按批次呈现。
## 六、续接卡「确认续接原交易」同步适配批次 UI（负责人 11:41 实抓 `temp/A-temp/2` 提出）

`AiPendingTransactionCard` 从 11-22 朴素滑动形态升级为与确认卡/草稿批次统一的形态 A：

- **批次头**：多笔时「确认续接原交易 · N 笔」+ 副行「已确认 x/N · 逐笔确认，确认后继续下一笔」（单笔维持原标题+新副行），右侧状态徽章（等待确认/需要重新核验/待补充；全部确认后转绿 done 态）。
- **编号 dots 全量状态化**：从「剩余项序号（确认一笔少一个）」改为 **1..N 常驻**——已完成笔绿底（st-done）、当前笔主色实底（on）、待确认灰底；点已完成笔不动，点待确认笔跳到对应滑动页。滑动手势、剩余项渲染、`resume`/确认弹窗链路零改动。
- 附带发现：该快照里 3 条「这份草稿已过期或不存在」notice 系 11:20 确认的草稿超 15 分钟有效期后的正常恢复提示，非本轮改动缺陷。

**回归**：四套定向（aiPendingTask/aiAssistantUi/aiDraftBatch/aiCaptureCard）**61/61**；web 全量 **658/658 全绿** EXIT=0（`web-test-ai-full4.log`）。
**产物（11:55）**：WebView 46 文件清空重建（主 chunk `index-DzOpqmeT.js` 含「确认续接原交易」、CSS 含 `st-done`）→ assets 同步 → APK **11:55:24 / 21,145,889B**（BUILD SUCCESSFUL 20s）；主站 `web/dist` 11:55:51（`Assistant-Cstbhv0h.js`/`Assistant-CTrQNmro.css`）。dev 5173 热更即生效；真机安装与实机验收留负责人。PLAN_AI_PENDING_BATCH_UI_20261124 已归档。
## 七、「记账前核查」嵌入续接卡内（负责人 12:15 截图+原话：嵌入到确认并继续里，而不是单独弹出）

点「确认并继续这笔」后，记账前核查表单（拟登记金额/核验状态/收支方向/金额/日期/分类/资金账户/支付方式/备注/候选计数）原先在续接卡**下方另出一张独立卡**——负责人要求嵌入续接卡内部：

| 文件 | 改动 |
|---|---|
| `AssistantMessage.vue` | `AiFinancialCheckCard` 渲染移入 `AiPendingTransactionCard` 默认 slot（pending 卡可见时随卡渲染）；独立渲染条件收紧为 `financialInputOpen && !pendingTaskVisible`——修复「pendingTask 存在但卡不可见（closed/全部完成）时核查卡消失」边界（aiAssistantUi:164 用例暴露） |
| `AiPendingTransactionCard.vue` | 模板加 `<slot />`（滑动区下方、编号上方）；新增 `pending-check-slot` 样式（虚线上边框分隔）+ `:deep(.financial-card){margin-top:0;padding:0;border:0;background:transparent}` 让核查表单融入卡内，不再卡中卡 |

- 功能链路零改动：`resume` / `createFinancialDraft` / 候选计数 / 重新核验按钮全部保留；非 pending 场景（纯候选补齐）核查卡仍独立渲染。
- **回归**：四套定向 **61/61**（首跑暴露 164 用例边界即修）；web 全量 **658/658 全绿** EXIT=0（`web-test-ai-full5.log`）。
- **产物（12:26–12:28）**：WebView 46 文件清空重建（CSS 含 `pending-check-slot`）→ assets 同步 → APK **12:26:48 / 21,145,889B**（BUILD SUCCESSFUL 26s）；主站 `web/dist` 12:28:49（`Assistant-D02DZmAd.css`）。dev 5173 热更即生效。PLAN_AI_PENDING_CHECK_INLINE_20261124 已归档。
## 八、续接卡笔次内容样式微调（负责人 DOM 引用四条指令，13:15 产物）

负责人对 `AiPendingTransactionCard` 笔次内容提出四条微调：金额行**突出**、原话**减弱灰色小字**、「待补齐」**小红字**、确认按钮**右对齐**。实施：

- 金额行 `strong` 15px/650 + tabular-nums；原话 `remark` 9px tertiary 灰；「待补齐」`missing` 9px `--theme-danger-text`；按钮 `display:block;margin-left:auto;padding:6px 14px` 右对齐。
- **并行改动确认**：AiPendingTransactionCard 在 12:39 被并行会话改写为「核查卡 van-popup 底部弹层承载」（弹层头绑定笔次 + batch-progress 进度条 + formatAiMoney + closest/竖向位移手势 + 乐观 resume）；本轮样式微调基于该版本叠加，四套回归确认与 `AssistantMessage` 的 `:financial-open/:financial-error` 传递兼容、slot 渲染不受影响。
- **回归**：四套定向 **61/61**；web 全量 **658/658 全绿** EXIT=0（`web-test-ai-full6.log`）。
- **产物（13:09–13:16）**：WebView 46 文件（CSS 含微调样式）→ assets 同步 → APK 首次 13:09 失败（gradle `.tmp` binary store 瞬时锁，重试即过）→ **13:15:49 / 21,145,889B** BUILD SUCCESSFUL；主站 `web/dist` 13:16:13（`Assistant-CcV2lZe3.css`）。dev 5173 两跳验证 style 子模块已含全部微调样式。PLAN_AI_PENDING_ITEM_STYLE_20261124 已归档。
## 九、续接卡「请确认这是要继续记账…」提示删除（负责人 DOM 引用指令，13:19 产物）

负责人引用 `AiPendingTransactionCard` 笔次卡顶部 notice「请确认这是要继续记账的那笔交易，确认后可以补齐并生成待核对草稿。」指令**删掉**。已删该 `needsConfirmation` 分支文案；`expired`（自动续接时间已过）与普通（保留已提供的信息）两个分支保留，`v-else-if` 改 `v-if`。

- 全库仅源码一处引用，测试无断言；四套定向 **61/61** 全绿。
- dev 5173 编译输出验证：该文案 0 处、expired 分支 1 处。
- **产物（13:19–13:20）**：WebView 46 文件（主 chunk `index-C8lZEEH1.js` 文案已删）→ assets 同步 → APK **13:19:35 / 21,145,889B** BUILD SUCCESSFUL 22s；主站 `web/dist` 13:20:03。PLAN_AI_PENDING_NOTICE_REMOVE_20261124 已归档。
## 十、记账前核查卡表单重排（负责人 DOM 引用八条指令，13:28 产物）

负责人引用 `AiFinancialCheckCard`（scoped `data-v-c4db8c47`）DOM 逐项提出核查表单重排，实施：

| 指令 | 实施 |
|---|---|
| 「拟登记金额 / ¥3.80 一行 且 金额大字」 | `.facts` 由两列 grid 改为逐行 flex（dt 左灰字、dd 同行）；金额 17px/650 + tabular-nums |
| 「`<li>请选择资金账户</li>` 和 `<p class="source">依据本系统账本…</p>` 放一行」 | 新增 `check-meta` 容器：reasons 左、source 右，同行两端对齐 |
| 「六个字段行全部 左侧 label 对齐 右侧控件对齐宽度；不要一进一出」 | `.field-row .row-label` 固定宽 72px（所有 label 同起点），控件 `flex:1` 等宽右延 |
| 「锁定则灰色即可 无需打锁定tag」 | 三处「锁定」`<em>` 删除；锁定态仅保留 `is-locked` 灰色视觉（`fieldClass` 逻辑保留） |
| 「备注走两行：单独一行备注二字 + 独立 textarea（记得做字数limit）」 | `remark-row`：label 单行 + `textarea rows=2`（`maxlength=255` 保留，min-height 58px，resize 禁用） |
| 「`type=submit` 重新核验 放左侧」 | `.actions` 加 `spacer`：重新核验在左，主操作组靠右 |
| 「取消二字改为放弃草稿」 | 文案改「放弃草稿」（aiAssistantUi:649 用例断言同步） |

- 附带：编辑时误删的 readonly 过期提示行（`核验已过期，请重新核验…`）已当场恢复。
- **回归**：四套定向 **61/61**（首跑暴露「取消」文案断言即同步）；web 全量 **658/658 全绿** EXIT=0（`web-test-ai-full7.log`）。
- dev 5173 两跳验证：`check-meta`/`放弃草稿`/`remark-row`/`spacer` 均在编译输出，模板残留「锁定」0 处（仅源码注释）。
- **产物（13:26–13:28）**：WebView 46 文件（主 chunk `index-Q2L8Kj6h.js` 含「放弃草稿」、CSS 含 `check-meta`）→ assets 同步 → APK **13:28:25 / 21,145,889B** BUILD SUCCESSFUL 20s；主站 `web/dist` 13:28:51（`Assistant-CrSNfAIe.js`）。PLAN_AI_FINCHECK_REARRANGE_20261124 已归档。
## 十一、核查卡原因/时间/过期提示迁至底部 footnote 区 + 金额再放大（负责人 DOM 引用三条指令，13:34 产物）

负责人引用 `AiFinancialCheckCard`（scoped `data-v-c4db8c47`）DOM 提出三条调整：表单顶部 `check-meta`（「请选择资金账户」+「依据本系统账本 · 时间」）与「核验已过期，请重新核验；不会再次请求 AI。」搬到表单底部「本次只补账户、分类和支付方式…」footnote 的位置（顶部原位删掉）；`¥ 3.80` 再大些。实施：

- `AiFinancialCheckCard.vue`：editable（续接弹层）场景下 `check-meta` 与 stale 提示移入 form 底部 footnote 区顶部（「还需补齐…」之前）；readonly 场景（草稿卡资金核验行）用 `!editable` 分支保持原位，信息展示不丢。
- 金额 `.facts dd` 17px → **20px**（650/tabular 保持）。
- **回归**：四套定向 **61/61**；web 全量 **658/658 全绿** EXIT=0（`web-test-ai-full8.log`）。
- dev 5173 两跳验证：style 子模块含 `font-size:20px`。
- **产物（13:30–13:34）**：WebView 46 文件（CSS 含 20px）→ assets 同步 → APK **13:34:19 / 21,145,889B** BUILD SUCCESSFUL 23s；主站 `web/dist` 13:34:46。PLAN_AI_FINCHECK_META_FOOTER_20261124 已归档。
## 十二、核查卡 actions 按钮组移至「核验已过期」提示下方（负责人 DOM 引用指令，13:38 产物）

负责人引用 `AiFinancialCheckCard` DOM 指令：`.actions`（重新核验/放弃草稿/生成记账草稿）**放置在**「核验已过期，请重新核验；不会再次请求 AI。」提示**下面**。实施：

- `AiFinancialCheckCard.vue` 弹层表单底部顺序调整为：check-meta（原因提示 + 账本时间戳）→ stale（核验已过期…）→ **actions（重新核验 / spacer / 放弃草稿 / 生成记账草稿）** → footnote（还需补齐…）——过期提示与「重新核验」按钮就近，补充说明沉底。
- **回归**：四套定向 **61/61**；web 全量 **658/658 全绿** EXIT=0（`web-test-ai-full9.log`）。
- **产物（13:36–13:39）**：WebView 46 文件 → assets 同步 → APK **13:38:51 / 21,145,889B** BUILD SUCCESSFUL 23s；主站 `web/dist` 13:39:39。dev 5173 热更即生效；真机安装/实机验收留负责人。PLAN_AI_FINCHECK_ACTIONS_BOTTOM_20261124 已归档。
## 十三、核查卡「还需补齐…」footnote 删除（负责人 DOM 引用指令，14:55 产物）

负责人引用 `AiFinancialCheckCard`（scoped `data-v-c4db8c47`）DOM 指令：`<p class="footnote" role="status">还需补齐账户、分类。</p>` **去除**。已删除该行（弹层底部 actions 之后的 `v-if="missingFields.length"` footnote）；全库仅源码一处引用、测试无断言。

- **回归**：四套定向 **61/61**；web 全量 **658/658 全绿** EXIT=0（`web-test-ai-full10.log`）。
- dev 5173 编译输出验证：该文案 0 处。
- **产物（14:53–14:55）**：WebView 46 文件（主 chunk `index-DgPnVO9I.js` 该文案 0 处）→ assets 同步 → APK **14:55:14 / 21,145,889B** BUILD SUCCESSFUL 25s；主站 `web/dist` 14:55:52。dev 5173 热更即生效；真机安装/实机验收留负责人。PLAN_AI_FINCHECK_FOOTNOTE_REMOVE_20261124 已归档。
## 十四、核查卡 facts 主次结构优化（负责人 DOM 引用指令「想办法优化主次结构」，15:01 产物）

负责人引用 `AiFinancialCheckCard` facts DOM（拟登记金额 / 账本可用余额 / 不足金额 三组同级 20px 大字）要求优化主次层级。实施主次拆分：

- **主行** `facts.primary-fact`：`拟登记金额 ¥3.80` 独占一行——dt 10px 灰字，dd **24px/700** tabular 大字，视觉焦点。
- **次行** `facts.fact-sub`：`账本可用余额 ¥0.78 · 不足金额 ¥3.02` 一行 10px 小字并排（tertiary 标签 + secondary 值弱化）；不足金额 dd 用 warning 橙色小字保留风险提示。
- readonly 场景（草稿卡核验折叠行 shortFacts 摘要）不受影响。
- **回归**：四套定向 **61/61**；web 全量 **658/658 全绿** EXIT=0（`web-test-ai-full11.log`）。
- dev 5173 两跳验证：编译输出含 `primary-fact`/`fact-sub`/`shortfall`。
- **产物（14:58–15:01）**：WebView 46 文件（CSS 含 `primary-fact`）→ assets 同步 → APK **15:01:07 / 21,145,889B** BUILD SUCCESSFUL 23s；主站 `web/dist` 15:01:38。dev 5173 热更即生效；真机安装/实机验收留负责人。PLAN_AI_FINCHECK_FACTS_HIERARCHY_20261124 已归档。
## 十五、锁定场景隐藏「收支方向/金额/日期」字段行（负责人提出 facts 与表单信息冲突，15:11 产物）

负责人提问：待补弹层里 facts 主行已有大字「拟登记金额」，表单里又出现灰色锁定的收支方向/金额/日期行，是否冲突。裁定：**factsLocked 场景冲突成立**（disabled 行纯冗余）；可编辑场景不冲突（表单金额是输入源、facts 是核验快照）。实施：

- `AiFinancialCheckCard.vue`：三行字段加 `v-if="!factsLocked"`——续接/待补锁定场景不渲染（信息由 facts 主行 24px 大字承担），表单只留分类/资金账户/支付方式/备注等真正待补项；普通候选场景三行保留可编辑。
- `getAiTransactionFields(form)` 提交链路不受 UI 隐藏影响（form 值仍完整传入草稿创建）。
- 测试契约同步：aiAssistantUi:165 用例改断言「核查金额」input 不渲染、分类字段存在（两轮修正：`.fake-input` null 断言误伤合法的分类/账户按钮；无 check fixture 下 `/拟登记金额/` 不成立已去掉）。
- **回归**：四套定向 **61/61**；web 全量 **658/658 全绿** EXIT=0（`web-test-ai-full12.log`）。
- **产物（15:08–15:11）**：WebView 46 文件 → assets 同步 → APK **15:11:09 / 21,145,889B** BUILD SUCCESSFUL 19s；主站 `web/dist` 15:11:43。dev 5173 热更即生效；真机安装/实机验收留负责人。PLAN_AI_FINCHECK_LOCKED_HIDE_20261124 已归档。