# CloseChat

自部署云聊服务，使用 TypeScript、pnpm workspace、Fluent UI React、Koa、独立 WebSocket 网关、MySQL 和 Redis。消息采用 MTProto 2.0 封包；服务端持有设备密钥并可解密以支持历史与多设备同步，因此当前版本不是端到端加密（E2EE）

一个只给亲近朋友用的加密聊天站，只留给彼此信任愿意和我好好说话的人

<p align="center">
  <img src="assets/shot.png" alt="CloseChat 聊天界面" />
</p>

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
  dev/ui/       离线交互原型
```

## 开发与调试

在仓库根目录运行。普通检查不连接数据库；跨包集成只接受专用回环夹具。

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

pnpm run env:init             # 首次创建 env 或者同步新键值和注释喵(生产环境需要手动执行)
pnpm run env:example          # 改完 schema 后重新生成 .env.example 模板，模板入库但请不要手动编辑喵
pnpm run check:env            # 校验模板与 schema 一致（已含在 pnpm run check）

pnpm run test:integration     # 使用已配置的隔离 MySQL、Redis 和浏览器
pnpm run test:local           # 用 WSL 创建并重建专用测试库后运行集成（这相当于 CI 上的 pnpm run test:integration）

pnpm run build:server         # 构建 API、管理进程和结构 CLI
pnpm run build:frontend       # 构建聊天和管理前端
pnpm run package              # 构建并生成当前平台发布包

pnpm run check:workspace      # 检查 .env.example 契约
pnpm run check:local          # 只读检查本机 .env
pnpm run db:plan              # 生成只读数据库结构计划
pnpm run db:check             # 只读结构校验
pnpm run db:sync -- --digest=<sha256> # 应用与本次审阅摘要一致的数据库计划

pnpm run stickers:build       # 从贴纸包源码构建独立的服务端归档
pnpm run plugins:check        # 重算预装插件清单并运行插件工程测试
pnpm run plugin:export <名称> # 把内置或示例插件导出为带 CI 的独立工程（输出到 .local/plugin-projects）

pnpm run env:init             # 创建 .env，或补齐缺失的环境变量键
pnpm run secrets:init         # 补齐本机密钥材料
pnpm run dev                  # 开发服务器（聊天 17880、管理 17883）
pnpm run dev:frontend -- --target=<已有服务器>   # 仅前端：本地页面，API/WS 代理到已有服务器
pnpm run admin:reset-mfa -- <用户名> --confirm
```

CI 的 integration job 使用隔离 MySQL、Redis、MinIO 和 Chromium，执行真实浏览器业务链。集成只接受 `127.0.0.1` 上的 `closechat_test`、`closechat_keys_test`、`closechat_audit_test` 与 Redis 数据库 15；测试在连接前拒绝其他主机或库名。`test:local` 会在指定 WSL 发行版重建这些专用测试库，不读取或修改 `.env`，也不连接开发实例使用的数据库。

## 贴纸集(ccpack)开发服务器

安装依赖后，可单独调试贴纸集（无需启动聊天或管理服务喵）下边的命令以「笑脸与人物」为例。

```bash
pnpm run stickers:dev stickers/builtin/smileys-people    # 启动本地预览（支持热更新）
pnpm run sticker check stickers/builtin/smileys-people   # 校验清单、动画和封面
```

执行后显示的本机地址，并可以在贴纸放映室直接预览效果喵。保存修改后预览将自动更新。

独立开发、离线预览和打包详细步骤见[贴纸开发指南](docs/stickers/AUTHORING.md)，素材要求见[贴纸格式与分发规范](docs/stickers/FORMAT.md)。

## 生产包依赖管理

以下两条命令可在解压后的生产根目录执行

注意：正式发布后会支持更多的部署方式，手动补齐依赖显然是不够的，此处只是临时的方案喵

```bash
pnpm run deps:ensure          # 按锁文件安装或补齐服务端生产依赖
pnpm run deps:check           # 只读检查安装记录和模块入口
```

首次部署或覆盖升级时，可以在启动前运行这两条命令

配置、密钥保留和升级步骤见[安装与升级](docs/operations/07-UBUNTU-DEPLOYMENT.md)。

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
- [UI 原型索引](dev/ui/README.md)：原型场景和正式页面映射。

当前代码状态与已验证、未验证项目见 [STATUS.md](STATUS.md)。
