# 数据库结构与运维

CloseChat 的运行时使用 MySQL。表结构由 [schema.ts](../../packages/api-server/src/schema.ts) 声明，连接由 [database.ts](../../packages/api-server/src/database.ts) 解析。业务、密钥和审计是三个逻辑角色。先选部署布局，再为每个实际使用的连接配置主机、端口、库名与身份。

[生成模板](../../.env.example)显式写入 `CLOSECHAT_DB_LAYOUT=single`，三组表共用一套业务连接。适用于只有一个可用库的实例，代价是同一账号可能访问三类表，失去库级隔离。需要按库收窄权限时选 `separate`，配置三套独立连接。直接调用连接解析器且未提供布局时，解析器按 `separate` 处理。部署时显式指定布局，避免依赖缺项行为。

| 范围 | MySQL 变量前缀 | 示例库名 |
| --- | --- | --- |
| 业务、身份和插件 | `CLOSECHAT_DB_MYSQL_` | `closechat` |
| 设备及账号密钥材料 | `CLOSECHAT_KEY_DB_MYSQL_` | `closechat_keys`（仅分库） |
| 审计事件 | `CLOSECHAT_AUDIT_DB_MYSQL_` | `closechat_audit`（仅分库） |

每个前缀都要配齐 `HOST`、`PORT`、`USER`、`PASSWORD`、`DATABASE`。例如业务库名写在 `CLOSECHAT_DB_MYSQL_DATABASE`。分库时自行添加另外两组键，库名必须各不相同。库名以小写字母开头，后续可含小写字母、数字和下划线，总长最多 63 个字符。端口取自实际 MySQL 监听配置。远程连接给相应前缀配置 `SSL_CA_FILE`。

聊天进程读取业务与密钥连接，管理进程读取业务与审计连接，结构工具读取三组。按进程分别注入业务账号和所需角色凭据。单库布局仍要按表授权并隔离进程环境。结构工具可额外配置每组的 `SCHEMA_USER`、`SCHEMA_PASSWORD`，未设置时使用该组运行身份。不要把结构写入凭据常驻到服务进程。

## 一次性准备

已有空库可直接配置。需要建库时让数据库管理员审阅[建库示例](../../scripts/provision-databases.sql)，按所选布局替换示例名称、确认字符集和账号权限。脚本只创建空库，分库语句默认注释，不读取 `.env`，不会创建用户或授权。以下命令在能访问 MySQL 的 Bash 终端执行，先设置示例中引用的三个变量。

```bash
mysql --host="$MYSQL_HOST" --port="$MYSQL_PORT" --user="$MYSQL_OPERATOR" --password < scripts/provision-databases.sql
```

使用实际服务身份执行 `SHOW GRANTS FOR CURRENT_USER();` 核对授权。出现 `Access denied` 时先核对来源主机、账户和授权范围。表结构同步无法修复授权问题。升级时保留原有库名，曾依赖隐式选库的实例须先填入原库名。切换布局不会自动搬迁数据。

然后生成部署密钥（只在本机生成一次，不覆盖已有材料）：

```powershell
pnpm run secrets:init
```

它写入 .local/secrets.env（0600）与 .local/keys/server-rsa.pem，服务启动时自动载入；
**不需要手工把密钥敲进 .env**。公钥由服务在 `GET /api/v1/auth/handshake` 运行时下发，客户端首次连接后记住指纹并拒绝后续替换，轮换前应规划客户端对新指纹的信任迁移。

## 管理端新增结构

管理端使用同一业务库中的 `admin_sessions`、`admin_root_state`、`admin_mfa_credentials`、`admin_action_tokens`、`admin_grants`，
审计写入 `audit_outbox`（业务库，事务内）并由管理进程投递到审计库的 `admin_audit_events`。
升级时先检查现有表。仅在计划含新增结构且没有阻断项时执行同步。

## 结构检查、计划、同步

```powershell
pnpm run db:check     # 只读：列出缺表/缺列/缺索引/阻断项
pnpm run db:plan      # 生成待执行 SQL 与摘要，写入 .local/db-plan.json
# 仅当有新增结构，已备份且审阅通过，才在单独步骤执行
pnpm run db:sync "--digest=<db:plan 输出的 sha256>"
pnpm run db:check     # 期望各角色 add=0 blockers=0
```

规则：只允许建表、可安全补齐的列（可空或带默认值）、缺失的普通索引。类型、空值规则、主键、唯一键、
同名异定义的索引或约束不一致都会进入 blocker 并阻止同步。同步前需提供与本次计划一致的摘要，
同步后重新读取元数据并复查收敛。MySQL 的 DDL 自动提交，多库中途失败要重跑检查再计划。

## 云聊搜索升级

[全局搜索](../chat/GLOBAL-SEARCH.md)只扩展业务库。从未启用搜索且其他结构已齐的版本升级时，计划应包含 `messages.search_indexed`、普通索引 `messages_search_backlog`、`search_terms` 和 `search_accounts`。若出现其他差异或阻断项，先查清基线，禁止直接套用预期摘要。管理进程没有搜索入口，构建依赖图也不得引入聊天检索模块。

新增列默认关闭，旧消息不在 DDL 期间解密。计划经维护者核准并同步，复查收敛后按部署流程重新加载聊天进程。首轮查询分批整理旧消息，后续发送在写事务中维护索引。只缺这四项扩展时可继续聊天，检索和偏好返回待升级。备份须包含两表和原消息密钥，恢复后用可见历史、撤回与本人删除的对照组验证结果。

## 聊天媒体升级

图片、引用和系统消息新增 `media_objects` 表及 `messages` 扩展列。旧消息保持原格式。只缺这批新增结构时服务保留原有文本链路，审阅并应用结构计划后重新加载聊天进程。媒体卷、私有桶和备份与回读见 [媒体运维](../media/MEDIA-STORAGE-AND-CONFIGURATION.md)。

合并转发新增 `forward_groups` 正文快照表与 `messages.forward_batch_id` 扩展列。卡片正文密文按需读取，结构同步前聊天进程会拒绝启动；部署前必须执行 `pnpm run db:plan` 审阅摘要，再由维护者执行 `pnpm run db:sync -- --digest=<摘要>`。

消息删除与回收站新增 `message_visibility` 表，按账号保存 `deleted_at` 与执行删除的账号；不修改消息正文、不释放媒体引用或配额。删除只给当前账号写一行，服务端不得替对方写入删除状态；恢复只清当前账号自己的删除状态。该表同样需要先审阅 `db:plan` 再同步。

转发来源隐私设置使用 `users.forward_privacy` 布尔列。原作者在消息设置中选择实时资料或快照，逐条转发可关闭来源显示。该列也须经结构计划审阅后同步，启动不执行 DDL。

表情库新增独立 `stickers` 表（不参与聊天媒体配额与清理，见[表情库](../media/STICKERS.md)）。该表同样需要先 `pnpm db:plan` 审阅，再 `pnpm db:sync` 应用；聊天进程启动不会自动建表，结构未同步时会拒绝启动。

## 驱动支持范围

运行时仓储只按 MySQL 语义实现并测试，部署也只支持 MySQL。结构工具内部保留了 SQLite 分支，
仅用于测试夹具（临时库验证建表、补列、补索引与数据保留），不是部署选项；
改环境变量把运行时切到 PostgreSQL 或 SQLite 会直接失败，这是有意为之。

## 密钥生成

`pnpm run secrets:init` 生成六份 32 字节随机值（消息体、KEK、JWT 访问、JWT 刷新、限速 HMAC、管理端会话密钥）与 RSA-2048 私钥。
脚本只补齐缺失项，不覆盖已有材料：升级后重跑即可增加新密钥。
私钥、环境文件、数据库备份应分开保存；更换 RSA 信任锚需要先规划客户端 pin 迁移，否则旧客户端会拒绝握手。

## 插件结构的升级边界

新增结构在业务库，先检查宿主底座表 `plugin_registry`、`plugin_accounts`、`plugin_guards`、`plugin_storage`、`plugin_migrations` 和 `plugin_logs` 的主键、外键、索引与 SQL 计划。宿主底座表全缺时老部署仍可提供基础聊天，插件持久化暂停；部分缺表时必须中止并核实备份与计划，防止丢失既有的保护关系、命令状态或迁移记录。`plugin_logs` 可单独缺失：插件继续工作，管理日志页只显示本页记录与管理审计。恢复时须保留原有业务数据及密钥，严禁用空表覆盖已有数据。

插件自己声明在 `storage.tables` 中的表由宿主按 `plugin_<命名空间>__<表名>` 生成，并纳入同一份 `db:plan` / `db:sync` 计划与摘要。账号范围的表由宿主追加 `plugin_account_id` 并放在主键和索引首位；声明 `scope: "global"` 的表不追加。清单的 `storage.data` 只开放受限读写，不改变结构同步权限。应用账号只需 `SELECT`、`INSERT`、`UPDATE`、`DELETE`；是否需要 `CREATE`、`ALTER`、`INDEX` 由同步位置决定：使用 `db:sync` 时由运维账号执行，使用管理面板“同步插件结构”时管理进程的业务库账号需要这些权限，否则应在面板上看到权限失败并改用 CLI。聊天进程永不执行 DDL。缺少插件数据表只影响对应插件，不关闭聊天；宿主底座表缺失仍按上一段处理。

管理面板的同步接口只执行根据已安装清单重新计算的加法计划，要求 `plugin.schema.apply` 一次性动作票据并记录 `plugin.schema` 审计；它没有执行任意 SQL、修改核心表或删表的入口。安装、启停、升级和卸载不触发结构同步，卸载也不删除数据表。`plugin_migrations` 只记每个插件最近一次应用的结构摘要与时间，不是任意迁移脚本历史。参见[保护数据与操作次序](../plugin-loader/PROTECTION.md)。

外部插件安装包目录位于部署根的 `.local/plugins/store/<插件 ID>/<版本>/`，与数据库分开备份；管理进程和聊天进程必须看到同一份目录。注册表 JSON 不保存可执行程序，包丢失会使对应插件读取失败并显示固定错误，不会退回数据库副本。迁移、备份或换机时要把该目录与数据库一起带走；卸载保留插件数据表与插件私有状态，只清理不再引用的包目录。
