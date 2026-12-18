# CloseChat Plugin SDK

本目录可以单独分发，是内置插件和第三方独立插件共用的作者 SDK，不是宿主运行时代码。包提供 TypeScript 类型、`@closechat/plugin-sdk/ui` 界面组件、隔离界面运行时和 closechat-plugin 编译器，不需要聊天服务、数据库或宿主源码。使用 Node 22.18 以上、pnpm 10。主仓库内置工程以 `file:../../sdk` 导入；独立插件在导出时把本目录复制到工程自己的 `sdk/`，并以 `file:./sdk` 作为开发依赖。外部插件不需要向 CloseChat 主仓库提交代码或 PR，直接在自己的仓库构建 `.ccplug` 发布。执行 pnpm install，然后运行 pnpm run check、pnpm run dev 或 pnpm run debug。

## 开发契约

src/client.ts 导出同步 activate(manifest)，返回包含 page 或 appearance 的对象。工具页可导出 run(input)，接收用户在该页主动输入的一段文本并返回字符串。src/server.ts 导出同步 activate({length,images,forwarded})，返回是否接受消息；声明 server.commands 时再导出 command(name, input, state, host)，返回 { output, state? }；声明 server.hooks 时相应导出 beforeSend(facts, host) 或 afterSend(facts, host)。声明 storage.data 后，host.tables 可按清单声明的表查询、插入、更新和删除；host.log 写插件日志，host.now 是本次调用固定的毫秒时间，宿主调用参数必须可重复生成。函数每次在独立上下文执行，不依赖模块全局变量持久化。业务依赖用工程内相对导入。SDK 仅用 import type 导入。

声明 `client.surfaces` 时，把页面 HTML 放在工程 `ui/` 下并用 `<link rel="stylesheet">`、`<script src>` 与 `<img>` 引用本地文件。编译器内联 CSS、脚本和图片，拒绝远程资源与自声明 CSP；纯界面插件可以没有 `src/client.ts`。页面脚本通过全局 `window.closechat` 使用宿主桥：`ready`（含主题、会话上下文与本机偏好）、`command`、`theme.get/setAccent/onChange`、`navigate`、`toast`、`resize`、`storage.get/set`、`local.get/set`、`passkey.create/get` 与 `copy`。完整协议、安全边界和示例见插件开发文档的隔离界面章节。

## React 界面组件

插件页面默认使用 React 与宿主同版本的 Fluent UI。`@closechat/plugin-sdk/ui` 导出 `PluginRoot`、`Group`、`Panel`、`Hint`、`Actions`、`Button`、`Field`、`Input`、`Switch`、`Select` 与 `Code`；`PluginRoot` 接收宿主主题并挂载 `FluentProvider`，`Select` 使用 Fluent `Dropdown` 弹出层而不是原生下拉。工程需自行安装 `react`、`react-dom`、`@fluentui/react-components` 与类型依赖。界面仍可写自己的 CSS；声明式 `client.view` 继续保留，但新页面使用这一套组件。

## 发布

在项目根目录执行 closechat-plugin 生成 dist/closechat.plugin.ccplug 与 sha256.json。`.ccplug` 是存储模式 ZIP 插件包，内含格式描述、清单、README、按需的 `client.js` / `server.js` 与界面 HTML；sha256.json 供独立核对归档字节。使用 --watch 监听改动，编译失败保留上次产物。归一化 Bundle 上限 1572864 字节，归档文件上限 2 MiB，单个界面文档上限 1048576 字符。只把安装包提供给管理员或本机安装器。开发调试器只应加载作者自己的源代码。签名和自动升级当前未开放。

## 动态视图与保护协议

client.view 为 true 时导出同步 view(facts)，返回分组和控件。保护提供者还导出 selection、同步 inspect 和异步 protect。protect 的第二个参数是仅本次事务可用的 JSON 请求接口，依次 await 调用。检查 index.d.ts 的 ProtectionCall、视图类型和清单。保护程序与常规发送校验器分开声明。宿主不给任何安装来源注入原生模块。
