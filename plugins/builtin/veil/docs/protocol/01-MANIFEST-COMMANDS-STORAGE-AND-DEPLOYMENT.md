# 03 存储、协议与部署

本页列出消息锁清单声明的权限、服务、命令、插件自有数据表和安装部署步骤。它描述的是插件与宿主之间的公开契约，不描述宿主内部源码结构以外的专属接口。

## 一、清单摘要

| 字段 | 当前值 |
| --- | --- |
| 插件 ID | `closechat.veil` |
| 显示名 | 消息锁 |
| 版本 / API | `1.2.0` / `apiVersion: 1` |
| 运行端 | 客户端 + 服务端，`platforms: ["web"]` |
| 引擎范围 | `client: ^1.1.0`，`server: ^1.1.0` |
| 服务端角色 | `server.guard: true` |
| 客户端槽位 | `settings.page`、`chat.toolbar`、`message.context`、`selection.toolbar`、`message.badge`、`message.bubble` |
| 客户端界面 | `surfaces`: `settings`，`settings.page`，入口 `ui/settings/index.html` |
| 插件依赖 | `requires`、`optional` 均为空 |
| 声明表 | `settings`，账号范围，主键 `slot` |

完整字段见 [manifest.json](../../manifest.json)。`client.context: ["conversations"]` 需要同时声明 `client.conversations.v1`，设置界面用它在规则和扫描范围中选择当前账号可见的会话名称与对方账号标识。

### 权限

清单共声明 21 项权限，宿主按声明与实现逐项校验：

| 类别 | 权限 | 用途 |
| --- | --- | --- |
| 保护协议 | `message.protect.v1` | `message.protect.v1` 命令族与 `protect` 入口 |
| 受保护消息集合 | `message.collection.v1` | `access.collection` 启用[统计、临时按批读取和分页](../architecture/03-CONVERSATION-ACCESS.md)。`access.nativeCollection` 需要 `ui.collection.v1`，用于显示宿主只读气泡。旧客户端缺少所需能力时不投放新界面，服务端保护继续生效 |
| 在场展示 | `message.active.v1` | `access.activeView` 允许为已打开会话的新命中申请在场展示 |
| 保护检查 | `message.observe.v1` | `inspect` 检查新消息并写入保护标记 |
| 选择与扫描 | `message.selection.v1`、`message.scan.v1` | 读取本次选择和最近未保护历史 |
| 保护事件 | `events.protection.v1` | 写入或移除保护标记并触发同账号设备刷新 |
| 设置存储 | `storage.sealed.v1`、`storage.schema.v1` | 读写账号设置文档、声明 `settings` 表 |
| 验证 | `auth.password.v1`、`auth.passkey.v1` | Argon2id 口令校验与 WebAuthn 通行密钥 |
| 设置界面 | `settings.page.v1`、`ui.surface.v1` | 向设置导航提供隔离界面 |
| 会话上下文 | `client.conversations.v1` | 设置页读取当前账号会话列表 |
| 交互 | `ui.interaction.v1` | 调用 `interact`。仅使用消息元数据，不申请正文 |
| 聊天操作面 | `ui.chat.toolbar.v1`、`ui.message.menu.v1`、`ui.selection.menu.v1` | 会话顶栏、消息菜单和多选栏入口 |
| 气泡外观 | `ui.message.bubble.v1` | 按消息状态选择外观、占位文字与单条操作 |
| 全屏反馈 | `ui.feedback.v1` | 受约束的图形与动作帧 |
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

settings 和 settingsKeyFinish 同时返回已配置的 timing。该字段位于原账号密封文档中，不需要 DDL。configure 缺省此项会保留原值，传入对象则替换时机映射。键为 all 或小写会话 UUID，合计最多 65 项。值为字符串 now、leave、60、300 或 900。未配置的会话继承全局，未配置的全局视为 now。过期修订、非法键和值拒绝写入。宿主专用 activeView 只允许 open、pulse 和 close，具体流程见[在场查看](../architecture/02-MESSAGE-LOCKING-AND-RECEIVE-FLOW.md#在场查看)。

[本插件声明](../../manifest.json)的 `access.table` 为 `settings`。账号文档沿用原表、`main` 槽与修订号。口令校验字段为 `verifier`，备用校验字段和备用输入名均为 `recovery`，通行密钥字段为 `passkeys`。本次未新增数据库结构。普通命令、钩子和跨插件服务均不能通过表接口读取该表。

`access.operations` 中的 `name` 是插件公开动作，`kind` 是宿主核对的授权用途。`settings` 使用 `open`，修改规则使用 `manage`，更换口令使用 `end`。聊天里的 `lock`、`reveal`、`release` 分别使用 `mark`、`view`、`release`。通行密钥查看和移除分别使用 `viewKey`、`releaseKey`。这些用途不能消费设置票据。

增加操作时同时修改清单、[协议类型与字段校验](../../src/protocol.ts)、[状态机](../../src/server/state.ts)及对应客户端。每个操作用 `fields` 列额外输入，用 `outputs` 列插件自有返回字段。规则、恢复码和凭据摘要仅在指定动作返回。宿主生成凭据选项、变更范围和短期票据。插件新增的输出不得暴露原始校验值、私有设置或设备标识。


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
| `status` | 无 | 无 | `configured`；已配置时附带 `recoveryAvailable`、`preferences.motion`、`passkeys` 和可用的设备限制状态，不返回规则 |
| `setup` | `secret` | 仅未配置账号 | 仅允许建立一次；生成口令散列和一次性恢复码，返回 `recoveryCode` |
| `devicePolicy` | `secret`、`restricted` | 设置授权或口令 | 限制当前登录设备或解除限制 |
| `closeSettings` | 由宿主携带票据 | 有效设置授权 | 消费后不再续票 |
| `settings` | `secret`、可选 `begin` | 开始授权必须使用口令 | 返回规则、修订号、恢复码是否可用和通行密钥列表 |
| `configure` | `secret`、`rules`、`revision`、可选 `preferences.motion`、`timing` | 设置授权或口令且修订号一致 | 保存最多 32 条规则；成功后修订号递增 |
| `rotate` | `secret`、`next` | 设置授权或口令 | 更换口令并重置恢复码；返回新恢复码，递增修订号 |
| `newRecovery` | `secret` | 设置授权或口令 | 只重置恢复码；返回新恢复码 |
| `recover` | `recovery`、`secret` | 当前恢复码 | 忘记口令时重置口令并换发新恢复码；旧口令和旧恢复码同时失效 |
| `passkeyRegisterStart` | `secret` | 设置授权或口令 | 返回一次注册挑战与注册选项 |
| `passkeyRegisterFinish` | `credential` | 消费上一次注册挑战 | 校验并保存公钥、凭据 ID、计数与时间；每账号最多 16 把 |
| `passkeyRemove` | `secret`、`id` | 设置授权或口令 | 删除对应通行密钥；不存在时报错 |
| `settingsKeyStart` | 无 | 已登录、已登记且设备未受限 | 仅用于开启设置会话的挑战 |
| `settingsKeyFinish` | 宿主提交 `credential` 和 `begin: true` | 设置专用断言 | 更新签名计数，返回设置内容，宿主保管轮换票据 |
| `passkeyUnlockStart` | 无 | 至少已登记一把通行密钥 | 返回一次性断言挑战与允许凭据列表 |
| `passkeyReveal` | `conversation`、`seqs`、`credential` | 通行密钥断言 | 返回已验证的选中行，聊天宿主用 `display` 请求正常内容及限时媒体授权 |
| `passkeyRelease` | `conversation`、`seqs`、`credential` | 通行密钥断言 | 移除本次所选序号的保护标记 |
| `scan` | `secret`、`scope`、可选 `cursor` | 设置授权或口令 | 每批最多 1000 条，游标绑定范围与修订号 |
| `lock` | `conversation`、`seqs` | 当前账号已登录且已配置 | 为本次可见序号写入保护标记；不要求重新输入口令 |
| `reveal` | `conversation`、`seqs` | 当前口令 | 返回已验证的选中行，聊天宿主用 `display` 请求正常内容及限时媒体授权 |
| `release` | `conversation`、`seqs` | 当前口令 | 移除本次所选序号的保护标记 |

聊天宿主独占 `display: true` 和 `closeDisplay`。前者随查看命令提交，后者携带 `ticket` 和可选的 `seq` 撤销媒体访问。普通插件桥不能请求这两项。旧调用方仍可获取文字摘要。详见[取票和清理流程](../architecture/02-MESSAGE-LOCKING-AND-RECEIVE-FLOW.md#八附件和本地缓存)。

宿主核对口令长度（10 至 128 个字符）、选择范围（1 至 100 个不同的正安全整数）、凭据形状及清单字段。恢复码的 32 位十六进制格式、规则数量（最多 32 条）、关键词长度（1 至 64 个字符）和类型规则不填关键词由[作者协议](../../src/protocol.ts)与插件状态机处理。命令失败时回滚未提交变更，已消费的挑战与设置票据不恢复。

### 插件日志

[清单](../../manifest.json)分别声明 client.journal 和 server.journal。loaded 说明该端已就绪的组件，success 映射已完成的操作。客户端用交互 ID 记录消息操作，cleared 表示临时内容已清除。服务端按实际提交的命令记录，使用口令或通行密钥的命令可以分别说明。页面通过 host.log 提交已声明的设置事件名。日志不传入任何表单或消息数据，写入失败不改变操作结果。

### 执行预算与审计

- 所有插件命令先走封包限流与重放检测。同一来源与账号每分钟预检最多 80 个封包，解密后普通命令、在场协议和集合读取分别最多 40 个，共用前述 80 个的上限。口令、恢复和普通服务端命令另受每分钟 8 次的操作限制。设置与聊天的通行密钥断言独立计数，每分钟共 8 次请求，申请和提交各计一次。设置续票受票据范围和封包上限约束。服务器还有来源及全局上限。

- 服务端程序在隔离运行时中执行，输入最多 32 KiB，单次宿主调用返回最多 256 KiB，执行按 100 毫秒片轮转并受总时间预算限制。
- 整个保护调用最多 128 轮宿主重入；口令散列与验证每命令最多 3 次；扫描历史每次最多读取 1000 条，每轮最多 64 条；一次 `guards` 调用最多 1000 项。
- 正常保护命令（状态查询、集合计数、不开窗和空心跳除外）及已识别操作的拒绝结果写 `plugin.access` 审计。审计只包含插件、动作、设备、结果和数量等固定字段，不包含正文、口令、规则关键词或恢复码。
- 扫描完成、目录变化、结构就绪与保护校验故障等固定说明写入 `plugin_logs`，来源为插件标识 `closechat.veil`，管理端日志页可以读取。

## 三、数据表

### 1. 插件声明表

清单在 `storage.tables` 声明一张账号范围的 `settings` 表：

| 列 | 逻辑类型 | 约束 |
| --- | --- | --- |
| `slot` | `string` | 非空，主键；当前只使用 `main` |
| `settings` | `blob` | 非空，宿主封装后的设置文档 |
| `revision` | `integer` | 非空，从 1 开始，更新时递增 |

动画开关随账号保存。configure 校验授权和 revision 后把 preferences.motion 合并到 settings.motion，再由插件整体编码写回现有 settings 列。旧记录缺键时默认开启。其他设备下一次请求 status 读取 preferences.motion，已打开的页面没有逐帧实时推送。布尔偏好无需单独查询、索引或约束，因而不增列。若将来要按字段查询或约束，仍须修改插件存储声明并审阅数据库计划。见[账号状态实现](../../src/server/state.ts)。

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

从 1.1.0 升到 1.2.0 新增 `message.collection.v1`。先更新支持该契约的宿主和 Web 客户端，再审阅插件包。已有客户端授权未覆盖新权限时，前台会出现[宿主权限弹窗](../../../../../docs/plugin-loader/PROTOCOL.md#授权与实时通知)。暂缓后可从插件管理选择“查看权限”，确认才加载新客户端。服务端仍按原保护标记过滤正文。沿用原设置表和保护标记，不需要为这次升级添加列、重建表或重新登记同站点已有凭据。新登记的句柄随账号设置密封保存。升级失败时保留原表和标记，恢复配套宿主与经过核验的旧插件包。旧版无法使用新入口。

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
| `history` | 分页读取最近未保护历史 | 只在验证授权后的 `scan` 中可用，最多 1000 条 |
| `guards` | 批量新增或删除保护标记 | 只能操作本次选取或扫描返回的序号，单次最多 1000 条 |
| `host.log(level, message)` | 写入有界插件日志 | 固定级别、最多 300 字符，不含正文和凭据 |

命令入口与保护提供者入口都只接收宿主构造的 JSON；任何未声明的表、序号或方法会被拒绝。

## 六、相关代码

- [manifest.json](../../manifest.json)：清单声明真源
- [src/server/state.ts](../../src/server/state.ts)：命令状态机
- [src/server/adapter.ts](../../src/server/adapter.ts)：宿主调用适配
- [src/server/rules.ts](../../src/server/rules.ts)：规则匹配
- [test/protection.test.mjs](../../test/protection.test.mjs)：命令与边界测试

设置页通过 `host.settings.unlock` 启动授权，后续 `host.settings.run` 由宿主在设备封包内附加票据并轮换，凭据不进入插件。详见[授权生命周期](../interface/01-SETTINGS-AND-SHARED-COMPUTER.md)。
