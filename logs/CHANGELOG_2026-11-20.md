# CHANGELOG 2026-11-20

## 2026-11-20 12:20 AI webview 离线包重新打包移交 + prod debug APK
- 背景：assets/ai 产物（2026-11-15 17:54）落后 web 源码最新改动（2026-11-20 11:15，36 个文件，涉及 useAssistantTurn/AssistantMessage/aiBusinessHistory 等 AI 会话/渲染核心链路），判定过时。
- 变更：按 build-webview-ai.bat 链路重新构建 webview-ai 包（vite build --config vite.config.webview-ai.js --mode webview，2167 模块，46 文件）并移交 APP/app/src/main/assets/ai；随后 gradlew :app:assembleProdDebug 打 debug 包。
- 产物：APP/app/build/outputs/apk/prod/debug/app-prod-debug.apk（21,487,596 bytes，2026-11-20 12:20:26）；APK 内抽查 assets/ai/assets/auth-Ddxhy-ax.js、index-Dvd4c1vL.js 确认为本次新构建资产。
- 零源码变更：web/src、webview-ai、APP 工程代码均未修改，仅产物重建与移交。
- 证据：temp/api-logs-archive/webview-ai-rebuild-debug-20261120/evidence.md；PLAN：PLAN_WebviewAI_Rebuild_Debug_20261120.md（已归档 temp/ALL_PLAN_md）。
- 边界：真机/AVD 实测由负责人执行，本次不代做；release APK 未动（仍为 2026-11-03 旧产物）。

## 2026-11-20 AI 只读数据源归位 live_dev + AI 数据库账户供给自动化（PLAN_AI_DB_ACCOUNT_PROVISION_20261120）

### 背景与审计

- 负责人排查 `api/.env` 出现"两套数据库"配置：核实为**两条不同用途的连接线**——业务主库 `DB_*`（读写）与 AI 只读数据源 `AI_DB_*`（只读），并非同一配置重复。
- 但发现两处真实问题：① `AI_DB_NAME=live_mock_20261112` 与 `DB_NAME=live_dev` **不是同一账本**（违反 `ENV_SETUP.md` 与 `tools/env-check.js:85` 的同库口径，项目检查工具已报此错）；② 全仓 `api/` 无任何 `CREATE USER`，AI 只读账号与密码为**纯人工一次性创建**（`temp/ALL_PLAN_md/PLAN_AI_PROD_ROLLOUT.md:5` 明写「步骤0 的 CREATE USER 是唯一人工步骤」），不可复现、不可校验。
- 真库取证：`ai_readonly` 授权横跨 4 库（`live_dev` 18 表 + `ai_fullscene_20261107_dcd7fbe5` 18 表 + 库级 `live_ai_test` + 库级 `ai_fault_verify_20261106_7fcec62f`）。

### 变更 1：删除 mock 库并归位 AI 只读源

- 删除 `live_mock_20261112`。删除前校验回滚包 `temp/mock-databases/live_mock_20261112/database.sql` 的 SHA-256 与 `manifest.json#sqlSha256` **逐字一致**（`506e04a1…`），确保可原样还原；删除前后 `live_dev` 43 张表行数快照逐表一致（`live-dev-untouched: true`）。证据：`../temp/api-logs-archive/db-drop-live_mock_20261112-20261120/drop-evidence.json`。
- MySQL `DROP DATABASE` **不自动回收授权**，删除后残留 18 条孤儿授权（`GRANT SELECT ON live_mock_20261112.*`），已逐条 `REVOKE` 回收并复核为 0。
- `.env` 的 `AI_DB_NAME` 由 `live_mock_20261112` 改为 `live_dev`（负责人自行修改），AI 只读连接与业务主库同库；`ai_readonly` 在 `live_dev` 原已有 18 张业务表 SELECT，**无需新增授权**。

### 变更 2：新增 AI 数据库账户供给工具

- 新增 `api/tools/ai-db-account-provision.js`（四个子命令）：`plan`（只读盘点）/ `apply`（建号+授白名单+实连验证）/ `rotate`（密码轮换）/ `prune`（回收非目标库冗余授权，默认 dry-run）/ `drop`（删账号，须 `--yes`）。
- 口径固化：白名单与敏感表清单**复用** `tools/ai-business-read-grants.js` 导出的 `TABLES`(18) 与 `forbidden`(5)，杜绝两处漂移；同库门禁与 `tools/env-check.js:85` 一致（`AI_DB_NAME` 必须等于 `DB_NAME`，否则拒绝执行）；密码只允许来自 `--password-env=<环境变量>` / `--generate`（`crypto.randomBytes(32)`）/ 交互式输入，**不接受命令行明文**；`--host` 拒绝 `%`；`--role=writer` 必须显式给 `--write-db` + `--write-tables`（逐表，不授库级通配）。
- 自审修掉两处自身缺陷：`apply` 在账号已存在时曾误用 `.env` 里**别的账号**密码做实连验证（改为不猜密码，未显式提供则跳过实连只校验授权结构）；`verifyReadOnly` 曾把"敏感表可读"记入 `denied`（改为 `forbiddenReadable`/`forbiddenDenied` 分开统计，可读即违规）。

### 变更 3：模板与授权收口

- `.env.example` 补 `ENV_CHECK_SKIP` 槽位（此前 `.env` 有该键但模板缺失，`env-check` 报「尚未写入 .env.example」）；`npm run env:check -- --db` 现通过，输出 `DB 连接与 SELECT 1 通过` + `AI_DB 连接与 SELECT 1 通过`。
- `prune --apply` 回收 `ai_readonly` 在 3 个遗留测试库上的 **20 条**冗余授权；复核后该账号**只剩 `live_dev` 18 张业务表 SELECT**，无其它库授权、无写权限、敏感表不可达。

### 验证

- 单测新增 `api/tests/unit/aiDbAccountProvision.test.js`：**12 项全绿**（参数解析、门禁拒绝、授权解析、白名单盘点）。
- 真库回归用一次性探针账号 `ai_provision_probe` 跑完整链路：`apply` 建号+授 18 表+实连验证（readable 18 / forbiddenDenied 5 / forbiddenReadable 0 / hasWritePrivilege false）→ `plan` 18/18 → `rotate` 后旧密码失效（`oldPasswordStillWorks: false`）→ `drop` 清理 → `plan` 确认账号不存在。**探针账号已删除，未留下残留。**
- **AI 读账一致性**（`temp/api-tools-oneoff/db-env-audit-20261120/verify-ai-reads-live-dev.js`）：AI 只读连接（`ai_readonly@live_dev`）走 `readRepository.summary`，与**业务账号直查**（`root@live_dev`）用同一 `financeQueryMoney` 折人民币口径逐项比对 → `count=980 / income=52451.96 / expense=39718.64` **完全一致**（`一致: true`）。证明 AI 助手读到的就是网站这份账本。
- `node tools/env-check.js --db` 通过（DB 与 AI_DB 双连接探活）；`node tools/env-check.js --example` 通过；`envCheck` 单测 13/13；AI 单元回归 **280 套 / 6496 项全绿**。
- 回归脚本：`../temp/api-tools-oneoff/db-env-audit-20261120/`（`check-two-dbs.js`/`check-readonly-grants.js`/`drop-mock-db.js`/`revoke-orphan-grants.js`/`verify-ai-reads-live-dev.js`/`trace-ai-read-hang.js`）。

### 验证脚本自身的两个缺陷（已修，留作教训）

- **进程不退出＝看起来"卡死"**：首版 `verify-ai-reads-live-dev.js` 建了 `readRepository` 只读连接池却**没有 `repo.close()`**，mysql2 池的空闲连接占住事件循环 → node 进程永不退出（查询本身仅 236ms，数据早已算完）。已加 `repo.close()` + `process.exit(0)` + 20 秒看门狗。**遗留**：该脚本首版共留下 3 个挂死进程（PID 11860/26820/22728），已全部清理，当前 0 个残留。
- **对照口径写错导致假不一致**：站点侧直查最初用原始 `amount` 求和，AI 侧按 `financeQueryMoney` 做外币折人民币，差额 16.67/0.61 属口径差而非数据差；改为同口径 + 换用业务账号连接（避免"同账号自证"）后才得到 `一致: true`。

### 边界与遗留

- **API 无需为本次改动重启**：`.env` 最后修改 16:44:11，API 进程 7036 启动于 16:44:19（晚 8 秒）→ 运行中的实例已加载 `AI_DB_NAME=live_dev`，AI 只读池指向 live_dev。（若后续再改 `.env` 仍需重启。）
- **未轮换 `ai_readonly` 现有密码**（明文在 `.env`，已确认 `.env` 被 `api/.gitignore:41` 排除、不随 api 仓库提交）；轮换需负责人同步 `.env` 并重启 API，工具已就绪：`node tools/ai-db-account-provision.js rotate --generate`。
- 根目录 `D:\Code\live` 当前**无 `.git` 也无 `.gitignore`**（2026-11-03 重建的根仓库已不在），日后若在根目录重新 `git init && git add .`，`.env` 明文密钥将被带入版本库，建议补根级 `.gitignore`。
- 遗留库 `live_ai_test`、`ai_fullscene_20261107_dcd7fbe5`、`ai_fault_verify_20261106_7fcec62f` 本身未删除（仅其上的账号授权已回收），是否清理由负责人决定。
- 未触碰 `src/` 任何业务代码；未改 `ai_readonly` 的只读语义；生产库未操作。
- 计划文档：`../PLAN_AI_DB_ACCOUNT_PROVISION_20261120.md`（归档至 `../temp/ALL_PLAN_md/`）。
## 2026-11-20 遗留测试库清理 + API 环境配置编排重整（PLAN_API_ENV_REORG_20261120）

### 遗留测试库清理（负责人指令「3. 删」）

- 三个遗留库中**只有 `live_ai_test` 仍存在**：`ai_fullscene_20261107_dcd7fbe5` 与 `ai_fault_verify_20261106_7fcec62f` 早在 2026-11-11 就已删除，今天清掉的是它们在 `mysql.db` 里留下的**孤儿授权**（已于上一节随 `ai_readonly` 一并回收）。
- `live_ai_test` 是真库测试 harness 的隔离库（`tests/real/harness.js` 每轮 DROP/CREATE 重建，`tests/eval` 黄金评测亦固定写它），属可弃库。删除前用 mysqldump 导出全库 SQL（553,831 字节）到 `../temp/api-logs-archive/db-drop-live_ai_test-20261120/live_ai_test.sql` 作回滚保险；删除后核验：库已不存在、无任何账号残留指向它的授权、`live_dev` 43 张表行数快照前后一致。证据：`../temp/api-logs-archive/db-drop-live_ai_test-20261120/drop-evidence.json`。
- 未删：`live_dev`（业务库）、`live`（生产库）、`live_new` / `live_v1.0.0` / `live_nest_test` 等历史库（按需由负责人决定）。
### 环境配置编排重整（负责人指令「整理配置顺序和作用编排；同步 env.example 必填项一定要*」）

- `api/.env` 与 `api/.env.example` 按同一顺序重排为 9 组：启动门禁与初始化 → 服务器与网络 → 数据库（业务主库）→ 会话/令牌/字段加密 → 邮件 → 地图与 IP 定位 → AI 接入（7.1 开关与凭据 / 7.2 只读数据源 / 7.3 预算超时 / 7.4 可选能力 / 7.5 联网搜索）→ 安全与风控 → 其它可选槽位。**每个键补一行作用说明**，不改任何取值。
- `.env.example` 头部加图例：`*`=必填（缺失则 `env-check` 报错、启动被拦；当前 8 项：`NODE_ENV`/`PORT`/`DB_HOST`/`DB_PORT`/`DB_USER`/`DB_NAME`/`FRONTEND_URL`/`JWT_SECRET`）、`★`=生产必填（占位或不足 32 位随机串 → 生产拒绝启动）、留空=可选、条件必填=按开关触发（`AI_MODE=deepseek` 时的 `AI_DB_*`、`INIT_ENABLE=true` 时的 `INIT_ADMIN_*`）。
- 7.2 段落重写：把「为什么单独一条连接（模型驱动的查询通道，必须独立只读账号 + 只读事务）」「为什么必须同一个库（AI 要回答的就是这个网站的账，`AI_DB_NAME` 必须等于 `DB_NAME`）」「账号如何供给（`tools/ai-db-account-provision.js`）」写进注释，避免再被误读成重复配置。
- 保留历史决策痕迹：压测临时值 `AI_V3_DAILY_PROVIDER_CALLS=10000` 值不变，仅补注「压测结束请恢复 100」；`FRONTEND_URL=http://localhost:3000` 值不变，补注「本机 Web dev 实际 5173、vite 走 /api 代理不经 CORS」。

### 验证

- **值零漂移**：重排前后用 dotenv 逐键比对，旧 52 键 / 新 52 键，**无缺失、无新增**，唯一差异是刻意项 `ENV_CHECK_SKIP: true → false`（配置已修好，启动闸门恢复生效；需重启 API 才生效）。
- **编码**：两份文件均为 UTF-8 **无 BOM**（写入用 `UTF8Encoding($false)`，避免 dotenv 首行读不出键名）。
- `node tools/env-check.js --db` 通过（`DB 连接与 SELECT 1 通过` + `AI_DB 连接与 SELECT 1 通过`）；`node tools/env-check.js --example` 通过。
- **模板覆盖度**：源码 `app.js` + `src/**/*.js` 实际读取 **88 个**环境变量键，模板 **88/88 全覆盖**（`templateIssues` 强制校验，未覆盖即报错）。
- **密钥泄漏 0 条**：`DEEPSEEK_API_KEY` / `EMAIL_PASS` / `AMAP_KEY` / `IPINFO_TOKEN` / `AI_DB_PASSWORD` 的真实值均未出现在 `.env.example`。
- 回归：`npx jest tests/unit` **311 套 / 6955 项全绿**。
- 备份与证据：`../temp/api-logs-archive/env-reorg-20261120/`（`.env.before` / `.env.example.before`）。

### 边界与遗留

- 生产 `.env` 未整理（本机文件不入库）；根目录无 `.gitignore` 的风险按负责人指示本轮**不处理**；`ai_readonly` 密码轮换同样**本轮不处理**。
- 未触碰 `src/` 任何业务代码，未改任何运行时默认值。
- 计划文档：`../PLAN_API_ENV_REORG_20261120.md`（归档至 `../temp/ALL_PLAN_md/`）。