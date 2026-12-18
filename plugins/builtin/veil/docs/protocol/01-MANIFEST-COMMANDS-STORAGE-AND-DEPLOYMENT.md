# 03 存储、协议与部署

本页列出消息锁清单声明的权限、服务、命令、插件自有数据表和安装部署步骤。它描述的是插件与宿主之间的公开契约，不描述宿主内部源码结构以外的专属接口。

## 一、清单摘要

| 字段 | 当前值 |
| --- | --- |
| 插件 ID | `closechat.veil` |
| 显示名 | 消息锁 |
| 版本 / API | `1.0.0` / `apiVersion: 1` |
| 运行端 | 客户端 + 服务端，`platforms: ["web"]` |
| 引擎范围 | `client: ^1.0.0`，`server: ^1.0.0` |
| 服务端角色 | `server.guard: true` |
| 客户端槽位 | `settings.page`、`chat.toolbar`、`message.context`、`selection.toolbar`、`message.badge` |
| 客户端界面 | `surfaces`: `settings`，`settings.page`，入口 `ui/settings/index.html` |
| 插件依赖 | `requires`、`optional` 均为空 |
| 声明表 | `settings`，账号范围，主键 `slot` |

完整字段见 [manifest.json](../../manifest.json)。`client.context: ["conversations"]` 需要同时声明 `client.conversations.v1`，设置界面用它在规则和扫描范围中选择当前账号可见的会话名称与对方账号标识。

### 权限

清单共声明 16 项权限，宿主按声明与实现逐项校验：

| 类别 | 权限 | 用途 |
| --- | --- | --- |
| 保护协议 | `message.protect.v1` | `message.protect.v1` 命令族与 `protect` 入口 |
| 保护检查 | `message.observe.v1` | `inspect` 检查新消息并写入保护标记 |
| 选择与扫描 | `message.selection.v1`、`message.scan.v1` | 读取本次选择和最近未保护历史 |
| 保护事件 | `events.protection.v1` | 写入或移除保护标记并触发同账号设备刷新 |
| 设置存储 | `storage.sealed.v1`、`storage.schema.v1` | 读写账号设置文档、声明 `settings` 表 |
| 验证 | `auth.password.v1`、`auth.passkey.v1` | Argon2id 口令校验与 WebAuthn 通行密钥 |
| 设置界面 | `settings.page.v1`、`ui.surface.v1` | 向设置导航提供隔离界面 |
| 会话上下文 | `client.conversations.v1` | 设置页读取当前账号会话列表 |
| 聊天操作面 | `ui.chat.toolbar.v1`、`ui.message.menu.v1`、`ui.selection.menu.v1` | 会话顶栏、消息菜单和多选栏入口 |
| 消息标记 | `ui.message.badge.v1` | 消息气泡上的锁定与临时查看标记 |

### 宿主服务

| 服务 | 对应权限 | 插件使用方式 |
| --- | --- | --- |
| `account.sealed.v1` | `storage.sealed.v1` | 宿主打开与封装当前账号的 `settings` 文档，插件只接收 JSON |
| `credentials.argon2.v1` | `auth.password.v1` | `hash` 生成 Argon2id，`verify` 校验口令或恢复码 |
| `credentials.webauthn.v1` | `auth.passkey.v1` | 注册选项、断言选项、注册验签和断言验签 |
| `messages.selection.v1` | `message.selection.v1` | 读取本次请求指定的可见消息序号及其保护状态 |
| `messages.history.v1` | `message.scan.v1` | 验证后分页读取最近未保护历史 |
| `events.protection.v1` | `events.protection.v1` | 提交本次事务允许增删的保护标记 |

服务和权限必须一一对应；缺少必需服务或声明了不对应的权限会在清单解析时被拒绝。

## 二、命令协议

命令由聊天设备封装在 `message.protect.v1` 信封中，通过 `POST /api/v1/plugins` 发送：

```json
{
  "type": "message.protect.v1",
  "plugin_id": "closechat.veil",
  "command": { "action": "status" }
}
```

HTTP 请求体只有设备封包密文 `ciphertext`。宿主打开封包后校验信封类型、插件声明、时间窗、限流、启用状态、策略和数据表就绪，再进入当前账号事务；插件返回值按同一设备重新封装后返回。

| `action` | 主要输入 | 验证要求 | 结果与边界 |
| --- | --- | --- | --- |
| `status` | 无 | 无 | `configured`；已配置时附带 `recoveryAvailable` 和 `passkeys` 列表；不返回规则 |
| `setup` | `secret` | 仅未配置账号 | 仅允许建立一次；生成口令散列和一次性恢复码，返回 `recoveryCode` |
| `settings` | `secret` | 当前口令 | 返回规则、修订号、恢复码是否可用和通行密钥列表 |
| `configure` | `secret`、`rules`、`revision` | 当前口令且修订号一致 | 保存最多 32 条规则；成功后修订号递增 |
| `rotate` | `secret`、`next` | 当前口令 | 更换口令并重置恢复码；返回新恢复码，递增修订号 |
| `newRecovery` | `secret` | 当前口令 | 只重置恢复码；返回新恢复码 |
| `recover` | `recovery`、`secret` | 当前恢复码 | 忘记口令时重置口令并换发新恢复码；旧口令和旧恢复码同时失效 |
| `passkeyRegisterStart` | `secret` | 当前口令 | 返回一次注册挑战与注册选项 |
| `passkeyRegisterFinish` | `credential` | 消费上一次注册挑战 | 校验并保存公钥、凭据 ID、计数与时间；每账号最多 16 把 |
| `passkeyRemove` | `secret`、`id` | 当前口令 | 删除对应通行密钥；不存在时报错 |
| `passkeyUnlockStart` | 无 | 至少已登记一把通行密钥 | 返回一次性断言挑战与允许凭据列表 |
| `passkeyReveal` | `conversation`、`seqs`、`credential` | 通行密钥断言 | 只为本次所选且已保护的序号返回显示文字或类型标签 |
| `passkeyRelease` | `conversation`、`seqs`、`credential` | 通行密钥断言 | 移除本次所选序号的保护标记 |
| `scan` | `secret`、`scope` | 当前口令 | 按当前规则扫描最近最多 1000 条未保护消息；返回扫描数、上锁数、是否达到上限和变化分组 |
| `lock` | `conversation`、`seqs` | 当前账号已登录且已配置 | 为本次可见序号写入保护标记；不要求重新输入口令 |
| `reveal` | `conversation`、`seqs` | 当前口令 | 仅为本次所选且已保护的序号返回显示文字或类型标签 |
| `release` | `conversation`、`seqs` | 当前口令 | 移除本次所选序号的保护标记 |

输入约束由共享协议校验：口令长度 10 至 128 个字符；恢复码为 32 位十六进制文本；`seqs` 为 1 至 100 个正安全整数；规则最多 32 条，关键词 1 至 64 个字符；通行密钥凭据长度受限。`status` 之外的动作失败时整个账号事务回滚，已选中但未提交的保护变更不会落库。

### 执行预算与审计

- 服务端程序在隔离运行时中执行，输入最多 32 KiB，单次宿主调用返回最多 256 KiB，执行按 100 毫秒片轮转并受总时间预算限制。
- 整个保护调用最多 128 轮宿主重入；口令散列与验证每命令最多 3 次；扫描历史每次最多读取 1000 条，每轮最多 64 条；一次 `guards` 调用最多 1000 项。
- 只有 `mutates` 语义的写操作写 `plugin.access` 审计；审计只包含插件、动作、设备、结果和数量等固定字段，不包含正文、口令、规则关键词或恢复码。
- 扫描完成、目录变化、结构就绪与保护校验故障等固定说明写入 `plugin_logs`，来源为插件标识 `closechat.veil`，管理端日志页可以读取。

## 三、数据表

### 1. 插件声明表

清单在 `storage.tables` 声明一张账号范围的 `settings` 表：

| 列 | 逻辑类型 | 约束 |
| --- | --- | --- |
| `slot` | `string` | 非空，主键；当前只使用 `main` |
| `settings` | `blob` | 非空，宿主封装后的设置文档 |
| `revision` | `integer` | 非空，从 1 开始，更新时递增 |

宿主按插件 ID 生成实际表名 `plugin_closechat_veil__settings`，并为账号范围表追加 `plugin_account_id`，将其放在主键和索引首位。实际主键是 `(plugin_account_id, slot)`。表结构只能由管理员在数据库子页审阅宿主生成的加法计划后同步；插件不执行 SQL，也不能修改核心表。

### 2. 宿主维护的表

| 表 | 消息锁如何使用 | 生命周期 |
| --- | --- | --- |
| `plugin_guards` | 保存 `(account_id, conversation_id, seq, plugin_id)` 保护标记；主键包含四列，并外键引用消息与用户 | 写入和移除由保护命令完成；停用插件不删除 |
| `plugin_registry` | 宿主保存插件安装、启停、策略、修订号与去程序清单 | 管理端维护，聊天进程读取 |
| `plugin_logs` | 保存有上限的生命周期日志 | 插件与管理进程写入，管理端日志页读取 |
| `plugin_storage` | 通用插件 KV；消息锁不使用 `storage.kv`，该表不承载其设置 | 由宿主维护给声明 `storage.kv` 的插件 |
| `plugin_migrations` | 记录声明表结构同步摘要与时间 | 管理员同步结构时写入 |

保护标记不包含消息正文，不随插件卸载自动删除；卸载只移除插件包和注册表条目。重新安装同一 ID 的插件后，旧保护标记和 `settings` 表仍按原 ID 读取。

## 四、安装、升级与备份

1. 在插件工程目录执行 `pnpm install --ignore-scripts` 与 `pnpm run check`，确认类型检查、构建和测试通过。
2. 将 `dist/closechat.plugin.ccplug` 交给宿主管理面板安装，核对作者、版本、权限清单与包摘要。当前没有作者签名，安装前应核对来源和包摘要。
3. 首次启用前，管理端若提示数据库尚未同步，进入该插件的“数据库”子页审阅声明表和结构计划，按管理端再认证流程同步 `plugin_closechat_veil__settings`。同步只允许新增本插件的表、列和索引，不会改变核心表结构。
4. 同步完成后刷新插件目录并启用插件。若表未同步，聊天进程不会加载该插件，命令、钩子和设置页都不会生效，界面显示数据库未同步提示。
5. 升级版本时保留旧版本用于回滚。版本升级不会自动执行 DDL；如果新版本改变声明表结构，仍需管理员在数据库子页重新审阅并同步。
6. 备份必须同时覆盖数据库与部署根下的 `.local/plugins/store/<插件 ID>/<版本>/` 包文件及 README；聊天进程与管理进程必须访问同一个插件包目录。

### 目录与环境要求

插件工程使用 Node.js 22.18 以上、pnpm 10；客户端设置界面需要 React、React DOM 与 Fluent UI 依赖，均由插件工程自己的 `package.json` 和锁定依赖提供。宿主运行聊天进程时会读取独立的 `.ccplug` 包；发布包不得把插件源码放进主仓库的运行时模块。

## 五、宿主 API 暴露清单

服务端命令只拿到 `host` JSON 桥，不直接拿到数据库连接、表名、设备密钥或令牌：

| `host` 方法 | 作用 | 约束 |
| --- | --- | --- |
| `hash(secret)`、`verify({ verifier, secret })` | Argon2id 散列和验证 | 需要 `auth.password.v1`，每命令合计最多 3 次 |
| `registerOptions`、`register`、`assertionOptions`、`assert` | 生成挑战、验签与保存公钥 | 需要 `auth.passkey.v1`，挑战单次有效 |
| `load`、`insert`、`update` | 读取、创建和更新当前账号设置文档 | 只在当前账号事务中，写入携带修订号 |
| `selection` | 读取本次选择的可见消息状态 | 只能使用本次请求固定会话与 1 至 100 个序号 |
| `history` | 分页读取最近未保护历史 | 只在验证口令后的 `scan` 中可用，最多 1000 条 |
| `guards` | 批量新增或删除保护标记 | 只能操作本次选取或扫描返回的序号，单次最多 1000 条 |
| `host.log(level, message)` | 写入有界插件日志 | 固定级别、最多 300 字符，不含正文和凭据 |

命令入口与保护提供者入口都只接收宿主构造的 JSON；任何未声明的表、序号或方法会被拒绝。

## 六、相关代码

- [manifest.json](../../manifest.json)：清单声明真源
- [src/server/state.ts](../../src/server/state.ts)：命令状态机
- [src/server/adapter.ts](../../src/server/adapter.ts)：宿主调用适配
- [src/server/rules.ts](../../src/server/rules.ts)：规则匹配
- [test/protection.test.mjs](../../test/protection.test.mjs)：命令与边界测试
