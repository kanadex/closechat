<!--
status: active
version: 0.1.0
stage: S1
summary: "配置开发环境，选择本地检查、隔离集成与归档验证命令。"
-->

# 03 PowerShell 与 CI

> **现行**（版本 `0.1.0`，阶段 S1）
>
> 从源码根运行 `pnpm run check` 时，先校验文档，再构建资源并检查插件、配置、类型、离线测试和浏览器契约。CI 沿用这条入口。只复核文档可直接运行 `pnpm run docs:check`，无需为每次文字调整启动浏览器。
>
> 正式前端与 MySQL、Redis、WebSocket 的联调另用隔离服务。离线用例通过只能说明它覆盖的输入与页面行为。预编译归档使用随包运维入口，以下源码命令需要开发工作区。

## 环境

使用 Node.js 22.18 至 24 和 pnpm 10.x，CI 使用 Node.js 24。除归档内命令外，在源码仓库根目录运行。仓库在 [.npmrc](../../.npmrc) 配镜像与有界重试。

```powershell
pnpm install --frozen-lockfile
```

## 开发启动报数据库结构待审阅

聊天和管理进程在启动 Vite 前检查必需结构。缺列时日志列出角色及字段，例如 `chat_refresh_sessions.login_ip`、`chat_refresh_sessions.last_seen_at`。首次启动遇到该错误会停止本次启动，不再自动重试。开发中热重载遇到相同错误时保留另一个健康进程。临时崩溃仍按原策略重试。

1. 在工作区根运行 `pnpm run db:plan`，检查目标库、每条变更和阻塞项。启动不会自动修改表结构。
2. 维护者确认备份并审核计划后，按下方命令传入本次摘要。若摘要已变化，重新审阅计划。
3. 运行 `pnpm run db:check`，核对各角色的 `add=0 blockers=0`。仅看到命令退出成功不足以判断缺列已补齐。
4. 重新执行 `pnpm run dev`。如果原开发进程仍在运行，先从它所在的终端按 Ctrl+C 停止。检查两个服务的 `/health/live` 和页面入口。

## 命令

2026-12-31，增加文档生成和只读检查两个入口（[`6731841`](https://github.com/kanadex/closechat/commit/6731841c24721bee2546adf7ec16bb9abbd6396f)）。编辑正文后可以先做只读检查，只有派生内容变化时才需重建。

主仓发布门禁 `pnpm run check` 首先执行 `pnpm run docs:check`，只读核对索引并运行文档测试。失败时门禁在贴纸构建前停止。只改文档时可单独运行 `pnpm run docs:check`。如索引过期，运行 `pnpm run docs:index` 重建并核对差异。提交前如何自动生成及处理部分暂存，见[文档维护指南](../reference/DOCUMENTATION.md)。

文档检查通过后，门禁依次构建贴纸、检查插件、环境模板、工作区和三个包的类型，再运行离线测试和浏览器夹具。真实数据库与浏览器业务链由 `pnpm run check:release` 或 CI 的 integration 任务执行，后者依赖 check 与 frontend 两个任务同时通过。

```powershell
# ---- 测试 ----
pnpm run test                 # 只跑全部离线测试（不连数据库、不开浏览器）
pnpm run typecheck            # api-server + ws-server + frontend 的无输出类型检查
pnpm run docs:check           # 只读核对文档索引、站内链接并运行文档测试
pnpm run docs:index           # 重建 Markdown 和 JSON 索引
pnpm run check                # 发布门禁，从文档检查到浏览器夹具契约
pnpm run check:server         # 服务端发布门禁：委托 check:api 与 check:ws
pnpm run check:api            # API 服务端类型与测试
pnpm run check:ws             # WebSocket 服务端类型与测试
pnpm run check:frontend       # 前端发布门禁：frontend 类型 + 前端测试
pnpm run check:browser        # 同一组夹具契约在 Chromium 与 WebKit 各跑一遍
pnpm run check:release        # check 加真实跨包集成
pnpm run test:server          # 只跑服务端与协议测试
pnpm run test:frontend        # 只跑前端测试
pnpm run test:integration     # 跨包集成；缺 CLOSECHAT_TEST_* 时直接报错，不再静默跳过
pnpm run test:local           # 一条命令：WSL 夹具 + 产物 + 全部检查 + 集成
pnpm run test:local -- --skip-offline   # 只跑集成
pnpm run test:local -- --no-wsl         # 不探测 WSL，缺 URL 直接报错

# ---- 环境与密钥 ----
pnpm run check:workspace      # 模板与环境契约（可离线）
pnpm run env:init             # 创建 .env 或补齐缺失键
pnpm run check:local          # 只读检查开发环境 .env
pnpm run secrets:init         # 生成本机密钥材料

# ---- 数据库（真源是 schema.ts）----
pnpm run db:plan              # 只读计划与摘要
pnpm run db:sync "--digest=<本次审阅的摘要>"   # 按审阅过的计划执行
pnpm run db:check             # 只读校验

# ---- 开发与构建 ----
pnpm run dev                  # 两个端口：聊天 17880、管理 17883
pnpm run dev:build            # 用已构建产物起同一对端口
pnpm run dev:frontend -- --target=<已有服务器>   # 仅前端：本地 Vite 页面，API/WS 代理到已有服务器
pnpm run build:server         # 编译后端到 packages/api-server/dist
pnpm run build:frontend       # 构建聊天与管理两个前端入口
pnpm run package              # 构建前后端后归档到 release/
pnpm run admin:reset-mfa -- <用户名> --confirm   # 清除验证器并撤销管理会话
```

## 在本机调试安装

要从下载开始，在临时单库中建表、创建根管理员并登录，请在仓库根目录运行 `pnpm -s run install:live --wizard`。输入 `exit` 或按 Ctrl+C 结束。工具要求和操作步骤见[从空库演练首次部署](CLI.md#从空库演练首次部署)。

从仓库根运行命令，按[本地试装](CLI.md#本地试装)选择源码或实际归档。需要使用其他目录、监听或端口时，先[核对环境变量](CLI.md#核对环境变量)。前者适合调整终端流程，后者可发现打包漏项、安装脚本和原生依赖问题。命令返回后用浏览器打开临时地址，主动关闭用 `pnpm cli setup --stop`。日常调试只用测试值。

```powershell
pnpm -s run install:dev
pnpm cli status
pnpm -s run install:package --dry-run
pnpm -s run install:download --all  # 已有本机归档时校验下载与回退
pnpm install:package --download   # 下载后直接试装
pnpm -s run test:install:package --cold  # 同版实包，含隐藏运行时后的联网初装与修复
pnpm cli --list
pnpm cli                         # 直接使用 clct 或 closechat，exit 退出
```

[安装后的命令调试](CLI.md#在开发机调试安装后的命令)说明如何固定试装实例。要用临时账号完整操作两端，在确认专用测试库可以重建后执行 `pnpm install:live`，见[联调真实聊天与管理服务](CLI.md#联调真实聊天与管理服务)。

`pnpm run test:install` 走离线命令测试。构建管理页面并安装 Playwright Chromium 后运行 `pnpm run test:install:browser`，Windows 已安装 Edge 时可在本次会话设 `$env:CLOSECHAT_TEST_BROWSER_CHANNEL='msedge'`。制品检查用 `pnpm run test:install:package <归档路径>`。加 `--cold` 可复现平台任务中的环境补齐。仅测预检和校验失败时用 `pnpm -s run install:download --cold`。这三类检查分别接入主仓门禁、CI 集成任务和各平台打包任务。

## 开发服务器（一条命令）

```powershell
pnpm run dev
```

两个进程、两个端口，开发态与生产态同一套拓扑：

| 入口 | 地址 | 提供的内容 |
| --- | --- | --- |
| 聊天 | <http://127.0.0.1:17880/> | 页面（Vite 同进程内托管，含热更新）、`/api/v1`、`/ws` |
| 管理 | <http://127.0.0.1:17883/admin/> | 管理页面（同进程热更新）、`/admin/api/v1` |

页面与 API 同源同端口：不存在第二个页面地址，也不存在只有 API、没有 React 404 的"裸端口"。
Vite 以 middleware 模式挂在对应进程里，热更新走该端口自己的 HTTP 服务器，因此不额外占用任何端口。
端口由 `.env` 的 `CLOSECHAT_DEV_HTTP_PORT` 与 `CLOSECHAT_DEV_ADMIN_PORT` 决定，
`scripts/dev.mjs` 启动前回收上次残留的自身实例；端口被其他程序占用会直接报错退出，不会静默换端口。

改前端即热更新（实测聊天 113–116 ms、管理 127–135 ms，且不整页重载）；改 `packages/api-server`、
`packages/ws-server` 或 `packages/shared` 会重启对应进程（实测约 3.4 s）。一个进程崩溃不影响另一个，
修好源码后自动恢复；不会因为保存了半句话就把整套开发栈带走。

管理服务首次启动时在交互终端显示一次性初始化令牌。需要再次查看时，在源码工作区根目录运行 `node packages/api-server/src/operations/cli.ts admin token`。令牌有效期 60 分钟。

接近生产的静态检查用 `pnpm run dev:build`（等价于 `--serve-built`）：先构建，再由同一对端口提供产物。
`--check` 只做端口回收，`--dry-run` 只打印计划。

### 仅前端改动：代理到已有服务器

将下面的示例域名替换成获准使用的独立开发服务地址。只改前端时不需要本机数据库。Vite 单独监听 `127.0.0.1`，把 `/api` 与 WS 路径代理到已有服务器。

```powershell
pnpm run dev:frontend -- --target=https://chat.example.org
```

- 页面在 <http://127.0.0.1:17880/>（`--port` 可改），热更新来自本地 Vite；登录、设备握手与 WS 都由目标服务器处理，请求会读写目标实例的真实数据，请使用隔离开发实例和测试账号。
- 代理把发往目标的 `Origin`/`Host` 改写成目标 origin（`--origin` 可覆盖，例如目标是独立公网域名时），并把本地响应里 `Set-Cookie` 的 `Secure` 去掉，让刷新 Cookie 能在本机 http 上保存。`--insecure` 接受 https 目标的自签证书。
- 只用于前端改动；后端改动仍用 `pnpm run dev`。`--target` 必须只写到 origin，不能带路径；WS 路径用 `--ws-path` 覆盖（同时传给前端）。

### 让内网其他设备访问

开发模板将两个监听地址设为 `0.0.0.0`。只在本机调试时将 `CLOSECHAT_HOST` 和 `CLOSECHAT_ADMIN_HOST` 都设为 `127.0.0.1`。跨设备调试优先让受控 HTTPS 代理访问聊天回环端口，管理端保持私有。不要为了调试手机同时开放两个应用端口。

```powershell
Get-NetIPAddress -AddressFamily IPv4
Get-NetTCPConnection -State Listen | Where-Object LocalPort -In 17880,17883
```

端口按开发配置替换。核对监听地址、代理回源、证书和防火墙范围。由另一台设备打开实际聊天 HTTPS 地址并验证 WS、登录和收发，避免把本机可达当成跨设备验收。

### 开发栈验收

从仓库执行下列检查，另在两个浏览器页面验证热更新。独立归档的启动检查见下一节。

```powershell
Invoke-WebRequest http://127.0.0.1:17880/health/live
Invoke-WebRequest http://127.0.0.1:17883/health/live
```

分别确认两个监听者身份、页面与 Vite 热更新同源、API 路径正确。已获准的 WS 来源应能升级，未获准来源应被拒绝。修改两个前端入口时只更新对应页面，改后端时检查进程重启与恢复。故障隔离在独立开发实例上验证，记录实测环境与耗时。

## 构建与发布包

2026-12-06，将持续检查、平台打包和发布拆成三条工作流（[`3fb1614`](https://github.com/kanadex/closechat/commit/3fb1614a4744c58030e50caafefb7adaf6d0518b)）。排查一份归档时，从构建该平台的任务查起，发行任务负责汇总对应版本。

CI 在 `.github/workflows/ci.yml`。`check` 安装 Chromium 和 WebKit 后运行主仓的 `pnpm run check`，每次工作流只在这里检查一次文档。`frontend` 做双入口与后端构建并上传产物，`integration` 依赖这两个任务，使用隔离 MySQL、Redis、MinIO 与 Chromium 跑真实浏览器业务链。`stickers` 单独验证贴纸制作套件和各个贴纸包。

任意分支的 push 和拉取请求都会触发 `ci.yml` 与 [`package.yml`](../../.github/workflows/package.yml)。前者跑 4 个检查任务，后者并行构建和验收 Linux、Windows、macOS 归档。Linux 归档通过并上传后，`Installed chat and admin` 下载同一份归档，在独立 MySQL、Redis 中执行 `pnpm -s run install:live --smoke`。Windows 和 macOS 排队或失败都不影响这项联调。若联调显示 `Skipped`，先查看 `archive (linux)` 的结果。

`package.yml` 同时支持 `workflow_dispatch` 手动触发与 `workflow_call` 复用。`release.yml` 校验标签后复用两条工作流，CI、三平台归档和安装联调全部通过后才会生成[发行草稿](RELEASING.md)。

本地构建：

```powershell
pnpm run build:server                   # 只编译后端：源 → packages/api-server/dist
pnpm run build:frontend                 # 只构建聊天与管理前端
pnpm run package                        # 当前平台：构建后端与前端 → 组装 → 归档
pnpm run package -- --platform linux    # 指定平台（linux / macos / windows）
pnpm run package -- --skip-build        # 复用前后端产物，配置命令仍重新编译
node scripts/check-package.mjs windows  # 验证标准路径下的 Windows 包，也可传完整归档路径
```

产物落在 `release/`：

```text
release/closechat-<版本>-<平台>.tar.gz      linux 与 macos
release/closechat-<版本>-<平台>.zip         windows

归档根就是部署根，解压后直接得到：

  packages/api-server/dist                     聊天、管理、结构命令的已编译 JS
  packages/frontend/dist、dist-admin            已构建页面
  pnpm-workspace.yaml、pnpm-lock.yaml、.npmrc
  .env.example
  start.sh / start.command / start.cmd          聊天入口（三个平台）
  admin.sh / admin.command / admin.cmd          管理端入口
  scripts/                                    配置、密钥工具与建库 SQL
```

归档里不再套一层同版本目录：解压后在该目录配置并启动，不会出现 `closechat-0.1.0-linux/closechat-0.1.0-linux` 这种多一层的路径。

后端在打包时由 esbuild 编译为 ESM 包：`@closechat/shared` 与 `@closechat/ws-server` 内联进产物，
npm 依赖（含原生 `argon2`、`sharp`）保持外部，由目标机安装。开发环境仍直接运行 TypeScript 源码。

归档不含 `node_modules`。原生模块在目标机按平台安装。部署阶段运行 `pnpm run deps:ensure`，然后用 `pnpm run deps:check` 只读复核。首次运行、覆盖升级和直接启动 Node 的行为见 [Ubuntu 部署](07-UBUNTU-DEPLOYMENT.md)。

| 发布包命令 | 运行条件 |
| --- | --- |
| `env:init`、`env:example`、`check:env`、`secrets:init` | 只用 Node 内置模块，不依赖源码或安装目录 |
| `deps:ensure`、`deps:check` | 发布包专用，分别负责按需安装和只读检查 |
| `start`、`admin`、`db:plan`、`db:check`、`db:sync`、`admin:reset-mfa` | 先检查生产依赖，再把参数交给已编译入口 |

以上命令从发布根或 `packages/api-server` 执行均指向发布根。开发、构建、插件制作、测试及要求源码目录和开发配置的 `check:workspace`、`check:local` 留在源码仓库。

`package.yml` 与 `release.yml` 在上传前都运行 `scripts/check-package.mjs`。它在独立临时目录解压归档，用真实 pnpm 安装，验证配置补齐、密钥保留、聊天和管理并发首启、保留旧依赖升级、入口丢失、普通重启、冻结锁文件失败及运维命令参数。测试故意缺少生产配置或指定无效数据库布局，不连接数据库、不执行 DDL。可用 `pnpm run package -- --isolated` 在 `release/verify-*/` 单独打包，再把输出路径传给检查脚本。

## 部署环境和开发环境

开发、集成与生产使用各自的连接和凭据。开发连接由本机配置决定，集成测试只允许下文的固定回环夹具。使用发布包请按 [Ubuntu 安装与升级](07-UBUNTU-DEPLOYMENT.md) 核对服务身份、监听地址和备份。

## 常见阻塞与处置

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| 缺少 `SSL_CA_FILE` | 非回环连接没有可信 CA | 配置该连接的 CA 并核对证书身份。显式设置 `TLS=off` 会关闭校验并告警，不用于生产排障 |
| 缺少 `CLOSECHAT_KEY_DB_*` | 解析器选择了分库布局 | 核对实际布局，分库补齐各角色配置，单库显式写 `CLOSECHAT_DB_LAYOUT=single` |
| 缺少 `CLOSECHAT_DB_MYSQL_DATABASE` | 未指定目标库 | 填入该开发实例的真实库名。升级时先确认原库，不要换成示例库名 |
| `Access denied` | 登录身份、来源或库权限不匹配 | 用对应账号核对当前库和授权。结构同步不会创建用户或授予权限 |
| `Unsupported engine` | Node 版本不在支持范围 | 检查终端和进程管理器实际使用的 Node 路径和版本 |

## 源码工作区首次启动顺序

先按[数据库运维](05-DATABASE-OPERATIONS.md)准备独立开发库和 Redis。下列命令只用于源码环境。

```powershell
pnpm install --frozen-lockfile
pnpm run env:init
# 编辑 .env，填写开发库名、连接凭据和 Redis 地址，确认两端的监听范围
pnpm run check:local
pnpm run secrets:init
pnpm run db:plan
```

核对目标、待应用 SQL 和摘要。有新增结构时先备份并按[结构同步步骤](05-DATABASE-OPERATIONS.md)处理阻断项和审阅。已就绪的实例跳过同步。

```powershell
pnpm run db:check
pnpm run dev
```

## 注册第一个账号

在开发管理页完成根账号初始化。进入“邀请码”创建限次邀请码，在聊天入口注册。核对邀请码使用次数、用户列表与管理审计，避免用手写 SQL 绕过授权和审计。无法访问管理页时先排查管理监听与初始化状态，验证器丢失按[恢复步骤](06-ADMIN-CONSOLE.md)处理。

## 管理端

开发阶段不用单独起管理端：`pnpm run dev` 已经让 17883 同时提供管理页面、管理 API 与热更新，
入口就是 <http://127.0.0.1:17883/admin/>，没有第二个页面地址，也不会出现只有 API 的裸端口。

根账号未初始化时，管理进程在交互终端显示一次性初始化令牌并写入 `.local/admin-bootstrap.txt`（60 分钟内有效、用后即焚）。
用它在页面完成根管理员初始化（口令 + 绑定验证器），之后邀请码、用户状态、授权与审计都在管理端操作，
不再手写 SQL。管理端与聊天端端口、会话、页面产物完全分离。

源码环境下单独验证管理端静态构建可运行以下命令。发布包直接运行 `pnpm run admin`。

```powershell
pnpm --filter @closechat/frontend build:admin          # 产物在 packages/frontend/dist-admin
$env:CLOSECHAT_ADMIN_WEB_ROOT=(Join-Path (Get-Location) 'packages\frontend\dist-admin')
node packages/api-server/src/admin/admin-server.ts      # 127.0.0.1:17883，直接提供 dist-admin
```

## 集成测试（需真实服务）

本地完整验证运行 `pnpm run test:local`。脚本先校验夹具参数，再调用 `pnpm run check`，要求 WebKit 可用。门禁失败时停止，不会启动 WSL 或重建测试库。通过后自动发现本机 WSL 发行版（可用 `CLOSECHAT_TEST_WSL_DISTRO` 指定），启动 MySQL 与 Redis。冷启动时最多轮询约 15 秒确认 MySQL 套接字就绪，再检查两个回环端口。通过后重建三个测试库、按需重建前端产物，再把 `CLOSECHAT_TEST_*` 传给集成用例。已经自行提供四个 URL 时直接用，不再碰 WSL。`--skip-offline` 只跑集成，`--no-wsl` 在缺 URL 时直接报错而不探测 WSL。

[本地脚本](../../scripts/test-local.mjs)在连接前校验四个 URL 是否齐全、协议、回环地址、指定库名与路径，拒绝额外查询参数和片段。只设置浏览器开关不算已配置数据库。隔离集成会重建测试库，禁止与使用同一组库的其他测试并行。

[前端构建入口](../../scripts/build/build-frontend.mjs)默认按顺序构建聊天、管理两个入口，逐一核验 HTML 引用的主脚本存在且非空。隔离服务只使用聊天产物。[本地测试入口](../../scripts/test-local.mjs)校验前端、共享源码、插件装载器、入口配置、包清单、锁文件、构建脚本与聊天产物的内容摘要。只有输入和产物两项均与上次本地测试记录一致才复用，否则调用同一脚本的 `--chat` 模式。构建前后若输入变化则终止测试，保存文件后重新运行。摘要记录仅存于 `.local/test-client.sha256`，缺失会重新构建，不能用入口时间推断异步分块已更新。若手工删过 assets、更新过依赖或切换分支后时间戳失真，用 `node scripts/build/build-frontend.mjs --chat` 重建聊天产物。不要清理账号数据、数据库或其他入口。

验证贴纸桶路径时，按 [CI 的隔离 S3 步骤](../../.github/workflows/ci.yml)准备空的临时 MinIO、两个测试桶和浏览器跨域策略。仅在测试进程设置 `CLOSECHAT_TEST_S3_ENDPOINT=http://127.0.0.1:9000`，再运行 `pnpm run test:local`。测试结束关闭临时实例。禁止指向部署桶。

[浏览器集成](../../packages/api-server/tests/chat.browser-fixture.ts)只拦截当前页面的包封面签名读取，核对该项的密文摘要出现在鉴权中继中。动画原件应直读成功，摘要不得出现在中继中。无桶时两者均走中继。另开设置页重新授权后，同一贴纸两种变体都不应再次下载。失败时依次核对是否配置了隔离桶、签名请求是否到达、直读响应与中继摘要是否对应，禁止输出签名参数。

完整用例总预算为 420 秒，内层浏览器阶段上限为 360 秒。新增双账号回应、撤销和新页面授权复用后，旧的 315 秒上限可能在贴纸阶段截断后续退出验证。各阶段独立打印耗时，整个用例仍受外层预算限制。网络、定位和操作保留各自的短超时。发生失败先查 TAP 的首个失败及最近一条带耗时的 `[fixture]` 记录。动图与输入的验证顺序为双区拖入、跨页同步、手动下载与刷新、移动端图标与文字过渡。核对[动图回归依据](../media/ANIMATED-IMAGES.md)，本地未配置隔离 MinIO 时必须单列桶路径未验证。

[媒体集成夹具](../../packages/api-server/tests/identity.mysql.integration.test.ts)对本地存储、桶、上传限流边界和浏览器分别建立随机 Redis 前缀。每个场景内仍经真实 HTTP 鉴权与 Redis 准入。桶直传、分片、中继和轮换共用一个前缀。浏览器的聊天图片与账号表情共用另一个前缀。不要按通配符清理 Redis 计数，也不要提高服务限额来让串联用例通过。

若上传初始化预期 201 却得到 429，先核对日志中的阶段、错误码和 `Retry-After`。按来源和账号统计同一窗口内的请求，包含已准入但随后拒绝的旧式上传、复用申请和动图。单独的限流测试使用已鉴权旧式上传验证前 12 次抵达格式检查，第 13 次触发频控，对端仍能进入格式检查。桶轮换必须保留第二个桶的上传断言、后端标识比对和旧对象读取。仅跑本地路径不能说明桶路径通过。

窄屏浏览器在无系统键盘时检查面板实际高度和可用按钮。夹具发送三条短消息后打开表情，滚动历史并展开 GIF，再模拟视觉视口逐帧缩小、恢复和整体窗口缩小。面板打开期间历史可滚动，回到底部时末条须在胶囊上方。合成事件在测试页内临时覆盖高度，结束时恢复原属性。

隔离浏览器默认只断言几何，不保存图片。需要复盘[发送过渡](../ui/DESKTOP-COMPOSER-AND-MOBILE-MESSAGE-ACTIONS.md#从输入框到气泡)时，在本次测试进程中设置 `CLOSECHAT_TEST_SCREENSHOTS=motion`。夹具只截取合成好友会话底部。空输入栏按 320、548、600 像素视口写入 `.local/send-image-<宽度>.png`，发送过程按相对时间写入 `.local/send-frame-<毫秒>.png`，不覆盖未读角标截图。取帧时同步暂停底栏和消息区域的动画，避免占位文字和图标在气泡静止时提前恢复。复盘后取消这个测试变量。暂停动画采样用于检查形状和遮挡，不能据此估算实际帧率。

没有 Docker 时，也可以在 WSL 里装 MySQL 8 当测试库；Redis 用本机实例，浏览器用已安装的 Edge。先建三个空库与账号，然后手工执行下面这段（只运行集成阶段，需先准备好聊天产物）：

```powershell
$env:CLOSECHAT_TEST_DATABASE_URL='mysql://fixture:pw@127.0.0.1:3306/closechat_test'
$env:CLOSECHAT_TEST_KEY_DATABASE_URL='mysql://fixture:pw@127.0.0.1:3306/closechat_keys_test'
$env:CLOSECHAT_TEST_AUDIT_DATABASE_URL='mysql://fixture:pw@127.0.0.1:3306/closechat_audit_test'
$env:CLOSECHAT_TEST_REDIS_URL='redis://127.0.0.1:6379/15'
$env:CLOSECHAT_TEST_BROWSER='1'
$env:CLOSECHAT_TEST_BROWSER_CHANNEL='msedge'
pnpm run test:integration
```

每次运行前重建这三个库，否则邀请码摘要会撞唯一键。浏览器用例会打印 `[fixture] ...` 步骤行，卡住时最后一行就是停下的位置。

聊天页面夹具里另有三条发送交互专项，日志同样是中文：

| 步骤 | 判据 |
| --- | --- |
| 桌面输入焦点专项 | 点击发送后编辑区仍是 `document.activeElement` |
| 发送行原地升级专项 | ACK 后同一条消息仍是原来的 DOM 节点，状态从发送中变为已发送，列表中只有一行 |
| 发送后滚动到底部专项 | 新消息确认后列表距底部不超过 2px |

### 提交前复验

在新 PowerShell 窗口中从仓库根目录执行。首次使用或 Playwright 版本变化后安装对应浏览器。Windows 默认使用系统 Edge 和 Playwright WebKit。PowerShell 7.5 及以上可用空字符串选择 Playwright 自带的 Chromium，与 CI 的浏览器选择一致。

```powershell
pnpm --filter @closechat/api-server exec playwright install chromium webkit
if ($LASTEXITCODE -ne 0) { throw '浏览器安装失败' }
$env:CLOSECHAT_BROWSER_REQUIRE_WEBKIT = '1'
if ($PSVersionTable.PSVersion -ge [version]'7.5') { $env:CLOSECHAT_BROWSER_CHANNEL = '' }
pnpm run check
if ($LASTEXITCODE -ne 0) { throw '发布门禁未通过' }
```

核对输出中两个引擎的用例数和退出码。只复跑 `node scripts/check-browser-fixture.mjs --admin-only` 可以定位问题。修复后应在最终改动上重新执行完整门禁。CI 和 `test:local` 均要求 WebKit，单独执行 `check` 时也应设置上面的必需开关，防止缺少引擎时跳过。

管理端用例在减少动态效果模式下提交再认证，检查成功提示的计算时长、授权记录回读、审计事件和临时配置文件。提示使用 Fluent 的隐藏动画计时，需保留 3600 毫秒的阅读时间。失败时先看 `/reauth` 和写入路径的结果，再查提示与记录。夹具使用内存存储和临时目录，不能据此判断真实实例已授权或已发布配置。

### 云配额、自动清理与加密缓存夹具

隔离集成在 [identity.mysql.integration.test.ts](../../packages/api-server/tests/identity.mysql.integration.test.ts) 中模拟 5 GiB 历史账本，不写入多 GB 文件：验证超限发送被拒绝且不产生半成品、自动清理关闭时不删任何内容、开启后本次超限提交可按保留组清理并重试成功、被清理组对象在物理清理后不可再下载，以及共享物理位置的其他记录仍然保留。协议与数据库只使用 127.0.0.1 的 closechat_test、closechat_keys_test、closechat_audit_test 与 Redis 库 15；不连接任何部署库。

[聊天浏览器夹具](../../packages/api-server/tests/chat.browser-fixture.ts) 在文件页打开预览后整页刷新，重新观察该媒体 ID 的票据请求必须发生、密文对象请求不得增加，以证明刷新后仍通过服务器授权并使用本地加密缓存，没有退回到重复下载密文。离线缓存专项 [media-cache.test.ts](../../packages/frontend/test/media-cache.test.ts) 覆盖加密、作用域清理、篡改、LRU 和按时间清理。设置路由与面板宽度的回归分别在 route-path 与 layout-preferences 测试中。

这些断言在隔离 MySQL、Redis、媒体存储和真实浏览器中运行；没有实际执行过 remote CI 时，交接只能写待 CI 验证，不能把本地结构或离线单测写成 CI 已通过。

## 无服务时的浏览器契约检查

完整集成需要 MySQL、Redis、对象存储与 Chromium。只装了浏览器而没有这些服务时，先跑这一条：

```powershell
node scripts/check-browser-fixture.mjs
```

这条离线命令使用 `CLOSECHAT_BROWSER_CHANNEL=msedge` 指定已安装的浏览器，Windows 默认选用 Edge。上面的真实服务集成单独读取 `CLOSECHAT_TEST_BROWSER_CHANNEL`。脚本用本机浏览器构造与聊天页同形的 DOM，验证夹具依赖的选择器、函数求值、分界线夹取、视口轮询、图片裁切与全屏缩放。它证明夹具与浏览器之间的契约，不证明数据库、存储与业务链路。

[移动发送](../ui/DESKTOP-COMPOSER-AND-MOBILE-MESSAGE-ACTIONS.md#引用和图片的落点)有两层浏览器判据。离线脚本直接载入正式发送动画模块，模拟引用、图片及两者叠放的高度，交换本地行与入队应答到达的先后。检查底栏收起前动画尚未开始、其他 ID 无法触发本次动画、末帧与静止位置一致、临时样式已移除。时间线单测另行验证引用预览的可见性。

完整集成在短文本采样后追加三次发送，日志以 `[landing]` 开头。每条记录中的 `pending.end` 是 239 毫秒时的四边，`pending.box`、`ack.box` 和 `final.box` 依次是解除定位、回执确认、回推处理后的四边，顺序均为左、上、右、下。先查哪一段发生偏移，再看 `problems` 是否报告引文消失、节点替换或底栏仍占位。夹具在退出时释放等待并恢复原写入和投递方法。

## CI

[CI 工作流](../../.github/workflows/ci.yml) 运行工作区检查、无输出类型检查、聊天与管理双入口构建，以及隔离集成。集成任务下载同一次 workflow 的前端产物，启动三个 MySQL 实例、Redis 和两个 S3 夹具桶，并在 Chromium 验证远距引用、图片占位和实时撤回。下载夹具要求大图直接命中隔离 S3 GET，不能由中转掩盖失败；缩略图直连主动阻断后必须走密文中转，并由浏览器解密。HTTP 集成检查非成员、封禁与撤回拒绝下载，离线夹具检查密文损坏不出图。

## 独立插件与开发入口

`pnpm run check` 在插件检查阶段独立编译插件，回读目录中的包校验摘要并执行插件工程测试。工作流还把三个导出的插件工程和一个新建的示例工程放到运行器临时目录，逐个安装、类型检查、编译和执行测试，防止工作区依赖遮住发布缺项。这些工程各自的 `pnpm run check` 不会调用主仓文档检查。独立源码制品和编译后的安装包用途见[发版与验收](../plugin-development/RELEASE.md)。

插件专项测试还覆盖 `ui.shortcut.v1` 的清单约束、`scan` 命令字段、消息锁规则匹配与历史扫描逻辑、插件日志表计划和 SQLite 结构计划。`build:server` 检查 QuickJS 隔离运行时只进入聊天服务打包，管理端与 CLI 包不得携带，避免生产 `--prod` 安装缺少动态依赖或扩大管理面。隔离集成在真实 MySQL 上验证目录变更、共享日志、历史扫描、搜索与投影；浏览器夹具在独立实例上验证插件安装、调色板 QuickJS 执行、消息菜单快捷入口打开工具页并运行，以及聊天日志隔离。

当 Vite 指向 `index.html` 的 title 并报告无效 JavaScript 时，先检查失败请求的原始 URL、请求目的和响应类型。`/src/plugins/runtime.ts` 等脚本必须直接进入 Vite，包含点号的插件详情及 `/settings/plugins/<id>` 只在应用挂载点按文档请求处理。`node --test tests/s0/dev-frontend.test.ts` 覆盖聊天、管理自定义路径和带时间戳的热更新。将 HTML 注册成资源或关闭错误浮层都不能恢复错误的模块响应。

---

[文档索引](../index.md#运维)　[CloseChat 发行流程](RELEASING.md)
