# 入口、隔离执行与动态调试

## 客户端工具

把下面的实现保存为 `src/client.ts`。类型使用 `import type`，编译器只打包工程自身的运行时代码。`activate` 输出由宿主渲染的语义描述，`run` 只接收用户在工具页面手工提交的字符串。

```ts
import type { ActivateClient, RunTool } from '@closechat/plugin-sdk'

export const activate: ActivateClient = manifest => ({
  page: manifest.client?.page ?? '输入文字'
})

export const run: RunTool = input =>
  String(Array.from(input.replaceAll('\r\n', '\n')).length)
```

宿主不注入 DOM、Cookie、用户令牌、聊天上下文或网络请求对象。输入上限 4096 字符，输出最多 8192。不得返回 Promise、HTML 节点或依赖上一次调用的变量。宿主将输出作为文本渲染。需要图片、交互卡片或异步行为时，应先扩展协议、降级规则和负向测试，禁止在安装时要求执行任意宿主脚本。

### 添加快捷入口

同一个工具页可以在清单中同时声明 `ui.shortcut.v1` 与消息菜单、顶栏或多选栏槽位，宿主会把这些位置接到工具页并预填当前文本。工具页仍只有“运行”会把文字交给隔离程序，插件不需要也不应该自己操作页面。完整清单示例见[清单与版本判断](MANIFEST.md)，运行边界见[宿主接口](HOST-API.md)。

```json
{
  "permissions": ["settings.page.v1", "ui.shortcut.v1"],
  "client": {
    "page": "把需要统计的文字放在这里。",
    "slots": ["settings.page", "message.context", "chat.toolbar"]
  }
}
```

预填内容只存在于当前页面内存，不写入地址栏与浏览器存储；已上锁的消息不会向插件提供菜单入口。

调色板返回 `appearance`，包含标题、说明、初始值和色阶列表。普通扩展的每项色阶应提供从 10 到 160 的 16 个十六进制色值，步长为 10。宿主校验清单中的键、名称、色值和返回顺序，用插件 ID 隔离保存键。调色板使用带插件标识的键并兼容旧选择，默认蓝直接使用 Fluent 默认主题。验证时同时检查普通按钮、选中状态、气泡背景和浅深模式切换。

## 服务端入口

[示例](../../plugins/examples/workbench/src/server.ts)只接收 `length`、`images` 和 `forwarded`。前两项分别为文本码点数和图片数，后一项说明存在转发来源或合并记录。布尔值 false 拒绝消息，异常或非布尔值也拒绝，避免在验证器故障时绕过约束。系统消息不进入这一入口。统计校验入口不能访问消息原文、数据库、文件路径、Redis 或设备密钥。

```ts
import type { ValidateMessage } from '@closechat/plugin-sdk'

export const activate: ValidateMessage = input =>
  input.forwarded || input.length <= 500
```

### 服务端命令

声明 `server.commands` 时在同一个 `src/server.ts` 导出 `command(name, input, state)`。用本机 Node 测试直接调用 `command` 覆盖初始状态、连续调用、未知命令与超大状态；用隔离夹具验证宿主保存状态、审计和事务回滚。浏览器工具页只用于核对命令按钮与结果展示，不能替代服务端状态测试。

`pnpm run dev` 监听器只重建安装包，不会向任何聊天实例执行命令或写入数据库；调试命令不要指向生产实例。

## 两种调试方式

执行 `pnpm run debug` 后，使用本机 Node 调试器附加到 Inspector，打开测试文件，在 `activate` 或 `run` 内设置断点，再继续执行。测试在 Node 本机运行，仅限作者信任的代码。该路径适合校验边界条件、数据变换、失败分支和精确返回值。不能据此断定隔离环境中有 Node API。

执行 `pnpm run dev` 后，编译器观察工程内 TS、TSX、JavaScript、CSS、HTML、JSON 和 Markdown，忽略输出目录、依赖和 Git 元数据。保存后合并短时间内的重复事件，按顺序重新生成 `.ccplug` 安装包。开发版聊天面板进入“插件 / 安装 / 开发调试”，选择 `dist/closechat.plugin.ccplug`。支持文件选择句柄的浏览器会约每 1.2 秒核对摘要，内容改变才重新激活。调色板预览使用临时标识，不覆盖正在使用的色板。改变标识或权限需要重新选取文件。

预览仅运行没有必需依赖的客户端入口。双端包的服务端部分不会在浏览器执行。停止调试或离开页面即可释放监听。编译失败保留前一次产物，界面上看到的内容可能仍来自旧版本，应核对终端构建结果。对服务端行为使用独立源码测试和隔离实例，禁止在生产实例中监听并自动替换程序。

## 定位错误

| 现象 | 检查顺序 |
| --- | --- |
| 找不到 SDK | 解压目录是否包含 sdk，依赖是否指向 file:./sdk，是否在工程根安装 |
| 无法构建 | 对照清单检查分端入口、导出名称、相对路径、版本和 README 大小 |
| 无法安装 | 检查保留 ID、目标端、权限集合与引擎范围。双端包交管理面板审阅 |
| 程序暂停 | 对照 SDK 检查返回形状、执行时间、内存和可用全局对象。通过日志定位来源 |
| 调试无更新 | 先核对监听器是否构建成功，再检查文件访问权限和摘要是否变化。生产页面不提供开发预览 |

浏览器插件日志只记录本机插件装载、入口保存和工具运行结果，可在聊天面板的日志页筛选；服务端插件的装载、目录变更和扫描完成写入共享日志，由管理面板读取。两路都不记录提交给插件的文字。
