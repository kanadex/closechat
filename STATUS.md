# 当前交接

最新一轮写在最前，往下是更早的轮次，判据以最新一轮的证据为准。

## 2026-12-14 桌面发送方式下拉

**新增。** 发送按钮右侧的箭头与发送按钮拼成一组（同 Fluent SplitButton：主按钮发送，右侧箭头打开菜单），可选「按 Enter 发送」（默认，Shift+Enter 换行）或「按 Ctrl+Enter 发送」（Enter 换行；Ctrl+Enter 发送，Mac 上 ⌘+Enter 等效）。选择存本机 `localStorage` 的 `closechat.ui-send.v1`；窄屏不显示入口，移动端保持原 Enter 发送。选中后把焦点还给编辑区（复用引用聚焦时记下的选区）。

**验证。** `packages/frontend/test/send-preferences.test.ts` 3 项离线用例通过（默认值、持久化、坏存储回退与订阅、快捷键矩阵）；前端类型检查通过；浏览器夹具在「引用消息焦点专项」后新增「发送方式下拉专项」断言。维护者于 2026-12-14 在 Windows Edge 经 `dev:frontend` 代理手测通过：发送方式菜单切换与 Enter / Ctrl+Enter 行为正常。

**未验证。** 浏览器夹具断言本身未在本机运行（待集成/CI）；移动端未改未测。

## 2026-12-14 媒体读取预算 360、预览缓存与冷却放行

这一轮把 `mediaDownload`/`mediaRelay` 的服务端预算统一调整为每分钟全局 6000、来源 600、地址与账号组合 360；前端最近 60 秒启动上限相应为原图 350、可见预览 330、预取 240。

已加载预览此前在离屏图片框淘汰后重新取票：淘汰释放了对象 URL，但没有独立保存已完成预览。现在调度器在设备密钥下增加有界预览 Blob 缓存（最多 64 张、16 MiB），离屏 DOM 回收后返回同一文件页、同页切换顶层 Tab 或重新进入关联页时直接复用，不重新取票；缓存不包含大图，不写入持久存储，整页刷新、退出登录或额度淘汰后重新授权加载。文件卡片使用 `preview` 变体，打开查看器才读取 `original`。

限流冷却只阻止新的票据任务启动；已经拿到票据并完成字节预留的任务不再被全局冷却挡住，修复撞线后连已经开始的下载也停住的问题。

验证：`pnpm run check:frontend` 42 项通过；`node --test tests/s0/media.test.ts` 16 项通过，覆盖预览缓存复用、冷却时已预留任务继续、360 预算常量；隔离 MySQL、Redis、Edge 集成 3 项通过（40.54 秒），覆盖跨顶层 Tab 缓存零新增取票、新页 429 冷却恢复和至少 5 张预览并行。未验证真机弱网、多浏览器标签协调、首屏 P95/限流率指标及整页刷新后的内存缓存（有意不持久化）。

## 2026-12-14 按密文预算重做图片下载调度

上一轮把持续加载变慢解释为“票据和本机中转两个请求被本地重复扣额度”，这个结论不准确：旧 ImageReads 在任务启动时扣一次，360 ms 是任务启动间隔。真正的问题是固定间隔、preview 与 original 没有独立的在途字节窗口，以及预取和可见预览同优先级。

现在按 [media-scheduler.ts](packages/frontend/src/media-scheduler.ts) 调度：preview 最多 8 个任务、4 MiB 在途密文；original 最多 2 个任务、20 MiB 在途密文。票据校验后用返回的密文 `size` 预留预算，完成、失败、取消或重试都会释放并立即补位；主动查看的大图优先于视口预览，视口预览优先于离屏预取。启动次数用最近 60 秒滑动窗口约束，429/503/408 会减半对应队列并发并按 `Retry-After` 冷却，之后逐步恢复。保留图片离屏预览复用和相同任务合并；当轮没有提高服务端限流阈值，下载不增加 HEAD 请求，也不做密文长期 HTTP 缓存。

验证：`pnpm run check:frontend` 42 项通过；`node --test tests/s0/media.test.ts` 13 项通过，新增 4 MiB 预览字节窗口和完成后立即补位断言；隔离 MySQL、Redis、Edge 的 `pnpm run test:integration` 3 项通过（41.66 秒），覆盖至少 5 张预览并行、离屏返回零新增取票和 429 自动恢复。尚未采集首屏 P95、空白时长和限流率指标，也未验证真机弱网及多浏览器标签并发。


## 2026-12-14 预览离屏复用和首批并发

之前图片离屏即卸载，重新进入时再次取票，每张还要等固定间隔。聊天和文件共用的图片框现在保留已完成的离屏预览，按数量及字节淘汰；首批用突发预算并发，持续浏览仍限速。详见[媒体设计](docs/media/CLOUD-FILES.md)。

`pnpm run check:frontend` 42 项通过。并发夹具首次在释放拦截时遇到 Route is already handled，改为等待处理器结束，复用构建后 `pnpm run test:integration` 3 项通过（40.70 秒），覆盖文件页首批并发、离屏返回零新增取票和 429 恢复。未验证真机长聊天及超过保留上限的往返。下一步：在聊天中滚过已加载图片再返回，核对是否仍闪现加载状态。

## 2026-12-14 预览限流恢复

切回文件页时图片重复请求，限流后手动重试仍可能在同一窗口被拒。前端统一排队与取消，保留媒体响应的 Retry-After，未提高服务端阈值。首次回归捕获 ERR_ABORTED，改为确认浏览器收到 429 后才测量等待。

隔离 MySQL、Redis 15 和 Edge 集成 3 项通过，耗时 42.63 秒；包含限流后的自动重试和同图解码。未验证真实第二页多次往返、跨浏览器标签并发和远程 CI。下一步：在第二页切至队列再返回，不手动重试，确认可见缩略图自动恢复。

## 2026-12-14 恢复文件页居中限宽与横排卡片

前版移除桌面限宽，操作分散在卡片上下两处。恢复普通桌面 960 px 居中内容区，超宽时放宽并自动加列。缩略图在左，定位和菜单在右，按卡片中心线对齐。层级标题使用同款文字并保留返回能力。

前端 42 项、双引擎 26 项通过。原型覆盖六档宽度、左右留白、控件中心线和日期推顶；最终样式未重跑真实服务集成。下一步：在正式文件页核对横排卡片与层级标题。

## 2026-12-14 文件卡片自适应列数与缩略图反馈

原网格以 280 px 为最小列宽且内容区限制在 960 px，常规桌面过密、超宽屏利用不足。改为按面板宽度自动分列，不设两列上限。缩略图仅显示居中转圈，失败时居中显示重新加载。

`pnpm run check:frontend` 42 项通过，`pnpm run check:browser` 26 项通过。Chromium 和 WebKit 离线原型在 320、600、960、1600、1920、2560 px 下分别为 1、1、2、2、3、4 列，检查转圈与重试居中及日期推顶。未重跑正式服务集成。下一步：在正式文件页调整窗口宽度核对卡片密度。

## 2026-12-14 页签续航与文件层级导航

文件关联查询原先覆盖当前筛选，切换页签卸载时丢失视口。新增[页签续航](docs/ui/CHAT-LIST-RENDERING.md)，将关联记录改为独立路由，固定层级标题栏，更新卡片、居中加载、次要按钮和图标菜单。

首次前端检查暴露 Node 测试无法加载 TSX，已把纯路由状态放到 TypeScript 模块。`pnpm run check:frontend` 复测通过，双引擎 26 项契约通过。隔离 MySQL、Redis 和 Edge 集成 3 项通过（40.56 秒），包含关联页切换至队列再返回、祖先链接、父页筛选与位置以及移除权限。未验证真机 Safari、远程 CI 和完整发布门禁。

下一步：人工核对在旧消息处切换页签和主动换会话的恢复差异。

## 2026-12-14 引用消息后光标落在输入区末尾

**现象。** 引用消息自动聚焦后光标在输入区开头，直接打字会插到已有草稿前面；这里应在末尾续写。

**修复。** 聚焦 effect 在 `focus({ preventScroll: true })` 后把选区折叠到编辑区内容末尾并同步 `savedRange`；触发条件不变（仅 `reply` 出现或变化时）。

**验证。** 前端类型检查、离线测试通过；浏览器夹具在「引用消息焦点专项」补了断言：草稿「草」的光标先按 Home，再点回复后直接输入得到「草尾」。维护者于 2026-12-14 在 Windows Edge 经 `dev:frontend` 代理手测通过：引用后光标在末尾，继续输入追加在草稿后。

**未验证。** 浏览器夹具断言本身未在本机运行（待集成/CI）；移动端与真机未测。

## 2026-12-14 引用时在输入区最开头退格取消引用

**现象/需求。** 对齐 QQ：引用着消息时，在输入区最开头按退格应取消引用，而不是什么都不发生；正文不能丢。

**修复。** `ChatComposer` 判断折叠选区之前是否没有任何内容（文字、草稿图片或换行）：是则阻止退格删除并调用 `onClearReply()`；光标不在开头时保持原有行为（桌面端先删前一张图片，否则删字）。除 `keydown` 外监听 `beforeinput` 的 `deleteContentBackward`，兜底移动端软键盘在 keydown 里拿不到 Backspace（keyCode 229）的情况。

**验证。** 前端与 api-server 类型检查、离线测试通过；浏览器夹具在「引用消息焦点专项」补充了断言：开头退格取消引用且焦点留在输入区，非开头退格不取消引用，移到开头再退格取消引用且保留正文。维护者于 2026-12-14 在 Windows Edge 经 `dev:frontend` 代理手测通过：开头退格取消引用且不删正文，非开头退格只删字。

**未验证。** 浏览器夹具断言本身未在本机运行（待集成/CI）；移动端软键盘的 beforeinput 路径与真机未测。

## 2026-12-14 仅前端改动：代理到已有服务器

**背景。** 只改前端时 `pnpm run dev` 仍要本机 MySQL/Redis 与密钥材料，没装数据库的机器开不了页面。

**新增。** `pnpm run dev:frontend -- --target=<origin>` 启动独立 Vite：页面与热更新在本地，`/api` 与 WS 路径经代理转发到已有服务器。代理把发往目标的 `Origin`/`Host`/`Referer` 改写成目标 origin，并去掉响应 `Set-Cookie` 的 `Secure`；`--port`、`--ws-path`、`--origin`、`--insecure` 可调。只用于前端改动，后端仍走 `pnpm run dev`。

**验证。** `tests/s0/dev-frontend.test.ts` 5 项通过（参数、URL、保留路径、`--` 分隔符、Origin/Host 改写、Cookie 去 Secure）；另用模拟目标实测（非浏览器）：`/` 返回 Vite 页面，`/api/v1/echo` 到达目标时 `host`/`origin`/`referer` 均为目标地址且响应 Cookie 无 `Secure`，WS `/ws` 握手带改写后的 Origin 并收到消息。经真实目标 `https://closechat.geometryos.cn` 实测：`/` 返回 200，`/api/v1/auth/handshake` 经代理返回 200。维护者于 2026-12-14 在 Windows Edge 上经该代理登录并完成聊天操作，登录、会话、WS 与引用/退格改动均验证通过。

**未验证。** 媒体上传下载链路未单独核对；移动端未测。

## 2026-12-14 引用消息后自动聚焦输入区

**现象。** 在消息上选择「回复」后，引用条出现了，但输入区没有焦点，还要再点一次才能打字。

**修复。** `ChatComposer` 监听 `reply` 出现，调用 `editor.focus({ preventScroll: true })`。与既有焦点契约分开看：进入会话的首次聚焦仍只在桌面端，发送后仍然不调用 `focus()`；「回复」是用户点出来的显式意图，桌面按钮与移动端菜单项都走这条路径。

**验证。** 前端类型检查通过；浏览器夹具新增「引用消息焦点专项」——先让编辑区失焦，再点某条消息的「回复」，断言 `document.activeElement` 回到编辑区。维护者于 2026-12-14 在 Windows Edge 经 `dev:frontend` 代理手测通过：点「回复」后焦点回到输入区。

**未验证。** 浏览器夹具断言本身未在本机运行（待集成/CI）；iOS 上从菜单选择回复后系统键盘是否随聚焦弹出（聚焦发生在 React 状态提交后的 effect，不在点击手势的同步栈里）。下一步：在维护者机器上跑一次集成与移动端实机确认。

## 2026-12-14 聊天列表滚动：跳底与回弹被吃掉

**现象。** 安卓上手指快速滚到接近最新时，列表会突然硬跳到底部；iOS 在列表两端越界时，惯性回弹被立刻“归位”。

**根因。** 两处叠加。其一，`chat-timeline.scroll()` 在距底部 48 px 内就把 `following` 置为真，而 `MessageListView` 的钉底 effect 依赖了 `timeline.following`，状态一翻转就无条件写 `scrollTop = scrollHeight`，于是一次手势中途被整个吞掉。其二，越界时仍会触发 `load(older|newer)`，新行插入后的补偿写或钉底写都发生在回弹进行中，直接把原生回弹终止。

**修复。** 钉底改为显式意图：只有“内容确实增长 + 视口已在底部（≤2 px）+ 距上次滚动超过 160 ms + 没有按住手指”才写；发送消息用新的 `pinTick` 信号钉底，首屏渲染同样钉底一次，“回到最新消息”按钮直接写并显式 `follow(true)`。上翻补偿在手指按住时先记账，抬手 220 ms 后一次性补上，避免在回弹中途写 `scrollTop`。`timeline.following` 不再参与钉底判定，但它仍决定按钮是否出现。

**验证。** 新增回归断言：停在距底部 40 px（旧阈值内）两帧后距离必须仍在 36 px 以上，即不得被吸到底部。`pnpm run check:frontend` 41 项通过，`pnpm run check:browser` 26 项契约通过，隔离 MySQL/Redis/Edge 集成 3 项通过（含分页、引用定位、前插锚点、发送钉底、重载、回到最新）。三包类型检查与 `git diff --check` 通过。

**未验证。** 真机 Android Chrome 与 iOS Safari 的手感（惯性、回弹、多指）；自动化只覆盖 Chromium/Edge 的程序化滚动与指针事件。下一步：在真机上用一条长会话核对“临近底部不跳”和“两端回弹完整”。

## 2026-12-14 CI 第 28 步限流：本地绿、CI 红的真正原因

**现象。** CI 在 `desktop paste` 之后等待消息“图后”超时；同一时刻日志出现 `stage=init`、`stage=relay` 的 `rate_limited`。

**根因。** `mediaUpload` 预算是每 `(来源 IP, 账号)` 每分钟 12 次。媒体夹具与浏览器夹具用的是同两个账号（`owner` / `peer`），媒体阶段在浏览器阶段之前已经消耗掉一部分：本机实测浏览器阶段启动前 `pair` 计数为 8、`source` 为 10。CI 配置了 MinIO，会额外执行整段 S3 上传用例，把 `owner` 的计数推过 12；于是粘贴图片的那次 init 被限流，回退 relay 同样被限流，图片没上传，消息永远不出现。本机没配 S3，这一段整体跳过，计数停在 12 以下，所以一直绿。这不是“CI 环境玄学”，是夹具自身流量触发了产品限流。

**复现。** 把 `mediaUpload.pair` 临时改为 9，本机立刻在同一个第 28 步出现相同的 `rate_limited` 与相同超时。

**修复。** 浏览器阶段开始前清空本次运行命名空间内的 `mediaUpload` 计数（前缀含 `randomUUID`，不会影响其他运行）。产品预算保持 12 不变，断言一条未放宽；有没有 S3 都走同一条路径。给 `verifyChatBrowser` 传新 `limiter` 无效，因为媒体上传用的是 `ChatImages` 构造时捕获的限流器，这一点已写进注释，避免下次再走弯路。

**验证。** `pair=9` 与恢复默认 `pair=12` 两次隔离集成各 3 项通过、退出码 0；第 28 步恢复，29–39 全部走到；`git diff --check` 与 api-server 类型检查通过。

**未验证。** 远端 Linux Chromium + MinIO 的 CI 结果。

## 2026-12-14 CI 第 28 步限流：本地绿、CI 红的真正原因

**现象。** CI 在 `desktop paste` 之后等待消息“图后”超时；同一时刻日志出现 `stage=init`、`stage=relay` 的 `rate_limited`。

**根因。** `mediaUpload` 预算是每 `(来源 IP, 账号)` 每分钟 12 次。媒体夹具与浏览器夹具用的是同两个账号（`owner` / `peer`），媒体阶段在浏览器阶段之前已经消耗掉一部分：本机实测浏览器阶段启动前 `pair` 计数为 8、`source` 为 10。CI 配置了 MinIO，会额外执行整段 S3 上传用例，把 `owner` 的计数推过 12；于是粘贴图片的那次 init 被限流，回退 relay 同样被限流，图片没上传，消息永远不出现。本机没配 S3，这一段整体跳过，计数停在 12 以下，所以一直绿。这不是“CI 环境玄学”，是夹具自身流量触发了产品限流。

**复现。** 把 `mediaUpload.pair` 临时改为 9，本机立刻在同一个第 28 步出现相同的 `rate_limited` 与相同超时。

**修复。** 浏览器阶段开始前清空本次运行命名空间内的 `mediaUpload` 计数（前缀含 `randomUUID`，不会影响其他运行）。产品预算保持 12 不变，断言一条未放宽；有没有 S3 都走同一条路径。给 `verifyChatBrowser` 传新 `limiter` 无效，因为媒体上传用的是 `ChatImages` 构造时捕获的限流器，这一点已写进注释，避免下次再走弯路。

**验证。** `pair=9` 与恢复默认 `pair=12` 两次隔离集成各 3 项通过、退出码 0；第 28 步恢复，29–39 全部走到；`git diff --check` 与 api-server 类型检查通过。

**未验证。** 远端 Linux Chromium + MinIO 的 CI 结果。

## 2026-12-14 失败提示 DOM 竞态的真实原因

**现象。** CI 等待“图片发送失败”提示可见超时；本机同样失败。

**根因。** 页面探针记录：`fui-toast-show` 在 256 ms 派发，`fui-Toaster` 子树在 308 ms 被移除，期间没有任何 `fui-toast-dismiss` 事件。提示实际只存在约 50 ms，DOM 轮询必然与之竞速；此前改用 `.fui-ToastTitle` 选择器并没有改变竞态，所以 CI 仍然失败。图片上传本身没有坏：初始化和同源回退都被夹具主动拦截，失败气泡与重试入口都在。

**修复。** 夹具在点击前注册 `fui-toast-show` 监听，事件后在 2 秒内逐帧读取标题文本并记录；断言该文本等于“图片发送失败”，同时保留失败气泡、重试、重试后真实上传与接收端显示。断言不再依赖提示在 DOM 中停留多久，也没有放宽文案要求。

**验证。** 本机隔离 MySQL、Redis 15、Edge 下 `pnpm run test:integration` 3 项通过，退出码 0，37.96 秒；失败段 13–16 与重试 17 全部走到。`git diff --check` 与 api-server 类型检查通过。

**未验证。** 远端 Linux Chromium + MinIO 的 CI 结果。

**未解决。** 提示被挂载后约 50 ms 即随 toaster 子树移除，属产品侧反馈闪烁；本轮只让测试不再与之竞速，未修该行为。下一步：定位 toaster 子树被替换的触发点。

## 2026-12-14 图片上传失败提示定位

CI 等待“图片发送失败”超时。本机复现时初始化和同源回退都已被拦截，失败气泡可重试，Fluent 标题文字匹配、宽 242 px 且可见，全页文本定位仍超时。夹具改用可见的 Fluent 标题精确匹配，同步检查失败气泡，限定本会话上传 POST，断言初始化及回退均被拦截，并在 finally 解除拦截。

本机隔离 MySQL、Redis 15 与 Edge 执行 `pnpm run test:integration`，3 项通过，退出码 0，耗时 38.50 秒。未在 Linux Chromium 与 MinIO 上验证。下一步：提交修正后核对新提交的 CI integration 结果。

## 2026-12-14 消息时间胶囊

时间分隔滚出视口后无法判断当前阅读位置。聊天列表保留原分段，单独悬浮首条可见普通消息的时间，系统行不固定。原型首测发现顶距叠加到 24 px，修正后 Chromium 和 WebKit 共 26 项契约通过。`pnpm run check:frontend` 类型检查及 41 项测试通过，隔离 MySQL、Redis 与 Edge 集成 3 项通过（38.08 秒），覆盖快速滚动、历史前插和引用定位。

本次 UI 无 DDL。此前云空间声明新增 `cloud_policy` 表和两个媒体索引，未检查或同步部署库。本轮未跑全量发布门禁。人工验收：维护者确认聊天页顶距、换时和推顶符合预期。下一步：部署整套云空间功能前，审阅 `pnpm run db:plan` 的只读计划。

## 2026-12-14 关联附件与退出验证

重复发送原先只显示释放量，无法检查引用范围。文件页增加本人次数、关联筛选、定位和带版本检查的整组移除。浏览器夹具将上传失败拦截提前，精确区分两个移除按钮，细分退出阶段并先关闭浏览器再回收服务端。

三包类型检查通过。隔离 MySQL、Redis 15 和 Edge 下 `pnpm run test:integration` 3 项通过，退出码 0，耗时 37.94 秒。已验证跨账号引用保留、旧版本拒绝、整组计量、本地大图与预览回收。第 30 到 38 步约 7.3 秒，期间之前的媒体请求仍出现 ECONNRESET，未证实上次中断原因。真实桶删除和远程 CI 尚未验收。

人工验收：维护者确认从关联记录跳转至多图消息时，能正确定位到指定图片。

下一步：在隔离 MinIO 中核实最后引用解除后，大图和预览均被回收。

## 2026-12-14 云空间与文件页

**现象与根因。** 原上传只识别独立媒体 ID，随机密文无法用于内容去重，过期任务也没有共享位置保护。

**改动。** [媒体设计](docs/media/CLOUD-FILES.md)记录压缩字节摘要、发送事务内的 5 GiB 账本、历史回填、延迟回收、双端文件页及迁移边界。结构新增策略表与两个非唯一索引，未同步部署库。

**验证。** `pnpm run typecheck` 的 API、WS 通过；前端首次报 files.tsx:117 TS2375，修正空属性后 `pnpm --filter @closechat/frontend run typecheck` 通过。媒体、路由、队列、结构和前端错误专项 31 项通过。`pnpm run check:browser` 双引擎 24 项通过。`git diff --check` 通过。

**未验证。** 未运行全量门禁、真实 MySQL、MinIO、正式浏览器集成或部署；旧库兼容分支与后补的跨账号夹具未复跑类型检查。并发首次上传依赖后台合并，未提供全局物理限额。

**位置复核。** 仅查摘要可能命中故障桶。秒传和合并改为事务外校验登记位置的两份密文、事务内复核位置；本地重试只查本地，避免按新增占用重复预检。`node --test tests/s0/media.test.ts` 12 项通过，API 类型复查通过。临时目录与存储替身验证缺少变体、摘要不符、其他位置可读的情形，不代替真实 MinIO 故障演练。

**配额专项补测。** `node --test --test-name-pattern="cloud quota" tests/s0/media.test.ts` 通过 3 项，其中 2,112 组输入验证新增去重、受保护组、最短淘汰前缀与容量不足拒绝。MySQL 夹具补充物理位置相同、回收两条别名及唯一存活引用断言。WSL Ubuntu-a10 处于停止状态，未运行会重建测试库的本地脚本，真实回收结果待验证。

**人工只读验收。** 维护者确认文件页入口、5 GiB 总量及历史收发图片显示符合预期。未验证移除、满额拒绝及自动清理。

**下一步。** 在隔离夹具中验证满额拒绝和开启清理后的重试，核对另一账号的共享引用仍可读取。

## 2026-12-12 支持多个生产入口

`CLOSECHAT_PUBLIC_URL` / `CLOSECHAT_ADMIN_URL` 仍是唯一主入口；新增可选的 `CLOSECHAT_PUBLIC_ORIGINS` / `CLOSECHAT_ADMIN_ORIGINS`（逗号分隔的规范 origin）作为额外允许来源。主入口恒定被允许，列表项只放行、不对外宣称。

- 校验：`readOriginList` 与 `check:workspace` 拒绝非 HTTPS、带路径/查询/凭据的项，并要求列表包含主入口；缺失或留空回退到只允许主入口。
- 运行时：聊天 ingress 按集合比对 WebSocket 的 `Origin`；管理端写请求只认集合，去掉了生产下隐式放行请求 Host 的兜底（开发页仍保留，因为绑定地址不是浏览器地址）。
- 启动日志新增 `origins` 一行，运维可直接看到放行集合。

验证：`pnpm run check` 通过，173 项离线测试（新增来源列表用例）、三包类型检查、22 项夹具契约（双引擎）；`check:workspace` 与 `check:local` 均通过。

未验证：真实多域名部署下的 WS 与登录行为，以及 CI 运行记录。

P.S.历史轮次里的本机路径与 `_audit/` 引用是当时工作环境的记录；`_audit/` 刻意不入库，克隆仓库后它不存在属正常状态

## 2026-12-13 时间轴分段与相对时间标签

**现象。** 消息流只按天切分，昨天以前的行只显示裸时刻；会话列表与气泡各有一套时间规则，且都用宿主时区的 `startOfDay` 做 24 小时算术。

**改动。**

- 新增 `packages/shared/src/time-format.ts`：一个日历阶梯（今天 → 昨天 → 最近七个日历日走星期 → 同年月日 → 跨年带年份）提供三种投影（完整标签、日期标签、紧凑标签），并给出时间轴分段判定。日期差用目标时区的日历日索引比较，不做 24 小时相减。
- 时间轴分段：跨天与同日沉默（≥5 分钟）都会让分隔元素出现，出现时标签与气泡共用同一条阶梯（今天裸时刻，昨天/星期X/日期带前缀）；不为每天固定加日期卡片。非法时刻不移动游标。系统行与普通行同一条投影。
- 气泡的精确时间改为桌面端悬浮显示（与回复菜单同一显隐机制）；移动端只隐藏文字、保留盒子，行高不变。
- 会话列表、好友请求改用同一个紧凑投影；管理端保留绝对时间，审计需要完整日期。

验证：`pnpm run check` 209 项离线测试、22 项夹具契约（双引擎）。新增 `tests/s0/time-format.test.ts` 11 项，第一个用例把三个时区 × 八个时段的分段结果打进日志（`[time]` 前缀），可直接核对星期、月日与年份三级标签；`tests/s0/timeline.test.ts` 补日界卡片、时刻卡片、系统行同轴与非法时刻用例。

未验证：真实浏览器里的悬浮显隐与 320 宽下占位保留，需维护者人工验收（夹具已加断言，尚未跑通集成）。

## 2026-12-12 管理端列表、详情与头像编辑

**改动。**

- 新增 `admin-data-table.tsx`：>959px 使用 Fluent `DataGrid` 并给每列最小宽度，≤959px 用同一份列定义渲染卡片；用户、邀请码、授权、审计四页全部接入，页面不再自己包裹横向滚动。
- 用户列表新增头像列；`admin-store.searchUsers` 返回 `avatar`，类型两侧同步。
- `user-detail.tsx` 从只读改为可编辑：资料页支持更换/移除头像（本地先校验 512 KiB 与 MIME）与昵称，保存走 `PATCH /admin/api/v1/users/:id/profile`，需要 `user.profile.update` 动作票据；服务端用 `sharp` 解码、限制 200 万像素、统一转为 WebP 512 后入库，并写审计 `user.profile.update`。
- 用户资料更新改为事务内 `SELECT ... FOR UPDATE` 再 `UPDATE`，避免 MySQL「影响行数为 0」被误判为账号不存在，同时补 `updated_at`。
- 审计页增加起止日期筛选与「筛选」按钮，导出改用 XHR 显示真实进度并延迟释放下载 URL。

验证：`pnpm run check` 196 项离线测试、22 项夹具契约（双引擎）；`tests/s0/service.test.ts` 新增资料编辑正反例，覆盖缺票据、空昵称、无效头像、票据绑定与审计动作。

未验证：管理端真实浏览器交互与 320/600/960 三档视觉；`AdminStateView`、`AdminStatusTag`、关闭弹窗焦点回收仍未做。

## 2026-12-12 管理端对照清单成文

通读参考管理端（`geo-adminweb`）后新增 [管理端界面对照与改进清单](docs/operations/ADMIN-CONSOLE-IMPROVEMENTS.md)，把它的列表抽象、移动端卡片退化、分页、状态标签、三态容器、用户详情 Tab、头像、文件选择与上传进度等已验证做法逐项对照到 CloseChat。

当前差距按优先级列为 17 项：P0 五项（用户详情缺失、头像不可见、列表无分页、列宽未约束、邀请码创建体验），P1 六项（三个共享组件、页面骨架、审计筛选、授权冲突提示），P2 六项（危险操作确认、空态文案、时间格式、长文本、键盘焦点、320 宽验收）。

未验证：本轮只产出文档，未改动管理端代码，也没有浏览器验收。

## 2026-12-12 上传队列卡死、排序与取消的三处缺陷

**现象。** 真实页面发送图片后进度不动、新任务排在列表末尾、取消按钮点不动。

**根因（三条独立）。**

1. `outbox-uploader.ts` 里兜底扫描的 `setInterval` 被编码损坏并进了 `//` 注释，上传池只在上传快照变化时扫描一次；claim 或请求失败后不再重试。
2. `outbox.ts` 的 `kick()` 在 `!socket.hasSynced` 时直接 return，不安排下一次唤醒，已传完的条目永远停在“发送中”。
3. `queue-model.ts` 按 `at` 升序排序；`queue.tsx` 在 `status === 'sending'` 时禁用取消。

**修复。** 重写上传池（UTF-8、周期扫描保留、取消即 abort 并释放 claim）；`kick()` 在未同步或离线时 2 秒后重试；排序改为最新在上、同毫秒按 id 稳定；取消始终可用，取消发送中的条目在文档里写明“服务端可能已提交”；恢复被写成 `闄勪欢` 的文案。

验证：`pnpm run typecheck`；`pnpm run test:queue` 8/8；`pnpm run check` 195 项离线测试、22 项夹具契约（双引擎）。维护者在真实页面按“发大图、上传中取消、断媒体失败重试、多标签只传一次”五步确认通过。

未验证：队列页面的浏览器级断言仍未进夹具。

## 2026-12-12 队列从对话框改为独立页面

**改动。** 队列不再是弹窗，改为 `/queue` 路由，与消息、好友、设置同级；桌面入口成为可高亮的导航项（仍在账户行上方），移动端入口仍在顶栏主题按钮左侧，两者都显示活动附件数角标。

- 分组规则抽成 `queue-model.ts` 的纯函数：一条消息一组、同会话不合并、附件保留名称与各自进度、整体进度取平均。
- 页面 `pages/queue.tsx`：可折叠分组、逐附件行（文件名、大小、进度）、失败组可重试、取消只到消息级；折叠用 200 ms 网格行高过渡，`prefers-reduced-motion` 关闭。
- 发件箱视图新增 `files[]`（名称、大小、进度、是否已传），进度按索引记录，避免同名文件互相覆盖。
- `discard` 现在对上传中的条目同样生效，并释放该会话的在飞标记。

验证：`pnpm run check` 通过，171 项离线测试（新增 6 项队列规则用例）、三包类型检查、22 项浏览器夹具契约（双引擎）；`pnpm run test:queue` 单独跑队列规则。

未验证：队列页面的浏览器级交互（折叠、取消、失败重试的端到端断言）尚未写进夹具；真实浏览器只做过原型页冒烟。

## 2026-12-12 Windows 归档校验不再依赖 unzip

**现象。** `package.yml` 的 Windows 任务停在 `unzip: command not found`（exit 127），位置是“归档只带编译产物”这一步。

**根因。** 该步骤用 `shell: bash`，在 windows runner 上是 Git Bash：既没有 `unzip`，其 `tar` 也是 GNU tar，读不了 zip。PR #3 只改了四个 md 文件，与这次失败无关；失败来自工作流自身对 `unzip` 的依赖，只是要等 Windows 任务走到这一步才暴露。

**修复。** zip 改用 Python 标准库 `zipfile` 解压（三平台 hosted runner 均自带），tar.gz 仍用 `tar -xzf`。四条断言一条未删：`dist/server.js`、`dist/admin-server.js`、`start.sh`、`node --check`。

**验证。** 本机确认 `unzip` 不存在；用与 `package.mjs` 相同的 `tar -a` 生成 zip，再在 Git Bash 执行同一段脚本，输出 `SIM_OK`。期间发现 `Compress-Archive` 生成的条目带反斜杠，不能作为模拟来源，已用 bsdtar。

## 2026-12-12 协作入口重写与本机路径清理

**现象。** 克隆仓库后 `AGENTS.md` 第一步就指向 `_audit/README.md`，而该目录在 `.gitignore` 里：站内 85 条 Markdown 链接有 6 条断在这里，其中一条是开工必读。另有 5 处文档写了维护者本机的绝对路径。

**根因。** 协作入口把"维护者本机纪律"当成了唯一入口，项目自身的约定反而没有落点。`_audit` 只在本机维护这件事，`scripts/check-workspace.ts` 的注释里写着，入口文档没写。

**修复。**

- `AGENTS.md` 重写为项目约定：三条不可违反的前提（服务端可解密故不是端到端加密、线上只发设备封包、聊天进程与管理进程隔离）、发布门禁、Git 危险操作边界、交接格式。
- `_audit/` 改为条件性阅读：目录存在则以其中纪律优先，不存在则跳过，不再要求贡献者索取一个刻意不入库的目录。
- 原"禁止 Git 写操作"改为"未经人类核查并批准，不得自主提交、回滚等危险操作"：约束的是自主性，对任何 agent 都成立，不随使用者习惯变化。
- 本机绝对路径 5 处（`STATUS.md` 2 处、`docs/operations/03` 3 处）改为仓库根相对写法；`_bin/verify-dev.mjs` 一节注明该目录不入库。
- `docs/operations/03` 末尾一段悬空的 `test:integration` 代码块删除：端口 3308/3307，与上文 3306 是同一段命令的矛盾版本。
- `STATUS.md` 4 处与 `docs/chat/MESSAGE-TRANSPORT-SECRECY.md` 1 处指向 `_audit/` 的链接降级为文字引用。

验证：`git diff --check` 干净；站内 85 条 Markdown 链接逐条解析，断链 0（改前 6）；盘符绝对路径命中 0（`tests/s0/local-paths.test.ts` 的故意夹具与一条正则字面量除外）。

未验证：类型检查、离线套件、夹具契约与真实集成。本机未安装依赖，`pnpm run check` 没有运行。

下一步（单一动作，人工闸门）：维护者确认 `AGENTS.md` 的三条前提与 Git 边界是否为对外口径；确认后补上 `_audit` 十条纪律里对 PR 有效的部分——外部贡献者读不到那批内容，却仍要满足它们。

## 2026-12-09 发送行重复与原地升级（根因）

**现象。** 新增的“发送行原地升级专项”断言同一节点为 false，同一会话发送后列表里出现两条同内容消息。

**根因。** `mergeTimeline` 曾按 `clientMsgId` 认行；历史响应里的消息没有该字段（`decode()` 只用 `seq`），于是一条消息同时拥有 `client:…` 与 `seq:…` 两个身份，各占一行。发送期间只要触发一次 `load` 取最新页，历史副本就会和本地副本并存，表现为“发送成功后又多出一条”，也让该行看上去被卸载重建。

**修复。** 身份只认服务端序号：`seq` 为真实值时用 `seq:<n>`，只有发送中（`seq` 是 `MAX_SAFE_INTEGER`）才退回 `client:<id>`；同时保留“幂等键到 React 行键”的映射，使 ACK 与 `message.new` 复用同一行键。

验证：`tests/s0/timeline.test.ts` 6 项通过（含“已提交行不会被后续历史再次插入”）；`pnpm run test:local -- --skip-offline` 3/3 通过，浏览器步骤 29 项，三条中文专项全绿；`pnpm run check` 165 项离线测试与 22 项夹具契约（Chromium 与 WebKit 各 11）通过。

未验证：iOS 真机键盘动画。
## 2026-12-09 发送交互三项专项进入集成门禁

**新增到真实聊天页面夹具的三条断言**（日志为中文，随 `pnpm run test:integration` 与 `pnpm run test:local` 执行）：

| 日志 | 判据 |
| --- | --- |
| 桌面输入焦点专项 / 通过 | 点击发送后 `document.activeElement` 仍是编辑区 |
| 发送行原地升级专项 / 通过 | 取发送中的 DOM 节点，ACK 后仍为同一节点且状态变为 `sent`，该消息在列表中只有一行 |
| 发送后滚动到底部专项 / 通过 | 新消息确认后列表距底部不超过 2px |

**支撑改动。** `mergeTimeline` 改为按 `seq` 合并，已提交行继承待发行的 React key，避免“发送中→已发送”换 key 导致卸载再插入；`data-send-state` 暴露行状态供夹具读取；补充一条纯逻辑测试锁定稳定行键。

**桌面焦点契约。** 进入会话时桌面端自动聚焦编辑区一次；发送后不再调用 `focus()`；发送按钮与右下角三个浮层按钮都在 `pointerdown` 阻止抢焦点。移动端不自动聚焦，夹具用真实点击唤起输入。

验证：`pnpm run test:local -- --skip-offline` 通过，3/3 集成用例，浏览器步骤 29 项（含三条新专项）；`pnpm run check` 通过，165 项离线测试与 11 项夹具契约。全量门禁第一次跑出 1 条失败，是我新增的行身份用例抓到合并规则只按 `seq` 认行、漏了 `clientMsgId`；改为幂等键优先后转绿。移动端 320px 的键盘行为没有写成断言：桌面 Chromium 无法代表 iOS 系统输入法，写了也是自欺。

另核对：`ci.yml` 调用的 `build:chat`/`build:admin` 在 `packages/frontend/package.json` 中都存在；`media.upload-progress` 已在协议与网关中彻底移除，无残留。`check:browser` 的汇总行改为按实际执行数输出，现在是 `22 fixture contracts hold (11 per engine)`，不再把两个引擎的结果报成一个。

未验证：iOS 真机键盘动画。

## 2026-12-09 iOS 发送故障：根因、修复与验证边界

**三条报错的来源不同，不是同一处。**

| 报错 | 根因 | 修复 |
| --- | --- | --- |
| `the object cannot be cloned` | `enqueue` 把 `File` 直接放进 `postMessage`；Safari 对部分 Blob 源的结构化克隆不保证 | 端口只传 `ArrayBuffer`，页面先读字节再入队 |
| `连接尚未就绪，请重试` | 页面刚打开就发送时宿主还没建好队列，直接抛错 | 队列操作等待宿主就绪（≤10 秒） |
| `会话操作超时` | iOS 挂起后台标签，被选为主标签的宿主不再应答，前台永远等不到 | 可见标签探活，确有请求挂起且宿主 8 秒无应答时夺取锁 |

**关于 CryptoKey 的假设被证伪。** 原先怀疑“不可导出密钥写入 IndexedDB 抛 DataCloneError”，用 WebKit 实测桌面 WebKit 可以正常存取。真正的跨端口对象是 `File`。降级分支保留，但它不是这条报错的原因。

**输入区。** 发送后不再调用 `focus()`，只清空内容：桌面端焦点本来就在输入框里，移动端强行聚焦会反复唤起输入法。切页时的首次聚焦只在桌面端执行。

**键盘让位。** 代码里没有 `visualViewport` 监听，移动端靠 `dvh` 与浏览器自身滚动。这一轮没有删除任何键盘相关逻辑；被观察到的“列表不让位”由发送后强制聚焦造成。

**多设备断连。** 网关只在 `device_id` 相同时以 4402 替换旧连接（`gateway.ts` 的 `authenticate`），不同设备互不驱逐。这一轮没有改动鉴权、心跳、在线租约与投递路径，因此该现象不是本轮引入；需要按服务端关闭码与 presence 租约定位。

验证：`pnpm run check` 通过——164 项离线测试、三包类型检查；浏览器夹具契约在同一份断言下于 Chromium 与 WebKit 各跑 11 项（共 22 项）；`pnpm run test:local -- --skip-offline` 集成 3/3。

未验证：真实 iOS 设备上的端到端发送与输入法行为。CI 已安装 WebKit 并在缺失时失败，但那仍是桌面内核。

## 2026-12-09 失败反馈只对本次动作生效

**现象。** 本机 `test:local` 复现：`chat.browser-fixture.ts` 第 755 行等待新标签页的输入框超时。

**根因。** 非好友发送失败会在发件箱留下 failed 条目。任何新标签页拿到首个快照都会把这条历史失败当成刚发生的事，弹出阻断对话框；Fluent 模态把应用根设为不可访问，`getByRole(textbox)` 就找不到了。失败提示本应对应用户刚做的动作，不该在页面加载时重放。

**修正。** 首个快照只登记已有的失败 id，不触发提示；只有本次会话中新出现的失败才走对话框或 toast。同时把非好友、结构未升级映射回阻断对话框，图片失效与引用失效回到原位 toast。

验证：本机 `pnpm run test:local -- --skip-offline` 通过，3/3 集成、23 个浏览器步骤；`pnpm run check` 164 项离线测试与 11 项夹具契约通过；文档链接全部可解析。

未验证：CI 运行记录。

## 2026-12-09 上传池回到标签页（CI 两次同点失败的根因）

**现象。** CI 的 `test:integration` 连续两次停在 `getByText(图片发送失败)` 超时，位置都是 `chat.browser-fixture.ts:467`。

**根因不是提示，是注入失效。** 夹具用 `page.route()` 拦截媒体 PUT/POST 制造失败，而上一版把上传执行放进了 SharedWorker。Playwright 的页面路由覆盖不到 worker 发起的请求，上传实际成功，消息正常送达，失败提示永远不出现。先用真实 Chromium 验证过 worker 内 `indexedDB`、非导出 AES 密钥存取、`OffscreenCanvas`、`createImageBitmap`、`XMLHttpRequest` 都可用，排除了“worker 里做不了上传”。

**现在的分工。** 会话所有者持有发件箱：加密落盘、单会话顺序、发送与回执；上传池在标签页：向所有者按条目取回解密字节，编码加密后直传或同源回退，回报进度、attachment 或失败码。标签页关闭与 SharedWorker 被回收是同一时刻，因此这样拆分没有多损失恢复能力。

**失败语义。** 只有浏览器离线才静默退避；上传被拒、被拦截或校验失败一律进入可见失败态，提示“图片发送失败”，气泡提供“发送失败，点击重试”和“删除”。重试复用同一幂等键，成功后由服务端消息替换本地行。

验证：`pnpm run check` 通过——164 项离线测试、三包类型检查、11 项浏览器夹具契约。

未验证：完整 `test:integration`。本机没有隔离 MySQL、Redis 与 MinIO，这一条只能由 CI 给出结论，不写成已通过。

## 2026-12-09 发件箱与上传队列、脚本分域与文档改名

**发送链路改为两段式。** 点击发送时先把正文、引用与附件字节写入 IndexedDB 发件箱，时间线立即出现该行并显示 Fluent Spinner，输入区立刻清空。上传池把密文传完并完成服务端校验，拿到 `media_id` 后才进入会话发送通道；接收端仍然只会看到元数据完整的媒体消息。

**顺序由数据保证。** 同一会话按发件箱自增顺序单飞发送。`tests/s0/outbox.test.ts` 覆盖四条：同会话后一条不会越过前一条、未就绪的媒体不挡住另一会话的文字、失败与退避条目留在队列外、相同时间戳按本地 id 稳定排序。

**队列真相与驱动分离。** 发件箱与上传池位于既有的会话所有者（SharedWorker，降级 Web Locks 选主），标签页只是显示器，通过 MessagePort 或 BroadcastChannel 收快照；WebSocket 只承担发送、回执与投递。关闭标签不中断上传，全部关闭后循环停止，队列从 IndexedDB 恢复。

**本地加密。** 设备 `auth_key` 每次握手更换，不能用来加密落盘草稿。发件箱另用不可导出的 AES-256-GCM 密钥，按 `accountId:deviceId` 存放，附加认证数据绑定 `scope`、条目 id 与字段名。

**UI。** 失败气泡提供“发送失败，点击重试”与“删除”；时间线按 `uploading`、`sending`、`failed` 三态渲染。桌面端队列入口复用消息、好友、设置同一套 `navItem`、`navLabel`、`railLink`、`railBadge`，位于账户行上方；移动端入口在顶栏主题按钮左侧。点击打开 Fluent 对话框，只列出上传中与失败任务。

**脚本分域。** `scripts/build/` 收纳 `build-server.mjs`、`build-frontend.mjs`、`package.mjs`；新增 `build:frontend`、`check:api`、`check:ws`、`check:release`，`check:server` 改为委托前两者。根 `check` 现在包含浏览器夹具契约。

**CI。** `ci.yml` 的 check 任务安装 Chromium 后执行 `pnpm run check`，integration 依赖 check 与 frontend 两个任务，职责不再与 `package.yml` 重叠。

**文档。** `docs/` 改为小写目录加大写英文文件名，README、STATUS、原型索引与章节内链接同步；新增 [发件箱与上传队列](docs/chat/MESSAGE-OUTBOX-AND-UPLOAD-QUEUE.md)；README 重写开发命令、隔离夹具边界与文档索引；`docs/operations/03` 修正门禁与 CI 描述。

验证：`pnpm run check` 通过——工作区契约、三个包无产物类型检查、163 项离线测试（新增 4 项发件箱调度）、11 项浏览器夹具契约；文档相对链接全部可定位。

首个失败：`pnpm --filter @closechat/frontend run typecheck` 报 `'label' does not exist in type 'UploadQueueItem'` 与 `Cannot find name 'existing'`，分别补齐队列表项字段、改用发件箱快照时间后归零。

未验证：真实开发服务器里的发送手感、图片上传失败与重试、桌面折叠态下队列项对齐、移动端顶栏入口位置，以及完整集成与 CI 运行记录。本轮没有启动或重启任何开发进程，没有执行 `db:sync` 类结构命令，没有改动 `.env`。

下一步（单一动作，人工闸门）：刷新已打开的聊天页，在桌面端展开与折叠侧栏各一次，确认“队列”与消息、好友、设置左边缘对齐、图标与文字间距一致；随后选一张大图发送，观察气泡转圈、按钮不阻塞、输入区可继续打字。

## 2026-12-09 Redis 缺失时不再退出进程

**现象。** `pnpm run dev` 在 Redis 未启动时两个入口都退出：`[error] 管理端启动失败 · reason=Connection is closed.` 与 `[error] startup failed · reason=Connection is closed.`，随后 `[dev] chat 意外退出（1）`。ioredis 的 `Unhandled error event` 每两秒刷一行。

**根因。** `server.ts` 与 `admin-server.ts` 都在监听前 `await redis.connect()` 再 `await redis.ping()`，失败直接落到各自的 catch 并置退出码。Redis 在这套设计里只有三个用途：注册与登录的准入配额、资料查询与改名的配额、在线租约；消息、历史、媒体与鉴权都不依赖它。把它们当成启动硬依赖，等于让在线状态服务决定聊天能否启动。本机 `.env` 的 Redis 指向 `127.0.0.1:6379`，没有该服务，于是每次启动都失败。

**现在的行为。** 探测失败时打印一行降级说明并继续监听：

```text
2026-12-09 07:51:02 [warn] Redis 不可用，已降级 · address=127.0.0.1:6379 · scope=限速退回本进程 · 在线状态未知 · limit=注册暂时返回 503 · hint=redis-server.exe --port 6379
```

- 注册保持失败关闭（`admission_unavailable` 503），不放开无全局配额的注册；
- 资料查询、改名、媒体上传下载、管理端登录改用本进程固定窗口，键为作用域与来源网络的 HMAC 摘要，map 有上限；
- 在线状态一律未知，历史与会话列表不受影响；
- 连接事件在探测结束前静默，之后才打一行 warn，避免每两秒一条噪音。

验证：离线套件 159 项通过，三个包类型检查通过，工作区契约通过；新增 `tests/s0/redis-degrade.test.ts` 覆盖断连探测、降级后注册仍关闭、查询与媒体可用、运行期降级和来源隔离。文档更新 [架构、部署与安全](docs/architecture/01-ARCHITECTURE-DEPLOYMENT-SECURITY.md) 的“Redis 不可用时的降级”与 `.env.example` 注释。

未验证：真实 `pnpm run dev` 在 Redis 关闭时的启动（需要维护者在本机执行），以及 Redis 恢复后的回切（当前设计不自动回切，重启即恢复）。

## 2026-12-08 未读角标夹具时序与失败可观测性

CI 报 `conversation row reports the unread count: settled at 2`：点“返回”后会话列表立即可见，但聊天面板还没卸载，第一条新消息被仍挂载的时间线标成已读。夹具已改为等待输入框 `detached` 后再发送。

同时修可观测性：`mark()` 输出序号与累计耗时；`waitForNumber` 改为带预算（默认 12 秒），失败信息包含最后一次实测值与采样次数；页面默认超时从 15 秒降到 10 秒。之前本地“干等”是我用 `| Select-String` 过滤输出导致缓冲，CI 本身是流式的。

验证：本机隔离集成连续三次通过，浏览器用例约 27–30 秒，`[fixture] 22 unread badges (+18.7s)` 可见。

## 2026-12-08 列表改回浏览器滚动与已读位上限

**iOS 的“只有滚过的那段能滑、回弹被瞬拉回”根因有两个，都是脚本在跟浏览器抢滚动。** 一是虚拟列表用占位块撑高度，越界时占位被换成真实行，总高度突变，浏览器只能把越界位置夹回；二是布局阶段按帧比较并回写 `scrollTop`，惯性滑动时手指与脚本互相拽。

现在删掉整套窗口数学（`layoutRows`、`visibleRows`、`preserveTimelineOffset`、行高测量与 ResizeObserver）。列表按真实高度渲染全部已加载消息，滚动容器交给浏览器。脚本只在三种明确意图下移动它：翻旧页时一次性补上插入高度、贴底跟随、跳转到引用消息。`content-visibility` 的占位高度同样会破坏滚动锚点，一并没用。

**未读消失是数据库里的已读位被顶死。** kanadex 与 qzxstudio 的 `conversation_reads.last_seq` 为 `9007199254740991`，即前端乐观消息的合成序号。服务端 `markRead` 改为 `LEAST(?, c.seq)`，前端拒绝发送非真实序号，启动时把越界已读位改回会话序号；三处任一都能防住，叠起来能修好已有脏数据。

验证：离线 155 项通过，三包类型检查通过；隔离集成 3/3 通过，含“合成序号标记已读后，后续消息仍未读”。iOS 真机无法本机复现，需在 iPhone 上确认惯性恢复。

## 2026-12-08 已读位被合成序列顶死与 iOS 滚动被抢写

**未读消失的根因在数据库里。** 只读查询 kanadex 与 qzxstudio 的会话：`conversation_reads.last_seq = 9007199254740991`，即 `Number.MAX_SAFE_INTEGER`。前端给乐观消息用的合成序号一旦被当成已读回执发出，`GREATEST` 就会把它永久写进账号的已读位；此后任何消息都算已读，所以同账号的每台设备、包括离线设备，都永远没有角标。

修法两道：前端 `reportRead` 拒绝任何非真实序号；服务端 `markRead` 用 `LEAST(?, c.seq)` 把回执夹在会话真实序号以内。另加启动修复：`UPDATE conversation_reads r JOIN conversations c … SET r.last_seq = c.seq WHERE r.last_seq > c.seq`，只修越界行，修复数为 0 时不打日志。已有脏数据在下次重启时自动归位。

**iOS 没有惯性，是列表在滚动过程中写 `scrollTop`。** 旧实现在每次渲染的布局阶段比较“计算出的顶部”和实际 `scrollTop`，只要差超过 1px 就写回去；测量行高又会触发渲染，于是手指还在惯性滑动时被反复拽回，表现为又粘又难滚。后来那版“滚到底部留白”同样来自这类绝对定位写入。

现在只有三种意图允许移动滚动容器：跳转到指定消息、贴底跟随、以及内容插到锚点上方导致锚点位移。第三种只按位移量做增量补偿，不再写绝对位置；纯滚动期间一次都不写。

验证：隔离集成 3/3 通过，含新增断言“用 MAX_SAFE_INTEGER 标记已读后，后续消息仍未读”。iOS 真机滚动无法在本机复现，需在 iPhone 上确认惯性恢复。

## 2026-12-08 CI 重复打包任务与集成卡死

**多出来的任务是我加的。** 仓库本来就有 `package.yml`，按 linux/macos/windows 三平台各出一份归档；我在 `ci.yml` 里又加了一个 `package` 任务，于是流水线出现两条打包线。已删除 `ci.yml` 里的重复任务，把“归档只带编译产物”的断言移到 `package.yml` 的 archive 步骤里（解包后校验 `dist/server.js`、`dist/admin-server.js`、`start.sh`，且不得含 `packages/api-server/src/`，再对产物跑 `node --check`）。

**卡死不是新构建本身，是集成用例没有上限。** `test:integration` 脚本原先没有 `--test-timeout`，Node 测试默认不超时，夹具最后一段任何一次等待不返回就会永远挂着。现在脚本固定 `--test-timeout=300000`，最后一段的每个等待单独给 20 秒上限，卡住会变成一条带位置的失败而不是整条流水线悬停。

同时修掉两处让等待不返回的真实原因。其一，未读角标断言把接收端留在会话列表并改成 960px，后续步骤依赖它仍在会话里；现在断言结束后恢复 320px 并重新进入会话。其二，图片失败路径只断了同源上传和测试端点，直传落在别的对象存储域名时请求会成功，提示永远不出现；改为凡是离开应用源的 PUT 一并断掉，失败用例不再受存储环境影响。

验证：本机隔离集成 3/3 通过（约 36 秒），包含未读几何断言与图片失败路径；`ci.yml` 现在只有 check / frontend / integration 三个任务，打包统一由 `package.yml` 负责。

## 2026-12-08 会话未读角标被窄轨道挤掉

**没有删除功能，是布局挤坏。** 未读数据一直在：`conversationFor` 计算 `unread`，`markRead` 推进已读位，消息与已读都会推 `conversation.update`，网关用例“read position advances unread counts”一直通过。角标代码同样在：导航 `item.badge`、会话行 `conversation.unread > 0`。

真正的原因是 2026-12-07 23:49–23:50 的 `8be21f7`（会话列表拖拽调整）与 `7fb7b77`（重构聊天渲染）：会话列表默认宽度改成 94px，并加了容器查询，宽度 ≤160px 时行内改竖排。结果昵称被裁断成“econd-5e0c1a5”，未读角标从行右上角掉到下方居中，看起来就像功能消失。960px 截图可复现。

修复：会话行设为定位容器，窄轨道里角标绝对定位在右上角（`top:3px`、`insetInlineEnd:3px`），头像居中、昵称单行省略；导航角标补 `data-unread-total` 与可访问名。

CI 为什么没发现：夹具此前完全没有任何未读断言；这次新增的断言最初也只比对文本，文本在 DOM 里照样存在，所以仍然通过。改为几何断言后才有意义——会话行角标必须宽高大于 8px、距行右边缘与上边缘不超过 8px；导航总数角标必须有可见宽度。顺带修掉夹具点击行中心会落到头像、打开资料卡而不是进入会话的问题，改为点昵称。

验证：重建聊天产物后跑本机隔离集成，3/3 通过，含新增的未读几何断言与总数角标断言。

## 2026-12-08 后端编译产物与归档

后端不再以散落的 TypeScript 源码运行。新增 `pnpm run build:server`：用 esbuild 把聊天进程、管理进程、结构命令与 MFA 重置命令编译成 ESM 包到 `packages/api-server/dist`。`@closechat/shared` 与 `@closechat/ws-server` 内联；npm 依赖（含原生 `argon2`、`sharp`）外置，由目标机安装。ESM 产物加了 `createRequire` 前导，内联的 CommonJS 依赖仍能 require 内置模块。

顺带修掉打包后才暴露的耦合：`server.ts` 与 `admin-server.ts` 原先从 `schema-cli.ts` 导入元数据读取函数，打包后 CLI 的“直接运行”分支会被服务进程触发。读取函数与 `collect` 已移入 `schema-reconcile.ts`，CLI 只保留命令解析。

归档只带 `dist`、前端产物、清单与启动脚本；启动脚本指向 `dist/server.js` 与 `dist/admin-server.js`；归档内根脚本改写为 dist 路径，依赖字段保持不变，保证 `pnpm install --prod --frozen-lockfile` 可用。CI 的 frontend 任务增加 `pnpm run build:server`。

验证：离线套件 157 项通过；`pnpm run package` 生成 windows 与 linux 归档；windows 归档复制到临时目录后 `pnpm install --prod --frozen-lockfile` 成功，`node dist/server.js` 与 `dist/admin-server.js` 均执行到环境变量校验（临时目录无 `.env`，属预期失败），证明外部依赖解析正常。

## 2026-12-08 媒体下载开关进模板与模板纪律

`CLOSECHAT_MEDIA_DOWNLOAD_MODE` 原先只出现在代码与存储文档，`.env.example` 里没有它，部署者只能反读代码补键；若补成空值，代码会静默落回 `direct`，漏写与写空表现一致。现在模板单独成段，写明两个允许取值与默认值，键值为 `direct`；`validateEnvironment` 拒绝缺失、空值与拼写错误，`tests/s0/workspace.test.ts` 增加对应断言。`pnpm run check:workspace` 与 `--local` 均通过。

前置总纲新增"环境变量模板的耻辱柱"：只加读取点不加模板、模板留空值、让补齐机制替人补键却不校验、把敏感默认值写进模板四条。环境变量章节补充同名规则与判据。

## 2026-12-08 会话摘要、系统行与头像明文外泄修复

浏览器拿到的会话列表、历史响应与 WS 帧此前直接带 `last_message.text`、`quote_text` 和头像 base64。根因是把"服务端能解密"当成"服务端该发送明文"，并把列表摘要当展示字段而非传输字段。现在依次改为：仓储返回明文 `StoredConversationState`，线上只接受 `ConversationState`（`last_message.ciphertext`、`peer_avatar.ciphertext`）；投影实现在 `packages/shared/src/projection.ts` 单点，HTTP、WS 与夹具共用；浏览器在 `packages/frontend/src/secure-projection.ts` 单点解包，页面不再接触 `ciphertext`。

覆盖范围：会话列表、打开会话、历史响应、已读回执、好友接受/删除推送、好友列表、好友请求、资料卡、自助资料读写、WS `sync.response` 与 `conversation.update`。系统行（撤回、好友接受、发送失败）本就与普通消息同一封包队列，未新增明文通道。

新增前置 01「消息传输安全与保密边界」（`_audit/01-消息传输安全与保密边界.md`），其余前置章节顺延为 02–17，索引与交叉链接已核对；新增 [docs 传输保密](docs/chat/MESSAGE-TRANSPORT-SECRECY.md)。

验证：三包无产物类型检查通过；离线套件 156 项通过（含新增 `tests/s0/transport-secrecy.test.ts` 3 项）；网关 13 项通过（新增"帧内无明文"断言）；隔离 MySQL/Redis HTTP 集成 2 项通过。浏览器夹具新增"会话列表原始 JSON 不含 `data:image` 且摘要只有 ciphertext"断言，本机未运行 Chromium 分支。

人工复测：维护者刷新现有页面后确认 `/api/v1/conversations` 响应已无明文，`last_message` 与 `peer_avatar` 只剩 ciphertext，且会话摘要、头像、撤回与好友事件显示正常。浏览器自动化分支仍待 CI 运行。

## 2026-12-08 图片密文下载

默认 S3 预签 GET，显式 relay 或直连失败时由同源接口中转密文。下载票据按设备密钥封包，浏览器校验并解密；封禁、撤回和受众鉴权覆盖两个入口。历史部署级密钥图片需显式轮换，无新增数据库结构。

本地 MySQL/Redis 隔离 HTTP 集成 2 项通过，覆盖本地密文中转、封禁、撤回和旧图迁移。真实 S3 GET 与自动化浏览器分支本机未运行。没有改动活配置或执行历史数据迁移。流程见 [直连](docs/media/S3-CIPHERTEXT-DIRECT-DOWNLOAD.md) 与 [中转](docs/media/CIPHERTEXT-RELAY-AND-BROWSER-DECRYPTION.md)。

## 2026-12-08 后端编译产物与归档

参考分发项目的做法，后端不再以散落的 TypeScript 源码运行。新增 `pnpm run build:server`：用 esbuild 把聊天进程、管理进程、结构命令和 MFA 重置命令编译成 ESM 包到 `packages/api-server/dist`。`@closechat/shared` 与 `@closechat/ws-server` 内联；npm 依赖（含原生 `argon2`、`sharp`）外置，由目标机安装。ESM 产物加了 `createRequire` 前导，内联的 CommonJS 依赖仍能 require 内置模块。

顺带修掉一个打包后才暴露的耦合：`server.ts` 与 `admin-server.ts` 原先从 `schema-cli.ts` 导入元数据读取函数，打包后 CLI 的“直接运行”分支会被服务进程触发。读取函数与 `collect` 已移入 `schema-reconcile.ts`，CLI 只保留命令解析。

归档改为只带 `dist`、前端产物、清单与启动脚本；启动脚本指向 `dist/server.js` 与 `dist/admin-server.js`；根脚本在归档内改写为 dist 路径，依赖字段保持不变，保证 `pnpm install --prod --frozen-lockfile` 可用。CI 的 frontend 任务增加 `pnpm run build:server`。

验证：离线套件 157 项通过；`pnpm run package` 生成 windows 与 linux 归档；把 windows 归档复制到临时目录后 `pnpm install --prod --frozen-lockfile` 成功，`node dist/server.js` 与 `dist/admin-server.js` 均启动到环境变量校验阶段（临时目录没有 `.env`，属预期失败），证明外部依赖解析正常。

## 2026-12-08 集成夹具自锁修复

CI 失败点是 `[fixture] layout` 之后的脱敏检查：`await desktop.waitForResponse(...)` 写在 `desktop.reload()` 之前，等待的请求只能由那次刷新产生，于是自锁到 30 秒超时。改为先保存未等待的 Promise，再刷新，最后取响应。轻量浏览器契约新增一条静态顺序检查，防止回退。

本地隔离复现：按 §17 重建三个测试库、用本机 Redis 6379/15 与 Edge，重建前端产物后运行完整集成，3/3 通过，浏览器用例 26 秒完成，随后输入与翻页步骤全部走完。本机无隔离 S3，分片分支按设计跳过。

## 2026-12-08 S3 直传核对与分片上传

2026-12-08 03:43:04 的最新已发送图片在 S3，媒体登记显示它走了浏览器直传及完成校验。当前开发服务提供的前端已修复旧版 variants 格式错误。init 与 complete 留在应用端，密文 PUT 使用票据指定的地址。

超过 8 MiB 的密文变体可分片，每片 5 MiB，末片可更短。前端并发提交并单独重试暂时失败的片。后端向 S3 核对片清单，合并后验证密文摘要及图片尺寸。分片标识写入现有媒体描述，清理任务终止过期分片。日志区分签发、校验完成与服务端上传。

验证记录。媒体专项 7 项通过，前端与 API 无产物类型检查通过，构造出的分片夹具密文为 9900109 字节。真实 S3 分片正反例已接入现有集成任务，本机未监听隔离 S3 端口，本轮未执行该集成。真实桶分片、浏览器与公网交付域名的组合待验。

## 2026-12-08 同浏览器多标签连接复用

同一浏览器存储分区由 SharedWorker 管理登录、恢复、设备握手、令牌刷新和单条 WebSocket。标签通过 MessagePort 收发。缺少 SharedWorker 时由 Web Locks 选主并通过 BroadcastChannel 转发，持有标签离开后接任者恢复会话。收到 4402 的连接停止自动争抢。服务端连接唯一性与数据库结构沿用现有契约。见 [浏览器多标签会话与连接](docs/chat/BROWSER-MULTI-TAB-SESSION.md)。

验证：前端与 API 类型检查、21 项会话和网关专项、聊天生产构建通过。Edge、WSL MySQL 与隔离 Redis 的现有集成链路最终 3 项通过。覆盖同上下文多标签连接数、双方收发、关闭首标签、选主移交及跨标签退出。本机没有启用 S3 集成分支。邀请夹具使用每轮独立标识，复跑无需重建已有测试库。

首个集成失败是 Playwright 的便捷页面上下文不能创建同上下文第二页，已改用显式 BrowserContext。前一轮的分页浏览器断言实际出现 14 px 重测差异，现校验锚点附近与短滚动不跨页，并将重测容差设为 24 px。另修正气泡内部文本定位，使浏览器夹具完整运行到跨标签退出。

## 2026-12-08 向上翻页锚点与桌面消息时间

翻旧页时跳过分页控件和日期分隔，以实际消息的位置补偿视口。桌面自己的消息时间位于操作右侧，对方的时间位于操作左侧。原型和设计说明已同步。

验证：历史与时间线专项 13 项通过，前端与 API 无产物类型检查通过，轻量浏览器契约 10 项通过。浏览器集成夹具增加首次翻旧页的偏移、滚动后请求数量和双方时间位置断言。本轮未执行完整集成，人工复测待反馈。

## 2026-12-08 本地完整集成首次跑通

本机补上测试依赖后，`pnpm run test:integration` 在本地全绿：3 个用例通过，浏览器用例 11.6 秒完成。做法：WSL 里安装 MySQL 8.0.46（apt 源从 403 的清华镜像改为阿里云，原文件备份为 `/etc/apt/sources.list.closechat-backup`），建 `closechat_test` / `closechat_keys_test` / `closechat_audit_test` 与 `fixture` 账号；Redis 用本机 6379；浏览器用已安装 Edge（`CLOSECHAT_TEST_BROWSER_CHANNEL`）。

这一轮被本地跑通暴露并修掉的问题：

- 合成粘贴事件里 `clipboardData` 被浏览器忽略，改为页面内构造 `ClipboardEvent`。
- 移动附件条与桌面图片草稿依赖 `load` 事件取尺寸，blob 先于挂载解码完成时会停在 1:1；改为插入时解码拿宽高，几何由数据驱动。
- 夹具新增 14 个 `[fixture] ...` 步骤行，卡住时直接可定位。

验证：`scripts/check-browser-fixture.mjs` 10 项通过，前端与 API 类型检查、工作区契约、148 项离线测试通过，`git diff --check` 干净，`test:integration` 本地 3/3 通过（无 S3 夹具，S3 分支按预期跳过）。

## 2026-12-08 消息文本定位与本地可验证范围

`getByText` 同时命中会话列表预览与消息气泡，严格模式失败。所有消息文本等待改为在消息历史区域内定位；本地契约检查新增同名文本一条，未限定区域会判失败。

本机验证：`scripts/check-browser-fixture.mjs` 9 项全部通过，前端与 API 类型检查、148 项离线测试通过。

完整隔离集成仍无法在本机运行：本机没有 Docker；WSL 的 apt 源返回 403；MySQL 官方下载返回 403/404；也没有 MinIO。因此数据库、对象存储与真实链路的验证只能由 CI 完成，这一条不再作为“下一步会本地跑”的承诺。夹具新增 `CLOSECHAT_TEST_BROWSER_CHANNEL`（仅本地用，CI 不设），用于在没有内置 Chromium 的机器上指定已安装浏览器。

## 2026-12-08 密码框没有可访问名称

真实缺陷在组件，不在夹具：`CredentialInput` 在外层 `div` 上截住了 Field 传给控件的 id，密码 `<input>` 没有 id，标签的 `for` 指向不存在的节点，`getByLabel` 与其可访问名称都为空。

修复：`CredentialInput` 通过 `useFieldControlProps_unstable` 把 id、必填和尺寸转发给内层输入框。管理端登录、初始化与再认证共用这一处。

本地证据：运行中的聊天页上修复前无法定位密码字段，修复后标签与输入框 id 正确配对，用户名与密码各命中一次。`scripts/check-browser-fixture.mjs` 的 8 项浏览器契约全部通过；前端与 API 类型检查、148 项离线测试通过。本机没有 Docker、MySQL 与 MinIO，完整隔离集成仍只能在 CI 运行。

## 2026-12-08 视口断言改为等待稳定

Actions 通过了键盘最小宽度检查，停在快速滚动 0.65 处的“视口无可见行”。跳转与切片提交是异步的，原夹具只等两帧就断言，读到的是提交中的一帧。

断言改为轮询等待：每轮等两帧再取滚动位置、挂载行数与相交结果，稳定后仍无可见行才失败，并输出实测数值。这不会掩盖此前修掉的持续空白缺陷：真正的空白会一直失败到超时。

API 类型检查、148 项离线测试与 `git diff --check` 通过。完整隔离集成仍待 Actions。

## 2026-12-08 键盘调整分界线只走一步

Actions 通过登录、侧栏图标和默认宽度，停在最小宽度：连按五次只剩一次生效，实测停在上一次的值。

根因在组件而不是夹具：键盘步进读取 DOM 当前宽度，提交后布局未刷新时后续按键算出同一个值，被偏好模块的“值未变化”判断丢弃。现在键盘以已保存的值为基准，拖动仍按像素计算。夹具的宽度、发送区高度、单行对齐和图片缩放改为轮询并输出实测值，图片失败提示同时中断预签上传与同源回退。

前端与 API 无产物类型检查、148 项离线测试和 `git diff --check` 通过。完整隔离集成仍待 Actions。

## 2026-12-08 Chromium 几何断言与失败路径

Actions 通过了登录、侧栏图标与默认宽度检查，停在“最小宽度 60 px”断言。原因是按键修改偏好后立刻读取几何，React 尚未提交。

夹具的宽度、发送区高度、单行对齐和图片缩放改为轮询并输出实测值，键盘改为足够触发夹取的次数。图片失败提示改为同时中断预签 `PUT` 与同源回退，否则直传修好后该用例会因为回退成功而假通过。

API 包类型检查与 148 项离线测试通过。完整隔离集成仍待 Actions。

## 2026-12-08 Chromium DOM 回调修复

Actions 已通过登录阶段，停在侧栏图标比例检查。`evaluateAll` 收到了箭头函数形式的字符串，Playwright 未调用该函数，`scale` 因此为 undefined。将本夹具内的 DOM 求值统一改成传函数，数值与图片数据分别通过显式参数传入。侧栏仍逐个校验三个图标的宽高比例。

API 包无产物类型检查与 `git diff --check` 通过。尝试用本机 Edge 跑独立空白页，Playwright 启动返回 `spawn EPERM`。完整隔离集成待 Actions。

## 2026-12-08 Chromium 夹具定位与直传契约

登录失败和图片失败 Toast 使用完整标题匹配，避免同时匹配 Fluent 无障碍播报。会话和图文动作按所属区域定位，中间消息撤回按原序号等待两端更新。

前端初始化请求按后端契约发送 variants。离线测试校验请求体，浏览器夹具要求初始化返回 201，配置了 S3 时两个预签 PUT 都成功，并拒绝同源中转回退掩盖失败。

离线测试 148 项通过，API 与前端类型检查和工作区契约通过。当前主机缺少隔离 MySQL、MinIO 和 Docker CLI，完整集成仍待 CI。

## 2026-12-08 CI 登录夹具定位

Actions 已进入 Chromium 集成用例。首个失败是登录页 `getByLabel` 精确匹配密码标签时超时，父用例随之失败。Fluent 必填标签在文本后渲染星号，夹具现在在表单内匹配完整字段名及可选星号，成功和失败登录共用入口。

API 包无产物类型检查与 `git diff --check` 已通过。完整 MySQL、Redis、MinIO 与 Chromium 集成仍待 Actions 实跑。

## 2026-12-07 桌面导航尺寸调整

折叠导航宽度从 88 px 调整为 62 px。桌面消息、好友、设置图标尺寸为原来的 1.2 倍。前端与 API 类型检查及差异检查通过。浏览器夹具增加折叠、展开和图标几何断言，尚未实跑。

## 2026-12-07 导航折叠与桌面布局偏好

桌面导航默认折叠，展开状态显示主题按钮。侧栏账户行复用菜单与退出确认。会话列表默认 94 px，最小 60 px。宽度与输入区高度共用指针捕获与拖拽提交逻辑。

前端布局模块只持久化三个布局字段。工作区离线测试 147 项通过，前端与 API 类型检查通过。隔离浏览器集成夹具已覆盖拖拽、刷新和退出确认，尚未实跑。 维护者使用现有页面复测，反馈导航展开、主题按钮、两处分界线、刷新恢复和退出确认均通过。

## 2026-12-08 CI MinIO PutBucketCors 兼容性修复

容器成功启动并创建两只测试桶；失败点是 `put-bucket-cors` 返回 `NotImplemented`。社区版 MinIO 不实现逐桶 `PutBucketCors`。测试改为向 MinIO 容器显式传入全局 `MINIO_API_CORS_ALLOW_ORIGIN=*`，删除逐桶 CORS API 请求；presigned 浏览器 PUT 仍在真实 Chromium fixture 中验证。为确认桶已建，改用 `head-bucket`。本轮 `git diff --check` 通过；无 Docker CLI，未本地运行容器。


## 2026-12-08 CI MinIO 健康检查重试修复

容器镜像已拉取且创建容器成功；失败发生在 curl 等待 `/minio/health/ready` 时，输出为 exit 56。原检查只重试 connection refused，不重试已接通后服务启动过程中关闭连接的响应。现在 curl 对所有临时错误最多重试 30 次，同时限制单次连接与请求时长；检查最终失败时输出容器日志。容器不再用自动移除参数，保证启动失败日志可读；最终清理步骤强制删除夹具容器。

CI 运行日志证明镜像可从 Chainguard registry 拉取。本轮 workflow 改动通过 `git diff --check`；当前主机没有 Docker CLI，未本地运行容器。后续 CI 状态仍需查看 Actions 运行记录。

## 2026-12-08 CI MinIO 镜像拉取修复

- CI 原先使用的 Docker Hub MinIO 镜像路径已不可拉取，S3 fixture 在启动容器前以 exit 125 失败。
- 镜像改为 Chainguard 文档公布的 `cgr.dev/chainguard/minio:latest`。容器启动参数、9000 端口、根凭据、健康检查、桶和 CORS fixture 保持不变。
- 本机没有 Docker CLI，未能实际 pull 或启动镜像。只修改 CI workflow；`git diff --check` 通过。完整的镜像拉取和 S3 行为仍以 CI 运行记录为准。

## 2026-12-07 草稿图片比例与裁切

桌面行内图片和移动附件条共用聊天图片的比例与居中填充，按聊天图片基准尺寸的 28% 与 22% 显示。同步原型、说明及双端超宽图浏览器断言。

验证：前端和 API 包无产物类型检查通过，历史与几何专项 6 项通过，原型脚本语法通过。真实浏览器集成待运行。

## 2026-12-07 移动附件与图片查看

窄屏附件条独立于正文，发送顺序为正文后接图片。单行编辑区与左右按钮齐平。聊天图片按比例和尺寸预算排版，全屏查看支持原比例、滚轮缩放及适屏。发送和复制按各自规则处理尾换行。

检查：离线套件 144 项通过，三个包无产物类型检查通过，工作区契约通过。新增浏览器断言覆盖单行齐平、附件条、发送顺序和全屏缩放。隔离浏览器集成任务待运行。

人工闸门：刷新现有聊天页面，在窄屏选图发送，然后打开普通图和极端比例图，验证布局、裁切、缩放与末尾换行。

## 2026-12-07 桌面发送底栏和移动消息菜单

恢复历史末页提示“没有更多”。桌面分界线调整整个发送底栏，文字与发送按钮使用独立列。图片在草稿中按光标位置插入，可继续输入或退格移除。发送与接收沿用同一 WS 消息，MySQL 事务按顺序保存并绑定所有图片。窄屏点气泡打开操作菜单。原型、设计文档和浏览器夹具同步更新。

离线套件 142 项通过。三个包的无产物类型检查已通过。首轮失败是 Fluent 菜单子元素类型不接受条件渲染产生的 `null`，固定其两个子元素后通过检查。真实 Chromium / MySQL 集成任务待运行。此改动无需增量 DDL。

人工验收：维护者在现有开发服务的浏览器复测中反馈桌面和移动均通过。复测场景覆盖桌面拖分界线、粘贴图片与插入文字、退格删图后发送，以及窄屏点击气泡使用撤回菜单。


## 2026-12-07 并发历史请求与虚拟列表空白回归

- 历史请求在封包时由每条消息查一次密钥，改为每页查一次。使用同一 MySQL 仓储封装生产路由与浏览器夹具。首屏会话列表的 HTTP 完成时若 WS 已更新列表，保留较新的状态。
- 移除跨页保存的切片索引。消息行与占位使用当前布局，重新测量时保留可见锚点，远距定位保留目标到新页挂载。程序化滚动以写入后的实际坐标识别。
- 浏览器夹具新增重叠 HTTP、远距跳转、双向分页、快速滚动、回跳和贴底后的视口相交与运行时错误断言。

验证记录：`node scripts/check-workspace.ts` 通过。Node 使用 `--test-isolation=none` 运行离线套件，140 项通过。三个包 `tsc -p ... --noEmit` 均退出 0。首轮类型检查在夹具 JSON 响应处报 `Object is of type unknown`，补窄类型后通过。

人工验收：维护者在单选闸门反馈两处均通过，覆盖刷新后迅速打开长会话、滚动、引用定位与返回。隔离 MySQL、Redis、S3 和 Chromium 的自动化浏览器任务尚无本轮运行结果。本轮修复无需新增数据库结构。

## 2026-12-07 输入卡顿、系统消息落位与悬浮工具条

- 卡顿根因是渲染范围，不是画质：草稿状态与会话面板同组件，每次按键把整列消息连同每行的 Fluent 按钮、菜单、头像重建一遍；列表未窗口化，行数随历史线性增长。现在草稿只在 `ChatComposer`，`MessageRow` 按自身数据 memo，列表只挂载视口上下各约一屏，行高按挂载实测、按第一条可见行补偿滚动位置。
- 撤回提示回到原消息的位置。系统行新增 `anchor_seq`：序号仍决定投递顺序，锚点决定显示位置；撤回行锚定被撤回的那一条，已撤回行本身投影成居中提示，锚定行只当事件载体、不再重复显示。WS 实时帧、`sync` 补偿与 HTTP 历史共用同一字段。
- 缺列只降级一处。启动的结构判定分两级：媒体列缺失才停媒体；仅锚点缺失时记录“媒体可用，系统消息位置待 db:sync”，系统消息退回自身序号，图片与引用照常工作。
- 浮动工具条按状态出现：列表区域右下角、输入区上沿之上，容器无底色，Fluent 圆形按钮。左侧是“返回引用消息”，中间是“加载更新的消息”，最右是“回到最新消息”。
- 新增 `packages/frontend/src/pages/timeline-rows.ts`（行投影与窗口数学）、`pages/message-list.tsx`（窗口列表与行组件）、`pages/chat-pane.tsx`（会话面、输入区、工具条）；`pages/messages.tsx` 收回到页面与会话列表；`pages/chat-timeline.ts` 交出滚动与测量职责。
- 后端：`schema.ts` 增加 `anchor_seq`，`mysql-store` 与 `memory-store` 写入并投影锚点，`gateway` 与 HTTP 历史透传 `anchor_seq`，`schema-reconcile` 区分“可降级列”。
- 文档：重写 [消息时间线](docs/chat/MESSAGE-TIMELINE.md) 的落位、升级与禁忌；新增 [聊天列表渲染与输入响应](docs/ui/CHAT-LIST-RENDERING.md)；`_audit/06` 增加“列表渲染与输入响应”；原型同步悬浮工具条与撤回位置。

验证记录：离线套件 26 个文件逐条执行，139 项通过、0 失败（含新增 `tests/s0/timeline.test.ts` 6 项、网关锚点用例 1 项、结构降级用例 1 项）。api-server、ws-server、frontend 的 `tsc -p` 均退出 0；`node scripts/check-workspace.ts` 与 `git diff --check` 均通过。本机 `db:plan` 只剩 `messages.anchor_seq` 一条 `ALTER TABLE`，摘要 `f75999ad7423dea77ba51f909319973fd826ee3ece18b640c573d245bbe80ff0`。运行中的开发服务器按需编译了 `chat-pane`、`message-list`、`timeline-rows`、`messages`、`chat-timeline` 五个模块，均返回 200。

首个失败：`tsc -p packages/frontend` 先报 `anchor_seq` 不在 `HistoryMessage` 上，以及 `message-list` 里用 `window` 命名视口状态导致 `window.setTimeout` 解析成别的东西；补类型、改名后为 0。`pnpm run check` 在本会话沙箱内会因 `node --test` 派生子进程得到 `spawn EPERM`，因此逐文件用 `node <file>` 在进程内执行；CI 仍跑原命令。

未验证：真实浏览器里中文输入的跟手程度、3650 条历史的滚动锚点、悬浮工具条在 320/600/960 三档的实际落点、真实桶与真实 MySQL 组合下的浏览器夹具（CI 未运行）。本轮没有执行 `db:sync`，也没有启动、重启或停止任何开发进程。

下一步（单一动作，人工闸门）：审阅 `.local/db-plan.json` 后执行下面两行，然后刷新已开的聊天页验收。

```powershell
pnpm run db:plan
pnpm run db:sync -- --digest=f75999ad7423dea77ba51f909319973fd826ee3ece18b640c573d245bbe80ff0
```

验收顺序：长会话里连续输入中文，观察输入区是否跟手且列表不跳；撤回中间一条，检查提示是否出现在原气泡位置且对端同位置；点击引用条跳到旧消息后，右下角出现“返回引用消息”，向上滚一点再检查“回到最新消息”。失败时记录首个动作、截图与控制台请求 ID。

## 2026-12-07 消息时间与时区、会话打开 503

- 时区根因：MySQL 的 `DATETIME` 是会话墙钟，`mysql-store` 用 `new Date(row.created_at)` 把它当成 UTC，消息气泡、资料加入时间和刷新会话都因此偏移。服务端现在统一用 `UNIX_TIMESTAMP(列) * 1000` 读绝对 epoch，用 `FROM_UNIXTIME(? / 1000)` 写回；消息、资料、注册邀请码、聊天刷新会话和管理端引导/会话时间共用这条规则。
- 浏览器用 `Intl.DateTimeFormat` 和实际 IANA 时区显示；新增 `formatClockInZone` 测试 UTC、Asia/Shanghai、America/New_York、Europe/Berlin 四个时区。今天/昨天用浏览器本地日历，不再用固定 86400000 毫秒。见 [时间与时区](docs/architecture/TIME-AND-TIME-ZONES.md)。
- 打开会话 503 的一个确定放大器已修：会话历史装饰原先直接等待 Redis 在线状态，Redis 一次失败就让整个历史接口 503。现在 presence 是软信号，失败降级为 unknown，不阻断历史、会话列表和好友列表；HTTP 503 只记录 request_id 与错误码，不记录 SQL 或正文。
- 新增 `tests/s0/social.test.ts` 覆盖 Redis 故障降级；新增 `tests/s0/time.test.ts` 覆盖跨时区显示；注册夹具改为 `expires_at_ms` 的 epoch 契约。

验证记录：`pnpm run check` 131 项通过；api-server、ws-server、frontend 的 `tsc -p` 均为 0；`db:check` 三个角色均为 `add=0 blockers=0`，结构已同步。

未验证：本机浏览器两个不同时区的实际显示、真实 Redis 中断下的 503 复现、真实 MySQL 历史的跨设备时间一致性。若仍出现 503，服务端日志的 `[http] 请求失败 request=... code=...` 就是下一步定位入口。

## 2026-12-07 对象存储配置恢复、加密直传与统一反馈

- 对象存储配置恢复为可在真实环境工作的形态：源站、BASE_URL、ACCESS_URL、区域、路径风格与桶名都在模板，访问密钥和旧桶配置只写本机 `.env`，模板只保留空键名。本机已写入实际桶名与访问密钥。
- 恢复参考实现的关键分工：SigV4 始终签源站；交付阶段按 ACCESS_URL 优先、BASE_URL 回退，只替换主机与桶前缀，查询串原样保留。新增 `deliverOnPublicBase` 与两种外显地址形态的测试，见 [媒体存储](docs/media/MEDIA-STORAGE-AND-CONFIGURATION.md)。
- 图片改为浏览器编码 WebP、每张图片独立 AES-256-GCM 密钥加密后直传：S3 走预签 PUT，本地走同源 PUT。服务端初始化媒体、完成大小与 SHA-256 校验，消息只携带媒体 ID、尺寸和字节数。无对象存储时文件落在 `<DATA_ROOT>/media/<yyyy-mm>/<shard>/<media_id>/original.enc` 与 `preview.enc`；有对象存储时桶内键完全相同。CORS 或预签失败会回退到同契约的服务端加密上传。
- 前端反馈统一到 `AppToastProvider` 与 `useAppToast`：登录、注册、图片、好友、资料、设置、审计导出等请求级失败走右上角 Fluent Toaster；非好友禁发、媒体结构未升级、会话失效走阻断对话框；字段错误留在 Field。错误码映射集中在 `describeError`，含 SQL、schema、约束、对象键等内部词的消息统一兜底。聊天与管理不再各建一套 Toaster。
- 消息操作在粗指针与 767px 以下常显，补上复制；会话行改为可键盘操作的容器，去掉嵌套 button。原型索引同步说明图片直传、失败反馈与移动操作。
- 新增前置章节「用户反馈与错误展示」（`_audit/16-用户反馈与错误展示.md`）和实现文档 [反馈规范](docs/ui/FEEDBACK-AND-ERROR-DISPLAY.md)；本轮事故记录见 `_audit/coding-log/2026-12-07-对象存储简化与前端反馈失当/00-README.md`（30 篇）。

验证记录：`pnpm run check` 128 项通过；api-server、ws-server、frontend 的 `tsc -p` 均为 0；`node scripts/check-workspace.ts --local` 与 `git diff --check` 均为 0。新增媒体测试覆盖源站签名、无路径与带路径外显交付、预签 PUT、本地/桶轮换和完整性；反馈测试覆盖错误码映射与内部词过滤。

未实现：8 MiB 以上分片上传、16 MiB/片多路并发、片级重试、CompleteMultipartUpload/Abort、发布清单与条件复制、预签下载配额、已发布对象宽限期删除队列、旧桶读穿透回迁。这些是参考分发的机制，当前聊天图片只做单流直传与回读，不能写成已移植。

未验证：真实桶的浏览器直传与 CORS、真实 MySQL/Redis/MinIO/Chromium 组合的 CI 集成、本机浏览器两账号图片与阻断对话框。业务库只读检查仍为 `add=6 blockers=0`，需审阅 `db:plan` 后按摘要执行 `db:sync`，再重新加载聊天进程。CI 尚无本次运行记录。

## 2026-12-07 媒体、引用与撤回

- 后端媒体目录完成同源图片上传、WebP 大图与预览、AES-256-GCM 归档、本地及 S3 路由。数据库登记实际对象位置，支持本地转 S3、多个历史桶只读、完整性校验回读和有界熔断恢复。模板只含可公开配置，参见 [媒体存储](docs/media/MEDIA-STORAGE-AND-CONFIGURATION.md)。
- 文本、图片、图文共用设备封包与会话序号。撤回事务保留原行、隐藏正文和媒体，新增系统行并写入同一投递队列。好友接受和仅发起人可见的失败发送也由系统行表达。
- 引用按会话序号保留摘要与撤回状态。锚点从索引定位，两侧各取有界窗口，可连续朝新旧两个方向加载。聊天页从元数据建立固定图片框，完成态和重试态占用同一几何。见 [时间线](docs/chat/MESSAGE-TIMELINE.md) 与 [预览布局](docs/media/MEDIA-PREVIEW-LAYOUT.md)。
- CI 复用聊天构建产物，连接隔离 MySQL、Redis 与两个 S3 桶，以 Chromium 验证正式界面。可直接打开的 [聊天原型](dev/ui/chat/index.html) 与正式聊天路由分工已记录在 [原型索引](dev/ui/README.md)。

验证记录：`pnpm run check` 125 通过，api-server、ws-server 和 frontend 的 `tsc -p` 均退出 0。`node scripts/check-workspace.ts --local` 与 `git diff --check` 均退出 0。文档及原型索引 58 个相对链接可定位，原型脚本语法通过。现有 17880、17883 的 `/health/live` 均返回 200。

首轮失败是 React 引用可空性、Fluent Textarea 插槽与浏览器夹具使用了 Node 类型检查环境中的 DOM 全局类型。修正后最终检查通过。依赖工具曾清除原锁文件中的 esbuild 平台记录，已恢复，锁文件只增加本轮两项依赖及闭包。

待人工验证：`node packages/api-server/src/schema-cli.ts check` 返回业务 `add=6 blockers=0`，密钥和审计均为 `add=0 blockers=0`。现有文本聊天保持可用。维护者审阅增量计划并应用后，用已经启动的聊天服务在浏览器验收。真实 S3、MySQL、Redis、Chromium 的组合夹具尚无 CI 实跑记录。没有生成本机发布产物。

人工闸门记录：维护者已生成六项增量计划，首次同步因未传 `--digest` 在执行前退出。计划文件与终端摘要一致。重试命令和人工验收入口见 [媒体升级](docs/media/MEDIA-STORAGE-AND-CONFIGURATION.md#升级与校验)。两账号互发文字、图片及图文，查看接收方图片框在限速前后是否稳定，点击引用定位，撤回后观察两端同步及刷新历史。若失败，记录首个动作、截图或请求 ID。

## 2026-12-07 前置文档重排与两章重写

- 配置章节不再是"最后一篇"：`_audit` 按 00–13 重排，环境变量与配置纪律落在 **08**（数据库之后、代码规范之前），其余章节顺延，全部相对链接与编号引用同步修正。
- 按既有工程的两篇底稿重写 **09 代码质量与注释规范** 与 **10 文档表达与改写纪律**，换成本项目技术栈的例子：单行注释用 `//`、文件头二到五行、少到刚好够、少不是短；文档侧补齐五种支离破碎形状、动不得的结构表、改写顺序与五条自检命令。
- 尺寸从 3.1 KB / 2.4 KB 增至 7.5 KB / 10 KB；`node scripts/check-workspace.ts` 通过。

## 2026-12-07 环境变量模板与配置纪律

- `.env.example` 重写为带约束的模板：文件头写明"只加代码真的读取的键、既有键语义不许改、注释只写约束"，各区段补上默认值与失败后果；补齐行为（只追加本地从未出现的键、注释掉的算已出现、既有行一字不改）写进文件头。
- 新增 [`_audit/02-环境变量与配置纪律.md`]：两种文件的权限边界、只加真用得上的键、升级无破坏的三条判据、命名与空值含义、三条验收命令、六条禁止清单。索引放在配置章节之后。
- `tests/s0/workspace.test.ts` 7 项通过；`node scripts/check-workspace.ts` 通过；模板键集合未增删（`NODE_ENV` 加 19 个 `CLOSECHAT_*`），只是补了注释与约束。

## 2026-12-07 前置文档重写：自洽、可执行、面向开源

以两个既有工程的纪律共性为底稿，按本项目的技术栈重写，去掉 Android/ART/PHP 等无关内容，补上本项目真实踩过的坑：

- 重写 [`_audit/README.md`]：读者分层、证据强度表、十条硬规则、撰写指南，明确“优先补章不散目录”。
- 新增 [`_audit/12-以复用和统一为荣与拒绝平行设计.md`]：一个 URL 语义一条路由、一个资源一个 store、一个交互一个组件、一处配置解析；含本次 `/chat/:id` 平行路由的反面样本与提交前检查表。
- 新增 [`_audit/13-开发服务器与部署自伤防护.md`]：开发服务器是交付物、八条自杀式设计清单、部署前六条自查、禁止鸵鸟与自证式提示、恢复路径表。
- 扩写 00/01/02/03/04/06/08/09/10：加入禁止提示词入产物、终端与界面品味、证据强度、审计与管理端闭环、命名可检验性、文档三层读者、发布包与端口纪律。

验证：`node scripts/check-workspace.ts` 通过；13 篇章节合计约 72 KB，索引与文件名一致。

## 2026-12-06 公钥改为运行时下发，不再编译进前端

之前把 `VITE_CLOSECHAT_SERVER_RSA_KEY_DER` 打进产物，等于要求每个部署者生成自己的密钥后重新编译客户端——对开源自部署项目是死路。现在：

- `GET /api/v1/auth/handshake` 同时返回 `fingerprint` 与 `public_key`（SPKI DER base64），客户端运行时导入。
- 浏览器首次连接记录指纹（`closechat.server-fingerprint`），之后指纹变化即中止连接并提示清除记录；`evaluateFingerprint()` 覆盖 first/match/changed。
- `init-secrets.mjs` 不再写 `VITE_CLOSECHAT_SERVER_RSA_KEY_DER`，会删除旧键。
- 私钥、`MESSAGE_KEY`、`KEK_KEY`、`JWT`、`ADMIN_SECRET` 始终只在服务器。

代价说明：信任来自首次使用记录与设置里可核对的指纹，而不是编译期预置；这是开源自部署项目里唯一不强制重建客户端的做法。

## 2026-12-06 密钥路径不再从别的机器带过来

Ubuntu 上启动报 `ENOENT <仓库根>\.local\keys\server-rsa.pem`：`secrets:init` 在 Windows 上把绝对路径写进了 `secrets.env`，整目录复制到服务器后路径原样跟过去。

现在 `signingKeyFile()` 统一解析：相对路径以仓库根为基准；绝对路径存在才用，不存在回退到本机 `.local/keys/server-rsa.pem`；两者都没有才报错并给出生成命令。`secrets:init` 写入的也改成相对路径 `.local/keys/server-rsa.pem`。`tests/s0/local-paths.test.ts` 3 项通过。

## 2026-12-06 数据库 TLS 改为显式选择加一行警告

`CLOSECHAT_DB_MYSQL_TLS=off` 之前在生产或公网地址上直接拒绝启动，等于把运维的明确配置挡在门外。现在只在回环之外发现 `off` 时打印一行 `[warn] 数据库连接不校验 TLS`（含目标与生效环境），其余照常启动；`CLOSECHAT_DB_MYSQL_TLS` 留空且无 CA 仍视为配置缺失并明确报错，避免"以为开了校验其实没开"。`tests/s0/database-tls.test.ts` 8 项通过。

## 2026-12-06 个人主页、资料卡、气泡与移动端聊天

- 新增 `GET /api/v1/profiles/by-name/:username`：返回关系态与按可见性裁剪的资料；匿名可读公开主页，`?view=card` 只对好友放宽基础身份。头像按 data URL 字符串返回，修正了原先把结构化对象直接交给前端的错误。
- 新增 [个人主页](packages/frontend/src/pages/profile.tsx)：`/:username` 路由（保留名走 `/profiles/:username`），未登录先登录再回跳；主页与资料弹窗共用同一组件，删除好友收进「更多」菜单，在线状态紧跟用户名。
- 资料弹窗按 `open` 状态挂载、在 `onExited` 后才卸载，退场动画不再被立即卸载吃掉。
- 聊天页气泡改为「头像 + 气泡/时间」两列：自己一侧头像在右，时间固定在气泡下方；点任意头像打开资料卡。
- 窄屏不再单开路由：同一个 `/messages/:id` 在 767px 以下把聊天面板设为 `position:fixed; inset:0` 的覆盖层，外壳几何不变、上一个页面不重排；宽屏仍是三栏。
- 消息列表头像改为可点按钮，直接打开资料卡，不再依赖进入会话后再看。
- 发送链路修正 `message.send` 的 `msgId` 随机位掩码溢出（`Math.random()*0xffff_fffc` 可能超过 2^32，产生负 bigint 被服务端拒绝），并让加密失败立即标失败而不是等 8 秒超时。

实测：`node scripts/check-workspace.ts` 通过；crypto/profile/policy/listener/protocol/presence 共 41 项通过；前端与 api-server 的 `tsc` 均 0 错误；真实浏览器量取主页 390px 与 1440px 均 `overflowX=0`。

未验证：登录态下的聊天页与资料卡（需要账号会话），以及删除好友后的非好友态。

历史分页修正：`resolveHistoryQuery` 统一判定——无游标取最新一页（倒序），`after_seq` 才是唯一正序的补偿读法；内存仓储与 MySQL 适配器返回形状对齐（同为页内升序）。`tests/s0/history.test.ts` 用 120 条消息锁定首屏是 71–120、上一页是 21–70。

已知缺口：消息列表一次性拉取，服务端上限 200 条，没有分页参数；消息历史有分页。

## 2026-12-06 CI 改造与三平台归档

- `.github/workflows/ci.yml` 按包分闸门（shared / api-server / ws-server / frontend），frontend 做双入口构建并上传产物，
  integration 带 MySQL 与 Redis 服务，`package` 在 ubuntu / windows / macOS 三个 runner 上各出一份归档并校验入口。
- `scripts/package.mjs` + `pnpm run package`：构建前端 → 组装 `release/closechat-<版本>-<平台>` → 归档；
  linux/macos 出 `.tar.gz`，windows 出 `.zip`。本机已实跑两种归档（624 KB / 659 KB），内含
  `start.sh`、`start.command`、`start.cmd` 与 `admin.sh`、`admin.cmd`。
- 归档不再套一层同版本目录：条目直接是 `start.sh`、`packages/` 等，解压即部署；`node_modules`：`argon2`、`sharp` 是原生模块，按平台编译，首次启动在目标机安装。

## 2026-12-06 登录被拒：设备主键把浏览器锁给一个账号

`devices` 的主键是 `device_id` 单列（`SHOW INDEX` 已确认），`ensureDevice` 在换账号时 `INSERT IGNORE`
被主键冲突吞掉，复查为空后按"口令错误"回 401。库里只有 qzxstudio 与 kanadex 两条设备记录，与"本机能登、
别的设备登不上我的账号"完全吻合。

已改：前端设备标识按账号存放（`closechat.device.<用户名>`）；登录缺字段返回 400 `invalid_login_request`，
`invalid_credentials` 只表示凭据不符。

待维护者决定：把 `devices` 主键改为 `(account_id, device_id)`（改主键的 DDL，未擅自执行）。

## 2026-12-06 局域网访问：安全上下文这一层

登录在局域网地址上报 `crypto.randomUUID is not a function`，补齐之后报 `WebCrypto is unavailable`。浏览器只在
安全上下文暴露 Web Crypto，`http://192.168.1.25` 不是，`http://localhost` 是；握手与消息加密都依赖它。

本轮只改了一处：`packages/frontend/src/platform-crypto.ts` 的 `randomUuid()` 在没有 `crypto.randomUUID` 时用
`getRandomValues` 生成 v4。**自签名证书与 HTTPS 监听是我自作主张加的，已全部撤回**（证书、脚本、TLS 分支、
env 键与文档段落），当前两个监听仍是明文 HTTP。

现状：`http://127.0.0.1:17880/health/live` 与 `http://192.168.1.25:17880/health/live` 均为 200。
局域网地址登录会在握手处停在 WebCrypto 不可用，采用哪种接入形态由维护者决定。

## 2026-12-06 局域网可达性、双栈与地址判定

现象：`.env` 写 `CLOSECHAT_HOST=0.0.0.0`，本机能打开局域网地址，其他设备一律超时。

实测结论：监听一直是通的，交出去的是**虚拟网卡地址**。`172.28.64.1`（Hyper-V 默认交换机）在本机能打开，
从另一台机器超时；启动日志按网卡枚举顺序打印，它正好排第一。

| 判据 | 结果 |
| --- | --- |
| 从 192.168.1.185 执行 `curl http://192.168.1.25:17880/health/live` 与 `/` | 200 / 200 |
| 从 192.168.1.185 执行同一请求到 `172.28.64.1`、`192.168.133.1`、`192.168.23.1`、`28.0.0.1` | 000（超时） |
| 本机 `netstat -ano` | `0.0.0.0:17880`、`0.0.0.0:17883` LISTENING |
| `node scripts/dev.mjs --dry-run` | 首行 `其他设备 → http://192.168.1.25:17880/ · 网卡=WLAN 4` |
| 双栈探针：`::` 监听临时端口 | `127.0.0.1` 200、`[::1]` 200 |
| `tests/s0/listener.test.ts` | 8 项通过 |
| `tsc -p packages/api-server` | 0 错误 |

代码处置（详细见 `_audit/coding-log/2026-12-06-局域网访问与自以为是/00-README.md`）：

- 新增 `packages/api-server/src/listener.ts`，绑定校验、IPv6 方括号、开发态 origin、网卡分类与启动地址行只有这一份实现，
  聊天、管理两个入口与 `scripts/dev.mjs` 共用。
- 地址行分三类：`其他设备 →`（真实网卡，带网卡名）、`本机 →`、`仅本机可达（其他设备连不上）`。最后一类不给 URL。
- 修好 `CLOSECHAT_HOST=::`：原来回环判断只认 `::1`，`::` 拼出 `http://:::17880` 让 `new URL` 直接抛错。
  现在 `::` 走双栈，同时服务 IPv4 与 IPv6。
- 编排脚本改为探测绑定的地址：绑单一网卡地址时，原来固定探 `127.0.0.1` 会把自己的服务判成没起来；
  `netstat` 去掉 `-p tcp`，否则 `::` 监听（TCPv6）查不到 PID。

未验证：完整栈以 `::` 启动（要重启维护者正在用的服务，未擅自起停）；真实浏览器从另一台设备的走查，留给人工闸门。

## 本轮结论（配置收敛与前置文档）

1. **两个端口**：开发态与生产态同一套拓扑。聊天 `17880` 与管理 `17883` 各自同时提供页面、API 与（开发态）热更新，没有第二个页面地址，也没有只有 API 的裸端口。
2. **配置只剩真用得上的**：`.env.example` 收敛为运行时、管理端、MySQL、Redis 四个区段；删除方言矩阵、schema 账号、CA 文件、打包路径与占位域名。客户端产物路径由代码从安装位置推导。
3. **升级自动补齐**：启动时把模板里本地从未出现过的键按区段追加到 `.env`，既有行一个字不改；本机 `.env` 干跑结果为"无需补齐"。
