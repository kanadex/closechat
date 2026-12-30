<!--
status: active
version: 0.1.0
stage: S0
summary: "核对包身份、版本、依赖、权限、入口及兼容条件。"
-->

# 清单与版本判断

> **现行**（版本 `0.1.0`，阶段 S0）
>
> 作者清单描述插件身份、兼容范围、依赖和权限。SDK 在制包时补入说明和程序。宿主拒绝未知字段，安装前还会检查各入口的声明能否一起使用。阅读示例时要区分作者填写的字段与制品才有的内容。
>
> 2026-12-20 接入跨版本目录协商（[`1dab500`](https://github.com/kanadex/closechat/commit/1dab5003ba3081df07857709d296a24533e4d369)）后，同一归档向不同客户端提供的入口可能不同。更新时新增权限要重新审阅。排查入口缺失还应分别核对服务端是否启用、当前浏览器是否已授予新增权限。

`manifest.json` 描述插件身份和运行时所需能力。发布包还包含 SDK 填入的 `readme` 与 `program`。宿主按[字段契约](../../packages/shared/src/plugins.ts)解析完整包，按[装载规则](../../packages/plugin-loader/registry.ts)验证语义。未知字段被拒绝。下面是一个只使用客户端工具页的清单，需配合[客户端入口](DEBUGGING.md)使用。

```json
{
  "id": "example.counter",
  "version": "1.0.0",
  "apiVersion": 1,
  "name": "字符计数",
  "author": "Example",
  "description": "统计手动输入的字符数量。",
  "engines": { "client": "^1.0.0" },
  "platforms": ["web"],
  "permissions": ["settings.page.v1"],
  "requires": [],
  "optional": [],
  "client": {
    "page": "输入要统计的文字。",
    "slots": ["settings.page"]
  }
}
```

## 身份和版本

ID 最长 64 字符，至少两段，每段用小写字母开头，可继续使用小写字母、数字或连字符。名称和作者最长 80 字符，简介最多 300。`closechat.` 由宿主保留。不要用安装来源、作者显示名或文件名作为 ID。

可选元数据只用于管理面板展示，不参与权限：`homepage` 是 HTTPS 地址，`license` 最长 80 字符，`icon` 取 `puzzle`、`palette`、`lock`、`note`、`shield`、`wrench`，`category` 取 `appearance`、`privacy`、`productivity`、`integration`、`utility`。缺少元数据时宿主使用默认图标，不推断权限。

| 值 | 负责的判断 |
| --- | --- |
| `version` | 包自身的稳定三段版本，独立更新必须大于已装版本。每段最多六位，不允许多余前导零 |
| `apiVersion` | 清单格式，目前固定为数字 1 |
| `engines.client` 和 `engines.server` | 宿主插件接口版本范围，当前比较基准为 1.1.0，与应用版本分开 |
| 权限名的 `v1` | 接口数据形状，新增不兼容参数时应另建版本，不复用旧字段 |

允许完整版本、`=1.0.0`、`^1.0.0`、`>=1.0.0`、`<2.0.0` 和 `>=1.0.0 <2.0.0`。不支持通配符、预发布、并集或缺省小版本。范围包含当前版本时显示兼容，超出范围时拒绝，未声明的端显示未验证，格式错误拒绝。`platforms` 可以列出 web、desktop、android 和 ios。当前存在客户端入口时必须包含 web。其他平台尚未实现装载器。

## 权限与位置

| 权限 | 声明 | 调用条件 |
| --- | --- | --- |
| `theme.palette.v1` | `client.colors` 和 `appearance.accent` | 1 至 16 组颜色，每项含唯一小写键、名称、六位十六进制色值。客户端返回同序选择和色阶 |
| `settings.page.v1` | `client.page`、`client.forms` 或 `client.view`，以及 `settings.page` | 说明文字最长 4096；表单把字段值交给声明的服务端命令 |
| `ui.shortcut.v1` | `client.page` 与 `chat.toolbar`、`message.context`、`selection.toolbar` 中至少一个槽位 | 入口只打开插件自己的工具页；消息菜单和多选入口把当前文本经内存预填到工具页，用户点击运行后才进入隔离程序 |
| `ui.action.v1` | `client.actions` 与 `chat.toolbar`、`message.context`、`selection.toolbar` 中至少一个槽位 | 菜单或工具栏直接执行清单声明的服务端命令；消息菜单与多选传入当前文本，工具栏传空文本，不打开工具页 |
| `message.validate.v1` | `server` 及编译后的 `server.program` | 处理消息统计字段并给出布尔决策 |
| `message.before_send.v1` | `server.hooks` 含 `message.beforeSend` 及编译后的 `beforeSend` | 在消息写入前检查、拦截或改写正文 |
| `message.after_send.v1` | `server.hooks` 含 `message.afterSend` 及编译后的 `afterSend` | 在消息写入后接收发送事件，用于观察与日志 |
| `message.limit.v1` | `server.maxLength` | 1 至 4096 的整数，宿主按字符串长度限制。普通服务端程序同时声明校验权限，保护程序用 `server.validateSend` 显式增加校验入口 |
| `ui.interaction.v1` | `client.interactions` 和聊天槽位 | [结构化操作和回调](CHAT-INTERACTIONS.md) |
| `message.text.v1` | `client.text` 和交互权限 | 点击时读取有限的未保护正文 |
| `message.protect.v1` | `server.guard` 和 `access` | 使用受控的消息保护命令族 |
| `message.collection.v1` | `access.collection: true` | 提供会话计数、按页读取和设置内分页。原生列表另声明 `access.nativeCollection: true` 和会话上下文，需客户端特性 `ui.collection.v1`，见[界面接口](HOST-API.md) |
| `message.active.v1` | `access.activeView: true` 和同名服务端入口 | 仅对已在场的页面提供命中后临时展示，见[调用约束](HOST-API.md#当前会话临时投影) |
| `message.observe.v1` | `inspect` | 按已配置账号检查新消息 |
| `ui.view.v1` | `client.view` | 插件页面程序，需同时声明 `settings.page.v1` 与 `settings.page` 槽位，客户端程序导出 `render` 与 `event` |
| `ui.surface.v1` | `client.surfaces` | 在隔离 iframe 中运行构建后的 HTML/CSS/JS；设置页、主导航与个性化位置按 `slot` 声明 |
| `ui.chat.toolbar.v1` | `chat.toolbar` | 聊天交互入口 |
| `ui.message.menu.v1` | `message.context` | 单条操作 |
| `ui.message.badge.v1` | `message.badge` | 保护提供者的受保护行徽标 |
| `ui.message.bubble.v1` | `message.bubble` | [气泡样式与操作](../plugin-loader/UI-SURFACES.md#消息气泡与操作反馈)，纯客户端也可使用 |
| `ui.feedback.v1` | `client.feedback: true` | 保护操作的短时反馈，需要气泡权限。可增选 `client.motion: true` 与 `motion(clip)`，见[图形场景](../plugin-loader/UI-SURFACES.md#声明图形场景) |
| `storage.objects.v1` | `storage.buckets` | [私有对象桶](OBJECTS.md)，另需结构权限和服务端命令 |
| `ui.selection.menu.v1` | `selection.toolbar` | 多选操作 |
| `server.command.v1` | `server.commands` 与编译后的服务端 `command` 入口 | 只调用清单声明的命令；入参、状态、输出与执行时间都有上限 |
| `storage.kv.v1` | `storage.kv: true` | 允许服务端命令返回状态文档，由宿主按插件与账号隔离保存 |
| `storage.schema.v1` | `storage.tables` | 声明插件命名空间下的表、列、索引，由管理端显式同步 |
| `storage.data.v1` | `storage.data: true` 与 `storage.tables` | 允许服务端命令通过宿主桥读写自己声明的数据表 |
| `http.route.v1` | `server.routes` | 提供需要登录的 HTTP 路由；每条路由的命令必须在 `server.commands` 中声明 |
| `http.public.v1` | `server.routes` 中存在 `auth: "public"` | 公开无需登录的 HTTP 路由，必须同时声明 `http.route.v1` |
| `server.task.v1` | `server.tasks` | 周期任务，间隔 30 至 86400 秒，命令必须已声明 |
| `network.fetch.v1` | `server.network` | 允许 `host.network.fetch` 访问列出的 HTTPS 源站 |
| `client.conversations.v1` | `client.context: ["conversations"]` | 页面程序的上下文包含会话 ID、会话名称与对方账号标识，仅用于当前账号可见的会话选择 |
| `server.rpc.v1` | `server.uses` | 允许通过 `host.rpc.call` 调用清单声明的其他插件服务；目标插件必须在 `requires` 或 `optional` 中 |
| `server.rpc.provide.v1` | `server.provides` | 把已声明命令对应为可被其他插件调用的版本化服务 |

`requires` 和 `optional` 各最多 16 项，条目可以是插件标识字符串，也可以是 `{ "id": "...", "version": "^1.0.0" }`。必需项在当前安装集合内解析，启用时还要检查提供者是否可用；对象条目的版本范围用与 `engines` 相同的语法校验，版本不满足时返回 `plugin_incompatible`。可选项缺失不阻止启用，但已安装的可选提供者版本不满足时同样拒绝。可选项不会下载或隐式安装，跨来源依赖尚未开放。跨插件调用通过 `server.provides` 与 `server.uses` 声明，见“跨插件 RPC”。权限和槽位必须与声明精确对应，不能借用另一项权限。

数据表声明与运行读写分开授权。只做结构计划时保留 `storage.tables` 与 `storage.schema.v1`；命令要读写表数据时再声明 `storage.data: true` 与 `storage.data.v1`。运行时不传 SQL、连接或表名自由值，只传清单里存在的表名、列名和带类型约束的值。

声明快捷入口时，清单在原有工具页权限外增加 `ui.shortcut.v1`，并在 `client.slots` 中列出实际需要的入口；只声明其中一部分也可以，但不能声明空集合、重复槽位或不在三种入口内的槽位。缺少 `settings.page` 与 `client.page` 时会被拒绝。示例片段：

```json
{
  "permissions": ["settings.page.v1", "ui.shortcut.v1"],
  "client": {
    "page": "输入要处理的文字。",
    "slots": ["settings.page", "message.context", "selection.toolbar"]
  }
}
```

保护协议还要逐项声明 `services` 和对应权限，见[服务对照与示例](VIEW-AND-PROTECTION.md)。来源不会授予额外权限。普通菜单可用 `ui.shortcut.v1` 打开工具页，或用 `ui.action.v1` 执行命令。

声明直接操作时，`client.actions` 最多 8 项，每项由 `command`、`label` 和 `slot` 组成。`command` 必须是 `server.commands` 中已经声明的命令，`slot` 必须同时出现在 `client.slots` 中；同一槽位不能重复同一命令。一个槽位由动作占用后，不再为该槽位显示“打开工具页”的快捷入口。动作只把当前消息或所选消息文本作为 `{ text }` 交给服务端隔离命令，结果通过右上角通知显示，失败显示稳定错误。示例：

```json
{
  "permissions": ["settings.page.v1", "message.validate.v1", "ui.action.v1", "server.command.v1"],
  "client": {
    "page": "输入要统计的文字。",
    "slots": ["settings.page", "message.context"],
    "actions": [{ "command": "remember", "label": "记录字数", "slot": "message.context" }]
  },
  "server": { "commands": [{ "name": "remember", "label": "记录本次统计" }] }
}
```

## 声明式设置表单

`client.forms` 最多 4 张表单，每张表单最多 12 个字段。表单只能调用 `server.commands` 中声明的服务端命令，因此必须同时具备 `settings.page.v1`、`message.validate.v1` 与 `server.command.v1`；表单本身会占用 `settings.page` 槽位，但不要求 `client.page`。宿主在工具页按清单渲染 Fluent 控件，插件不写 JSX、HTML 或 CSS。

| 字段属性 | 规则 |
| --- | --- |
| `name` | 标识名，表单内唯一 |
| `label` | 最长 80 字符 |
| `type` | `text`、`textarea`、`number`、`boolean`、`select`、`secret` |
| `required` | 必填校验，错误留在字段下方 |
| `maxLength` | 只允许 `text` 与 `textarea`，1 至 4096 |
| `options` | 只允许 `select`，至少 1 项且值唯一 |
| `placeholder` | 最长 120 字符 |

表单通过 `action` 保存，可选的 `load` 命令在打开页面时读取当前值。保存时宿主发送 `{ "values": { "字段名": 值 } }`，读取时发送同样的 `values` 初始对象；`load` 的 `output` 必须是包含字段名的对象，字段类型必须匹配。数字字段用 JSON 数字提交，未填写的可选数字为 `null`；布尔字段是布尔值；其余是字符串。`secret` 使用带显隐按钮的口令输入框，不写入本地存储，保存成功后清空。

```json
{
  "permissions": ["settings.page.v1", "message.validate.v1", "server.command.v1"],
  "client": {
    "slots": ["settings.page"],
    "forms": [{
      "id": "settings",
      "title": "同步设置",
      "description": "选择同步范围并保存。",
      "fields": [
        { "name": "mode", "label": "模式", "type": "select", "required": true,
          "options": [{ "value": "a", "label": "全部" }, { "value": "b", "label": "仅本会话" }] },
        { "name": "text", "label": "备注", "type": "textarea", "maxLength": 200 },
        { "name": "enabled", "label": "启用", "type": "boolean" }
      ],
      "action": "save",
      "load": "load",
      "submitLabel": "保存设置"
    }]
  },
  "server": {
    "commands": [
      { "name": "save", "label": "保存设置", "mutates": true },
      { "name": "load", "label": "读取设置" }
    ]
  }
}
```

表单声明不授予服务端数据权限。命令需要保存数据时仍要单独声明并启用 `storage.kv` 或 `storage.data.v1`；需要读写插件表时还必须完成管理端结构同步。表单只把当前字段值交给宿主，不读取账号、消息或密钥。

## 插件页面程序

需要随状态和表单输入改变页面时，在 `client.view: true` 下声明 `settings.page` 槽位，并同时具备 `settings.page.v1` 与 `ui.view.v1`。客户端程序必须导出 `render` 与 `event`，视图是校验后的声明式控件树，不是 JSX 或 HTML。需要让插件页面选择会话时增加 `client.context: ["conversations"]` 与 `client.conversations.v1`，宿主只提供当前账号可见会话的 ID、名称与对方账号标识。页面程序通过 `host.command` 调用声明的服务端命令，通过 `host.passkey` 申请通行密钥操作；完整控件、字段与事件返回形状见[宿主接口](HOST-API.md)与[页面与保护实作](VIEW-AND-PROTECTION.md)。

## 隔离界面与导航

需要自己的 HTML、CSS 或 React 页面时，在 `client.surfaces` 声明界面并增加 `ui.surface.v1`。页面入口放在工程的 `ui/` 下，构建器会把本地样式、脚本和图片内联进安装包。宿主只把构建后的 `html` 放进 `sandbox="allow-scripts"` 的 iframe，页面没有父页面 DOM 或网络访问；命令、主题、导航与偏好通过 `window.closechat` 宿主桥完成。界面不需要 `src/client.ts`，纯界面插件可以只有清单、入口、README 和界面文件。

| 字段 | 规则 |
| --- | --- |
| `id` | 插件内唯一，作为设置或主导航路由的一段 |
| `title` | 页面标题或主导航显示名 |
| `pages` | 可选。设置或主导航界面可声明 1 至 16 个 `{ id, title }`，同一界面下 ID 唯一。用 [子页与会话选择](../plugin-loader/UI-SURFACES.md) 接入宿主导航 |
| `description` | 可选说明 |
| `icon` | 可选图标语义，与插件图标取值相同 |
| `slot` | `settings.page`、`primary.navigation` 或 `appearance.accent` |
| `entry` | 构建前的 HTML 路径，必须位于 `ui/` 下 |
| `html` | 构建器写入的自包含文档，最长 1048576 字符 |

槽位需要同时出现在 `client.slots`：设置界面另需 `settings.page.v1`；个性化界面需要 `theme.palette.v1` 且插件提供配色；主导航不另需设置权限。权限和槽位必须与声明集合完全一致，重复标识、缺少构建产物或未声明槽位都会被拒绝。完整安全模型、路由与宿主桥见[隔离插件界面](../plugin-loader/UI-SURFACES.md)。示例：

```json
{
  "permissions": ["ui.surface.v1", "settings.page.v1"],
  "client": {
    "slots": ["settings.page", "primary.navigation"],
    "surfaces": [
      { "id": "settings", "title": "设置", "slot": "settings.page", "entry": "ui/settings/index.html" },
      { "id": "workspace", "title": "工作区", "slot": "primary.navigation", "entry": "ui/workspace/index.html" }
    ]
  }
}
```

表单说明中的“不写 HTML”只约束 `client.forms` 声明式表单；隔离界面是另一条独立能力，不能借表单字段注入标记或脚本。

## 服务端命令

`server.commands` 最多 8 项，每项声明命令名、中文标签、可选说明与 `mutates`。命令名使用小写字母、数字和连字符。声明命令必须同时提供 `server.program`，编译后入口会多出 `command`；服务端程序仍然保留消息校验入口 `activate`，所以 `message.validate.v1` 仍然必需。

```json
{
  "permissions": ["settings.page.v1", "message.validate.v1", "server.command.v1", "storage.kv.v1"],
  "server": {
    "commands": [{ "name": "remember", "label": "记录本次统计", "description": "累加字符数", "mutates": true }]
  },
  "storage": { "kv": true }
}
```

`mutates: true` 的命令成功提交后写入一条 `plugin.access` 审计。客户端工具页只有在插件启用后显示这些命令按钮；按钮把当前输入文字作为 `{ text }` 发送，命令名必须与清单完全一致。

## 服务器 HTTP 路由

`server.routes` 最多 8 项，每项声明 `method`、`path`、`auth` 与 `command`。方法取 `GET`、`POST`、`PUT`、`PATCH`、`DELETE`；路径由 1 至 4 段小写字母、数字、连字符与下划线组成，不含参数占位符；同一方法下路径不能重复；`command` 必须是 `server.commands` 中已声明的命令。声明任何路由需要 `http.route.v1`，出现 `auth: "public"` 时还需要 `http.public.v1`。路由由宿主挂载到 `/api/v1/plugin/<插件标识>/<路径>`，不向插件转发原始请求头。

路由调用时命令收到的输入固定为 `{ method, path, query, body }`：`query` 是查询参数对象，`body` 是 JSON 请求体或 `null`。命令返回 `{ status, body?, contentType? }`；`status` 为 200 至 599，`contentType` 省略时按 JSON 处理，文本响应使用 `text/plain`，正文不超过 16 KiB，不能返回自定义响应头。`account` 路由按当前账号执行，可以读写账号状态与账号表；`public` 路由没有账号，只能访问 `scope: "global"` 的声明表与日志，不能保存状态。`mutates: true` 的命令照常写 `plugin.access` 审计，公开路由的操作者为空。

```json
{
  "permissions": ["message.validate.v1", "server.command.v1", "http.route.v1", "http.public.v1"],
  "server": {
    "commands": [
      { "name": "webhook", "label": "处理回调", "mutates": true },
      { "name": "status", "label": "读取状态" }
    ],
    "routes": [
      { "method": "POST", "path": "hooks/incoming", "auth": "public", "command": "webhook", "description": "接收外部回调" },
      { "method": "GET", "path": "status", "auth": "account", "command": "status" }
    ]
  }
}
```

## 定时任务

`server.tasks` 最多 4 项，每项包含 `name`、`every` 与 `command`，声明需要 `server.task.v1`。任务名只使用小写字母、数字和连字符且不能重复，`every` 是 30 至 86400 之间的整数秒，命令必须已在 `server.commands` 中声明。任务由聊天进程调度，没有账号上下文，输入为 `{ task, scheduledAt }`，只能访问 `scope: "global"` 的声明表与插件日志，不能使用 `storage.kv` 或账号表。适合把周期结果写入全局表，例如：

```json
{
  "permissions": ["message.validate.v1", "server.command.v1", "server.task.v1", "storage.schema.v1", "storage.data.v1"],
  "server": {
    "commands": [{ "name": "sweep", "label": "清理过期记录", "mutates": true }],
    "tasks": [{ "name": "sweep", "every": 3600, "command": "sweep" }]
  },
  "storage": {
    "data": true,
    "tables": [{
      "name": "runs", "scope": "global",
      "columns": [{ "name": "id", "type": "string", "nullable": false }, { "name": "at", "type": "timestamp", "nullable": false }],
      "primary": ["id"]
    }]
  }
}
```

## 出网来源

`server.network` 最多列出 4 个 HTTPS 源站，例如 `https://api.example.com`，不能带账号密码、路径、查询或片段，同一声明内不能重复。声明来源需要 `server.program`、至少一条 `server.commands` 命令与 `network.fetch.v1`。宿主只允许命令调用 `host.network.fetch` 访问这些源站的源，方法只接受 `GET` 与 `POST`，请求体最多 4096 字节，响应正文最多 32 KiB，重定向不跟随；请求头与禁止字段的完整规则见[宿主接口](HOST-API.md)。

```json
{
  "permissions": ["message.validate.v1", "server.command.v1", "network.fetch.v1"],
  "server": {
    "commands": [{ "name": "notify", "label": "发送通知" }],
    "network": ["https://api.example.com"]
  }
}
```

## 跨插件 RPC

插件可以在 `server.provides` 声明最多 8 个服务，每项包含 `service`、精确三段 `version` 与已声明的 `command`，需要 `server.rpc.provide.v1`。服务名由 2 至 4 段小写字母、数字或连字符用点连接（例如 `translate.v1`）。调用方在 `server.uses` 声明最多 8 项 `{ plugin, service, version }`，需要 `server.rpc.v1`；`plugin` 必须同时出现在 `requires` 或 `optional` 中，`version` 是服务版本范围（与 `engines` 同语法），`service` 与提供方完全一致，`plugin` 不能指向自己。

服务端命令通过 `host.rpc.call(plugin, service, input)` 调用，输入最多 8 KiB、输出最多 16 KiB；目标插件必须已启用、数据表已同步且提供该服务的版本落在调用方声明范围内。调用在调用方同一数据库事务内执行，提供方的命令状态、声明表和副作用审计共用该事务；最多嵌套 3 层，超出返回 `plugin_rpc_depth`，未声明调用返回 `plugin_rpc_denied`，提供方不可用或版本不符返回 `plugin_rpc_unavailable`。消息发送钩子不提供 RPC 桥；客户端封包命令、HTTP 路由与周期任务触发的命令可以使用。

```json
{
  "permissions": ["message.validate.v1", "server.command.v1", "server.rpc.provide.v1"],
  "server": {
    "commands": [{ "name": "translate", "label": "翻译" }],
    "provides": [{ "service": "translate.v1", "version": "1.2.0", "command": "translate" }]
  }
}
```

## 消息发送钩子

`server.hooks` 最多声明 `message.beforeSend` 与 `message.afterSend` 两项，每项必须唯一，并且必须提供 `server.program`；编译后的服务端程序会相应导出 `beforeSend` 与 `afterSend`。钩子仍需要 `message.validate.v1` 与 `activate`，与现有消息校验共用同一入口。

`beforeSend(facts, host)` 收到的 `facts` 是 `{ text, images, forwarded, conversation, sender }`。返回 `{ allow: false }` 会拒绝这次发送；返回 `{ text }` 会在写入与封包前替换正文；返回空对象或 `undefined` 表示不修改。改写后的正文仍会经过长度限制、消息校验与保护规则。`beforeSend` 失败或返回非法形状会拒绝发送并回滚整次写入。

`afterSend(facts, host)` 额外收到 `seq`，返回值被忽略。它运行在每插件独立的保存点内；失败会回滚该钩子自己的宿主数据写入并记录一条固定警告，但不会撤销已经写入并准备投递的消息。钩子只接收声明式 JSON，能使用 `host.tables` 的查询与 `host.log`、`host.now`，不能借此写入数据表；写入仍只属于带 `mutates` 的服务端命令。

```json
{
  "permissions": ["message.validate.v1", "message.before_send.v1", "message.after_send.v1"],
  "server": {
    "hooks": ["message.beforeSend", "message.afterSend"]
  }
}
```

钩子由管理员在安装前审阅权限，普通客户端不能注册或改写钩子。`beforeSend` 会看到消息正文与发送者标识，`afterSend` 还会看到序号；声明这两项权限意味着管理员允许插件处理这些服务器端数据。

## 声明式插件数据

`storage.tables` 最多 8 张表，每张表最多 24 列、8 个索引，主键最多 4 列且必须非空。表名与索引名使用小写字母、数字和下划线；列类型限定为 `string`（VARCHAR 255）、`text`、`integer`、`boolean`、`json`、`timestamp`（BIGINT 毫秒）与 `blob`（MEDIUMBLOB，宿主桥以 Base64 文本读写，单值最多 64 KiB）。宿主把表名写成 `plugin_<插件命名空间>__<表名>`，插件命名空间由 ID 中的点与连字符规范化为下划线；生成后的标识符超过 64 字符时安装前拒绝。`plugin_account_id` 是宿主保留列，作者不能声明。使用 `message.protect.v1` 的保护提供者还必须声明 `settings` 表：`scope: "account"`，列 `slot`（`string`）、`settings`（`blob`）、`revision`（`integer`）全部非空，主键为 `slot`。它是插件自己的数据库结构，需要 `storage.schema.v1` 并由管理员显式同步；聊天宿主不再声明 `plugin_accounts`。

每张表声明 `scope`，默认是 `account`。账号表由宿主增加 `plugin_account_id BINARY(16)`，主键和每个索引都以该列开头，查询、更新和删除都自动按当前账号过滤，插入也由宿主写入归属账号。声明 `scope: "global"` 的表不增加归属列，适合跨账号共享的插件目录数据；同一插件不能借两张表绕过这个归属边界。

```json
{
  "permissions": ["settings.page.v1", "message.validate.v1", "server.command.v1", "storage.kv.v1", "storage.schema.v1", "storage.data.v1"],
  "server": { "commands": [{ "name": "notes", "label": "保存", "mutates": true }] },
  "storage": {
    "kv": true,
    "data": true,
    "tables": [{
      "name": "notes",
      "scope": "account",
      "columns": [
        { "name": "id", "type": "string", "nullable": false },
        { "name": "body", "type": "text", "nullable": true }
      ],
      "primary": ["id"],
      "indexes": [{ "name": "notes_body", "columns": ["body"], "unique": false }]
    }]
  }
}
```

插件不能声明外键、不能声明对核心表的修改，也不能写原始 SQL。宿主只生成建表、可安全补列和缺索引；已有表新增非空列会成为 blocker。删除插件不会删表，数据保留到运维在备份后手工处理。作者通过 `host.tables` 调用带范围限制的查询和增删改，入参、结果和行数上限见[宿主接口](HOST-API.md)；声明 `mutates: true` 的命令才能写入，成功后走既有的 `plugin.access` 审计。

## 安装与拒绝

编译后的清单与内联内容总计最多 1.5 MiB，单个界面最多 1048576 字符，发布归档上限 2 MiB，README 最多 16384 字符，单端程序最多 24576 字符。不要在说明中内嵌图片数据。README 以受限 Markdown 渲染，支持标题、列表、代码和 HTTPS 链接等，原始 HTML 不执行。超长包、重复 ID、循环依赖、缺失必需项、低版本更新、越权入口、重复命令、重复列或非空主键错误都应在安装或启用前被拒绝。宿主不解析指向任意本机路径的入口。


## 协商字段

client.optionalSlots 是 client.slots 的非重复真子集，仅限 chat.toolbar、selection.toolbar 和 message.context。只有不影响其余入口时才把槽位标成可选。渲染代码须能承受可选入口不存在。客户端程序、界面桥、访问协议等能力由完整清单推导，不能以可选槽位绕过。详见[协商协议](../plugin-loader/PROTOCOL.md#能力协商与资源下载)。

client.surfaces[].pages[].parent、client.tokens 和 administration 见[嵌套导航与主题](../plugin-loader/UI-SURFACES.md#嵌套导航与主题)。release 由[签名构建](README.md#发布兼容和故障排查)产生，避免手写签名字段。distribution 是部署策略，不由作者决定。

---

[插件开发索引](../index.md#插件开发)　[发版、更新和验收](RELEASE.md)
