# 隔离插件界面、路由与宿主桥

客户端插件可以通过自己的 HTML、CSS 与脚本增加设置页、独立主导航页面和个性化区域控件。界面在浏览器的不透明来源 iframe 中运行，宿主不把插件组件挂到 React 树里，也不把插件脚本编译进宿主包。服务端程序与客户端界面仍然分属两端：服务端只保存与分发安装包，浏览器每次从公开目录收到客户端部分后在本地激活。

[清单与界面构建](../plugin-development/MANIFEST.md)描述作者声明，[宿主接口](../plugin-development/HOST-API.md)描述页面可调用的桥方法，本页说明装载器与宿主怎样把这两端安全连接起来。

## 运行边界

| 层 | 输入 | 执行位置 | 不变量 |
| --- | --- | --- | --- |
| 构建器 | 插件工程的 `ui/<页面>/index.html` 与本地资源 | 作者机器或 CI | 只内联工程内文件，拒绝远程脚本和远程样式 |
| 清单校验 | `client.surfaces`、权限与槽位 | 管理进程与浏览器 | 字段、唯一标识、槽位和权限必须一一对应 |
| 宿主框架 | 校验后的 `surface.html` | 浏览器 | opaque-origin iframe，宿主先注入 CSP 再放入作者内容 |
| 页面运行时 | 编译后的文档 | iframe | 无父页面 DOM、Cookie、登录令牌、网络访问 |
| 宿主桥 | JSON 消息 | 父页面 | 每次请求校验来源窗口、方法、参数与长度 |

这不是“把服务端插件代码推到客户端”。服务端程序继续只在服务端隔离运行时执行；客户端界面只是同一个插件包里的静态产物，和 `src/client.ts` 一样由宿主校验后本地激活。预装包与外部包使用同一套编译、清单、清单解析、安装和加载路径。

## 作者工程与清单

每个界面由一个 HTML 入口声明，入口位于 `ui/` 下，页面引用同目录或子目录的样式、脚本和图片。宿主只接受本地相对资源；构建后它们都进入同一个自包含 HTML。纯界面插件不需要 `src/client.ts`，有服务端命令时仍按服务端规则声明 `server.program`。

```text
plugin/
  manifest.json
  ui/
    settings/
      index.html
      style.css
      main.ts
      diagram.svg
  src/server.ts        # 可选
```

`client.surfaces` 最多四项，每项字段如下。构建器把 `entry` 指向的文件编译成 `html`，发布包必须同时带 `entry` 与 `html`。

| 字段 | 规则 |
| --- | --- |
| `id` | 标识名，插件内唯一；作为设置子路由或导航路由的一段 |
| `title` | 页面或导航项显示名 |
| `description` | 可选说明，最长 300 字符 |
| `icon` | 可选图标语义，取 `puzzle`、`palette`、`lock`、`note`、`shield`、`wrench` |
| `slot` | `settings.page`、`primary.navigation` 或 `appearance.accent` |
| `entry` | 工程内 `ui/...html` 路径，编译前必需 |
| `html` | 构建产物，最长 1048576 字符，运行时必需 |

权限和槽位对照：`settings.page` 需要 `settings.page.v1`；`appearance.accent` 需要 `theme.palette.v1` 且插件要提供配色；任一界面都需要 `ui.surface.v1`。`primary.navigation` 只增加主导航入口，不要求设置页权限。宿主拒绝重复标识、未在 `client.slots` 中声明的槽位、缺少 HTML 的包、缺少 `entry` 的手写包，以及把 `primary.navigation` 写进槽位却没有对应界面的清单。

## React 组件与弹出菜单

真实插件页面默认使用 React 与 Fluent UI，而不是在页面里模拟一套控件。`@closechat/plugin-sdk/ui` 直接包装宿主同版本的 `@fluentui/react-components`，宿主把当前完整 Fluent 主题令牌随 `init` 发给沙箱；页面的 `PluginRoot` 用这些令牌挂载 `FluentProvider`，组件外观、密度、焦点和弹出层与宿主其他页面一致。插件自己的 CSS 只处理该页特有的布局和内容。

| 组件 | 用途 |
| --- | --- |
| `PluginRoot` | 等待主题上下文并挂载 `FluentProvider`，所有 React 界面都应包在它里面 |
| `Group`、`Panel`、`Hint`、`Actions` | 复用宿主设置页的分组、面板、提示与操作行样式，底层使用 Fluent tokens |
| `Button`、`Field`、`Input`、`Switch` | 直接渲染 Fluent UI 组件，不自定义仿制控件 |
| `Select` | Fluent `Dropdown` 与 `Option` 组成的浮动选择器，替代原生 select |
| `Code` | 恢复码等一次性代码块，带 `data-plugin-code` 标记 |

插件工程需要声明自己的 `react`、`react-dom`、`@fluentui/react-components` 与类型依赖；构建器把它们打进界面文档，当前文档上限为 1048576 字符，归档上限 2 MiB。仓库内预装工程构建时从宿主前端依赖解析这些包，独立导出工程通过自己的锁文件安装。声明式 `client.view` 机制继续保留给已有插件和需要宿主直绘控件的场景，新设置页使用 React 隔离界面。只使用原生 HTML 的简单页面仍可写自己的 CSS，宿主会注入 `cc-` 基础样式类别供其按需使用。

## 编译与发布

`plugins/sdk/cli.mjs` 读取 `manifest.json` 后逐个编译界面。流程固定：

1. 解析入口路径，拒绝工程目录之外的路径、协议地址和自声明 CSP 的文档。
2. 把 `<link rel="stylesheet" href="...">` 替换为内联 `<style>`，把本地 `<script src="...">` 经 esbuild 打成 IIFE 后内联，把本地 `<img src="...">` 转成 data URL。脚本可以使用工程自己的 React 或其他前端依赖，依赖必须先在作者工程安装。
3. 在 `<head>` 开头放入 `plugin-ui.js` 注入的 `window.closechat` 桥运行时。页面脚本被包在同一个文档里，不需要额外静态服务器。
4. 检查没有遗留 `http(s)` 资源引用、样式没有闭合标签逃逸、文档不超过 1048576 字符；归一化 Bundle 上限 1572864 字节，归档文件上限 2 MiB。
5. 生成 `dist/closechat.plugin.ccplug` 归档与 `dist/sha256.json`，客户端界面 HTML 作为归档内的独立文件，由包清单固定路径。`plugins:check` 对预装与示例包复核摘要，独立导出工程沿用同一命令。

发布包写入 `.local/plugins/store/<标识>/<版本>/closechat.plugin.ccplug` 与 README。客户端只从公开目录接收剥离 `server` 后的客户端清单与 `html`，不接收服务端程序；浏览器本机安装与 GitHub 固定提交安装读取同一归档，先解包再校验。

## 宿主路由与导航

| 声明位置 | 路由 | 宿主页面 |
| --- | --- | --- |
| `settings.page` | `/settings/plugins/<插件标识>/<界面标识>` | 设置分栏中的子页，顶栏沿用“设置”返回层级，内容为插件界面 |
| `primary.navigation` | `/plugins/<插件标识>/view/<界面标识>` | 聊天端主导航的独立页面，导航项排在“日志”之后，滚动恢复沿用既有 tab 机制 |
| `appearance.accent` | 嵌入 `/settings/appearance` | 主题色一组内由插件界面接管颜色选择，宿主保留缺失界面时的原生降级 |

插件设置导航在“设置”的既有固定项目之后列出界面插件。页面切换沿用同一个 `PageTransition` 与设置布局，不新开窗口或第二套抽屉。界面加载后通过 `resize` 报告高度，宿主把 iframe 高度限制在 60 至 4000 像素，窄屏宽度由宿主容器约束。

服务端管理面板不执行客户端界面；它只显示插件清单、权限、界面位置和声明表。插件停用、策略禁止、数据表未同步或依赖不满足时，导航项与设置页同时消失，宿主仍保留本地偏好。

## 消息协议

框架加载 `srcdoc` 后，注入的运行时代码在 DOM 就绪时发送 `closechat.plugin` 的 `ready` 消息。宿主确认 `event.source` 等于该 iframe 的窗口，回送 `init`，内容是插件身份、界面身份、当前主题和语义样式变量。后续每次请求带递增 `id`，宿主只接受 `1..2147483647` 的整数，逐条返回 `ok/value` 或 `ok:false/error`。页面卸载后迟到的响应丢弃。

`init` 还携带受权限约束的上下文：`scope` 来自当前页面查询参数中的 `conversation`；只有同时声明 `client.conversations.v1` 与 `client.context: ["conversations"]` 时，`conversations` 才包含当前账号可见会话的 ID、名称与对方账号标识；`local` 是此浏览器按插件保存的布尔偏好；`passkeysSupported` 表示当前环境是否支持平台通行密钥。

| 方法 | 参数 | 宿主行为 |
| --- | --- | --- |
| `theme.get` | 无 | 返回 `{ mode, preference, accent, options, tokens }` |
| `theme.setAccent` | `{ id }` | 需要 `theme.palette.v1`，只接受属于当前插件的选项，写回现有主题偏好 |
| `command` | `{ name, input }` | 只调用公开目录列出的命令；输入序列化不超过 8192 字符；保护提供者走既有的设备封包保护命令族 |
| `navigate` | `{ to }` | 只接受站内绝对路径，拒绝协议相对路径、空白控制字符与登录注册入口 |
| `toast` | `{ tone, message }` | `success`、`info`、`warning`、`error` 四档，消息最长 300 字符，统一走全局 Toaster |
| `resize` | `{ height }` | 非有限值拒绝，高度夹在 60 至 4000 像素 |
| `storage.get` / `storage.set` | `{ key }` / `{ key, value }` | 键为插件内命名空间，JSON 值最多 4096 字符，保存在此浏览器，不进入服务器 |
| `passkey.create` / `passkey.get` | 注册或断言选项 | 需要 `auth.passkey.v1`，由宿主在顶层窗口调用系统 WebAuthn 并返回 JSON 凭据；私钥不出设备 |
| `local.get` / `local.set` | `{ key }` / `{ key, value }` | 布尔型本机插件偏好，与宿主对话框读取的是同一份 `closechat.plugin.local.<插件>` 数据；键最长 31 个标识字符，所有标签页共享 |
| `copy` | `{ text }` | 显式写入系统剪贴板，文本最长 2048 字符；复制恢复码等敏感内容前插件必须遵守公用电脑模式 |

主题变量以 `--cc-<令牌名>` 与同名令牌两种形式覆盖 iframe 根节点，例如 `--cc-colorNeutralBackground1`、`--cc-colorNeutralBackground1Hover`、`--cc-colorBrandBackground`、`--cc-colorNeutralForeground3`、`--cc-fontFamilyBase`、`--cc-borderRadiusLarge`。切换浅深主题或强调色后宿主推送 `theme` 事件，插件通过 `closechat.theme.onChange` 重绘。主题只给设计令牌，不给宿主对象、用户资料或会话数据。

## 安全约束

1. iframe 只设置 `sandbox="allow-scripts"`，没有 `allow-same-origin`、表单提交、导航或弹窗权限。
2. 宿主在作者内容之前注入 `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'` 的 CSP。页面不能直接访问网络、加载远程图片、打开子框架或把表单提交到外部。
3. 父页面只处理来源窗口匹配且 `source` 字段正确的消息；不向 iframe 发送对象引用、会话令牌、设备封包密钥或宿主函数。错误只回稳定错误码，不回堆栈。
4. 界面提供的命令调用不能绕过服务端权限、审计、限流、表就绪与事务；`theme.setAccent` 只能切换当前插件自己的色板；站内跳转不会离开应用导航模型。
5. 本地偏好只存在浏览器 `localStorage` 与内存兜底中，不能保存口令、会话数据或认证材料；私人模式无法写入时只在本页有效。
6. 页面 HTML 不进入宿主 DOM，React 或其他框架只在 iframe 中运行。未来的桌面或移动客户端应实现同样的 iframe/WebView 宿主桥，而不是把插件 React 组件挂进原生树。

## 失败与恢复

- 构建缺少资源、引用远程脚本、文档超过上限或路径越界时，`closechat-plugin` 失败，保留上一份有效产物。
- 发布包的界面字段不合法、缺少 `html`、权限与槽位不匹配时，安装或目录解析返回 `plugin_invalid`，不会进入浏览器。
- 界面脚本在浏览器崩溃或超时不会影响宿主其他页面；宿主显示加载失败，关闭或移除插件后导航项和 iframe 一起移除。
- 命令失败只关闭当前操作并显示稳定 Toast；数据表未同步时插件根本不激活，页面不出现，直到管理员执行结构同步。
- 退出账号会清空插件状态与界面；同一账号重新连接后从服务器目录重新同步。临时解锁明文等敏感状态仍只属于原页面内存，不进入界面偏好的持久化。

## 验收与测试

离线契约测试验证：构建产物包含运行时、内联样式、脚本和图片；远程资源被拒绝；`parseBundle` 与 `parsePublicBundle` 拒绝缺权限、重复标识、缺失 HTML 与槽位不匹配；CSP 注入在作者脚本之前并拒绝插件自声明策略。浏览器契约测试在 Chromium 与 WebKit 中编译真实夹具，确认 iframe 内脚本只通过桥获得主题令牌、样式变量生效、`storage.set/get`、`toast`、`navigate`、`theme.setAccent` 与 `resize` 请求到达宿主，同时无法读取父页面文档。

人工验收使用不随仓库发布的 `.local/plugin-projects/ui-lab`：安装 `dist/closechat.plugin.ccplug` 后应看到“设置 → 界面画布设置”和主导航“界面画布”；设置页能读取当前主题与强调色、保存备注并跳转到独立页面；独立页面能计数并返回设置。双端数据同步使用同目录下的 `.local/plugin-projects/data-lab`，由管理员安装、同步 `entries` 表后验证客户端自动同步与账号数据。

保护插件“消息锁”（标识仍为 `closechat.veil`）的设置页也使用这一机制：`ui/settings/` 提供表单、恢复码、规则编辑、历史扫描、通行密钥、公用电脑模式与六十秒清理，所有服务端状态仍由插件自己的命令状态机处理。客户端程序只保留保护绑定和受保护行选择，不再把设置控件输出为声明式视图。
