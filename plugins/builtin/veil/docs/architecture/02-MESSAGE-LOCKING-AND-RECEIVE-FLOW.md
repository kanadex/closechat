# 02 消息锁定与收发流程

本页按时间顺序说明消息从发送、规则检查、保护标记写入，到历史、同步、实时推送、搜索和附件读取时如何被投影；随后说明手动上锁、临时查看、移除保护和多设备行为。

## 一、参与者与入口

```text
客户端（React 设置页 / 聊天插槽）
  │ 设备封包命令：message.protect.v1
  ▼
聊天进程 /api/v1/plugins
  │ 解开设备封包、校验时间窗与限流
  ▼
ProtectionService.run（宿主）
  │ 事务、账号行锁、会话资格、凭据提供者
  ▼
插件 protect({ account, command, nonce }, call)
  │ 状态机 executeCommand(host, account, command)
  ▼
宿主替身 host.tables / hash / verify / history / selection / guards
```

插件程序每次在宿主隔离运行时中执行，只拿到宿主构造的 JSON 和按次开放的方法。插件不能直接访问数据库、设备密钥或浏览器 DOM。

## 二、新消息写入：规则检查和自动上锁

1. 发送设备把消息正文封装成 `message.send`，经 WebSocket 交给聊天服务。服务端按发送设备的 `auth_key` 打开封包，校验会话成员、好友关系、可用性、大小和配额。
2. 宿主写入 `messages` 前执行服务端发送前钩子。消息锁不实现 `beforeSend` 改写接口；它通过 `server.guard: true` 参与消息校验后的保护检查。
3. 消息正文由宿主用 message key 做 AES-256-GCM 加密并写入 `messages.body_ciphertext`。同一个数据库事务内，宿主调用 `onInsert`。
4. 宿主在 `PluginHost.onInsert` 中发现启用了 `message.observe.v1` 的保护提供者后，调用 `inspectMessage`：
   - 读取会话成员各自的 `plugin_closechat_veil__settings` 账号设置。
   - 对每份设置调用插件 `inspect({ settings, sender, conversation, text })`，规则匹配不通过时返回 `false`。
   - 命中规则时，向 `plugin_guards` 插入该会话成员账号对应的保护标记。
5. 以上写入与保护标记共用同一个事务。如果保护检查抛错或插件返回非布尔值，整条消息发送回滚。
6. 事务提交后，宿主通过 `publishCommitted` 把消息推给各成员设备；推送前会按每个设备所属账号做投影（见第四节）。

```text
message.send
  │ 打开设备封包
  ▼
事务开始
  ├─ 写入 messages.body_ciphertext
  ├─ 读取每个成员的 settings
  ├─ veil.inspect(settings, sender, conversation, text)
  ├─ 命中规则：INSERT plugin_guards(account, conversation, seq)
  ├─ 写搜索索引、delivery 队列
  ▼
事务提交
  ├─ message.ack 给发送设备
  └─ publishCommitted 给各成员设备
```

规则只影响保存后的新消息。系统消息、已撤回消息、已删除消息不会参与匹配；消息文本为空时 `matchesAnyRule` 直接返回 `false`。

### 规则匹配语义

一条规则字段：

| 字段 | 取值与含义 |
| --- | --- |
| `keyword` | 1 至 64 字符 |
| `match` | `exact` 为原始文本连续 `includes` 判断；`fuzzy` 先把文本和关键词做 NFKC 归一化并转小写，再按 Unicode 码点匹配，相邻关键词字符之间最多间隔 2 个字符 |
| `sender` | `all`、`self`（当前查看者是发送者）、`peer`（当前查看者不是发送者）或指定账号 UUID |
| `conversation` | `null` 表示全部会话，或指定会话 UUID |

匹配结论按会话、发送者和文本共同决定。`settings.rules` 为空时不会上锁；单个账号最多保存 32 条规则。`configure` 必须携带当前 `revision`，与数据库中的修订号不一致时返回 `plugin_stale`。

## 三、手动上锁、历史扫描与移除保护

### 1. 手动上锁

会话顶栏、消息菜单或多选操作栏会触发 `lock` 命令。插件状态机通过 `selection` 读取本次请求的序号与保护状态，只允许宿主在同一事务中列出的可见序号参与变更。手动上锁只要求当前账号已登录并已配置消息锁口令，不要求再次输入口令。

### 2. 历史扫描

设置页“历史消息”区域提供扫描范围和“扫描历史消息”按钮。确认对话框出现后，客户端发送：

```json
{ "action": "scan", "secret": "当前口令", "scope": "all 或会话 UUID" }
```

服务端处理顺序：

1. 宿主在事务内验证口令，未通过返回 `veil_denied`。
2. 插件通过宿主 `history` 调用分页读取最近最多 1000 条尚未保护的可见消息，每页最多 64 条；扫描范围是全部会话或指定会话。
3. 插件逐条按当前保存的规则匹配；命中的序号通过一次 `guards` 调用写入当前账号的保护标记，单次最多 1000 条。
4. 返回 `scanned`、`locked`、`limited` 与实际新增的 `changes`；达到 1000 条上限时 `limited` 为 `true`，界面提示可以再次扫描。
5. 宿主对每个发生变化的会话广播 `plugins.changed`，并为该账号设备触发会话摘要更新。客户端刷新对应会话。

扫描只写当前账号的保护标记，不修改原始消息、对方视图、搜索索引或云空间配额。再次扫描只选取尚未保护的消息，因此未命中的记录可能重复出现在结果统计中。

### 3. 移除保护

`release`（口令）或 `passkeyRelease`（通行密钥断言）要求先在服务端验证身份，然后删除当前账号在 `plugin_guards` 中对应插件、会话和序号的标记。移除后消息在后续读取中恢复常规投影，并可重新被搜索。

### 4. 删除与撤回

宿主按账号删除或撤回消息时，可见性投影仍以消息记录的 `recalled_at`、`message_visibility` 等字段优先处理。保护标记不会让已撤回或已删除的消息重新出现。

## 四、收消息与读取投影

“收消息”在宿主有四种读取路径：实时 `message.new`、重连后的 `sync.response`、历史消息接口和会话摘要/搜索。它们都先读取**当前查看者账号**的保护标记，再生成返回内容。

```text
数据库 body_ciphertext
  │ open(messageKey)
  ▼
原始 MessageContent
  │ 查询当前账号的 plugin_guards
  ├─ 当前 seq 有保护标记
  │    └─ 返回 { text: '消息已上锁', protected_by: 'closechat.veil' }
  ├─ 回复快照引用的 seq 有保护标记
  │    └─ 删除 reply_to 引用快照
  └─ 无保护标记
       └─ 返回原始 MessageContent
  ▼
按查看者设备 auth_key 做设备封包
  ▼
客户端收到设备封包并打开
```

具体实现：

- `PluginHost.project(messages, deviceId)` 查询该设备所属账号的 `plugin_guards`，对命中序号返回占位内容，并去掉引用已锁消息的 `reply_to`。
- `sealHistoryForDevice` 对每条投影后的内容使用设备 `auth_key` 分别密封，历史与同步接口返回的 `ciphertext` 是设备封包，不是数据库 `body_ciphertext`。
- `ChatGateway.seal` 对实时推送执行同样的投影和重新密封，`message.new` 发送给在线设备。
- 会话摘要检查最后一条消息是否有保护标记；命中时预览文字为“消息已上锁”。
- 搜索查询通过 `readableBy` 排除有保护标记的消息；合并记录来源、附件读取等关联查询也在 SQL 中检查保护标记。
- 保护标记按账号生效，不按设备删除；同一账号的另一台设备连接后读取到相同的锁定状态。临时查看状态不广播到其他设备。

## 五、临时查看与客户端清理

`reveal` 或 `passkeyReveal` 成功返回后，客户端把选中消息的文字放入当前页面内存的临时映射：

- 有文字的消息显示文字与打开状态的锁图标；图片和合并记录只显示“图片”或“聊天记录”标签。
- 60 秒计时到期、页面隐藏、离开页面、切换会话或点击“立即重锁”时清除临时映射。
- 临时查看不写数据库授权状态，不改变保护标记，不影响其他设备。
- 公用电脑模式下还会在窗口失焦时清空临时映射，并隐藏恢复码复制和通行密钥入口。

`release` 之后服务端删除保护标记并广播，消息在下一轮读取中恢复常规投影；客户端不能仅凭本地状态把服务端已锁消息当作已解锁显示。

## 六、客户端入口与菜单归属

插件清单声明 `client.slots`：`settings.page`、`chat.toolbar`、`message.context`、`selection.toolbar`、`message.badge`。客户端入口通过两个隔离程序协作：

- `src/client.ts` 的 `activate` 返回保护绑定，包含 60 秒临时查看时长、上锁/临时查看/移除保护的标签与默认规则；它不读取消息正文。
- `src/client/selection.ts` 的 `selection` 按序号把消息分为本插件已锁、未保护消息和其他提供者保护的消息；它只看到序号和保护来源，不接触正文。

宿主在聊天会话作用域中挂载这些入口，消息菜单、多选栏和顶栏菜单通过同一保护协议调用插件；界面组件不直接调用插件宿主私有接口。

## 七、失败路径

| 场景 | 结果 |
| --- | --- |
| 未设置口令就查看或修改设置 | `veil_setup`，界面提示先设置独立口令 |
| 口令错误、恢复码错误或签名验证失败 | `veil_denied` 或 `veil_passkey`，不返回正文 |
| 所选序号不在当前可见范围、已被删除或不属于保护集合 | `veil_unavailable`，整个事务回滚 |
| 规则保存时修订号已落后 | `plugin_stale`，需要重新读取规则 |
| 插件被停用、策略禁止或声明表未同步 | `plugin_disabled`、`plugin_storage_missing` 等稳定码；宿主仍执行已有保护标记 |
| 命令输入、输出或执行预算越界 | `plugin_input`、`plugin_response`、`plugin_limit` 或 `plugin_host_limit` |
| 宿主权限或数据库事务失败 | 事务回滚，不写半份保护标记；失败路径写固定审计元数据 |

更完整的命令字段和宿主表定义见[存储、协议与部署](../protocol/01-MANIFEST-COMMANDS-STORAGE-AND-DEPLOYMENT.md)，界面行为见[界面与公用电脑](../interface/01-SETTINGS-AND-SHARED-COMPUTER.md)。
