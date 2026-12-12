# 环境配置与接手启动

本仓库提交 `.env.example` 和配置检查工具；真实 `.env` 不入库。模板默认与 Web 配套：API `7788`、Web `5173`。`app.js` 无 PORT 时的历史回退为 `3001`，正常启动检查要求显式填写 PORT，避免误用回退端口。

## 首次启动

需要 Node.js 22.12+（或 24）、npm、MySQL 8。先进入本仓库根目录，安装依赖并复制模板；已有 `.env` 时只补缺项，保留原密码和密钥。

```powershell
npm install
Copy-Item .env.example .env  # 仅首次、.env 不存在时执行
```

必须确认这些值：

| 配置 | 本地模板 / 填写要求 |
|---|---|
| `NODE_ENV` / `PORT` | `development` / `7788`；生产改为 `production` |
| `DB_HOST` / `DB_PORT` / `DB_USER` / `DB_PASSWORD` / `DB_NAME` | 自己的 MySQL 连接；模板库名 `live`，密码允许为空但须与数据库一致 |
| `JWT_SECRET` | 至少 32 位随机串；生产拒绝占位值，开发会告警 |
| `FRONTEND_URL` | `http://localhost:5173`；只填来源地址，不加路径 |
| `TRUST_PROXY_HOPS` | 本地直连 `0`，前面一层 Nginx 填 `1` |
| `INIT_SKIP` / `INIT_ENABLE` | 日常为 `false` / `false`，启动执行增量迁移 |

生成一个新密钥，再写入 `.env` 的 `JWT_SECRET`（仅新部署）：

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

已存在的部署必须保留 `JWT_SECRET`、`SHARE_TOKEN_SECRET`、`FIELD_ENCRYPT_KEY` 及 RSA 持久化文件。字段加密密钥还用于保存 AI 接入商 Key、记忆和回执；直接换密钥会使已有密文无法解密。多实例共用一致密钥、数据库和 RSA 文件。

准备数据库：已有库保留数据，只跑日常增量迁移；新库先创建并导入 `mysql/live.sql`（见 README 的建库命令）。需要首次管理员时，在新库设 `INIT_ENABLE=true`、`INIT_SKIP=false` 并填写自己的 `INIT_ADMIN_USER/PASS/EMAIL`，不能沿用占位密码。深度初始化会备份并同步结构，完成后清理管理员配置、设置 `INIT_ENABLE=false` 和 `INIT_SKIP=true`；确认完成后把 `INIT_SKIP` 改回 `false`，以便以后更新时执行迁移。

```powershell
npm run env:check          # 检查配置与模板覆盖，不连接数据库
npm run env:check -- --db  # 再检查数据库连接，只执行 SELECT 1
npm run dev               # 启动时自动检查配置，再进行正常初始化/迁移
```

开发与生产入口 `npm run dev`、`npm start`、`node app.js` 都检查必填项、端口、地址、密钥与 AI 条件。错误只显示变量名和修复方式，退出后不启动服务；开发占位密钥会告警。`--db` 不建库、不迁移、不调用模型，也不代表完整业务权限验收。

## AI 配置

基础服务默认 `AI_MODE=disabled`，不需要 AI 只读账号即可启动。开启时设 `AI_MODE=deepseek`（兼容开关名，仍支持多接入商），并配齐 `AI_DB_HOST/PORT/NAME/USER/PASSWORD`。`AI_DB_NAME` 与 `DB_NAME` 必须指向同一账本；`AI_DB_USER` 使用独立只读账号，不能使用 root 或业务可写账号，按 `mysql/README.md` 的固定业务表范围授予 SELECT。

用户在「聊天设置 → AI 连接设置」填写接入商地址、模型和 Key，加密保存到 `ai_provider_profile`。旧 `AI_API_KEY`、`AI_BASE_URL`、`AI_MODEL`、`DEEPSEEK_API_KEY`、`DEEPSEEK_MODEL` 不用于用户聊天；仅复制这些旧 env 值不能完成 AI 配置。

额度、模型/工具次数、输出 Token、供应商超时、单轮超时：**本人设置 > 数据库 ai_config > env 回退**。模板中的回退值不等于已部署站点的实际额度；接手时需保留数据库配置。

2026-11-14 新增 `AI_V3_MAX_PROVIDER_CALLS`（可选，默认5，整数1～20）与 `AI_V3_MAX_TOOL_CALLS`（可选，默认8，整数1～50）；在「额度与超时」按本人保存，后续请求生效，模型设1直接最终化不能先取数。已有库应用 `mysql/migrations/018_consolidated_20261212.sql` 的 021 段；`INIT_SKIP=true` 时可定向执行 `node tools/ai-budget-settings-migrate.js <明确开发数据库名> --turn-call-limits`，只升级这两项，不需要为了本次更新启动无关迁移。新库结构已经包含两项。不能通过跳过环境校验解决模板遗漏；新增 env 名称必须同步 `.env.example`。

联网搜索的 `AI_SEARCH_BASE_URL/API_KEY/PROVIDER` 为可选站点代配，三项同时填写或全部留空；DeepSeek/智谱聊天连接可复用用户 Key，仍需用户明确开启并授权。`AI_SEARCH_ENGINE` 仅用于智谱。邮件 `EMAIL_*`、地图 `AMAP_KEY`/`IPINFO_TOKEN` 等服务配置可在基础启动后填写，未配置会影响对应功能。

## 环境配置模板的编排与必填口径（2026-11-20）

`.env` 与 `.env.example` 按同一顺序分 9 组编排，逐键一行作用说明：

| 组 | 内容 | 必填口径 |
|---|---|---|
| 1 | 启动门禁与初始化（`ENV_CHECK_SKIP` / `INIT_*`） | `INIT_ENABLE=true` 时 `INIT_ADMIN_*` 必填且密码非占位 |
| 2 | 服务器与网络（`NODE_ENV` / `PORT` / `FRONTEND_URL` / `TRUST_PROXY_HOPS`） | `NODE_ENV`、`PORT`、`FRONTEND_URL` 必填 |
| 3 | 数据库 · 业务主库（`DB_*`） | `DB_HOST/PORT/USER/NAME` 必填；`DB_PASSWORD` 可空 |
| 4 | 会话、令牌与字段加密（`JWT_*` / `SESSION_SECRET` / `*_SECRET` / `RSA_KEY_FILE`） | `JWT_SECRET` 必填；生产须 ≥32 位随机串 |
| 5 | 邮件（`EMAIL_*`） | 可选；不填仅相关功能不可用 |
| 6 | 地图与 IP 定位（`AMAP_KEY` / `IPINFO_TOKEN`） | 可选 |
| 7 | AI 接入（开关、凭据、只读数据源、预算超时、可选能力） | `AI_MODE=deepseek` 时 `AI_DB_*` 五项必填，且 `AI_DB_NAME` 必须等于 `DB_NAME` |
| 8 | 安全与风控（nonce / PIN / APP 签名 / CORS / 会话时长） | 全部可选，有安全默认值 |
| 9 | 其它可选槽位（分享跳转、分期扫描、历史兼容） | 全部可选 |

模板头部图例：`*`=必填（缺失则 `env-check` 报错、启动被拦）、`★`=生产必填（占位或不足 32 位随机串 → 生产拒绝启动）、留空=可选、条件必填=按开关触发。

守则：

- **真实密钥只放 `.env`**（已被 `api/.gitignore` 排除），模板里只留占位符；`node tools/env-check.js --example` 会校验模板是否覆盖源码用到的全部环境变量键（当前 88 个全覆盖）。
- 改完 `.env` **必须重启 API**：这些常量在进程启动时读取一次。
- `ENV_CHECK_SKIP=true` 会让启动闸门失效（配置错误被静默放过），只在排障时临时开；修好后改回 `false`。
- 密钥类变量不要复用同一字符串：`JWT_SECRET`（令牌）、`SHARE_TOKEN_SECRET`（分享链接，改了旧链接全失效）、`FIELD_ENCRYPT_KEY`（库内密文，改了要重握手）各自独立生成。

## AI 只读账号供给工具

**唯一性契约（2026-11-21）**：`AI_DB_USER` 是本项目**有且只有一个**的 AI 读账号，约定以 `ai` 开头（现网 `ai_readonly`）。
引导/配置检查/供给工具统一按同一契约判定：账号**不存在才建号**（且只建运行时来源 host 一个），已存在则绝不重复 CREATE，
只用 `.env` 的 `AI_DB_PASSWORD` 实连校验（MySQL 密码单向哈希不可反读，通过即视为账密已对齐；对不上时指路 rotate）。

`AI_DB_USER` 必须是**独立只读账号**，不能是 root 或业务可写账号。运行期还有系统设置里的**站点总开关**（`ai_config.mode`，动态免重启）：它只能把已启用的部署关掉，不能越过 `AI_MODE=disabled` 环境总闸。账号与密码的产生、授权、轮换和回收由 `tools/ai-db-account-provision.js` 承担（2026-11-20 起，不再手工建号）；**也可以让程序在启动时自动完成**（见下一节）。

### 自动引导（一次性管理员凭据）

不想手工敲命令时：在 `.env` 里临时填一次数据库管理员凭据，**重启 API** 即可。

```ini
# === AI_DB_ROOT bootstrap begin ===
AI_DB_ROOT_USER=root
AI_DB_ROOT_PASSWORD=你的管理员密码
# === AI_DB_ROOT bootstrap end ===
```

程序启动时的判定与行为：

| 情况 | 行为 |
|---|---|
| 只读账号已就绪（18 张业务表可读 + 5 张敏感表不可读） | 完全跳过（幂等），日志打印「AI 只读账号已就绪（跳过引导）」 |
| 不就绪 + 填了上面两项 | 自动建号 → 授 18 张业务表 SELECT → 用只读凭据实连验证 → **验证通过后自动把上面整段从 `.env` 删除**（并从进程环境清除），此后 `.env` 只留小权限只读凭据 |
| 不就绪 + 没填 | 只告警并给出修复命令，**不阻塞启动**（AI 查询会失败，站点其它功能正常） |
| 填了但引导失败（管理员密码错、权限不足等） | **拒绝启动**（fail-fast），错误信息带修复建议；不会改动任何已存在的账号 |

要点：

- 只读账号密码就是 `.env` 里已有的 `AI_DB_PASSWORD`，程序不生成、不打印任何密码。
- 账号已存在时**只补授权，绝不改它的密码**（避免覆盖运维改过的口令）。
- 授权范围固定为 18 张业务表的 SELECT（清单单一来源：`src/common/config/aiReadTables.js`），认证/设备/PII/附件表一律不可读。
- 管理员凭据只在首次引导那一次存在于 `.env`；账号日后被误删时，按上面这段写回再重启即可重新引导。
- 生产环境 `DB_*` 多为最小权限账号（无 CREATE USER/GRANT）→ 引导会 fail-fast；生产可改用 `tools/ai-db-account-provision.js apply` 显式执行。

### 手动供给工具（等价能力，供 CI/生产显式执行）

```powershell
# 只读盘点：账号是否存在、18 张业务表白名单缺口、其它库上的冗余授权
node tools/ai-db-account-provision.js plan

# 建号（不存在时）+ 授 18 张业务表 SELECT + 实连验证（敏感表必须被拒）
# 密码来源二选一：--password-env=<环境变量名> 或 --generate（本地随机生成，仅打印一次）
$env:AI_DB_PASSWORD = '<你的强密码>'
node tools/ai-db-account-provision.js apply --password-env=AI_DB_PASSWORD

# 轮换密码：新密码只打印一次，须同步 .env 的 AI_DB_PASSWORD 并重启 API
node tools/ai-db-account-provision.js rotate --generate

# 回收目标库以外的冗余授权（默认 dry-run，只打印；加 --apply 才执行）
node tools/ai-db-account-provision.js prune --apply
```

约束：

- 目标库必须与 `DB_NAME` 同一账本（与 `env:check` 同一口径），否则拒绝执行。
- 密码只允许来自环境变量、`--generate` 或交互式输入，**不接受命令行明文**；工具不写 `.env`、不落盘密码。
- `--host` 拒绝 `%`；`--role=writer` 必须显式给 `--write-db` 与 `--write-tables`（逐表，不授库级通配），默认只读。
- 工具只做 `CREATE USER` / `ALTER USER` / `GRANT` / `REVOKE`，不触碰业务表数据。
- 删库不会自动回收授权（MySQL 行为），删库后须跑一次 `prune --apply` 清理孤儿授权。

## 与 Web、生产配置对齐

| API 配置 | Web 配置 / 反向代理 |
|---|---|
| `PORT=7788` | `VITE_API_BASE_URL=http://localhost:7788`，不追加 `/api` |
| `FRONTEND_URL=http://localhost:5173` | `VITE_PORT=5173`、`VITE_SITE_URL=http://localhost:5173` |
| `/api/public` 文件路由 | `VITE_FILE_BASE_URL=http://localhost:7788/api/public` |
| 生产 `PORT=<实际端口>` | Nginx 所有 `proxy_pass` 使用同一端口；浏览器 `/api/v1` 与 `/api/public` 由反代转发 |
| 生产 `FRONTEND_URL=https://<自己的域名>` | Web 生产站点 URL 与文件 URL 使用自己的 HTTPS 地址或同源文件路径 |

API 只加载启动目录的 `.env`，系统/进程环境变量优先；不会因为 `NODE_ENV=production` 自动改读 `.env.production`。从仓库根目录启动。Web 则按 Vite mode 加载 `.env*`，以 Web 仓库 `ENV_SETUP.md` 为准。

Go 是独立实现，默认监听 `7777`（可用 PORT 覆盖），不提供当前 Node AI 功能；切换时用 Go 自己的模板并让 Web 指向实际端口。不要将 Node `.env` 整份覆盖到 Go。

## 后续更新

每次新增或改名环境变量，同一改动更新 `.env.example` 和本说明；新增可选项用注释列出默认值。运行 `npm run env:check:example` 检查源码里的 `process.env.NAME` / `env.NAME` 是否遗漏模板；真实环境再运行 `npm run env:check -- --db`。`INIT_ADMIN_*` 被初始化清理后、未启用的可选项缺省，均不要求补回全部模板值。

配置检查失败时先按变量名修正；数据库 `ER_BAD_DB_ERROR` 表示目标库不存在，`ER_ACCESS_DENIED_ERROR` 检查账号密码，`ECONNREFUSED` 检查 MySQL 服务及端口。迁移错误应修复数据库结构；`INIT_SKIP=true` / `INIT_STRICT=false` 会跳过或掩盖问题，不能作为接手启动方案。
