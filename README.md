# CloseChat

自部署文字私聊服务：TypeScript 全栈、pnpm workspace、Fluent UI React 前端、Koa2 HTTP、独立 WebSocket 推送、MySQL 持久化、Redis 限速与在线状态。

一个只给亲近朋友用的小型端到端加密聊天站，只留给彼此信任愿意和我好好说话的人

不待见我的人也不会用我的东西（压扁）

<p align="center">
  <img src="assets/shot.png" alt="CloseChat" />
</p>

## 目录结构

```text
closechat/
  packages/
    shared/     协议、加密（AES-256-IGE、MTProto 2.0 封包）、资料与隐私投影、管理端契约、浏览器加密
    api-server/ 聊天 Koa 入口、注册/登录/会话、设备握手、社交与资料、结构真源与 db 命令
                admin/ 独立管理进程：根初始化、MFA、授权、邀请码、审计
    ws-server/  实时推送网关（认证、ACK、幂等、离线队列、在线租约、好友事件）
    frontend/   Fluent UI 客户端（登录、注册、资料向导、消息、好友、设置）与独立管理端 dist-admin
  docs/         设计与运维文档
  _audit/       协作纪律、前端判据与决策记录
  scripts/      建库脚本、密钥生成、工作区校验
  tests/        S0 跨包测试
  dev/          离线 UI 原型
```

## 开发与测试

```powershell
pnpm install
pnpm run check                # 完整发布门禁（环境契约、三包类型检查、全部离线测试）
pnpm run test                 # 仅全部离线测试
pnpm run typecheck            # 仅类型检查

pnpm run check:workspace      # 模板与环境契约
pnpm run check:server         # 服务端门禁
pnpm run check:frontend       # 前端门禁

pnpm run test:local           # 本地跨包集成测试（需 WSL/MySQL/Redis/浏览器）（这相当于 CI 上的 pnpm run test:integration）
pnpm run test:integration     # 无环境变量的跨包集成测试

pnpm run test:server          # 服务端与协议测试
pnpm run test:frontend        # 前端测试

pnpm run db:plan              # 数据库
pnpm run db:check             # 只读校验
pnpm run db:sync -- --digest=<sha256> #结构修正

pnpm run secrets:init         # 生成本机密钥材料

pnpm run dev                  # 开发服务器（聊天 17880、管理 17883）

pnpm run admin:reset-mfa -- <用户名> --confirm
```

数据库、密钥、结构同步与两个服务入口见 [docs/05](docs/operations/05-数据库结构与运维.md)、
[docs/03](docs/operations/03-PowerShell与CI.md) 与 [docs/06 管理面板](docs/operations/06-管理面板.md)。

