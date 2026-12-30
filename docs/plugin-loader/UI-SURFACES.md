<!--
status: active
version: 0.1.0
stage: S0
summary: "跟踪隔离页面初始化、主题、权限变化、路由和退场。"
-->

# 隔离插件界面、路由与宿主桥

> **现行**（版本 `0.1.0`，阶段 S0）
>
> 插件页面运行在不透明来源的 iframe 中。外层设置页持有滚动位置，插件按内容上报高度。页面可见后仍需完成初始化和主题交接。离开时宿主立即收回授权，退场画面保留至动画完成，迟到请求不能恢复权限。
>
> 2026-12-20 调整了视口与生命周期（[`b28e53d`](https://github.com/kanadex/closechat/commit/b28e53dca9ee67827eaf1b124c3f12710f84ce37)），12 月 22 日补充首次加载和重试检查（[`b5c1f6d`](https://github.com/kanadex/closechat/commit/b5c1f6d6913cfea93d95a3518a0ba575986a996b)）。核对旧包时还要覆盖长页中部打开菜单、离开后返回和初始化事件丢失，已有结果与复核范围见[逐轮记录](plan/03-EVIDENCE.md)。

客户端插件可以通过自己的 HTML、CSS 与脚本增加设置页、独立主导航页面和个性化区域控件。界面在浏览器的不透明来源 iframe 中运行，宿主不把插件组件挂到 React 树里，也不把插件脚本编译进宿主包。服务端程序与客户端界面仍然分属两端：服务端只保存与分发安装包，浏览器每次从公开目录收到客户端部分后在本地激活。

[清单与界面构建](../plugin-development/MANIFEST.md)描述作者声明，[宿主接口](../plugin-development/HOST-API.md)描述页面可调用的桥方法，本页说明装载器与宿主怎样把这两端安全连接起来。

## 运行边界

独立设置页与资料页共用 SettingsBody 的上下留白和滚动。插件在内容或宽度改变后通过 resize 上报内容高度。宿主向上取整并在 60 到 4000 CSS 像素内采用该高度，禁止 flex 压缩 iframe。这样常规长页由外层滚动，留白随内容移出视口。超出上限的内容仍需在沙箱内可滚动。验收应在真实宿主内检查窄屏和桌面下首尾内容及底部留白，仅测独立插件文档无法发现外层收缩。

在已滚动的设置页打开菜单时，浮层定位前的首项可能暂时位于嵌入文档顶部。SDK 的 `Choice` 和 `MenuRow` 在挂载时把焦点交给首个可用项，并用 `preventScroll` 保持外层阅读位置。复核时从列表中段打开菜单，用方向键移动、Escape 关闭。焦点应回到原按钮，打开和关闭时外层都不应跳动。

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
| `legacySettings` | 预装设置页可声明旧短地址的单个标识。宿主内置设置路由优先，多个提供者同时声明时不解析。短地址、默认设置地址和同一界面的完整地址共用文档，切换子页不销毁 iframe |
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
| `Row`、`Choice` | 将标题、说明和单选菜单放在同一行。长选项用 `stack` 在窄屏折到说明下方 |
| `Select` | Fluent `Dropdown` 与 `Option` 组成的浮动选择器，替代原生 select |
| `Code` | 恢复码等一次性代码块，带 `data-plugin-code` 标记 |

菜单沿用[共用的弹出动效](../../plugins/sdk/flyout.ts)。`Choice` 和 `MenuRow` 在打开时记录触发控件的位置，定位完成后按菜单的实际展开方向确定动画起点。选中标记由传入值决定。键盘打开、选择、取消和窄屏换行都要复核，不要给同一菜单叠加页面自己的动画。

插件工程需要声明自己的 `react`、`react-dom`、`@fluentui/react-components` 与类型依赖；构建器把它们打进界面文档，当前文档上限为 1048576 字符，归档上限 2 MiB。仓库内预装工程构建时从宿主前端依赖解析这些包，独立导出工程通过自己的锁文件安装。声明式 `client.view` 机制继续保留给已有插件和需要宿主直绘控件的场景，新设置页使用 React 隔离界面。只使用原生 HTML 的简单页面仍可写自己的 CSS，只有使用 `class="cc-…"` 等旧标记的页面才注入兼容样式。调色板的选项、色阶和按钮样式来自插件工程，主题令牌可用于跟随外观。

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
| 会话中的首个设置界面 | `/messages/<会话标识>/plugins/<插件标识>` | 隶属消息分栏，顶栏返回原会话，范围由路径固定 |
| `primary.navigation` | `/plugins/<插件标识>/view/<界面标识>` | 聊天端主导航的独立页面，导航项排在“日志”之后，滚动恢复沿用既有 tab 机制 |
| `appearance.accent` | 嵌入 `/settings/appearance` | 主题色一组内由插件界面接管颜色选择，宿主保留缺失界面时的原生降级 |

插件设置导航在“设置”的既有固定项目之后列出界面插件。页面切换沿用同一个 `PageTransition` 与设置布局，不新开窗口或第二套抽屉。界面加载后通过 `resize` 报告高度，宿主把 iframe 高度限制在 60 至 4000 像素，窄屏宽度由宿主容器约束。

设置正文拥有滚动条。插件按内容高度报告尺寸，不应把视口高度作为内容高度反复回传。导航在切换前记录父页位置，返回时等待内容撑开再恢复。插件管理同步已有目录时保留列表，首次没有数据时显示居中进度环。离开受保护的设置仍会撤销授权，返回后需要重新验证。导航快照不包含 iframe、输入值或验证结果。

部分移动模拟环境给不透明来源的 iframe 分配了不同于宿主的 CSS 视口。宿主注入的监测脚本在文档就绪和尺寸变化时报告内部宽高。宿主核对来源窗口、设备像素内容框和两个方向的偏差，只有测量吻合才校正绘制尺寸，正常高分屏保持原样。外层布局仍用逻辑宽高，额外绘制范围随界面卸载清除。插件不能指定缩放比例或取得宿主 DOM。验证时应同时检查表单的可见边缘、点击位置、滚动到底后的间距以及退出模拟后的布局。只读取 iframe 外框无法证明内容画全。

当绘制范围大于布局范围时，宿主给合成器留出绘制空间，并限制滚动向外传递。此时根窗口的 `innerWidth` 可能大于可见宽度。插件应以内容容器宽度排版。框内手势不会继承外层的 `touch-action`，宿主在该模式下给沙箱根元素设置 `pan-y pinch-zoom`，防止横滑到空白区域。退出校正时移除这条样式。缺少设备像素内容框测量能力的浏览器沿用普通布局。

运行 `pnpm run test:local -- --skip-offline` 时，[宿主夹具](../../packages/api-server/tests/plugins.browser-fixture.ts)覆盖目录切换、插件子页动画和历史返回。[消息锁夹具](../../plugins/builtin/veil/test/browser.mjs)切换设备模式并在窄屏重新加载，检查操作行右缘在合成截图中的颜色、框内横滑、退出模拟后的清理，以及重新验证后恢复设置位置。测试颜色标记只在夹具中设置，采样结果不含截图内容。

服务端管理面板不执行客户端界面；它只显示插件清单、权限、界面位置和声明表。插件停用、策略禁止、数据表未同步或依赖不满足时，导航项与设置页同时消失，宿主仍保留本地偏好。

### 运行期间请求权限

`host.permissions.has(name)` 查询当前插件的声明及本机许可。返回 true 也不能替代服务端鉴权、会话归属、浏览器授权或用户验证。未声明、已停用或已失效的请求返回 false。不能借此修改清单、分发策略或其他插件的决定。

目前允许单独撤回和再次申请的是 `client.conversations.v1`。在插件详情关闭后，设置上下文停止提供会话列表。以会话为范围打开设置时需先确认，避免缺少范围时误改全局选项。撤回无法收回先前已交给插件的数据。其他权限仍按整包审核。

在设置页用户点击时直接调用 `await host.permissions.request('client.conversations.v1')`。若已同意直接返回 true，否则由宿主检查当前文档、前台路由和浏览器用户激活并显示统一确认框。暂缓、离开或已有其他申请时返回 false。不要在启动时循环申请。授权后的列表经 onContext 更新。context.conversationAccess 为 false 表示不可用，true 且 conversations 为空才表示尚无会话。旧宿主可能没有该字段。直接调用 pickConversation 也会按需申请，取消则得到 null。

### 子页与会话选择

在设置界面或主导航界面声明 `"pages": [{"id":"edit","title":"编辑规则"}]`。页面作者可以选择完整的 HTML 和 CSS，也可以打包 React 和 SDK Fluent 组件。顶栏、面包屑、全局进度条与切页动画由宿主绘制。宿主用 `?page=edit` 和可选的 `conversation` 标识子页，保持同一 iframe，按系统的减少动态效果偏好跳过动画。页面内直接修改 React 状态不会触发宿主路由。

```ts
const host = window.closechat;
const init = await host.ready as SurfaceInit;
render(init.context);
const unsubscribe = host.onContext(context => render(context));
async function selectAndEdit() {
  const id = await host.pickConversation();
  if (id !== null) await host.openPage('edit', id);
}
const cancel = () => host.back();
// 在组件卸载时调用 unsubscribe()。
```

选择器需要同时声明 `client.conversations.v1` 和 `client.context: ["conversations"]`。宿主提供搜索、头像、昵称、摘要、未读数、已选反馈和键盘操作。对话框关闭动画结束后只回传一个仍可见的会话 ID，取消返回 `null`。每个界面同一时间只允许一次选择。头像、摘要和留言不随选择结果传给插件。转发额外限定好友并提供预览和留言。留言在转发成功后单独入队，两者没有原子性。

`openPage` 的 Promise 确认宿主已接受请求，实际页面由 `onContext` 通知，浏览器前进后退同样生效。取消优先返回同一路径中宿主记录的上一页。直接访问时按本范围首页、原会话或设置主页回退。路由不得携带口令、密钥、恢复码、规则草稿或授权票据。停用、刷新和离开页面会销毁界面。插件需独立处理请求失败和迟到的回调。

### 设置文档退场

同一设置文档内的子页切换沿用授权。离开文档时，宿主按实时路由丢弃本机票据，立即尝试撤销服务端授权，取消待处理的权限申请，停止该文档的桥接调用和响应。已交给服务端的操作仍可能完成。断网时服务端的到期限制继续生效。

路由组件使旧页面不可交互，保留原有 iframe 和只读列表到淡出结束，再随页面卸载。退场中途返回将创建新文档，不能复用退场前的授权。减少动效时直接切换，不增加等待时间。页面隐藏或切走窗口时立即清除正在退场的内容。仍在当前页时，主动上锁和授权过期照常立即通知插件。插件不应在 iframe 失焦时自行提前切换页面，也不能依赖最后一次回调才能撤销授权。

设置列表使用 SDK 的 Group、Row、ActionRow 和 Choice。分隔线按 16 像素内缩，容器宽度不超过 400 像素时按 12 像素内缩。禁用主按钮保留弱化的品牌背景和既有圆角。把选项说明交给 `Row` 的 `hint`，不要另占一行打断列表。独立验证页可保留自己的标识和居中表单，主操作和其他验证方式分层呈现，无需套入列表分组。停用贡献不占原入口。

操作预审中的[设置链接](../plugin-development/HOST-API.md#受保护消息的操作)由宿主打开当前插件的全局设置。会话内的子页快捷入口仍保留会话范围。两者共用导航与返回记录。设置项的搜索、滚动和标记见[后续计划](../settings/SETTINGS-AND-PERSONALIZATION.md#设置搜索与列表定位计划)，目前只支持页面导航。

### 顶栏操作

仅完整页面可使用顶栏菜单。立即上锁、恢复访问等次要操作统一放在右上角“更多操作”内，按验证状态增减，正文不重复放置入口。主要提交和取消操作留在对应表单。每个 ID 必须唯一，标题最多 40 个字符。宿主只接受文本与状态，弹层沿用 Fluent 和宿主动画。回调仍需检查当前的业务权限，显示菜单本身不授予操作权。

```ts
const stop = host.menu.onAction(id => {
  if (id === 'refresh') void reload();
});
await host.menu.set([{ id: 'refresh', label: '刷新' }]);
// 页面不再需要该操作时
await host.menu.set([]);
stop();
```

## 消息协议

框架加载 `srcdoc` 后，注入的运行时代码在 DOM 就绪时发送 `closechat.plugin` 的 `ready` 消息。宿主确认 `event.source` 等于该 iframe 的窗口，回送 `init`，内容是插件身份、界面身份、当前主题和语义样式变量。后续每次请求带递增 `id`，宿主只接受 `1..2147483647` 的整数，逐条返回 `ok/value` 或 `ok:false/error`。页面卸载后迟到的响应丢弃。

`init` 还携带受权限约束的上下文：`page` 取清单声明的子页，`scope` 优先取会话路由，再取查询参数中的 `conversation`；只有同时声明 `client.conversations.v1` 与 `client.context: ["conversations"]` 时，`conversations` 才包含当前账号可见会话的 ID、名称与对方账号标识；`local` 是此浏览器按插件保存的布尔偏好；`passkeysSupported` 表示安全上下文和 WebAuthn API 可用，不保证当前域名和认证器可完成登记。声明 `auth.passkey.v1` 后可通过 `passkeyAddress` 取得地址提示。

`window.closechat.passkey.openLocal()` 仅适用于 127.0.0.1 和 [::1]。宿主从当前插件、界面和已声明子页构造目标，撤销设置授权并在当前标签页跳转，禁止发送来源网址。登录及首次引导只能续接规范的插件设置路径与可选的 `page`，不会向新来源复制登录状态、设备信息或授权。公用电脑模式不提供该切换。

| 方法 | 参数 | 宿主行为 |
| --- | --- | --- |
| `theme.get` | 无 | 返回 `{ mode, preference, accent, options, tokens }` |
| `theme.setAccent` | `{ id }` | 需要 `theme.palette.v1`，只接受属于当前插件的选项，写回现有主题偏好 |
| `command` | `{ name, input }` | 只调用公开目录列出的命令；输入序列化不超过 8192 字符；同包普通命令与保护操作分派到各自的设备封包入口 |
| `openPage`、`back` | 子页 ID 和可选范围，或无参数 | 校验清单、会话可见性与来源。`onContext` 订阅上下文 |
| `menu.set` | 最多 8 项 `{id,label,disabled?}` | 顶栏右上角使用宿主菜单，点击通过 `menu.onAction` 回传 ID。空数组移除入口 |
| `locateMessage` | conversation、seq | 核验会话上下文和序号后由宿主定位，不接收任意 URL |
| `settings.showCollection` | scope 为会话 ID 或 all | 需 `access.nativeCollection` 和集合读取条件。宿主在隔离界面下方显示标准只读消息、分页和定位。仅返回是否受理 |
| `settings.collection` | input.scope 和可选 input.cursor | 仅当前已授权设置文档。需声明集合能力、会话上下文和对应权限，返回分页预览，票据由宿主轮换 |
| `permissions.has`、`permissions.request` | permission，申请时 SDK 可附带按钮位置 | 返回布尔值，宿主决定是否可询问 |
| `pickConversation` | 无 | 单选，返回 ID 或 null |
| `settings.unlock/run/lock` | 口令、动作与参数、无参数 | 限保护提供者的设置界面。订阅 `settings.onLock` 清除内存。见[授权生命周期](../../plugins/builtin/veil/docs/interface/01-SETTINGS-AND-SHARED-COMPUTER.md) |
| `navigate` | `{ to }` | 只接受站内绝对路径，拒绝协议相对路径、空白控制字符与登录注册入口 |
| `toast` | `{ tone, message }` | `success`、`info`、`warning`、`error` 四档，消息最长 300 字符，统一走全局 Toaster |
| `resize` | `{ height, transient?: boolean }` | 高度限制在 60 至 4000 像素，拒绝非有限值及非布尔标记。临时画面只更新尺寸 |
| `storage.get` / `storage.set` | `{ key }` / `{ key, value }` | 键为插件内命名空间，JSON 值最多 4096 字符，保存在此浏览器，不进入服务器 |
| `passkey.create` / `passkey.get` | 注册或断言选项 | 需要 `auth.passkey.v1`，由宿主在顶层窗口调用系统 WebAuthn 并返回 JSON 凭据；私钥不出设备 |
| `passkey.openLocal` | 无 | 需 `auth.passkey.v1`、前台设置页和用户激活。从回环 IP 打开同协议、同端口的 localhost 对应设置页，拒绝任意 URL、会话作用域与额外参数 |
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
- 带运行时标记的页面挂载后 8 秒仍未就绪，宿主记录初始化超时并卸载该文档，用户可原位重新加载。重试重新建立隔离窗口与桥，不复用旧授权。握手只说明宿主与 SDK 能通信。插件自身的数据请求、命令和绘制错误需要按各自日志排查。
- 命令失败只关闭当前操作并显示稳定 Toast；数据表未同步时插件根本不激活，页面不出现，直到管理员执行结构同步。
- 退出账号会清空插件状态与界面；同一账号重新连接后从服务器目录重新同步。临时解锁明文等敏感状态仍只属于原页面内存，不进入界面偏好的持久化。

## 验收与测试

离线契约测试验证：构建产物包含运行时、内联样式、脚本和图片；远程资源被拒绝；`parseBundle` 与 `parsePublicBundle` 拒绝缺权限、重复标识、缺失 HTML 与槽位不匹配；CSP 注入在作者脚本之前并拒绝插件自声明策略。浏览器契约测试在 Chromium 与 WebKit 中编译真实夹具，确认 iframe 内脚本只通过桥获得主题令牌、样式变量生效、`storage.set/get`、`toast`、`navigate`、`theme.setAccent` 与 `resize` 请求到达宿主，同时无法读取父页面文档。

人工验收使用不随仓库发布的 `.local/plugin-projects/ui-lab`：安装 `dist/closechat.plugin.ccplug` 后应看到“设置 → 界面画布设置”和主导航“界面画布”；设置页能读取当前主题与强调色、保存备注并跳转到独立页面；独立页面能计数并返回设置。双端数据同步使用同目录下的 `.local/plugin-projects/data-lab`，由管理员安装、同步 `entries` 表后验证客户端自动同步与账号数据。

保护插件“消息锁”（标识仍为 `closechat.veil`）的设置页也使用这一机制：`ui/settings/` 提供表单、恢复码、规则编辑、历史扫描、通行密钥、公用电脑模式与六十秒清理，所有服务端状态仍由插件自己的命令状态机处理。客户端程序提供交互回调、受保护行选择、气泡与反馈声明。设置界面仍在隔离页面内渲染。

插件工程将断言放在 `test/browser.mjs`。仓库运行 `pnpm run plugins:check`，从实际归档读取界面并使用模拟宿主应答，分别检查 320、600 和 960 像素。独立导出后运行 `pnpm run check` 与 `pnpm run test:browser`。后者需要本机 Playwright 浏览器，Windows 默认使用 Edge。真实数据库与浏览器联调由宿主专用驱动加载仓库内的测试模块，绝不执行安装包携带的测试。日志不得输出页面源码、回复正文、凭据和表单值。

## 消息气泡与操作反馈

在清单申请 `ui.message.bubble.v1`，把 `message.bubble` 加入 `client.slots`。客户端入口只在激活时返回一次描述，SDK 类型见 [Bubble](../../plugins/sdk/index.d.ts)。下面的纯客户端例子给收到的消息加轮廓和圆角。

```ts
import type { ActivateClient } from '@closechat/plugin-sdk';
export const activate: ActivateClient = () => ({
  bubble: { incoming: { tone: 'outline', shape: 'round',
    badge: { icon: 'star', label: '收藏工具' } } }
});
```

- 可分别定义 `incoming` 和 `outgoing`。可选底色或边框为 `subtle / accent / outline`，圆角为 `round / compact`。徽标可以只展示，或用 `action: 'settings'` 打开已声明的设置页。多插件按目录顺序取首个样式和首个可用动作。插件不能替换正常正文、发送状态、引用与来源。
- 保护提供者还能定义 `masked.placeholder` 和 `revealed`。只有服务端标记指向的活动提供者能显示它们。普通行、遮蔽行、临时查看行分别匹配 `normal / owned / visible`。动作引用 [interactions](../plugin-development/CHAT-INTERACTIONS.md) 中同槽同目标的自定义 ID。受保护行徽标需 `message.badge`。宿主按实际点击行绑定序号，验证仍由保护协议执行。只读、选择、发送中、撤回与系统行不提供这些快捷操作。无提供者时不绘制占位文案或图标，也不显示原文。
- 保护标记只决定内容可见性。没有活动提供者时，受保护的原气泡保留至少一行高度，普通回复入口仍由宿主提供。另一条消息引用该行时，引用卡片和编辑器的预览复用目标提供者的 `masked.placeholder`。缺少提供者或占位文字时，卡片显示「预览不可用」。点击卡片只定位原消息，插件不能改写目标、取消引用或将临时显示的内容写回快照。
- 消息区不运行作者脚本，不接受 HTML、样式表、外部地址、事件处理器和任意 React 节点。标签最多 48 字符。键盘聚焦和触屏可用，细指针允许设置 `hover:true`。徽标在气泡外侧，默认居中。`badge.align: "bottom"` 对齐底边，方向随气泡翻转，不嵌套进气泡的菜单或链接。
- `client.feedback:true` 与 `ui.feedback.v1` 同时声明。激活时返回 `bubble.feedback`，包含账号布尔偏好键 preference 和 marked、displayed、cleared，另可声明 released。分别用于标记、临时展示、本地清除和移除标记。场景可先绘制，成功回执只能在操作生效后显示。
- 默认的兼容格式为 240 至 900 ms、最多 6 个单色图层。路径限 64 × 64 坐标系中的 M/L/C/Q/Z 和短整数，最多 256 字符。每层最多 8 个横移、纵移、转角和透明度帧。遮罩不接收输入，系统减少动效时跳过。
- 见[示例程序](../../plugins/builtin/veil/src/client/bubble.ts)。在[装载器测试](../../tests/s0/plugins.test.ts)验证纯客户端、越权状态、非法字段与越界动画，在插件浏览器用例验证点击、对齐与重新遮蔽。

## 声明图形场景

需要动态路径的作者在 client 同时声明 feedback 和 motion。激活返回的每个反馈都改用 `{clip:"done"}` 或 `{clip:"done",acknowledge:{message:"已保存",button:"确定"}}`，不得混用旧图层。宿主仅在实际触发时用独立 QuickJS 上下文调用作者导出的同步 `motion(clip)`，参数只含片段标识。不要读取先前调用的全局变量。

| 输出 | 限制及解释 |
| --- | --- |
| duration、viewBox、gradient | 200 至 3000 毫秒。画幅为 x、y、宽、高，宽高 64 至 2048。线性渐变只声明起止点，颜色由当前主题提供 |
| frames | 2 至 361 个等距采样，含首尾。每帧声明 groups、渐变纵移 shift、地影透明度与水平缩放 shadow |
| groups | 每帧最多 4 组。pose 按 x、y、角度、等比缩放排列。坐标绝对值不超过 4096，角度不超过 360 度，缩放 0 至 4 |
| paths | 每组 1 至 8 条。d 限 512 个字符及 48 个大写命令，只接受 M/L/C/Q/H/A/Z/V 与受限数值字符。stroke 为描边，outline 留边，cut 镂空。不接收 SVG 文档、脚本、样式、外链 |
| 调用上限 | 160 毫秒，序列化输出最多 262144 个字符。详见[运行器](../../packages/plugin-loader/isolate.ts)和[结构校验](../../packages/shared/src/plugins.ts) |

普通场景不阻塞聊天。带 acknowledge 的场景由宿主打开模态回执。请求成功且播完后淡入纯文字与 Fluent 按钮，点击或按 Escape 仅关闭，不调用插件。页面隐藏时销毁，系统减少动效时跳到结果。场景加载失败时普通场景跳过，需确认的保留回执。授权回收、消息刷新和服务端提交均不依赖播放完成。

## 弹窗原点

聊天入口在异步交互前保存实际触发元素的中心。SDK 在隔离页面点击时捕获触发点，为会话选择请求附带框内坐标。宿主检查数值和框内范围，按边框与缩放换算，挂载时写入对话框的 transform-origin。显式原点优先于短时全局点击记录。没有合法坐标时仍可打开选择器。该值只影响动效，不改变会话范围、权限或返回值。

## 设置界面握手

[设置导航](../../packages/frontend/src/pages/settings.tsx)通过分区过渡进入独立设置页，个性化分区在宿主设置组内嵌入强调色页面。会话快捷入口直接进入设置文档，切到同一文档的全局范围只更新上下文。两条路径创建窗口的时序可以不同。菜单出现、内容高度改变都不能代替对首帧的检查。

[界面宿主](../../packages/frontend/src/plugins/surface.tsx)以包、界面、文档内容与访问轮次确定实例。就绪、主题确认、已测高度和菜单声明随实例存续。重绑监听器不清空这些值。React 严格模式下，WebKit 可以先投递一次 ready，重绑后才投递 themed。若重绑清空 ready，后续确认会被丢弃，SDK 也不会再发第二次 ready。

| 信号 | 宿主行为 |
| --- | --- |
| 初次挂载 | 保持 iframe 参与布局，在上方绘制不透明加载层，禁用文档交互。先绑定消息处理，再等待初始化 |
| 当前窗口的 ready | 回复 init，携带当前主题与允许的上下文。忽略重复就绪与其他窗口消息 |
| 已就绪窗口的 themed | 直接移除加载层和 inert，撤销超时。后续主题更新不替换文档 |
| 兼容路径 | 未带 SDK 标记的静态页面在 load 后 120 毫秒显示。已收到 ready 但不回传主题确认的旧桥在 500 毫秒后兼容显示，记录警告 |
| 超时或退出 | 清理监听、菜单回调与本次设置授权。退场文档不能重新取得交互，旧窗口消息不得完成新访问的握手 |

浏览器的 [iframe load 事件](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe#error_and_load_event_behavior)不能证明脚本初始化成功。排障时先核对设备端运行记录中的就绪、主题与关闭顺序。禁止输出文档、表单值、命令正文或授权内容。

## 首帧、菜单与场景调度

1. 宿主按当前主题设置 frame 的 color-scheme。[握手](#设置界面握手)期间不隐藏子窗口，也不依赖父子窗口额外的动画帧唤醒。主题变更通过桥更新，不改 srcDoc，不销毁已输入的表单。
2. 目录轮询只更新同步时间时，贡献只订阅入口数组。消息列表和气泡状态分开传递。聊天和多选菜单展开后才计算候选，依赖变化后丢弃旧结果。未打开菜单时不为每次消息刷新启动 selection。
3. 对话框打开时读取状态中的偏好，空闲时预备当前片段。专用模块 Worker 只接收片段名、受限程序和最少声明，继续通过 QuickJS 与场景结构校验。按包对象缓存验证过的轨迹，失败项移除。工作线程最多四个在途任务，超时终止，空闲 30 秒释放。构造 Worker 不可用时仍走主线程隔离调用。其他插件程序尚未整体迁移到 Worker。
4. 背景独立渐入，图形只更新变化的属性。提交与动态场景并行，平台断言在系统提示完成后提交。动画先结束则保留末帧等待，服务端先成功则继续播放。两者都完成才显示回执。拒绝、失效、切页和中断不应产生成功提示。动效偏好和减少动效设置不能影响事务、授权时限与明文清理。


## 嵌套导航与主题

在同一 surface 的 pages 中给子页填写 parent，值为已声明的父页 ID。拒绝重名、缺失父页和环。直接打开深层页面时，宿主依据声明生成面包屑与返回目标。能力为 pages.tree.v1。主题令牌使用 client.tokens 声明最多 32 个别名，例如 `{"pluginAccent":"colorBrandForeground1"}`，需要 theme.tokens.v1。仅向插件提供可用主题值，不能改写宿主全局样式。管理说明使用顶层 administration 的 title 和 manual，仅供管理员阅读。界面仍随包发布，未开放独立静态资源服务或管理脚本执行。

---

[插件装载器索引](../index.md#插件装载器)　[管理面、客户端目录与策略](PROTOCOL.md)
