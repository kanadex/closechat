<!--
status: active
version: 0.1.0
stage: S0
summary: "按入口查询输入、返回值、数据权限和失败处理。"
-->

# 宿主接口与能力边界

> **现行**（版本 `0.1.0`，阶段 S0）
>
> 插件可用的能力取决于清单、已授权限和当前调用上下文。自 2026-12-21 接入动态授权（[`3b87de5`](https://github.com/kanadex/closechat/commit/3b87de5a665103103df33737c5059696d9036005)）后，页面已打开也可能失去会话列表访问权。收到上下文变化后要按新范围更新可选对象。
>
> 2026-12-30 加入的操作授权（[`06e7dfb`](https://github.com/kanadex/closechat/commit/06e7dfb7a4640054840e9dd2413b3086e5af3607)）只允许执行指定请求。预审可以提供本插件的设置入口。用户离开验证去设置时，本次请求取消。返回后需重新发起，页面间不传递口令、操作票据或消息正文。

本页列出插件程序实际能取得的输入、必须返回的形状，以及宿主在失败时如何处理。字段契约以 [shared/plugins.ts](../../packages/shared/src/plugins.ts)、[SDK 类型](../../plugins/sdk/index.d.ts) 和 [隔离执行](../../packages/plugin-loader/isolate.ts) 为准；文档用于让作者理解边界，不替代类型检查。

## 客户端入口

客户端程序由 `src/client.ts` 编译为隔离程序，入口对象必须是全局 `CloseChatExtension`。有工具页时还需要导出 `run`。

### activate(manifest)

宿主传入的清单只含客户端需要的字段：`id`、`name`、`version`、`permissions` 与 `client`（`slots`、`colors`、`page`）。程序不能读取密码、设备密钥、当前会话、用户资料或网络状态。

返回对象只能包含允许的贡献：

| 贡献 | 适用权限 | 形状 |
| --- | --- | --- |
| 工具页说明 | `settings.page.v1` | `page`：1 至 4096 字符的非空字符串 |
| 色板 | `theme.palette.v1` | `appearance`：标题、说明、初始值与按清单顺序排列的色板；初始选项可沿用默认主题，其他选项带 16 级十六进制色阶，键为 `10` 到 `160` |
| 聊天交互 | `ui.interaction.v1` | `interactions` 声明入口与展示时长，`interact` 返回[受限交互](CHAT-INTERACTIONS.md) |
| 气泡 | `ui.message.bubble.v1` | `bubble` 声明样式、文案与动作引用 |

程序返回其他键、Promise、函数、数组或超出长度的字符串都会被拒绝，受影响的插件在当前浏览器中暂停。宿主会补全色板键前缀，并在清单声明了色板时检查 `choices` 的顺序、键名、名称与颜色。

### run(input)

`run` 只接收工具页文本框中用户提交的字符串。输入最多 4096 字符，输出必须是最多 8192 字符的字符串；不允许 Promise、对象或跨调用保存的状态。宿主不向工具页注入 DOM、Cookie、令牌、聊天对象与网络请求。工具页的“运行”按钮是文本进入插件程序的唯一入口。

### 插件页面程序 render / event

声明 `client.view: true`（同时需要 `settings.page.v1` 与 `ui.view.v1`）后，客户端程序必须导出 `render` 和 `event`，宿主不再携带插件专属控件。`render({ state, form, context })` 只根据传入的 JSON 生成视图，不能访问宿主或网络；`event(input, host)` 处理 `init`、`action` 与 `reset`，可异步调用宿主桥并返回 `{ state?, form?, notice? }`。宿主在保存表单后重新调用 `render`，状态最多 64 KiB、表单最多 32 KiB、提示文字最多 200 字符。

宿主桥只提供两种方法：`host.command(name, input)` 把声明过的服务端命令经设备封包发送（保护动作走 `message.protect.v1`，同包普通命令走 `plugin.command.v1`），以及声明 `auth.passkey.v1` 时的 `host.passkey.create(options)`、`host.passkey.get(options)`。桥调用最多 16 次，客户端客体所有轮次合计 500 毫秒 CPU，等待用户确认或服务端响应的墙上时间不计入 CPU 预算。宿主错误原样落为稳定错误码并显示通知，不回显异常文本。

视图是 `{ sections: [{ title, description?, controls }] }`，最多 16 个分组、每组 48 个控件，控件为以下字段之一：

| 控件 | 字段与行为 |
| --- | --- |
| `text` | `text`（1 至 1024 字符），可选 `tone`：`default`、`muted`、`warning`、`danger` |
| `input` | `bind`、`label`，可选 `secret`、`multiline`、`placeholder`、`maxLength`、`disabled`；值存在表单内存中 |
| `select` | `bind`、`label`、最多 100 个 `{ value, label }`，可选 `disabled` |
| `switch` | `bind`、`label`，可选 `disabled`；写入表单布尔值 |
| `localSwitch` | `key`、`label`，可选 `disabled`；写入当前浏览器按插件隔离的本地布尔偏好，跨标签页同步 |
| `button` | `action`、`label`，可选 `primary`、`appearance`（`primary`/`secondary`/`subtle`/`danger`）、`disabled`、`index`（0 至 100）与 `confirm`（`title`、`message`、`confirmLabel` 的确认对话框） |
| `code` | `text`（1 至 2048 字符），可选 `copy`、`secret`；`secret` 参与清空判断 |
| `row` | `controls`（最多 10 个基本控件），横向排列输入、选择和按钮 |

`bind` 是点分隔的表单路径，最多五段（例如 `rules.2.keyword`）；宿主按路径读写 JSON 表单，不执行任何路径表达式。`context` 只含宿主按权限构造的事实：`scope`（地址中 `conversation` 查询参数）、`local`（浏览器本地插件偏好）、`passkeysSupported`，以及声明 `client.context: ["conversations"]` 后的 `conversations` 列表 `{ id, label, peerId }`。未声明该上下文时列表为空，不会泄露会话资料。

页面中包含 `secret` 的输入或带 `secret: true` 的 `code` 且当前有值时，宿主启动 60 秒计时，页面隐藏、离开或显式 `reset` 时清空状态与表单；公用电脑模式下窗口失焦也清空。`reset` 事件必须由插件返回清空后的状态和表单。初始读取失败时宿主显示共享错误态并弹出一次通知，重试走同一 `init` 事件。

### 工具页的服务端命令按钮

双端插件在清单声明 `server.commands` 后，工具页会在客户端“运行”之外列出这些服务端命令。宿主把当前文本框内容作为 `{ "text": 输入 }` 封包发送，结果只在本页显示；按钮是否可见取决于插件是否已启用、命令是否已声明，不取决于客户端计算。命令失败显示稳定错误，不暴露异常堆栈或内部错误码文字。

服务端命令与客户端 `run` 是两条路径：`run` 仍在浏览器隔离程序执行，服务端命令只在服务器隔离程序执行。页面不能自行选择其他插件 ID、命令名或读取他人状态；这些都由宿主从清单与当前账号构造。

### 快捷入口

声明 `ui.shortcut.v1` 的插件可以同时声明 `chat.toolbar`、`message.context`、`selection.toolbar` 三个槽位中的一个或多个，但必须同时提供工具页（`client.page`）。

- 聊天顶栏入口打开工具页，初始输入为空。
- 消息菜单入口打开工具页，初始输入为该条消息的当前显示文字；已上锁消息不提供入口。
- 多选操作栏入口打开工具页，初始输入为所选可读消息的文本，以空行连接，最多 4096 字符。
- 初始输入只保存在页面内存，不进入地址栏、缓存或 IndexedDB；用户点击运行后才会传入隔离程序。

宿主按当前激活的插件渲染这些入口，没有额外入口时不留空白按钮。入口只打开插件自己的工具页，不能改写成任意路由或注入菜单。

### 直接操作

声明 `client.actions` 的插件在对应槽位显示直接动作，而不是打开工具页。`message.context` 传入当前消息文字，`selection.toolbar` 传入所选可读消息以空行连接的文字，`chat.toolbar` 传入空字符串；宿主统一发送 `{ "text": 文本 }`。当前消息被保护时不会渲染该消息的菜单动作；多选动作只包含已发送、未撤回且可读的消息。

动作只调用 `server.commands` 中声明的命令，执行结果以字符串显示在通知正文；对象结果显示“已执行”。失败不走客户端工具页，也不暴露异常原文。动作不提供任意图标路径、任意路由或自定义 DOM。

### 声明式设置表单

`client.forms` 的字段由宿主渲染为 Fluent 控件，插件不写前端框架代码。打开表单时，如果声明了 `load`，宿主发送 `{ "values": { 默认字段值 } }` 调用该命令，并把返回对象的字段值填入表单；返回对象缺少字段时保留默认值，类型不匹配、字段不在清单或命令失败时显示重试提示。保存时宿主校验必填、数字与选项，发送 `{ "values": { 当前字段值 } }` 到 `action` 声明的命令，并把字符串结果或“已保存”显示在表单下方。

字段值只在页面内存与本页面的加密命令通道中传递，不写 URL、IndexedDB、Cache Storage 或日志。`secret` 字段使用带显隐按钮的口令输入框，成功保存后清空；错误命令不会把异常文本当作字段值写回。表单不使用任意 HTML、图片地址或脚本，样式与 320、600、960 像素布局由宿主统一提供。

### 隔离界面宿主桥

`client.surfaces` 声明的页面在宿主 iframe 中运行，作者提供 HTML/CSS/JS 或 React 构建产物；它们不进入宿主 React 树，也不能直接访问父页面。编译后的页面自动注入 `window.closechat`，类型声明在 SDK 的 `SurfaceHostApi`。宿主桥只传 JSON，消息来源必须匹配该 iframe 的窗口，每个请求带递增标识并得到单一响应。

```ts
await window.closechat.ready;
const theme = await window.closechat.theme.get();
const rows = await window.closechat.command('list', null);
window.closechat.theme.onChange(next => document.documentElement.dataset.theme = next.mode);
await window.closechat.storage.set('note', '只在本机保存');
window.closechat.resize(Math.ceil(document.body.getBoundingClientRect().height));
```

同一路由临时显示验证表单、等待页或一次性结果时，调用 `window.closechat.resize(height, { transient: true })`。这时宿主采用新高度，保留原列表位置。正文可读后再调用一次 `window.closechat.resize(height)`，即使两个页面等高也要通知。高度会随换行变化的页面可用 `ResizeObserver` 观察内容容器。请勿用这个标记表示鉴权成功，访问权限由设置会话独立校验。

| 成员 | 输入 | 结果与边界 |
| --- | --- | --- |
| `ready` | 无 | 宿主发送初始主题与插件、界面身份后完成的 Promise |
| `command(name, input)` | 已声明服务端命令名与 JSON 输入 | 输入序列化不超过 8192 字符；仅清单中的保护操作走保护命令族，普通命令仍走通用桥；未声明命令拒绝 |
| `theme.get()` | 无 | 当前 `{ mode, preference, accent, options, tokens }`；`options` 只含标签、颜色与插件前缀标识 |
| `theme.setAccent(id)` | `<插件标识>/<色板键>` | 需要 `theme.palette.v1`，只接受本插件色板，写回本机主题偏好 |
| `theme.onChange(listener)` | 回调 | 浅深主题或强调色变化时推送，返回取消监听函数 |
| `openPage(page,scope)` / `back()` | 清单声明的子页或 null，可选会话 ID | 请求进入子页或返回。聊天内省略范围保留起始会话，显式 null 切到同一设置文档的全局范围，指定 ID 必须来自宿主上下文 |
| `onContext(listener)` | 回调 | 路由、会话列表或本机偏好变化时收到新上下文，返回解除订阅函数 |
| `menu.set(items)` / `menu.onAction(listener)` | 最多 8 个动作及选择回调 | 设置或主导航页面的右上角菜单，回传选中的动作 ID。空数组撤下按钮 |
| `locateMessage(conversation, seq)` | 当前会话目录的 ID 和正安全整数 | 需要 `client.conversations.v1` 和会话上下文。交给聊天时间线定位，不向调用方返回正文 |
| `settings.onWindowBlur(listener)` | 无参数通知，返回取消监听函数 | 顶层浏览器窗口失焦。面包屑、会话选择器和 iframe 之间移动焦点仍在窗口内。授权失效仍以 `settings.onLock` 为准 |
| `settings.showCollection(scope)` | 会话 ID 或 null，默认全部 | 在集合读取条件上声明 `access.nativeCollection: true`，客户端需支持 `ui.collection.v1`。宿主负责读取、日期分组、只读气泡、翻页和定位，返回受理结果。插件不能指定消息内容、媒体票据或原生渲染参数 |
| `settings.collection(scope, cursor)` | 会话 ID 或 null、上一页返回的不透明游标 | 需要 `access.collection`、`message.collection.v1` 和已验证的设置页。返回最多 20 个预览及可选 cursor。预览含会话、序号、收发方向、类型、文字、sentAt 和宿主格式化的 day、clock，切换筛选时丢弃旧游标 |
| `pickConversation()` | 无 | 需要会话权限及上下文声明。使用宿主搜索和单选列表，取消返回 null |
| `settings.unlock(secret)` / `settings.unlockPasskey()` / `settings.run(name,input)` | 口令、系统验证或设置命令 | 只允许保护提供者的设置界面。宿主保管单次票据，命令结果不含票据。授权范围见[设置会话](../../plugins/builtin/veil/docs/interface/01-SETTINGS-AND-SHARED-COMPUTER.md) |
| `settings.lock()` / `settings.onLock(listener)` | 无或回调 | 仍在当前页时通知插件清空敏感界面。超时、隐藏和离开页面均会丢弃授权。[文档退场](../plugin-loader/UI-SURFACES.md#设置文档退场)时桥接立即关闭，不保证收到最后一次通知 |
| `navigate(to)` | 站内路径 | 只接受以单个 `/` 开头的非认证路径，拒绝协议相对路径与控制字符 |
| `toast(tone, message)` | `success`、`info`、`warning`、`error` 与消息 | 走统一右上角通知，消息最长 300 字符 |
| `resize(height, options?)` | 内容高度，单位为 CSS 像素 | 宿主取整并限制在 60 到 4000，拒绝非有限数值。临时屏幕可传 `{ transient: true }` 暂停路由滚动恢复 |
| `storage.get(key)` / `storage.set(key, value)` | 标识键与 JSON 值 | 按插件隔离保存在当前浏览器，值序列化不超过 4096 字符；仓库写入失败时回退本页内存 |
| `passkey.create(options)` / `passkey.get(options)` | 注册或断言选项 | 需要 `auth.passkey.v1`，经宿主顶层页面的系统认证器完成并返回 JSON 凭据 |
| `local.get(key)` / `local.set(key, value)` | 标识键与布尔值 | 只保存本机插件偏好，与本插件回调共享，`client.blurPreference` 指定失焦清理键；键最长 31 字符 |
| `copy(text)` | 文本 | 需要用户明确触发，最长 2048 字符，经宿主写入剪贴板；公用电脑模式不得复制恢复码 |

主题令牌由宿主从当前 Fluent 主题提取，运行时同时写入 `--cc-<令牌名>` 与同名 CSS 变量，例如 `--cc-colorNeutralBackground1`、`--cc-colorBrandBackground`、`--cc-colorNeutralForeground1`、`--cc-fontFamilyBase`、`--cc-borderRadiusMedium`。页面不能用主题桥读取用户资料或会话内容；也要避免把口令、密钥、临时解锁明文写进本地偏好。宿主在 iframe 内容前注入关闭网络的 CSP，`fetch`、`XMLHttpRequest`、外部图片、表单提交与子框架都不能越过页面边界。服务端命令的权限、限流、事务和审计仍在服务端检查，页面与宿主桥都不能绕过。完整协议见[隔离插件界面](../plugin-loader/UI-SURFACES.md)。

`ready` 解析出的初始上下文还包含 `scope`、按 `client.conversations.v1` 授权才会出现的会话列表 `conversations`、本机布尔偏好 `local` 和 `passkeysSupported`。设置界面使用这套上下文时必须把口令与恢复码只留在页面内存，在一分钟、切到后台、离开页面或公用电脑切窗时清除；本地偏好只保存布尔开关，不保存认证材料。

## 服务端入口

服务端程序由 `src/server.ts` 编译，入口同名。宿主传入的消息事实只有三项：

```json
{ "length": 12, "images": 1, "forwarded": false }
```

`length` 是文本码点数，`images` 是消息中放置的图片数，`forwarded` 表示存在转发来源或合并记录。程序返回布尔值。返回 `false`、非布尔值、抛出异常或超过时限都会拒绝本次发送，错误码为 `plugin_limit`；相同插件标识与版本连续三次异常后暂停调用，直到管理员停用或换版，进程重启会清除计数。

服务端程序不能取得消息原文、数据库、文件路径、Redis、设备密钥、用户令牌或网络对象。周期任务与 HTTP 路由通过清单声明后由宿主调用同一命令；插件不能注册任意命名回调、服务端页面或执行任意 SQL。出网只能通过 `host.network.fetch` 访问清单声明的 HTTPS 源站。

### 消息发送钩子 beforeSend / afterSend

声明 `server.hooks` 后，服务端程序还会导出对应入口。`beforeSend(facts, host)` 处理新消息写入前的时机：

```ts
export const beforeSend: BeforeSend = (facts, host) => {
  if (facts.text.includes('屏蔽词')) return { allow: false }
  if (facts.text === '旧格式') return { text: '新格式' }
  host.log('info', '准备发送')
}

export const afterSend: AfterSend = (facts, host) => {
  host.log('info', '消息已写入 ' + facts.seq)
}
```

`facts` 包含 `text`、`images`、`forwarded`、`conversation`、`sender`；`afterSend` 另有 `seq`。`beforeSend` 只允许返回 `{ allow?: boolean, text?: string }`，其中 `allow: false` 拒绝发送，`text` 最长 16384 字符；返回空对象或空值表示不修改。拒绝、异常、非法形状与每次 100 毫秒/总 500 毫秒预算失败都会使这次发送以 `plugin_limit` 失败并回滚写入。改写后的正文仍要经过最大长度、其它校验器和保护规则。

`afterSend` 的返回值被忽略，运行在每插件保存点内：它可以看到消息序号并写插件日志或查询声明表，但读取写入权限按只读处理；异常会回滚该钩子自己的数据写入并记录警告，不撤销已经写入的消息。两个钩子都只能通过 `host.log`、`host.now` 与只读 `host.tables` 访问宿主，数据表写入仍只由 `mutates: true` 命令执行。

### 服务端命令 command(name, input, state)

声明 `server.commands` 的插件需要导出 `command`。宿主只调用清单声明的命令名，每次调用新建隔离上下文，传入命令名、宿主构造的 JSON 入参和该账号的插件状态文档。返回形状固定为 `{ output, state? }`：`output` 必填且最多 16384 字符，`state` 可省略，给出时最多 65536 字节并在事务内替换旧状态。返回其他键、Promise、函数、非 JSON 或超限都按 `plugin_response` 拒绝。

```ts
import type { HandleCommand } from '@closechat/plugin-sdk'

export const command: HandleCommand = (name, input, state) => {
  const text = input && typeof input === 'object' && 'text' in input ? String(input.text) : ''
  const total = state && typeof state === 'object' && 'total' in state ? Number(state.total) + 1 : 1
  return { output: '第 ' + total + ' 次，' + text.length + ' 个字符', state: { total } }
}
```

状态是宿主在 `plugin_storage` 中按插件 ID 与账号 ID 保存的一份 JSON 文档，不是任意 SQL 或表访问。没有 `storage.kv` 权限时返回 `state` 会被拒绝，且旧状态不会被修改。入参超过 8192 字符、执行超过 100 毫秒、状态或输出超限、同时启用校验器异常计数达到上限时都会拒绝本次命令；命令返回前宿主不提交事务。声明 `mutates: true` 的命令成功后写入 `plugin.access` 审计，只含插件、命令、设备与结果。

### 声明的数据表 host.tables

清单同时声明 `storage.data: true`、`storage.data.v1` 与 `storage.tables` 后，`command` 的第四个参数带有 `host.tables`。宿主只接受清单中已经声明的表名和列名，不提供原始 SQL。函数返回的每个值都来自插件自己的表，账号范围的表自动按当前账号过滤。

```ts
const rows = host.tables.query({ table: 'notes', where: [{ column: 'pinned', op: 'eq', value: true }], limit: 20 })
host.tables.insert({ table: 'notes', rows: [{ id: 'n-1', body: '文字', pinned: false }] })
host.tables.update({ table: 'notes', where: [{ column: 'id', op: 'eq', value: 'n-1' }], values: { body: '修改' } })
host.tables.delete({ table: 'notes', where: [{ column: 'id', op: 'eq', value: 'n-1' }] })
host.log('info', '已保存一条记录')
```

| 方法 | 入参限制 | 返回 |
| --- | --- | --- |
| `query` | 可选 `where` 最多 8 项，条件只支持 `eq` 与 `in`；`order` 最多 2 项；`limit` 默认 50、最大 100；`offset` 最大 10000 | 声明列的 JSON 对象数组，最多 32 KiB；不返回宿主归属列 |
| `insert` | 每批 1 至 20 行，只接受声明列；非空列必须给值；值是 JSON 原始类型 | `{ inserted }` |
| `update` | 必须给非空 `where`；`values` 至少一项 | `{ updated }` |
| `delete` | 必须给非空 `where` | `{ deleted }` |

写入只允许在清单声明 `mutates: true` 的命令中发生。宿主在命令的同一事务内执行全部读写，后续失败或超限都会回滚；重复主键返回 `plugin_duplicate`，数据表尚未同步返回 `plugin_storage_missing`。每个值都按声明类型检查：`string` 最多 255 字符、`text` 最多 16384 字符、`integer` 是有符号 32 位整数、`boolean` 是布尔值、`json` 最多 8192 字符、`timestamp` 是非负安全整数毫秒。

guest 是同步执行的。宿主用重放方式实现等待数据调用：程序先发出数据请求，宿主在同一事务内执行，再用相同入参重新进入程序并回放已经取得的结果；一个命令最多 8 次宿主调用，最多进入程序 9 次，总预算 500 毫秒。程序通过 `host.now` 读取本次调用的固定毫秒时间；同一次调用内发出多次宿主请求时，入参必须可重复生成，不能把 `Date.now()` 或随机值放进请求参数。相同调用位置出现不同方法或参数会按 `plugin_execution` 拒绝。

### 插件日志 host.log

`host.log(level, message)` 接受 `info`、`warning`、`error`，每次命令最多 12 条，每条最长 300 字符。日志在命令提交后写入共享 `plugin_logs`，来源为插件标识，出现在管理端日志页；不写用户输入、口令或消息正文。日志失败不影响已经提交的业务命令，终端仍保留服务器日志。命令失败时不会把未提交的 guest 日志写入共享表。

`server.commands` 最多 8 项，名称只使用小写字母、数字和连字符。每条命令最多 80 字符中文标签和 200 字符说明；标签用于工具页按钮，说明只作为辅助文字。

### HTTP 路由与定时任务输入

`server.routes` 声明的路由命中后，宿主调用清单中声明的命令，输入固定为 `{ method, path, query, body }`。`method` 是大写方法名，`path` 是相对插件前缀的路径，`query` 是查询参数对象，`body` 是已解析的 JSON 请求体或 `null`。命令返回的对象被当作 HTTP 响应校验：`{ status, body?, contentType? }`，状态 200 至 599，媒体类型只允许 `application/json` 与 `text/plain`，正文序列化后不超过 16 KiB。账号路由按当前账号执行，公开路由没有账号上下文，只能访问 `scope: "global"` 的表与日志。

`server.tasks` 声明的任务到期时，宿主调用对应命令，输入为 `{ task, scheduledAt }`，`scheduledAt` 是本次计划执行的毫秒时间。任务没有账号状态，不能使用 `storage.kv`，只能用全局表与日志；同一任务运行期间不会再次启动，失败记录阶段与调度警告。声明 `mutates: true` 的命令由宿主写 `plugin.access` 审计，公开路由和任务的审计操作者为空。

### 出网请求 host.network.fetch

```ts
export interface NetworkRequest { url: string; method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: string }
export interface NetworkResponse { status: number; contentType: string; body: string }
```

只有清单声明 `server.network` 与 `network.fetch.v1` 的服务端命令可以调用 `host.network.fetch(request)`，不能用于 `beforeSend` 或 `afterSend`。地址必须属于声明过的 HTTPS 源站，不能含账号密码或片段，只接受 `GET` 与 `POST`；请求体最多 4096 字节，请求头最多 8 项，名称符合 `^[a-z0-9-]{1,40}$` 且值不含 CR、LF 或 NUL。宿主拒绝 `cookie`、`host`、`connection`、`content-length`、`transfer-encoding`、`upgrade`、`accept-encoding`、`origin`、`referer`、`via`、`proxy-*`、`x-forwarded-*` 与 `user-agent`，并写入固定的 `user-agent`。

响应只包含状态码、去参数并截断到 80 字符的媒体类型以及最多 32 KiB 的 UTF-8 正文。宿主不跟随重定向，3xx 原样返回；单次请求超时 5 秒，连接失败返回 `plugin_network`，响应超限返回 `plugin_limit`，非法源站、方法、头部或正文返回 `plugin_input`。带出网权限的命令总预算为 10 秒，仍受每次宿主调用 8 次与单轮 100 毫秒 CPU 预算限制；请求参数在重放中必须保持一致，不能带随机值或当前时间，需要时间时使用 `host.now`。

### 跨插件调用 host.rpc.call

声明了 `server.uses` 与 `server.rpc.v1` 的服务端命令可以调用 `host.rpc.call(plugin, service, input)`。宿主检查调用方确实声明了目标插件与服务、服务名属于提供方 `server.provides`、提供方已启用且数据表已同步、调用方声明的版本范围满足提供方服务版本；任一不满足分别返回 `plugin_rpc_denied` 或 `plugin_rpc_unavailable`。`input` 序列化后最多 8 KiB，返回结果最多 16 KiB。提供方命令在调用方事务内执行，共享账号上下文；调用最多嵌套 3 层，超过返回 `plugin_rpc_depth`。消息钩子的宿主对象不提供 RPC 桥。完整清单示例与版本规则见[清单](MANIFEST.md)。

## 保护服务与视图

`render` 与 `event` 组成通用页面程序，`selection` 只处理序号与保护来源。`inspect` 同步判断，`protect` 按次等待宿主服务。参数、权限、请求示例、预算和失败测试见[动态视图与保护服务](VIEW-AND-PROTECTION.md)。任何来源都不直接取得数据库连接或 DOM。

### 受保护消息的操作

保护程序在 `access.effects` 声明支持的消息操作，并同时申请 `message.authorize.v1` 和 `messages.authorize.v1`。以下是可以放入 `access` 的字段示例。动作名由插件定义，宿主按 `kind` 调用。

```json
{
  "effects": ["message.forward", "message.delete", "message.recall"],
  "operations": [
    { "name": "explain", "kind": "review" },
    { "name": "consent", "kind": "authorize" },
    { "name": "beginAssertion", "kind": "authorizeChallenge" },
    { "name": "finishAssertion", "kind": "authorizeKey" }
  ]
}
```

前两种用途各声明一次。使用通行密钥时同时提供后两种用途、凭据字段和 WebAuthn 服务。这些动作不接受自定义输入或输出字段，不能从嵌入页面代替用户提交。

1. `command.operation` 提供来源会话和升序序号。转发另有目标会话、逐条或合并模式及署名选择。宿主从数据库计算 `guarded` 和 `impact`，前者只列出本提供者命中的序号，后者包含操作效果、本人发送的条数、批量与跨会话标志。不能自行提供这些事实。
2. 预审返回 `{prompt}`。提示可包含一个布尔选项、放弃时的确认文案或明确的拒绝。提交时按当前设置复算，检查 `revision`、`choice` 和 `confirmed`。不得依赖用户一定看过预审。
3. 口令调用 `verify`，通行密钥使用 `assertionOptions` 和 `assert`，后者只可更新已验证凭据的计数器。成功返回 `{decision:"allow"}`，转发还可返回 `{decision:"inherit"}`。宿主核实验证结果后才签发操作票据。程序不能读取正文、改标记或返回自制票据。

需要让用户调整偏好时，预审可在 `prompt.settingsLink` 中给出不超过 48 字符的链接文字。宿主将文字接在说明末尾。仅当本插件提供设置入口时才显示。点击后取消本次授权，沿用本插件的全局设置路由，不接受自定义网址、其他插件标识或操作参数。入口是否出现及其文案由提供者决定。当前只打开设置首页，[统一搜索与列表定位](../settings/SETTINGS-AND-PERSONALIZATION.md#设置搜索与列表定位计划)尚未实现。

`prompt.passkey` 表示本次可以使用通行密钥验证。可选的 `prompt.passkeySetup` 形如 `{ label: "添加通行密钥", page: "register" }`，用于打开本插件的登记页。`label` 最长 48 字符，`page` 必须指向 `settings.page` 界面已声明的子页，界面还要声明会话上下文。两种入口可同时存在，例如本站有可用密钥，但当前设备还没有登记。插件按设备、站点和登记限额决定返回哪些入口，宿主再检查浏览器支持和本机限制。

选择登记会取消当前操作。设置页另行验证，返回会话后需重新发起操作。页面之间不传递口令、授权票据或尚未提交的选择。面向严格校验旧版提示结构的宿主发布时，先升级宿主，再启用返回 `settingsLink` 或 `passkeySetup` 的插件。

一次选择 1 至 100 个不重复的正整数序号。提示标题最多 64 字符，说明、选项和确认文字各最多 240 字符。口令长度为 10 至 128 字符。单次命令最多携带 4 张操作票据。声明缺少验证动作、重复指定用途、用设置票据代替口令，或在提交时更换目标，都不能获得相应操作权限。

[协议类型](../../plugins/sdk/index.d.ts)与[事务边界](../plugin-loader/PROTECTION.md#受保护消息的操作授权)共同定义可用能力。新增选择已有消息的加密命令时，先在[共享契约](../../packages/shared/src/plugins.ts)定义实际效果并接入写入检查。宿主不从菜单文案推断风险，插件也不能把已有命令降级为普通访问。

## 权限对应

| 权限 | 对应声明或能力 | 说明 |
| --- | --- | --- |
| `theme.palette.v1` | `appearance.accent` 与 `client.colors` | 只能提供色板；客户端偏好保存在浏览器本机 |
| `settings.page.v1` | `settings.page` 与 `client.page` | 设置导航与工具页 |
| `ui.view.v1` | `client.view`、`render`、`event` | 插件页面程序；宿主渲染校验后的视图并管理表单和清理 |
| `ui.surface.v1` | `client.surfaces`、隔离 iframe 与宿主桥 | 页面只能调用声明的桥方法与公开命令，不能访问宿主 DOM 或网络 |
| `client.conversations.v1` | `client.context: ["conversations"]` | 页面程序可读取会话名称、会话 ID 与对方账号标识，用于规则或范围选择 |
| `ui.shortcut.v1` | `chat.toolbar`、`message.context`、`selection.toolbar` | 打开工具页的声明式入口 |
| `ui.action.v1` | `chat.toolbar`、`message.context`、`selection.toolbar` 与 `client.actions` | 直接调用已声明服务端命令的菜单或工具栏动作 |
| `message.validate.v1` | `server.program` | 按事实校验新消息 |
| `message.limit.v1` | `server.maxLength` | 按 UTF-16 字符数限制消息长度 |
| `message.before_send.v1` | `server.hooks` 的 `message.beforeSend` | 在写入前检查、拒绝或改写正文 |
| `message.after_send.v1` | `server.hooks` 的 `message.afterSend` | 在写入后接收发送事件用于观察与日志 |
| `server.command.v1` | `server.commands` 与 `command` 入口 | 只运行已声明的隔离命令 |
| `storage.kv.v1` | `storage.kv` | 按账号保存命令状态文档 |
| `storage.schema.v1` | `storage.tables` | 声明插件数据表，由管理员审阅后同步 |
| `storage.data.v1` | `storage.data` 与 `storage.tables` | 通过 `host.tables` 读写自己声明的数据表 |
| `http.route.v1` | `server.routes` | 提供需要登录的服务器 HTTP 路由；命令必须已声明 |
| `http.public.v1` | `server.routes` 中的 `auth: "public"` | 公开无需登录的路由；还需同时声明 `http.route.v1` |
| `server.task.v1` | `server.tasks` | 按 30 至 86400 秒周期运行已声明命令，无账号上下文 |
| `network.fetch.v1` | `server.network` | 通过 `host.network.fetch` 访问清单列出的 HTTPS 源站 |
| `server.rpc.v1` | `server.uses` | 通过 `host.rpc.call` 调用声明的其他插件服务 |
| `server.rpc.provide.v1` | `server.provides` | 向其他插件提供版本化服务 |
| `message.protect.v1` | 已审批的保护程序 | 还需核对相应服务、观察与 UI 权限 |
| `message.authorize.v1` | 受保护消息的操作授权 | 还需 `messages.authorize.v1`、操作范围与验证动作 |

权限与槽位必须和清单声明严格对应，多报、漏报与重复都会在安装或装载前失败。归档上限 2 MiB、README 与单端程序的大小限制见[清单与版本判断](MANIFEST.md)。

## 失败与降级

| 情况 | 宿主行为 |
| --- | --- |
| 清单字段非法、版本不兼容、依赖缺失或槽位越权 | 安装或启用前拒绝 |
| 客户端程序装载失败 | 当前插件停用并在卡片和日志中标明，其他插件继续工作 |
| 工具运行失败或输出越界 | 工具页显示固定失败说明并记一条客户端日志，不把异常原文交给页面 |
| 服务端命令返回非法形状、超时或超限 | 命令失败，状态不落库，事务回滚，页面显示稳定错误 |
| 命令访问未声明的表、越界值或未授权的写入 | 按 `plugin_invalid` 或 `plugin_input` 拒绝，事务回滚 |
| 数据表尚未由管理员同步 | 返回 `plugin_storage_missing`，不自动执行 DDL |
| 宿主调用次数超过上限或重放不一致 | 返回 `plugin_host_limit` 或 `plugin_execution`，不提交任何更改 |
| 声明表存在必须回填的差异 | 管理端显示 blocker，不同步任何语句，直到人工处理 |
| 服务端校验失败或暂停 | 发送被拒绝为 `plugin_limit`，日志记录暂停原因 |
| 目录暂时不可达 | 保留本机插件入口，托管入口显示同步失败并可重试 |
| HTTP 路由未声明、插件停用或路径不匹配 | 返回 404 `not_found`，已停用插件不暴露路由信息 |
| 路由限流超出预算 | 返回 429 `rate_limited` 与 `retry-after`，命令不执行 |
| 出网源站、请求头或正文不符合声明 | 返回 `plugin_input`，不发起连接；网络失败返回 `plugin_network`，响应超限返回 `plugin_limit` |
| 任务在没有账号上下文时访问账号表或保存状态 | 返回 `plugin_invalid`，本次任务失败并写固定警告日志 |
| 跨插件调用未在 `server.uses` 声明、服务不可用或版本不符 | 返回 `plugin_rpc_denied` 或 `plugin_rpc_unavailable`，不执行提供方程序 |
| 跨插件调用超过 3 层嵌套 | 返回 `plugin_rpc_depth`，整个调用事务回滚 |
| 插件被禁用或策略禁止 | 客户端入口撤下；已存在的服务端保护关系保持不变 |

## 尚未开放的接口

客户端插件没有直接网络请求，也不能把 React 组件挂进宿主树；需要自定义界面时使用隔离 iframe 与宿主桥。服务端插件已能声明 HTTP 路由、周期任务、受限出网与跨插件 RPC，但仍没有插件常驻进程、全站媒体存储驱动替换或自动更新。消息发送前后的受控钩子只存在于服务端程序，客户端不能注册或改写。声明式设置表单、隔离界面、服务端命令、消息钩子、按账号状态、声明表的受限读写、插件日志、HTTP 路由、定时任务与受限出网已经开放；结构化数据只能通过声明式表结构由管理员同步，不能执行任意 SQL、访问未声明表或获取数据库连接。浏览器使用 IndexedDB 记录安装与偏好、本地界面设置，并按[资源协议](../plugin-loader/PROTOCOL.md#能力协商与资源下载)缓存程序，服务端持有插件注册表、命令状态、声明表与消息锁保护标记。扩展这些接口前先在同目录补充协议、拒绝路径、负例测试与用户可见降级，不能以“先能跑”的方式直接注入宿主对象。

### 进入设置的两条路径

调用 `await window.closechat.settings.unlockPasskey()` 时无需传凭据或操作名。保护清单要同时提供 openChallenge、openKey 两个用途和 WebAuthn 服务。普通命令不能替代此桥。页面只在用户明确选择时调用，失败后允许重试或改用口令，取消和离开时清空输入。成功后使用与口令入口相同的 settings.run。参考[用途和提交约束](CHAT-INTERACTIONS.md)。

## 气泡、反馈和对象桶

客户端通过 [message.bubble](../plugin-loader/UI-SURFACES.md#消息气泡与操作反馈) 在激活时返回样式、徽标与按键声明。服务端命令可使用 [host.objects.request](OBJECTS.md) 分段读写，或用版本化 RPC 暴露对象服务。两者都在清单申请独立权限，不需要给界面传递 DOM 或存储凭据。

## 分端事件日志

在各自的 client 或 server 中声明 journal。下例是客户端片段，服务端只接受 loaded 和 success。

```json
{
  "journal": {
    "loaded": "标注工具已就绪",
    "success": { "save": "已保存标注" },
    "events": {
      "editorReady": { "level": "info", "message": "编辑器已加载" },
      "previewUnavailable": { "level": "warning", "message": "预览暂不可用" }
    }
  }
}
```

- loaded 由宿主在该端加载成功后写入。无需作者手动打印插件名和版本。服务端声明随 server 一起从客户端目录剥离。
- success 最多 48 个键。服务端按已提交的保护动作或普通命令名匹配，客户端按已完成的保护交互 ID、cleared 或设置桥动作匹配。普通命令也可使用已有的服务端 host.log。相同事件只选择一种记录方式。
- 页面需要主动记录时调用 `await window.closechat.log("editorReady")`。仅提交事件名，来源、级别和文字由宿主从当前活动包确定。events 最多 32 个，级别为 info、warning 或 error。每个活动包每 60 秒最多接受 24 条主动事件。未知事件、附加参数和失效页面均应拒绝。日志失败不应导致业务重试。
- 每条声明文本 1 至 80 个字符，禁止控制字符。禁止将用户输入、会话标识、消息、附件链接、个人规则、密钥、令牌或网络错误原文拼入日志。审计独立于日志，不以客户端成功提示作为授权凭证。

宿主的[事件对照表](../plugin-loader/README.md#事件对照)列出各端自动记录的字段与时机。插件无需重复写加载成功或桥调用成功。自有事件应只补充宿主看不到的事实，例如界面拿到有效配置后完成初始化。拒绝事件、网络错误和关闭回执不应触发成功日志。服务端普通命令日志与 RPC 子记录一起跟随事务，查询时以请求号前缀联系管理审计，回滚后只查根调用故障。自动检查命中显示 message.inspect 和数量，禁止写入关键词。

## 当前会话临时投影

插件接口 1.1。保护提供者同时申请 `message.active.v1` 和 `access.activeView: true`，声明缺失、多余权限、缺少导出、非法时长分别在清单、入口或调用时拒绝。客户端要启用聊天交互槽位。纯服务端、旧客户端或未启用的页面没有临时投影。普通命令、设置页、RPC 和交互回调均无此票据。

```ts
import type { ActiveView } from '@closechat/plugin-sdk'
export const activeView: ActiveView<{ allowed: string[] }> =
  ({settings, deviceRef}) => settings.allowed.includes(deviceRef) ? 120 : false
```

这个同步入口只在前台进入会话且有已配置账号时运行，使用与 inspect 同级的隔离和输入预算。参数还包含 conversation。返回 false 表示不授权，0 表示持续在场，30 至 3600 的整数表示最长闲置秒数。页面的键盘、指针、滚轮和触摸输入可以续闲置时间，服务端独立限制每次连接续期不超过 30 秒。客户端活动是登录设备报告的事实，无法证明真人在看。高敏感场景应维持立即遮蔽。

宿主协议见[在场授权](../plugin-loader/PROTOCOL.md#在场授权)。自定义审批仍须组合已批准的验证原语，不能通过扩充 JSON 字段自授新的凭据种类。

## 界面权限

隔离设置页通过 [permissions.has 与 permissions.request](../plugin-loader/UI-SURFACES.md#运行期间请求权限) 查询和申请已声明的能力。优先直接调用宿主会话选择器。只有自定义流程需要提前判断时才单独询问。客户端代码无法替尚未审核的新版本申请运行权限，服务端任务也无法向任意在线用户弹出授权窗口。

## 发现服务与任务撤销

普通命令在声明 server.rpc.v1 后调用 `host.rpc.discover()`。返回项为 `{plugin,service,version}`，范围受 server.uses、服务提供方启用状态及版本限制。实际调用 host.rpc.call 时复核。插件不得根据一次发现结果长期假定授权仍在。保护事务与发送判断不因增加发现接口获得普通命令桥。

任务在插件禁用、策略禁止和调度器停止时撤销，命令、周期或版本变化后重新排期。数据库咨询锁避免同一任务在并发连接上重叠。调用方应令外部写入幂等，已送达的网络请求无法撤回，崩溃和多进程重试仍可能重复。命令 Worker 容量耗尽或异常退出时，本次调用失败并清理工作线程。后续调用重新获取线程并新建来宾上下文。

---

[插件开发索引](../index.md#插件开发)　[清单与版本判断](MANIFEST.md)
