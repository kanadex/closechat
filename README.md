<div align="center">

# <img src="packages/frontend/src/assets/brand/closechat-logo.svg" width="34" height="34" alt="" /> CloseChat

![CloseChat 深色桌面端的私聊与贴纸、管理仪表盘和插件管理](assets/readme/cover.webp)

[![GitHub Stars](https://img.shields.io/github/stars/kanadex/closechat?label=Stars)](https://github.com/kanadex/closechat/stargazers)
[![源码版本](https://img.shields.io/github/package-json/v/kanadex/closechat?label=源码版本&style=flat-square&color=0078D4)](https://github.com/kanadex/closechat/blob/main/package.json)
[![GitHub Releases](https://img.shields.io/badge/GitHub-Releases-238636?style=flat-square&logo=github)](https://github.com/kanadex/closechat/releases)<br/>
[![CI](https://img.shields.io/github/actions/workflow/status/kanadex/closechat/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/kanadex/closechat/actions/workflows/ci.yml)
![TypeScript 占比](https://img.shields.io/github/languages/top/kanadex/closechat?style=flat-square&label=TypeScript&logo=typescript&logoColor=white&color=3178C6)
![React 18](https://img.shields.io/badge/React-18-087EA4?style=flat-square&logo=react&logoColor=61DAFB)<br/>
[![MTProto 2.0 封包 · AES-256-IGE](https://img.shields.io/badge/MTProto%202.0-AES--256--IGE-00897B?style=flat-square)](docs/architecture/01-ARCHITECTURE-DEPLOYMENT-SECURITY.md)
![Koa 2](https://img.shields.io/badge/Koa-2-6553A5?style=flat-square&logo=koa&logoColor=white)
![MySQL 8](https://img.shields.io/badge/MySQL-8-00758F?style=flat-square&logo=mysql&logoColor=white)

**-你 的 对 话　　由 你 托 管-**

CloseChat 是一款面向社区，插件化的自部署云聊服务，使用 TypeScript、pnpm workspace、Fluent UI React、Koa、独立 WebSocket 网关、MySQL 和 Redis。

消息采用 MTProto 2.0 封包；服务端持有设备密钥并可解密以支持历史与多设备同步。

**[💬 QQ 群](https://qm.qq.com/q/n3qfQcibia)**

</div>

## 功能

[桌面私聊与贴纸](assets/readme/chat.webp) | [管理仪表盘](assets/readme/dashboard.webp) | [插件管理](assets/readme/plugins.webp)

- **优秀的多端同步**　自研 WebSocket 网关为每台设备独立封包，跟踪消息投递进度。手机和电脑实时同步，断线重连后按游标补齐消息。
- **发件箱**　消息和附件在本地加密暂存，图片可并发上传并逐张查看进度。各会话按序发送已就绪的消息，重试时由服务端去重。
- **“一切皆插件”**　以内置插件为例，从「调色板」的动态主题到「消息锁」的服务端可见性控制，内置插件与第三方插件共用 CloseChat 自研的双端插件 SDK。无需修改宿主源码，即可同时扩展聊天界面与服务端逻辑。我们为此设计并实现了插件装载器、双端隔离运行时和细粒度权限模型，连「消息锁」使用的[消息保护协议](docs/plugin-development/VIEW-AND-PROTECTION.md)也向社区开放。
- **Lottie 动画消息**　CloseChat 原生支持矢量动画与图文混排。单发表情可放大展示，多枚表情也能嵌入同一句话，各自在原位播放。动画以 TGS 附件随消息保存，接收方无需安装贴纸集。贴纸放映室支持热更新、逐帧调试和独立打包。
- **传输与存储加密**　我们把 MTProto 2.0 设备封包从消息正文延伸到了会话摘要、引用快照和头像。聊天服务端使用独立的存储密钥，以 AES-256-GCM 加密消息正文后入库。同步历史时，服务端解密消息，再按接收设备重新封包。
- **登录设备**　逐台查看在线状态、登录时间和最近 IP。每台设备的登录会话都可单独撤销，离线时也能生效。
- **管理面板**　管理服务独立运行，按角色分配用户、邀请码和插件的管理权限。可查看实例活跃趋势，按操作人和时间检索审计记录。

<sub>*演示账号、对话和统计数据均为示例。渲染图、演示图会话列表中的小鸟游星野等角色头像来自[《蔚蓝档案》动画官网](https://sh-anime.shochiku.co.jp/bluearchive-anime/character/takanashi-hoshino/)。</sub><br/>
<sub>kanadex 的头像为[《魔法少女的魔女审判》中的橘雪莉](https://manosaba.com/)，yuzu 的头像为[《酒鬼女神的酒诡》中的梵·醺儿（Femme Soule）](https://drunkengoddessrefluxwiki.com/zh/femme-soule)。</sub>

## 安装与部署

<a id="install-command"></a>

你只需要一条命令安装 CloseChat。

[部署指南](docs/operations/07-UBUNTU-DEPLOYMENT.md) | [指定版本与镜像](docs/operations/07-UBUNTU-DEPLOYMENT.md#安装选项与镜像) | [手动部署](docs/operations/07-UBUNTU-DEPLOYMENT.md#手动部署与维护)

### Linux 和 macOS

```bash
curl -fsSL https://kanadex.github.io/closechat/install.sh | bash
```

**Linux 安装后的控制**　会自动启用，你也可以选择手动管理

```bash
systemctl start closechat-{chat,admin}    # 启动
systemctl stop  closechat-{chat,admin}    # 停止
```

普通用户安装请看 [Linux 用户服务](docs/operations/07-UBUNTU-DEPLOYMENT.md#linux-用户服务)。macOS 使用 [launchctl](docs/operations/07-UBUNTU-DEPLOYMENT.md#macos-系统服务)。

### Windows（PowerShell）

```powershell
irm https://kanadex.github.io/closechat/install.ps1 | iex
```

**Windows 服务管理**　两项服务由「任务计划程序」托管，按需执行以下命令。

```powershell
Get-ScheduledTask   -TaskName CloseChat-chat,CloseChat-admin    # 查看状态
Start-ScheduledTask -TaskName CloseChat-chat                    # 启动聊天服务
Start-ScheduledTask -TaskName CloseChat-admin                   # 启动管理服务
Stop-ScheduledTask  -TaskName CloseChat-chat                    # 停止聊天服务
Stop-ScheduledTask  -TaskName CloseChat-admin                   # 停止管理服务
```

### 首次配置与更新

按终端提示[打开管理面板](docs/operations/07-UBUNTU-DEPLOYMENT.md#打开管理面板)，输入配置密钥，跟随向导初始化数据库后，聊天服务和管理服务会自动以常规方式启动。详见[启动服务并创建根管理员](docs/operations/07-UBUNTU-DEPLOYMENT.md#启动服务并创建根管理员)。\
如果需要更新，目前我们最推荐的做法是执行一次[安装命令](#install-command)，安装 TUI 向导会核对版本后使用户进行确认以执行修复或者更新版本操作，我们后续也会考虑在 Web 管理页面加入更新功能。详见[更新与覆盖安装](docs/operations/07-UBUNTU-DEPLOYMENT.md#重复安装修复与升级)。

### CloseChat CLI

一键安装后，你可以通过 `closechat`（简写为 `clct`）执行相关的命令，如：

```bash
clct status    # 查看服务状态和访问地址
clct health    # 检查聊天和管理服务是否就绪
```

更多命令见[CLI手册](docs/operations/CLI.md)。

## 目录结构

```text
closechat/
  packages/
    shared/     协议、消息封包、投影和浏览器加密
    api-server/ Koa API、账户、资料、媒体、数据库结构和独立管理进程
    ws-server/  WebSocket 认证、同步、消息投递与在线状态
    frontend/   Fluent UI 聊天、管理页面和客户端状态
  docs/         架构、协议、界面、媒体与运维设计
  _audit/       本机协作纪律与开发记录，不进入版本库
  scripts/
    build/      后端、前端构建与发布归档
               其他开发、检查和密钥脚本
  tests/        跨包测试和隔离夹具
  dev/
    ui/         离线交互原型
    sticker-kit/ 贴纸放映室、清单校验与独立打包
  stickers/
    builtin/    内置贴纸集源工程
```

## 开发与调试

使用 Node.js 22.18 至 24 和 pnpm 10，在仓库根目录按需执行以下命令。普通检查不连接数据库；跨包集成只接受专用回环夹具。

```powershell
pnpm install
pnpm run check                # 完整发布门禁（环境契约、三包类型检查、全部离线测试）
pnpm run test                 # 仅全部离线测试
pnpm run typecheck            # 仅类型检查
pnpm check:api                # API 服务端专项类型与测试
pnpm check:ws                 # WebSocket 服务端专项类型与测试
pnpm check:frontend           # 前端专项类型与测试
pnpm check:browser            # 同一组夹具契约在 Chromium 与 WebKit 各跑一遍
pnpm check:release            # pnpm check 与真实跨包集成

pnpm run env:init             # 首次创建 .env 或者同步新键值和注释喵
pnpm run env:example          # 改完 schema 后重新生成 .env.example 模板，模板入库但请不要手动编辑喵
pnpm run check:env            # 校验模板与 schema 一致（已含在 pnpm run check）

pnpm run test:integration     # 使用已配置的隔离 MySQL、Redis 和浏览器
pnpm run test:local           # 用 WSL 创建并重建专用测试库后运行集成（这相当于 CI 上的 pnpm run test:integration）

pnpm run build:server         # 构建 API、管理进程和结构 CLI
pnpm run build:frontend       # 构建聊天和管理前端
pnpm run package              # 构建并生成当前平台发布包
pnpm run stickers:build       # 从贴纸包源码构建独立的服务端归档

pnpm run check:workspace      # 检查 .env.example 契约
pnpm run check:local          # 只读检查本机 .env
pnpm run db:plan              # 生成只读数据库结构计划
pnpm run db:check             # 只读结构校验
pnpm run db:sync -- --digest=<sha256> # 应用与本次审阅摘要一致的数据库计划

pnpm run env:init             # 创建 .env，或补齐缺失的环境变量键
pnpm run secrets:init         # 补齐本机密钥材料
pnpm run dev                  # 开发服务器（聊天 17880、管理 17883）
pnpm run dev:frontend -- --target=<已有服务器>   # 仅前端：本地页面，API/WS 代理到已有服务器

pnpm run admin:reset-mfa -- <用户名>
pnpm run admin:reset-mfa -- <用户名> --confirm

pnpm run docs:index	          # 重建索引
pnpm run docs:check	          # 索引的只读检查与自动化测试
pnpm run docs:hooks	          # 启用提交 commit 前的自动索引生成

pnpm run install:dev                 # 从源码试装
pnpm run install:download            # 测试发行包下载与校验
pnpm run install:package --download  # 下载并试装本机构建的发行包
pnpm cli                             # 进入最近一次试装的命令行
pnpm run install:live --wizard       # 从空库调试首次部署向导，退出后清理临时实例
```

CI 的 integration job 使用隔离 MySQL、Redis、MinIO 和 Chromium，执行真实浏览器业务链。集成只接受 `127.0.0.1` 上的 `closechat_test`、`closechat_keys_test`、`closechat_audit_test` 与 Redis 数据库 15；测试在连接前拒绝其他主机或库名。`test:local` 会在指定 WSL 发行版重建这些专用测试库，不读取或修改 `.env`，也不连接开发实例使用的数据库。

需要变更表结构时，先审阅 `db:plan` 的结果，确认目标库和变更内容后再使用本次计划的摘要。详见[数据库操作步骤](docs/operations/05-DATABASE-OPERATIONS.md)。

原验证器和备份都不可用时，按[管理面板的恢复流程](docs/operations/06-ADMIN-CONSOLE.md)在服务器本机先预演。确认重置会解除该账号的验证器绑定，并撤销它的管理会话。

## 插件开发

在仓库根目录创建新插件，或从内置插件和示例导出独立工程。

```powershell
pnpm run create-plugin ../paper-delivery paper.delivery  # 在仓库外创建插件工程
pnpm run plugin:export <名称> # 把内置或示例插件导出为带 CI 的独立工程（输出到 .local/plugin-projects）
pnpm run plugins:check        # 重算预装插件清单并运行插件工程测试
```

独立工程自带 SDK、测试和 CI 配置。调试、打包与发布见[插件开发指南](docs/plugin-development/README.md)。

## 贴纸集(ccpack)开发服务器

安装依赖后，可单独调试贴纸集（无需启动聊天或管理服务喵）下边的命令以「笑脸与人物」为例。

```bash
pnpm run stickers:dev stickers/builtin/smileys-people    # 启动本地预览（支持热更新）
pnpm run sticker check stickers/builtin/smileys-people   # 校验清单、动画和封面
```

执行后显示的本机地址，并可以在贴纸放映室直接预览效果喵。保存修改后预览将自动更新。期待你的贴纸作品喵~

独立开发、离线预览和打包详细步骤见[贴纸开发指南](docs/stickers/AUTHORING.md)，素材要求见[贴纸格式与分发规范](docs/stickers/FORMAT.md)。

![深色模式下的贴纸放映室，左侧为「美味」的逐帧预览，右侧为「笑脸与人物」贴纸集](assets/readme/sticker-studio.webp)

## 生产包依赖管理

只提供手动补齐依赖的命令显然是不够的，一键安装会自动完成这一步喵。

手动部署或覆盖升级时，请在解压后的发行包根目录使用 `./clct`（Windows 下用 `.\clct.cmd`），避免调用已安装的其他版本。

```bash
./clct deps ensure    # 按锁文件安装或补齐服务端生产依赖
./clct deps check     # 只读检查安装记录和模块入口
```

配置、密钥保留和升级步骤见[安装与升级](docs/operations/07-UBUNTU-DEPLOYMENT.md)。

## 常见问题

### 1. 只给几个朋友用，也要准备三个 MySQL 库吗？

一个库就能部署。新配置模板采用 `CLOSECHAT_DB_LAYOUT=single`，业务、密钥和审计表共用一套连接。需要分别授权时，可选 `separate`，为三个库分别配置连接。已有实例升级时保留原布局，修改这个选项不会迁移数据。

见[数据库结构与运维](docs/operations/05-DATABASE-OPERATIONS.md)。

### 2. 可以只让朋友访问聊天页面，把管理面板留在内网吗？

可以。聊天端和管理端各自提供页面和 API，分别监听端口。对外提供聊天服务时，反向代理要同时转发聊天请求和 WebSocket 连接。管理入口可以单独配置域名和访问范围。

见[部署拓扑与反向代理](docs/operations/07-UBUNTU-DEPLOYMENT.md)。

### 3. 管理员能在面板里翻看私聊记录吗？

不能。管理面板能查看消息量和活跃趋势，没有读取消息正文的接口，也不持有聊天解密密钥。聊天服务端为了同步历史记录可以解密消息，所以请只使用你信任的实例。

见[管理权限](docs/operations/06-ADMIN-CONSOLE.md)和[实例统计](docs/operations/DEPLOYMENT-ACTIVITY.md)。

### 4. 消息发到一半断网了，回来要再发一遍吗？

不用再发一遍喵。待发消息保存在当前浏览器里，恢复连接后会继续发送。同一条消息重试时，服务端会去重。关掉所有标签页后发送会暂停，在原浏览器重新打开即可继续。清除站点数据会一并清掉未发出的消息。

见[发件箱与上传队列](docs/chat/MESSAGE-OUTBOX-AND-UPLOAD-QUEUE.md)。

### 5. 忘了退出另一台电脑上的账号，它已经不在身边了怎么办？

在「设置 → 资料与账户 → 登录设备」找到那台电脑，选择「退出登录」。即使它离线也能撤销这次登录，下次连接时原会话就会失效。已经下载到那台电脑上的文件仍会保留。

见[登录设备与重连](docs/settings/LOGIN-DEVICES.md)。

### 6. 升级时只覆盖 dist 可以吗？需要重新生成密钥吗？

请使用完整发布包，清单、锁文件和启动脚本也可能有变化。升级前备份原发布目录、数据库、配置和密钥，在新目录接回原来的 `.env`、`.local/` 和持久化数据，沿用原密钥。升级失败时先保持停服，恢复原版本和匹配的配置，确认数据库兼容后再启动。

见[安装与升级](docs/operations/07-UBUNTU-DEPLOYMENT.md)。

### 7. 只想做一套贴纸，也要搭一整套聊天服务吗？

不用。下载 CI 里的 `closechat-sticker-kit`，解压后按 `START.md` 启动放映室即可。贴纸集可以单独建仓库，也可以导出离线预览给朋友试播。对方打开预览目录里的 `index.html` 就能看。

见[贴纸开发指南](docs/stickers/AUTHORING.md)。

## 文档

- [文档索引](docs/README.md)：架构、聊天、界面、媒体和运维文档。
- [后端接口](docs/architecture/PROTOCOL.md)：HTTP、WebSocket 与管理端的统一接口清单。
- [架构与部署边界](docs/architecture/01-ARCHITECTURE-DEPLOYMENT-SECURITY.md)：拓扑、加密定位和运行边界。
- [私聊契约与验收](docs/chat/02-PRIVATE-CHAT-CONTRACT-AND-ACCEPTANCE.md)：身份、HTTP、WS 与聊天状态。
- [发件箱与上传队列](docs/chat/MESSAGE-OUTBOX-AND-UPLOAD-QUEUE.md)：两段式发送、单会话顺序与恢复边界。
- [路线图与阶段闸门](docs/architecture/04-ROADMAP-AND-STAGE-GATES.md)：阶段范围和退出判据。
- [PowerShell 与 CI](docs/operations/03-POWERSHELL-AND-CI.md)：命令、隔离夹具、构建和发布。
- [数据库结构与运维](docs/operations/05-DATABASE-OPERATIONS.md)：schema 真源、计划和摘要同步。
- [管理面板](docs/operations/06-ADMIN-CONSOLE.md)：进程隔离、授权与审计。
- [插件装载器](docs/plugin-loader/README.md)：包协议、通用命令、声明式存储与分发边界。
- [插件开发](docs/plugin-development/README.md)：独立工程、清单、宿主接口、调试和发布。
- [贴纸开发](docs/stickers/AUTHORING.md)：独立工程、热更新、离线预览和分发。
- [UI 原型索引](dev/ui/README.md)：原型场景和正式页面映射。另见[早期聊天界面截图](assets/shot.png)。
- [许可范围](LICENSING.md)、[软件使用协议](docs/TERMS.md)与[隐私政策](docs/PRIVACY.md)。

## 许可证

CloseChat 主程序采用 [GPLv3](LICENSE) 许可，插件 SDK 和共享库采用 [LGPLv3](COPYING.LESSER) 许可。详见 [CloseChat 许可范围](LICENSING.md)。
