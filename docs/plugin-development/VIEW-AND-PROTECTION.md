<!--
status: active
version: 0.1.0
stage: S0
summary: "选择表单、动态视图或独立界面，并验证消息保护的权限范围。"
-->

# 开发动态视图与消息保护插件

> **现行**（版本 `0.1.0`，阶段 S0）
>
> 固定字段交给 `client.forms`，需要按状态切换说明和控件时用 `client.view`，自带 HTML、样式与脚本时用 `client.surfaces`。三种方式都经宿主桥取得获准的能力，显示一套验证表单并不会授予消息读取权。
>
> 2026-12-30 增加操作授权（[`06e7dfb`](https://github.com/kanadex/closechat/commit/06e7dfb7a4640054840e9dd2413b3086e5af3607)）后，保护程序应分别检查限时查看、处置消息和修改规则。对同一条消息成功查看后再发起转发，仍要按新的动作与目标验证。取消后不得沿用上一次的凭据。

先选择接口。只需一个固定表单时用 [client.forms](MANIFEST.md)。要按状态和表单输入切换说明与控件时用 `client.view` 页面程序；需要自己的 HTML/CSS/JS 页面时用 `client.surfaces` 隔离界面，详见[隔离插件界面](../plugin-loader/UI-SURFACES.md)。要在云聊写入时检查新消息、为当前账号加锁并限时查看时用保护协议。这些入口都使用[同一 SDK](../../plugins/sdk/index.d.ts)，不把插件 React 组件挂进宿主树。

## 练习一，用命令结果刷新视图

从 `pnpm run plugin:export workbench my-counter` 导出工程，进入 `.local/plugin-projects/my-counter`。将以下三个区块分别保存为对应文件，保留 SDK、构建脚本和配置。在 `package.json` 中设置自己的包名，版本与清单一致。原工程的测试针对字数助手，改写练习时也要为新的入口写测试。

### manifest.json

```json
{
  "id": "example.counter",
  "version": "1.0.0",
  "apiVersion": 1,
  "name": "统计字符",
  "author": "Example",
  "description": "只统计提交的文本，不保存内容。",
  "engines": {"client": "^1.0.0", "server": "^1.0.0"},
  "platforms": ["web"],
  "permissions": ["settings.page.v1", "ui.view.v1", "server.command.v1", "message.validate.v1"],
  "requires": [],
  "optional": [],
  "client": {"slots": ["settings.page"], "view": true},
  "server": {"commands": [{"name": "count", "label": "统计"}]}
}
```

### src/client.ts

```ts
import type { ActivateClient, PageEvent, PageRender } from '@closechat/plugin-sdk'

export const activate: ActivateClient = () => ({})

export const render: PageRender = ({ state, form }) => {
  const body = typeof form.body === 'string' ? form.body : ''
  const count = typeof state === 'number' ? state : undefined
  return { sections: [{
    title: '统计字符',
    controls: [
      { type: 'input', bind: 'body', label: '待统计文字', multiline: true, maxLength: 4096 },
      { type: 'button', action: 'count', label: '统计', primary: true, disabled: !body },
      { type: 'text', tone: 'muted', text: count === undefined ? '输入文字后点击统计' : '共 ' + count + ' 个码点' },
    ],
  }] }
}

export const event: PageEvent = async (input, host) => {
  if (input.type === 'init') return { state: null, form: { body: '' } }
  const body = typeof input.form.body === 'string' ? input.form.body : ''
  if (input.action !== 'count') throw Error('plugin_invalid')
  const output = await host.command('count', { values: { body } })
  return { state: output, form: input.form }
}
```

### src/server.ts

```ts
import type { HandleCommand, ValidateMessage } from '@closechat/plugin-sdk'

export const activate: ValidateMessage = () => true
export const command: HandleCommand = (name, input) => {
  const body = (input as {values?: {body?: unknown}} | null)?.values?.body
  if (name !== 'count' || typeof body !== 'string' || body.length > 4096)
    throw Error('plugin_input')
  return {output: Array.from(body).length}
}
```

执行 `pnpm install --ignore-scripts` 和 `pnpm run build`。普通服务端程序目前需要提供发送校验入口，示例的 `activate` 始终放行。将 `dist/closechat.plugin.ccplug` 交管理端核对、安装并启用。用户按策略打开插件，在设置页输入 `猫🐾` 并点击统计，预期出现“共 2 个码点”。这里的统计发生在服务器。纯本机统计可用 [run](DEBUGGING.md)，不必申请这两项服务端权限。

`render` 只根据 `{ state, form, context }` 生成视图，不能访问宿主，也不依赖上一次调用的内存；宿主在表单变化和事件完成后重新调用它。`event` 处理 `init`、`action` 与 `reset`，可以调用 `host.command(name, input)` 执行服务端命令或申请 `auth.passkey.v1` 下的 `host.passkey.create/get`。事件返回 `{ state?, form?, notice? }`，状态最多 64 KiB、表单最多 32 KiB，提示文字最多 200 字符；宿主只保存这些 JSON，不在页面里执行插件 HTML。视图最多 16 个分组，每组最多 48 个控件，行内最多 10 个基本控件；输入、选择、开关与本地开关通过 `bind` 指向表单路径，按钮的 `action` 由插件程序自行处理。含 `secret` 的输入或带 `secret: true` 的 `code` 会启动一分钟、页面隐藏与离页清空，公用设备可开启浏览器级公用电脑模式。字段、事件结果或范围不符合契约时返回 `plugin_response` 并停止本次操作。绘制主题色等宿主视觉由宿主 token 完成，插件只能返回声明式控件与颜色值。

## 练习二，把保护提供者作为外部包加载

1. 在主仓库执行 `pnpm run plugin:export veil my-guard`。用编辑器打开导出的目录，核对 `src/client.ts`、`src/client/selection.ts`、`src/server.ts`、`src/server/state.ts`、`src/server/rules.ts`、`src/server/adapter.ts`、`ui/settings/`、测试、README、SDK 和工作流。改为自己的 ID，例如 `community.locker`，同步更新包名、作者与说明。原 ID 对应的数据不会自动继承。
2. 在导出目录执行 `pnpm install --ignore-scripts`、`pnpm run check`。在隔离实例由管理员核对 21 项权限、6 项宿主服务、客户端和服务端接口范围与数据库结构，然后启用。不要给运行中的用户实例安装未审阅的保护程序。
3. 访问 `/settings/plugins/community.locker`。首次设置独立口令，保存一次性恢复码。选取测试会话，增加一条仅匹配对方的模糊规则，在有效设置授权内保存。发送能命中和不能命中的消息，检查双方视图、引用、搜索以及设备间同步。
4. 先用错误口令查看，再用正确口令。错误不得返回正文，正确结果只留在本页。公用电脑模式下切换窗口应清空。移除保护后重新同步。卸载前先处理仍需读取的标记。删除程序不会自动解除保护。

直接从空目录开发可用[签收箱生成器](README.md#从空目录创建)。在场查看需要单独申请 [message.active.v1](HOST-API.md#当前会话临时投影)，服务端按设置决定是否授予前台会话临时展示权限。旧包省略该权限时始终立即遮蔽。

### 清单怎样计数

[参考清单](../../plugins/builtin/veil/manifest.json)使用 `server.guard: true`、`client.surfaces` 设置页和五个聊天槽位。解析器对以下服务和对应权限逐项比对。

| services 项 | permissions 项 | 可用方法与约束 |
| --- | --- | --- |
| `account.sealed.v1` | `storage.sealed.v1` | `load`、`insert`、`update`。必需。读写插件自己声明的 `settings` 表；当前账号密封设置最多 65536 字节，初次写入限 create 用途，更新需验证 |
| `credentials.argon2.v1` | `auth.password.v1` | `hash`、`verify`。单次命令合计最多 3 次，验证须使用本次请求提供的凭据和已存校验值 |
| `credentials.webauthn.v1` | `auth.passkey.v1` | `registerOptions`、`register`、`assertionOptions`、`assert`。宿主生成挑战、检查来源与签名 |
| `messages.selection.v1` | `message.selection.v1` | `selection`。必需。由用户请求固定会话和 1 至 100 个序号 |
| `messages.history.v1` | `message.scan.v1` | `history`。验证后读取指定范围最近至多 1000 条未保护消息，每次最多 64 条 |
| `events.protection.v1` | `events.protection.v1` | `guards`。必需。一次提交变更，只能使用本次选取或扫描返回的行 |

保护提供者在 `storage.tables` 中声明 `access.table` 指定的表。本例取名 `settings`，要求 `scope: "account"`，列 `slot`（`string`、非空）、`settings`（`blob`、非空）、`revision`（`integer`、非空），主键为 `slot`。宿主按插件标识生成实际表名并只通过管理员审阅的数据库同步创建；聊天宿主不再声明 `plugin_accounts` 表。保护标记仍存放在宿主统一维护的保护标记表中，以支持消息投影与搜索的强制遮蔽。清单必须同时具备 `storage.schema.v1`。

该示例还申请气泡和反馈权限。`message.protect.v1` 和 `message.observe.v1` 声明命令族与新消息检查。`settings.page.v1` 和 `ui.surface.v1` 启用插件设置页，`client.context: ["conversations"]` 额外申请 `client.conversations.v1` 以读取会话名称与对方账号标识。`ui.chat.toolbar.v1`、`ui.message.menu.v1`、`ui.message.badge.v1`、`ui.selection.menu.v1` 启用四个会话插槽。另申请 `ui.interaction.v1` 才可使用回调。通过 `ui.message.bubble.v1` 和 `ui.feedback.v1` 提供[气泡与操作反馈](../plugin-loader/UI-SURFACES.md#消息气泡与操作反馈)。`requires` 和 `optional` 只填其他插件 ID。这里两项为空，SDK 和 TypeScript 是构建依赖。不能通过伪造插件依赖来申请宿主服务。

### 按调用顺序修改

- [客户端入口](../../plugins/builtin/veil/src/client.ts)的 `activate` 返回可序列化的 `interactions` 和 `bubble`，有效期为 5000 至 60000 毫秒；[选择规则](../../plugins/builtin/veil/src/client/selection.ts)的 `selection({id,rows})` 返回 `{locked,other}`，前者只含本插件已保护的序号，后者只含未保护序号，不得包含别的提供者或虚构序号。
- [设置界面](../../plugins/builtin/veil/ui/settings/index.html)在自己的隔离 iframe 中处理口令流程、规则编辑、历史扫描、通行密钥和一次性恢复码；它通过 `window.closechat.settings` 解锁并执行设置操作，`window.closechat.command` 处理初始化与恢复，通过 `passkey` 桥调起系统认证器，通过 `local` 桥保存浏览器级公用电脑模式，并在超时、隐藏或离页时清空页面内存。宿主只给主题令牌与会话上下文，不进入账号状态。删去可选服务时同步移除对应按钮和调用。
- [服务端入口](../../plugins/builtin/veil/src/server.ts)导出同步 `inspect({settings,sender,conversation,text})`，返回布尔值。异步 `protect({account,command,nonce},call)` 处理本次命令。`nonce` 是本次请求专用的随机值。动作名、字段、规则校验和结果类型由[作者工程](../../plugins/builtin/veil/src/protocol.ts)提供。装载器只按[清单契约](CHAT-INTERACTIONS.md)核验权限与用途。
- [状态机](../../plugins/builtin/veil/src/server/state.ts)、[规则匹配](../../plugins/builtin/veil/src/server/rules.ts)和[宿主适配](../../plugins/builtin/veil/src/server/adapter.ts)分别持有命令转移、规则匹配和 `await call(...)` 适配。`load` 返回空值或 `{settings,revision}`，其中 settings 是 JSON 字符串。`history` 返回 `{rows,more}`，`selection` 返回序号、保护状态和受限内容。累积变更后调用一次 `guards`，参数为 `[{conversation,seq,locked}]`。禁止并行发出请求。自行增加数据库方法、越权序号和重复调用会导致事务失败。

### 失败测试与限制

对于单条或多选，保护插件的程序决定可以查看的选中行。收到聊天界面的限时展示请求时，宿主交给服务端程序的选中行不含正文或媒体信息。程序返回已经核准的序号后，宿主使用事务中读取的标准内容构建设备投影。请勿根据文字是否为空过滤图片消息。提供者可以声明气泡上的 `reveal` 和 `conceal` 动作，不能自行取得媒体授权或从沙箱读取用户的临时内容。整会话查看另需 `message.collection.v1`。只有已授权的设置文档通过 `settings.collection` 获取分页预览，不能读取展示票据。需要原生气泡时声明 `access.nativeCollection` 并用 `settings.showCollection(scope)` 指定范围。宿主负责读取和显示，隔离页只收到受理结果。见[限时展示协议](../plugin-loader/PROTOCOL.md#限时展示)。

使用系统验证进入设置时，实现[专用挑战对](CHAT-INTERACTIONS.md#设置验证与挑战)。作者负责登记情况、设备限制和凭据计数的持久化。界面调用 settings.unlockPasskey，不接收原始断言和票据。拒绝设置专用挑战后，不得自动换用聊天挑战。

测试权限时删掉一个服务对应的权限，安装解析应失败。测试运行时保留权限和服务配对，让程序调用未声明的方法，应拒绝并回滚。再检查旧修订号、错误口令、重复挑战、不同账号、隐藏页面、停用与更换 ID。详见[执行预算与故障恢复](../plugin-loader/PACKAGE-RUNTIME.md)。

当前的保护服务只为该命令族开放。其他应用数据使用 [KV 和声明表](HOST-API.md)。凭据提示和最终遮蔽由宿主掌握，页面只能经隔离界面桥调用已声明能力。不能执行任意 SQL、后台常驻进程或把插件 React 组件挂进宿主树；自定义 HTTP 路由与周期任务只能通过清单声明与隔离命令入口提供。通行密钥的真实系统提示与设备行为仍需真机验收。

---

[插件开发索引](../index.md#插件开发)　[从聊天操作到受控验证](CHAT-INTERACTIONS.md)
