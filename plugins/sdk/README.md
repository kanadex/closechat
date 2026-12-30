# CloseChat Plugin SDK

本目录可以单独分发，是内置插件和第三方独立插件共用的作者 SDK，不是宿主运行时代码。包提供 TypeScript 类型、`@closechat/plugin-sdk/ui` 界面组件、隔离界面运行时和 closechat-plugin 编译器，不需要聊天服务、数据库或宿主源码。使用 Node 22.18 以上、pnpm 10。主仓库内置工程以 `file:../../sdk` 导入；独立插件在导出时把本目录复制到工程自己的 `sdk/`，并以 `file:./sdk` 作为开发依赖。外部插件不需要向 CloseChat 主仓库提交代码或 PR，直接在自己的仓库构建 `.ccplug` 发布。执行 pnpm install，然后运行 pnpm run check、pnpm run dev 或 pnpm run debug。

## 1.1 保护接口

用 `Inspection<T>` 声明规则检查输入，用 `ProtectionRequest<C>` 和 `ProtectionCall` 编写命令。设置桥根据清单中唯一的 open 操作分派，测试桥也读取声明。服务端保护包导出 inspect 和 protect，只有声明发送校验才额外要求 activate。所有业务代码和第三方构建依赖都应位于自己的工程，编译器不会向上寻找宿主 React。

双端包可申请 `message.active.v1`，声明 `access.activeView: true`，导出同步 `ActiveView<T>`。输入含当前账号密封设置解码结果、会话和插件范围设备标识。返回 false 时立即遮蔽，0 表示仅在场，30 至 3600 的整数表示闲置秒数。历史和手动标记不参与。浏览器宿主通过设备封包管理在场票据，沙箱拿不到票据或展示明文。

## 开发契约

src/client.ts 导出同步 activate(manifest)，返回包含 page 或 appearance 的对象。工具页可导出 run(input)，接收用户在该页主动输入的一段文本并返回字符串。src/server.ts 导出同步 activate({length,images,forwarded})，返回是否接受消息；声明 server.commands 时再导出 command(name, input, state, host)，返回 { output, state? }；声明 server.hooks 时相应导出 beforeSend(facts, host) 或 afterSend(facts, host)。声明 storage.data 后，host.tables 可按清单声明的表查询、插入、更新和删除；host.log 写插件日志，host.now 是本次调用固定的毫秒时间，宿主调用参数必须可重复生成。函数每次在独立上下文执行，不依赖模块全局变量持久化。业务依赖用工程内相对导入。SDK 仅用 import type 导入。

声明 `client.surfaces` 时，把页面 HTML 放在工程 `ui/` 下并用 `<link rel="stylesheet">`、`<script src>` 与 `<img>` 引用本地文件。编译器内联 CSS、脚本和图片，拒绝远程资源与自声明 CSP；纯界面插件可以没有 `src/client.ts`。页面脚本通过全局 `window.closechat` 使用宿主桥：`ready`（含主题、会话上下文与本机偏好）、`command`、`theme.get/setAccent/onChange`、`navigate`、`toast`、`resize`、`storage.get/set`、`local.get/set`、`passkey.create/get` 与 `copy`。完整协议、安全边界和示例见插件开发文档的隔离界面章节。

## React 界面组件

插件页面默认使用 React 与宿主同版本的 Fluent UI。`@closechat/plugin-sdk/ui` 导出 `PluginRoot`、`Group`、`Panel`、`Hint`、`Actions`、`Button`、`Field`、`Input`、`Switch`、`Select` 与 `Code`；`PluginRoot` 接收宿主主题并挂载 `FluentProvider`，`Select` 使用 Fluent `Dropdown` 弹出层而不是原生下拉。工程需自行安装 `react`、`react-dom`、`@fluentui/react-components` 与类型依赖。界面仍可写自己的 CSS；声明式 `client.view` 继续保留，但新页面使用这一套组件。

## 发布

在项目根目录执行 closechat-plugin 生成 dist/closechat.plugin.ccplug 与 sha256.json。`.ccplug` 是存储模式 ZIP 插件包，内含格式描述、清单、README、按需的 `client.js` / `server.js` 与界面 HTML；sha256.json 供独立核对归档字节。使用 --watch 监听改动，编译失败保留上次产物。归一化 Bundle 上限 1572864 字节，归档文件上限 2 MiB，单个界面文档上限 1048576 字符。只把安装包提供给管理员或本机安装器。开发调试器只应加载作者自己的源代码。签名包交由管理端按部署配置核验，尚未开放自动升级。

## 动态视图与保护协议

client.view 启用 render 与 event。client.interactions 启用 activate 返回的 interactions 和同步 interact(event)。参见 index.d.ts 的 Interactions、InteractionEvent、InteractionReply。消息正文另需 client.text 和 message.text.v1，回调不得接触媒体票据或受保护正文。保护插件使用聊天交互时额外导出 selection。

服务端保护程序导出同步 inspect 和异步 protect。清单按 AccessContract 声明 access，业务输入、结果和校验属于作者工程。protect 的第二个参数是仅本次事务可用的 ProtectionCall，依次 await 调用。普通 command、beforeSend、afterSend 和 validateSend 的 activate 可与保护入口共存，各自独立授权。普通表桥不开放 access.table。

保护设置可声明成对的 openChallenge 和 openKey，界面在点击时调用 window.closechat.settings.unlockPasskey()。宿主负责申请、系统验证和保管票据。作者在 protect 内校验设备策略并通过服务完成验证与计数更新。

需要动态矢量反馈时同时声明 client.feedback、client.motion、ui.feedback.v1 及气泡权限。激活返回片段名，客户端导出同步 motion(clip) 生成 MotionScene。单次输出最多 262144 个字符、361 帧、3 秒。acknowledge 仅用于显示回执，关闭不执行操作。

在 client.journal 和 server.journal 中声明 loaded、success 固定说明。客户端还可通过 events 声明级别和文字，再由页面调用 window.closechat.log(event)。只传事件名，不传正文或输入。徽标可用 align: "bottom" 与气泡底边对齐。动态片段与最终提交并行，成功回执等待两者完成。SDK 在主题应用后通知宿主显示 iframe。


## 保护操作授权

`MessageOperation` 描述用户本次选中的消息和目标。`OperationImpact` 和命中序号由宿主核实。申请 `message.authorize.v1` 和 `messages.authorize.v1` 后，在 `access.effects` 声明支持的操作，按 `review` 返回 `OperationPrompt`，按 `authorize` 对 `OperationRequest` 复核策略并验证独立口令。支持通行密钥时配对声明 `authorizeChallenge`、`authorizeKey`。验证后可允许本次操作，转发还可以要求本人副本继承保护。验证不提供消息正文，不建立查看或管理会话。

## 分发和诊断

- 独立工程中 `node sdk/cli.mjs --sign-key /keys/author.pem --source https://github.com/author/project` 使用部署方已固定的 Ed25519 公钥对应私钥签名。私钥留在发布环境。安装前由管理员复核来源和撤销列表。
- client.optionalSlots 只能列出已声明的 chat.toolbar、selection.toolbar、message.context，至少留一个必需槽位。缺必需功能时整个客户端入口停止。客户端声明不改变服务端权限。
- 有 server.rpc.v1 的命令用 host.rpc.discover() 查询声明的可用服务，得到 plugin、service、version。调用时仍重新核对。
- 客户端和服务端按各自的程序文件记录真实故障位置。保留对应构建制品。不要在日志中拼接输入、异常正文或凭证，严禁把日志当作访问授权。
