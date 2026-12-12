# CloseChat 协作入口

自部署的两人私聊服务。四个包的职责与常用命令见 [README](README.md)，设计与实测记录见 [docs 索引](docs/README.md)。
本文只写"不写就会踩坑"的项目约定，不重复 README 与 docs。

## 改动前必须接受的前提

- **服务端能解密，所以这不是端到端加密。** 服务端持有设备密钥，用于历史与多端同步；界面文案与文档不得暗示端到端保证。定位见 [架构、部署与安全](docs/architecture/01-ARCHITECTURE-DEPLOYMENT-SECURITY.md)。
- **线上只允许设备封包形态。** 会话摘要、引用快照、系统行与头像走同一投影，唯一实现在 `packages/shared/src/projection.ts`，解包在 `packages/frontend/src/secure-projection.ts`。封包失败返回错误并记录请求 ID，不退回明文、不静默降级。
- **聊天进程与管理进程隔离。** 两者不共享应用容器、数据库权限、密钥挂载与会话；管理入口只用显式安全投影与限权写操作。

## 门禁

- 发布门禁是 `pnpm run check`：环境变量契约、三包类型检查、全部离线测试、浏览器夹具契约。
- 需要真实服务的集成只认隔离夹具：`127.0.0.1` 上的 `closechat_test`、`closechat_keys_test`、`closechat_audit_test` 与 Redis 库 15，用例在连接前拒绝其他主机或库名。CI 是这条链路的权威结论来源。
- 改环境变量键、默认值或注释：只改 `packages/api-server/src/config-schema.ts`，再跑 `pnpm run env:example`；模板不许手改。规则见 [配置真源](docs/operations/CONFIGURATION-SCHEMA.md)。
- 没有新增数据库结构时不得执行 `db:sync`；DDL 不随启动执行。
- 手工验收由维护者执行。没在真机或真实服务上跑过的项写"未验证"，不写成已通过。

## Git 与危险操作

**严禁在未经过人类核查并批准的情况下，自主使用 Git 进行提交、回滚等危险操作**（`commit`、`push`、`reset`、`rebase`、改历史、`stash drop`）。改动完成即交付给人看，由人决定怎么落地。

## 交接与文档

- `STATUS.md` 最新一轮写在最前，每轮写清：现象 → 根因 → 修复 → 验证 → 未验证 → 下一步（单一动作）。判据以最新一轮的证据为准。
- 文档改动同样要给判据；站内相对链接必须可解析。

## 维护者本机附加纪律

仓库根存在 `_audit/` 时（**该目录刻意不入库，克隆仓库后没有它属正常状态**）：先完整阅读其中的 `README.md` 及其全部前置章节，其纪律优先于本文。不存在时跳过即可，不需要向任何人索取。
