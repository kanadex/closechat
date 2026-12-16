# 当前交接

最新一轮写在最前，往下是更早的轮次，判据以最新一轮的证据为准。

## 2026-12-16 多选保留图片、移动端长按菜单与选择位置锚定

**现象。** 工作区里的多选与移动端菜单已基本实现，但还有三处缺陷：图片附件在选择态会被跳过挂载；桌面浏览器移动模拟下长按气泡弹出菜单后松手，菜单立即关闭，短按正常；长消息进入多选时顶部可保持，但退出多选恢复行宽后，同一消息相对选择前发生偏移。浏览器夹具中的位置断言曾间歇报 `selected bubble top moved 860 physical pixels`，后续一次报 `540 physical pixels`；这两次失败都是进入选择后的长消息重排尚未被稳定补偿。

**根因。** 长按在 pointerdown 后 480ms 打开 Fluent 菜单，松手产生的 click 到达 document 捕获阶段时被 `useOnClickOutside` 当成外部点击关闭菜单；气泡自身的 `onClickCapture` 只能拦下命中气泡的 click，原型则是 document click 监听在释放时直接 `closePanel()`。多选位置方面，锚点此前只在进入选择时比较并马上清空，退出选择恢复行宽时没有再补偿；此外 `prefers-reduced-motion: reduce` 全局规则只设置了 `transition-duration: 0.01ms`，而 `transition-property` 的初始值是 `all`，选择态的行宽和 `margin` 也产生一帧过渡，布局提交时锚点仍读到旧高度，所以夹具会偶发在过渡中量到偏移。退出后若仍保留旧锚点却不跟踪滚动，还会把旧屏幕位置应用到用户随后滚动到的新位置。图片问题来自选择分支跳过 `ImageFrame` 挂载；应保留同一个组件继续走既有 `useImageUrl`、缓存与查看器链路。

**修复。** [message-list.tsx](packages/frontend/src/pages/message-list.tsx) 在选择态继续挂载 `ImageFrame` 并传 `passive`，不新增图片加载器；长按成功时注册一次性 window 捕获 click/pointerdown 守卫，在 Fluent 的 document 外部点击监听之前吞掉释放 click，并在下一次指针按下或超时后清理。选择锚点保留贯穿退出过程：布局提交后同步比较 `[data-message-bubble]` 顶部并校正 `scrollTop`，用 `ResizeObserver` 观察 `[data-history-body]` 的尺寸变化继续补偿，退出后保留四帧吸收延迟重排；滚动时更新锚点当前屏幕位置，避免旧位置拉扯。原型 [dev/ui/chat/index.html](dev/ui/chat/index.html) 同步补了长按释放守卫与 `stopPropagation`。 [styles.css](packages/frontend/src/styles.css) 的 reduced-motion 规则现在显式设置 `transition-property: none`，阻止布局属性被一帧过渡延迟。相关细节写入 [MESSAGE-SELECTION.md](docs/ui/MESSAGE-SELECTION.md)。

**验证。** `node scripts/test-local.mjs` 完整通过：离线与类型检查 **267 项通过**，隔离集成 **5 项通过**；正式浏览器夹具覆盖长按菜单释放后保持（合成触摸与真实鼠标各一轮）、选择态保留图片节点的对象 URL/解码尺寸、进入和退出选择的触发气泡顶部物理像素差不超过 1px。按夹具纪律另跑两次 `node scripts/test-local.mjs --skip-offline`，两次均 `[test:local] 全部通过`，最终代码连续三次完整集成通过（日志 `.local/final-gate.log`、`.local/repeat-1.log`、`.local/repeat-2.log`）。`node scripts/check-browser-fixture.mjs` 通过 **34 个契约**（Chromium 与 WebKit 各 17 个）。当前工作区未提交，HEAD 仍为 `ce1d63d`。

**未验证。** 维护者本机以及真实手机上的 Edge F12 移动模拟和触控长按尚未手工复验；尚未执行远端 CI。

**下一步。** 维护者在 Edge F12 移动模拟复验长按松手、图片点击和进入/退出选择后的位置，确认后提交工作区改动并 push 触发 CI。

## 2026-12-16 CI 回收站筛选夹具竞态修复

**现象。** GitHub `test:integration` 第三次失败在浏览器夹具第 1562 行：回收站条目已出现，但其中 `[data-message-at][data-row-key]` 数量为 0（期望 1）；本地完整门禁通过。

**根因。** 夹具点击“筛选”后只等待旧的 `trashItem` 出现就立即计数。`MessageTrashPage` 在筛选状态变化后把 `phase` 设为 `loading` 并移除条目；CI 调度下，`waitFor()` 在旧条目仍可见时返回，随后 React 提交 loading 状态移除条目，紧接着的 `count()` 读到 0。本地 fetch/render 顺序恰好落在测量之后，没有触发。不是回收站气泡或搜索/设置功能回归。

**修复。** 仅改 [chat.browser-fixture.ts](packages/api-server/tests/chat.browser-fixture.ts)：点击筛选前等待带 `conversation_id` 的 `GET /api/v1/message-trash` 响应，等待两帧渲染后用 `waitForNumber` 轮询气泡数量稳定为 1 再断言。同时把同一个搜索夹具里剩余的两个即时测量改成先等待：分隔符/悬浮时钟等待 `attached`（它们会被吸顶逻辑合法隐藏，不能等 visible），视口宽度循环用 `waitForFunction` 等待横向溢出稳定。产品代码、搜索和设置页均未改。

**验证。** `node scripts/test-local.mjs` 完整通过：离线与三包类型检查 **266 项通过**，隔离集成 **5 项通过**（正式浏览器夹具 **60 个阶段**）。本地无法证明 CI 时序；需要提交此夹具修复后重跑 GitHub `test:integration`。

**下一步。** 提交夹具与交接记录并 push，查看 CI 结果；若仍有 CI 专属失败，保留完整夹具步骤日志再定位新的等待点。

## 2026-12-16 CI 窄屏多选高度夹具竞态修复

**现象。** GitHub `test:integration` 第二次失败在浏览器夹具第 1626 行：进入选择态后 `data-selection-bar` 与进入前记录的 `data-chat-composer` 高度差超过 20px；本地 WSL 完整门禁通过。

**根因。** 新的搜索/多选夹具在 `setViewportSize(320)` 后立即读取 `data-chat-composer` 的矩形，再触发触摸进入选择态。本地布局恰好在测量前稳定；CI 上响应式布局/首帧尚未稳定时测得的高度不是窄屏输入区高度（或元素瞬时不可测），随后选择态按窄屏 `minHeight: calc(56px + safe-area)` 显示 56px 操作栏，前后差值超过断言。实际窄屏样式是普通输入区约 53px、选择态最低 56px，差值本应远小于 20px；产品代码未出现布局回归。

**修复。** 仅改 [chat.browser-fixture.ts](packages/api-server/tests/chat.browser-fixture.ts)：先将视口切到 320，等待窄屏分界线隐藏、输入区可见且宽度受视口约束，再等两帧布局后记录输入区高度；进入选择态后用 `waitForNumber` 等待选择栏高度稳定，再断言高度差。未改产品样式、搜索逻辑或设置页。

**验证。** `node scripts/test-local.mjs` 完整通过：离线与三包类型检查 **266 项通过**，隔离集成 **5 项通过**（正式浏览器夹具 **60 个阶段**）。本轮未执行远端 CI；需提交此夹具修复后重跑确认。

**下一步。** 提交 `chat.browser-fixture.ts` 与交接记录，重跑 GitHub `test:integration`；若仍失败，`waitForNumber` 超时信息会带实际高度差，便于定位真实布局变化。

## 2026-12-16 CI 连续发送夹具竞态修复

**现象。** GitHub `test:integration` 在浏览器夹具的多选转发步骤报 `locator.click: Timeout`，`发送` 按钮一直为 disabled；本地 WSL 门禁此前全部通过。

**根因。** 不是搜索或设置功能回归，也不是服务端发送失败。夹具连续发送两条消息：第一条消息的队列事件会先让时间线出现消息，worker 的 `enqueue` 请求随后才返回，页面在 `await sharedChat.enqueue` 之后才 `clearDraft`。CI 的调度窗口里，夹具在第一次 `clearDraft` 前就填入第二条草稿，随后第一次发送的异步 `clearDraft` 把第二条草稿清掉，导致第二次点击发送时按钮持续 disabled。发送流程和清空时机本身没有在最近提交中改变，属于夹具连续输入未等待异步清空的时序竞态；本地运行因调度先后没有触发。

**修复。** 仅改 [chat.browser-fixture.ts](packages/api-server/tests/chat.browser-fixture.ts)：每发送一条测试消息后等待输入区清空，再输入下一条，消除测试窗口竞态；产品代码、搜索代码和设置页均未改动。

**验证。** `node scripts/test-local.mjs` 完整通过：离线与三包类型检查 **266 项通过**，隔离集成 **5 项通过**（正式浏览器夹具 **60 个阶段**）。上次本地门禁同样通过，因此本地不能单独证明 CI 时序；CI 需要重新触发确认。本轮未提交、未启动服务、未执行数据库操作。

**下一步。** 维护者提交这次夹具修复并 push，重跑 GitHub `test:integration`；若仍失败，需要保留完整 fixture 步骤日志再定位。

## 2026-12-16 搜索结果图片预览黑屏修复

**现象。** 搜索功能的聊天记录预览中，图片消息只显示深色空框，不能像聊天页那样加载预览，也无法打开大图。

**根因。** [search.tsx](packages/frontend/src/search/search.tsx) 的 `Records` 复用 `ReadOnlyMessage` 时没有传入 `onOpenImage`。`MessageRow` 的 `ImageFrame` 只有在有 `onOpenImage` 时才启用 `PreviewImage` 并调用 `useImageUrl` / `api.image`；缺少该回调时会直接渲染空占位框，因此请求票据、媒体缓存命中、内存 Blob 命中以及查看器都不会进入——这不是取票接口坏了，而是搜索预览没有接入共享图片组件链。另搜索命中容器的 `& button, & a { pointer-events: none }` 把所有按钮禁用，即使图片渲染出来，点击“查看大图”也会被命中容器拦截并误进入聊天。

**为什么之前的 CI 夹具测不出来。** 现有搜索浏览器夹具只搜索了文字、合并转发卡片和引用锚点（如“多选转发测试”“远引锚点”），从未搜索一张图片消息，也没有断言搜索命中中存在 `[data-media-preview] img`。黑屏路径不抛异常、不发图片请求、不产生 `pageerror`，只是 `ImageFrame` 静默渲染占位框，因此测试自然通过。本轮浏览器夹具新增图片命中回归，避免再次漏检。

**修复。** 在 [search.tsx](packages/frontend/src/search/search.tsx) 的 `Records` 中传入 `onOpenImage` 并挂载共享 `ImageViewer`，让搜索图片完整走与聊天页相同的 `ImageFrame → useImageUrl → MediaScheduler → api.image → mediaCache/内存命中 → ImageViewer` 路径，不新建票据、解密或缓存实现。仅放行 `[data-media-preview] button` 的指针事件，并在搜索命中的捕获阶段排除这些按钮，保证点击图片/查看大图不会触发进入聊天；其余命中区域仍进入聊天。

**验证（WSL Ubuntu-a10）。** `node scripts/test-local.mjs` 完整通过：离线与类型检查 **266 项通过**，隔离集成 **5 项通过**（正式浏览器夹具 **60 个阶段**）；新增断言搜索 `移动端文字在前` 命中图片预览实际解码（`naturalWidth > 0`）、打开共享图片查看器并解码大图、URL 保持在搜索记录不跳聊天。顺手修正搜索联系人集成用例对随机后缀的模糊匹配 flaky（改用完整目标用户名），没有改变搜索实现权限或可见性。`node scripts/check-browser-fixture.mjs` **32 项通过**（Chromium/WebKit 各 16）。前端产物已重建。

**未验证/下一步。** 远端 GitHub CI 未验证（工作区尚未提交、`gh` 未登录且 GitHub API 查询受限）。本轮没有改数据库结构、没有执行 `db:sync`、没有启动或重启开发服务器、没有 Git 写操作；仅改搜索图片预览接线、相关测试与文档。下一步由维护者刷新现有页面验证搜索图片预览与 320/600/960 布局手感，提交后重跑远端 CI。

## 2026-12-16 设置子页分类与动画单选

**现象。** 子页的导航、说明和选择控件混排。消息页的转发说明挤占多行，原生单选与项目弹层的显示和操作方式不一致。

**根因。** 各页分别定义容器和分隔线，消息与回收站使用 Select，缓存清理使用 Dropdown。已有 ChoiceMenu 没有独立的控件标签和保存期间禁用入口。

**修复。** [设置子页](docs/settings/SETTINGS-AND-PERSONALIZATION.md)统一采用组外标题、组内细线、整行导航和右侧操作位。消息拆为聊天记录、转发、搜索，保留来源设置及搜索偏好的独立保存链路。可见范围、来源、搜索、回收站会话及缓存清理范围复用 ChoiceMenu 和 AppMenu。个性化保留缩略图，关于页保留玻璃标志。设置首页与导航未改。同步静态原型及两层浏览器夹具。

**验证。** 前端 tsc --noEmit 退出 0。首次原型检查误用 assert.deepEqual，改回脚本自身的条件断言后，`node scripts/check-browser-fixture.mjs` 在 Chromium 与 WebKit 各 16/16。`node scripts/test-local.mjs --skip-offline` 通过 5/5，含 Edge 上的键盘开启、选中态、Escape 焦点归还、320/600/960 px 右缘与溢出、偏好重载、回收站筛选和缓存滚动恢复。

**未验证。** 远端 CI、真机手感、维护者部署环境和人工视觉验收。本轮只改设置前端及配套材料，未执行部署库操作，未重启开发服务，未提交。搜索偏好仍依赖上轮搜索结构。

**下一步。** 在现有开发页面打开「设置 → 消息」，检查三组层次和单选弹层开合手感。

## 2026-12-16 云聊全局搜索、消息多选和构建验证

**现象。** 消息页没有跨历史窗口检索、云端最近会话或搜索偏好。多选只在部分区域生效，操作栏切换改变发送区高度。

**根因。** 既有历史按序号读取，缺少可见性约束下的内容索引和转发快照复核。消息行使用气泡宽度，选择时替换整个编辑器。CI 测试清单漏掉传输保密用例，又在构建任务重复类型检查。

**修复。**

1. [全局搜索](docs/chat/GLOBAL-SEARCH.md)接入加密请求与设备投影、MySQL 字符摘要倒排、旧数据分批回填、间隔匹配高亮、父卡片去重和分页。云端保存最近 12 个选过的会话与偏好，设置 → 消息调节间隔、排序及合并范围。搜索不保存关键词。
2. 消息列表新增搜索和添加好友菜单。桌面与移动共用联系人、会话和预览路由。复用气泡、时间分段和历史定位。图片继续使用原附件、对象引用和个人配额链路。
3. [消息多选](docs/ui/MESSAGE-SELECTION.md)统一左侧勾选、整行点击、键盘与长按。操作层沿用原编辑区，保留草稿和已调高度。
4. 搜索、传输保密和转发用例纳入门禁，前端产物过期检查覆盖共享源码。构建检查四个服务端入口和搜索依赖边界。同步原型、索引和[升级要求](docs/operations/05-DATABASE-OPERATIONS.md)。

**验证。** Node 22.22.2 下环境模板、工作区检查、三包 tsc 均通过。按根 test 参数执行 266/266，含 6 项搜索专项。Chromium 与 WebKit 原型契约各 16/16。`node scripts/build/build-server.mjs --check` 四入口内存检查通过。`node scripts/test-local.mjs --skip-offline` 首轮因子测试使用祖先上下文超时 300 秒，修复后两轮均 5/5。末轮复用前端产物，覆盖并发回填、26 条批量转发、两层快照、24+4 翻页、可见性与撤回、超长字符集、设备密文、设置持久化、远端第 128 条定位、320/600/960 px、长按与底栏几何。仅重建回环隔离三库，Redis 库 15。

**未验证。** `pnpm run check` 总入口受当前 pnpm 11 与项目 10 约束阻断，子项分开执行。远端 CI、正式部署库迁移、真实双设备、真机触摸与大历史性能未验证。宽泛词仍需逐批解密复核，摘要暴露重复和频率。未改开发进程，未提交。

**下一步。** 维护者在 `D:\my213\closechat` 用项目 pnpm 10 执行 `pnpm run db:plan` 并审阅 `.local/db-plan.json`。上一轮结构已齐时只应新增 `search_terms`、`search_accounts`、`messages.search_indexed`、`messages_search_backlog`，无阻断项。不得复用旧计划。

## 2026-12-16 转发来源资料归属、合并记录来源与署名导航

**现象与根因。** 用户明确指出：这个设置应约束“别人转发我的消息时我的资料怎么显示”，而不是只约束我创建转发时涉及的人；逐条转发应在发送前可选是否附带原作者；署名点击不应弹资料卡，而应按署名用户名进入现有资料主页并由主页隐私投影决定可见性；快照即使源账号之后改名也不应读取最新昵称；合并记录内每条子消息的发送者资料也应遵循该设置。原实现按转发者读取 `forward_privacy`、逐条固定不署名、署名点击弹 `ProfileDialog`、合并子项不区分实时/快照；此外 HTTP 层只解析 POST 与资料 PATCH，导致 `PUT /api/v1/settings/messages` 返回 400，设置页此前无法真正保存。

**修复。**
- 来源策略改为按**被转发消息的原发送者**读取 `users.forward_privacy`，转发者自己的设置不再覆盖来源发送者；逐条与合并记录子项都保存稳定用户名和 `source_mode`（`live`/`snapshot`），合并子项另保存实时账号引用。实时模式读取当前昵称头像；快照模式保留创建时名称/头像且不请求当前资料，但用户名仍用于按主页路由导航；合并卡片标题与预览仍保持创建时快照。
- 逐条转发新增 `include_source` 协议字段（合并模式必须 `true`），网关同时校验密文动作与客户端帧；`ForwardTargetDialog` 增加“附带原作者”复选项，默认开启，文案压缩为“开启后将在转发的消息上附带原作者”，关闭后不写 `forward_source`，消息按普通内容发送；幂等签名纳入该选项。
- 署名点击改为路由链接：逐条来源头与合并记录发送者头像均按 `profileHref(username)` 进入现有资料主页，不弹资料卡、不新增资料接口；主页可见性由既有资料隐私投影决定，受限时主页自己显示不可访问。快照署名展示快照名称/头像，实时署名才读取最新资料。移除来源头的弹窗逻辑并恢复圆角、悬停底色、按压与焦点描边反馈。
- 修复 `PUT /api/v1/settings/messages` 请求体解析；设置页“他人转发我的消息时”恢复并真实保存实时/快照选择。

**验证（WSL Ubuntu-a10）。** `node scripts/test-local.mjs` 完整通过：离线与三包类型检查 **260 项通过**，隔离 MySQL/Redis/Edge 集成 **4 项通过**（正式浏览器夹具 **59 个阶段**），覆盖设置 PUT 持久化、自己的和他人的消息被逐条/合并转发时的实时与快照行为、合并记录实时头像、逐条关闭署名、署名链接进入主页且不弹窗、快照改名后保持旧名；`node scripts/check-browser-fixture.mjs` **30 项通过**（Chromium/WebKit 各 15）。前端产物已重建。

**未验证/下一步。** 远端 GitHub CI 未验证：当前改动尚未提交，`gh` 未登录且 GitHub API 调用被限流，不能声称远端已通过；本地完整门禁已通过。本轮未改数据库结构、未执行 `db:sync`、未启动或重启开发服务器、未执行 Git 写操作。下一步由维护者审阅后提交并重跑远端 CI，刷新真机检查署名悬停反馈、主页跳转、资料主页隐私与两个转发选项。

## 2026-12-16 CI 文件页签滚动断言误报修复

**现象与根因。** GitHub `test:integration` 在 `restore files scroll after switching to messages and back` 稳定报 5px 偏差。定位到失败行来自提交 `1ee2160` 新增的浏览器断言，而不是文件页实现回归；`packages/frontend/src/pages/files.tsx` 与 `packages/frontend/src/scroll-resume.ts` 在这三个功能提交中都没有改动。新断言用 `bottom > top + 8` 挑选文件项、容差只给 4px；实际 `FilesPage` 的 `captureScroll` 使用 `anchorHeadroom = 42`，测试测量的锚点和应用保存的锚点不是同一判定，CI 隔离 S3 环境下该偏移稳定差 5px。本地用本地媒体后端时没有跨过 4px 阈值，所以本地门禁没暴露。

**修复。** 只改 [chat.browser-fixture.ts](packages/api-server/tests/chat.browser-fixture.ts)：文件页签恢复断言改用与应用相同的粘性头下 42px 可见项判定，容差改为与聊天恢复一致的 8px；没有改动文件页恢复实现、动画或页面行为。

**验证。** 按用户要求本轮不重跑耗时完整门禁；只运行 `packages/api-server` 的 TypeScript 类型检查，通过。浏览器夹具需等 GitHub CI 重跑确认；本轮没有自动 commit/push，也没有修改数据库或服务。

**下一步。** 维护者提交这次测试夹具修复并 push，重跑 `test:integration` 确认 CI 通过；如果 CI 仍报超过 8px 的文件滚动偏差，再按真实 S3 环境采样文件行几何定位应用侧恢复问题。

## 2026-12-16 消息菜单图标规范对齐

**改动。** 对照 `/files` 附件菜单（`MenuItem icon` 左置、危险操作红色）后，将同一规范用于消息菜单：[message-list.tsx](packages/frontend/src/pages/message-list.tsx) 的共享 `MessageRow` 菜单为回复、复制、转发、查看图片、撤回、打开聊天记录、选择消息和删除补齐 Fluent 图标，并给删除项加上 `colorPaletteRedForeground1` 红色样式；[chat-pane.tsx](packages/frontend/src/pages/chat-pane.tsx) 多选转发的逐条/合并菜单也补上图标。因聊天页、合并转发预览页和回收站均复用 `MessageRow`/`ReadOnlyMessage`，只改这一份共享菜单即可同时覆盖。

**验证。** 按用户要求本轮没有重跑耗时的完整发布门禁和浏览器夹具；只运行了前端包 `tsc` 类型检查与 `vite build`，均通过，聊天前端产物已重建。图标导出、TypeScript 类型和构建已验证；真实浏览器中的视觉位置与红色效果尚未在本轮重新截图/夹具验证。

**下一步。** 维护者刷新现有页面，查看聊天消息菜单与聊天记录预览菜单是否每项左侧都有图标、删除是否为红色；如果继续修改菜单，保持共享 `MessageRow` 单点实现。

## 2026-12-16 拖动会话列表宽度卡顿修复（渲染隔离）

**现象与根因。** 拖动桌面端会话列表分隔条时，[usePaneResize](packages/frontend/src/ui.tsx) 在每个 `pointermove` 更新宽度 preview，[messages.tsx](packages/frontend/src/pages/messages.tsx) 因而重渲染；本来应当只改变 CSS 宽度，但新加入多选/转发的回调后，[chat-pane.tsx](packages/frontend/src/pages/chat-pane.tsx) 每次都把新的 `onDelete`、`onForward`、`onOpenGroup`、`onStartSelect`、`onToggleSelect` 传给 [message-list.tsx](packages/frontend/src/pages/message-list.tsx)，导致 `MessageRow` 的 `memo` 全部失效、整列已加载消息每个拖动帧重渲染。同时 `ConversationRow` 也随父层宽度预览重渲染。提交前消息行回调由稳定 `useCallback` 提供，所以当时拖动不卡；这是多选/转发接线引入的回归，不是动画问题。

**修复。** 保留 `usePaneResize` 与全部路由/悬浮动画不变，只修复渲染隔离：ChatPane 的交互回调改为稳定 `useCallback`，读取最新 timeline 通过 ref；ChatPane、ForwardRecordPane 与 ConversationRow 用 `memo` 固定；会话行回调改为传入稳定函数并传递会话 ID，避免宽度预览触发整列会话行或聊天面板重渲染。

**为什么 CI 之前没测出来。** 旧浏览器夹具的拖动检查只验证分隔条出现、拖动后光标恢复以及重新加载后的宽度偏好值，只有 1 条会话、少量已加载消息和很短拖动，没有渲染次数或帧预算断言；几何正确不代表每帧没有整树重算。本轮在浏览器夹具加载前注入只读行渲染探针，先验证初始渲染计数大于 0 作为正对照，再拖动分隔条并断言拖动期间会话行与消息行渲染计数均为 0。

**验证（WSL Ubuntu-a10）。** `node scripts/test-local.mjs` 全套通过：离线与三包类型检查 **260 项通过**，隔离 MySQL/Redis/Edge 集成 **4 项通过**（正式浏览器夹具 **56 个阶段**，包含拖拽零重渲染及正对照）；`node scripts/check-browser-fixture.mjs` **30 项通过**（Chromium/WebKit 各 15）。前端产物已重新构建；`motion.tsx` 与路由/动画代码未改动，没有关闭动画或降低效果；本轮未修改数据库结构、未执行 `db:sync`、未启动额外开发服务器或做 Git 写操作。

**未验证/下一步。** 远程 GitHub CI 与维护者真机拖拽手感验收尚未完成。下一步请维护者刷新页面（必要时重启现有开发进程一次加载新前端产物），在真实多会话、多页已加载消息下拖宽度确认手感；如仍有卡顿，再针对真实行数做帧级采样而非删减动画。

## 2026-12-16 逐条转发去署名与消息设置细线

**现象与根因。** 两个问题都来自实现把可选机制当成了默认行为。第一，[message-settings.tsx](packages/frontend/src/pages/message-settings.tsx) 的消息回收站入口使用 `linkRow`，该样式没有列表项统一的 `borderBottom`，而后面的“聊天记录卡片”行有，所以两者之间缺少设置页其他位置一致的 1px 细线。第二，[forward.ts](packages/shared/src/forward.ts) 的 `buildForwardContent` 无条件写入 `forward_source`，前端 [message-list.tsx](packages/frontend/src/pages/message-list.tsx) 固定渲染“转发自 {display_name}”，MySQL 单条转发的聊天记录卡片分支也手工写入来源头；这使当前逐条/单条转发都变成带署名消息，而不是干净转发。

**修复。** - [forward.ts](packages/shared/src/forward.ts) 的共享构建器新增显式 `includeSource` 选项并默认关闭，当前 Memory 与 MySQL 单条/逐条转发都不再写入 `forward_source`，MySQL 单条转发聊天记录卡片分支同步移除来源头；`ForwardSource`、`users.forward_privacy`、`/api/v1/settings/messages` 与来源隐私策略保留，作为文档说明的未来可选署名机制，离线测试通过显式 `includeSource` 继续锁定该能力。前端移除“转发自”来源头和对应样式，旧消息上的来源头也不再展示，统一呈现干净转发；转发目标弹窗的逐条说明改为“不附带来源署名”。消息设置页移除当前无行为的“转发来源”开关，保留“聊天记录卡片”和“消息回收站”，并为回收站入口补上与其他列表项一致的 1px 细线；离线原型同步移除该开关。

**验证（WSL Ubuntu-a10）。** `node scripts/test-local.mjs` 全套通过：离线与三包类型检查 **260 项通过**（含默认干净转发与可选署名机制分别断言），隔离 MySQL/Redis/Edge 集成 **4 项通过**（正式浏览器夹具 **56 个阶段**，包含单条转发不出现“转发自”、消息设置回收站入口与聊天记录卡片底部分隔线宽度一致）；`node scripts/check-browser-fixture.mjs` **30 项通过**（Chromium/WebKit 各 15）。前端产物已重新构建。本轮没有修改数据库结构、执行 `db:sync`、启动额外开发服务器或做 Git 写操作。

**未验证/下一步。** 远程 GitHub CI 与维护者真实浏览器验收尚未完成。下一步请维护者刷新现有页面人工确认：消息设置页回收站与聊天记录卡片之间有细线；单条/逐条转发气泡不带“转发自”署名；合并聊天记录卡片内部仍保留创建时的参与者名称与头像快照。若后续要开放用户可选署名，再基于保留的 `ForwardSource`/隐私机制显式启用并补充对应设置与测试。

## 2026-12-16 聊天记录路由动画与页签位置恢复

**现象与根因。** 最新路由化后，从聊天页打开聊天记录没有路由过渡动画，返回聊天页又回到最新位置。核对后定位到两处：第一，[app.tsx](packages/frontend/src/app.tsx) 为了保留 `MessagesPage` 挂载，把 `/messages/:id/forward/:groupId` 在 `PageTransition` 与 `RouteProgress` 中都折叠成 `/messages/:id`，路径键不再变化，路由动画被吞；第二，[message-list.tsx](packages/frontend/src/pages/message-list.tsx) 卸载保存分支对 `/messages` 类目标一律提前返回，进入同会话聊天记录子路由时没有写入 `messages:history:<account>` 阅读锚点，返回时只能重新从最新页加载。`tabResume` 本身没有坏，消息列表与文件列表各自的保存键必须保留，不能用页面缓存替代。

**修复。** [app.tsx](packages/frontend/src/app.tsx) 只继续折叠设置子页，把真实聊天记录路径交给内层 `PageTransition` 与 `RouteProgress`，恢复打开/返回聊天记录的路由过渡。 [message-list.tsx](packages/frontend/src/pages/message-list.tsx) 保持“主动切换会话从最新页开始”的旧规则，仅放行进入 `/messages/:id/forward/...` 子路由时保存当前会话首条可见消息锚点；返回会话后仍通过既有 `tabResume` 围绕该序号取页并恢复像素偏移。未改动消息/文件页签的 `tabResume` 目的地或快照结构。同步更新了用户最新 `forward_meta` 独立元数据包契约的离线测试与参与者标题断言。

**验证（WSL Ubuntu-a10）。** `node scripts/test-local.mjs` 全套通过：离线与三包类型检查 **260 项通过**，隔离 MySQL/Redis/Edge 集成 **4 项通过**，正式浏览器夹具 **56 个阶段通过**。新增回归覆盖：聊天记录打开前记录锚点、返回聊天后同一消息序号与像素偏移恢复；消息/文件页签来回切换后聊天与文件滚动锚点分别恢复；普通动效（`prefers-reduced-motion: no-preference`）下打开聊天记录确实触发 `PageTransition` 的 `leaving` 状态。`node scripts/check-browser-fixture.mjs` **30 项通过**（Chromium/WebKit 各 15）。前端产物已重建；本轮没有修改数据库结构、执行 `db:sync`、启动额外开发服务器或做 Git 写操作。

**未验证/下一步。** 远程 GitHub CI 与维护者真实浏览器人工验收尚未完成。下一步请维护者刷新现有页面（后端若未热重载则重启现有开发进程一次），人工复核：聊天页打开聊天记录有淡入淡出动画；返回后停在原消息位置；消息与文件页签切换后各自列表位置保持，同时核对远程 CI。

## 2026-12-16 聊天记录时间轴、吸顶与多选图标补齐

**现象与根因。** 工作区最新实现已把聊天记录与回收站接入只读 `MessageRow` 气泡、聊天区域路由、共享 `ConversationPicker` 与设置列表项；剩余缺陷是只读记录页只逐条铺消息，没有日期/静默分隔和吸顶时钟，只读气泡时间仍被窄屏与悬浮规则隐藏；多选工具栏仍是纯文本按钮，单条消息菜单没有“转发”，多选也没有逐条/合并选择与复制、撤回、删除图标操作。

**实现。** [message-list.tsx](packages/frontend/src/pages/message-list.tsx) 抽出并导出 `TimelineDivider` 与 `useTimelineClock`，聊天列表与 [forward-record.tsx](packages/frontend/src/pages/forward-record.tsx) 共用日期/静默分隔、吸顶时钟和只读气泡时间显示；记录页改用 `buildDisplayRows`，沿用聊天区域路由、`MessageRow` 气泡与创建时参与者标题。 [chat-pane.tsx](packages/frontend/src/pages/chat-pane.tsx) 把多选栏改为 Fluent 图标按钮，转发入口用统一 `AppMenu` 选择逐条或合并；单条消息菜单“转发”直接进入逐条转发，多选补充复制、撤回、删除与取消图标操作，删除前走统一 `ConfirmDialog`；[chat-timeline.ts](packages/frontend/src/pages/chat-timeline.ts) 支持批量删除与逐条撤回队列。聊天记录继续走 `GET /conversations/:id/messages?forward_group=` 的设备封包 `HistoryMessage` 与同一解码器，没有新增传输路径。

**文档与禁忌。** 更新[消息卡片与转发](docs/chat/MESSAGE-CARDS-AND-FORWARDING.md)、[设置](docs/settings/SETTINGS-AND-PERSONALIZATION.md)，并在本机前置纪律 `_audit/07-前端质量与原型纪律.md` 增加“预览、转发与多选的复用底线”：禁止另造只读预览界面和纯文本按钮底栏，要求复用气泡、时间轴、吸顶时钟、会话列表 Fluent 选择对勾与同一设备封包历史接口。

**验证（WSL Ubuntu-a10）。** `node scripts/test-local.mjs` 全套通过：离线与三包类型检查 **260 项通过**，隔离 MySQL/Redis/Edge 集成 **4 项通过**（含新增强制反向选择多选、单条消息默认逐条转发、聊天记录时间分隔与吸顶时钟可见、发送者头像与参与者标题断言，以及 **55 个阶段**正式浏览器夹具）；`node scripts/check-browser-fixture.mjs` **30 项通过**（Chromium/WebKit 各 15）。前端产物已重新构建；本轮没有修改数据库结构、执行 `db:sync`、启动开发服务器或做 Git 写操作。

**未验证/下一步。** 远程 GitHub CI 与维护者真实浏览器验收尚未完成；`dev/ui` 离线原型仍是旧的多选文本按钮、模态记录查看器和卡片式设置消息页，未同步本轮正式组件，原型契约通过不代表原型布局已更新。下一步先由维护者刷新现有页面人工核对时间轴/吸顶与单条、多选转发，随后同步原型并做远程 CI 核对。

## 2026-12-16 聊天记录预览路由化与共享 UI/传输复用

**现象与根因。** 前一轮聊天记录查看器、回收站条目和转发目标选择各自实现了私有全屏容器、私有消息卡片与裸按钮，既偏离现有聊天气泡，也形成了并行传输端点 `GET /conversations/:id/forward-groups/:groupId` 与单独 `ForwardGroupBody` 封包格式；后续自定义气泡会面临多处维护。

**实现。** 新增干净的消息区域路由 `/messages/:conversationId/forward/:groupId`，由 [app.tsx](packages/frontend/src/app.tsx) 与 [messages.tsx](packages/frontend/src/pages/messages.tsx) 接入，[forward-record.tsx](packages/frontend/src/pages/forward-record.tsx) 在聊天区域内渲染只读记录；嵌套卡片通过路由进入下一层，返回走上级路径。 [message-list.tsx](packages/frontend/src/pages/message-list.tsx) 导出 `ReadOnlyMessage` 复用现有 `MessageRow` 气泡与图片布局，聊天记录预览和回收站条目共用；[chat-pane.tsx](packages/frontend/src/pages/chat-pane.tsx) 删除旧全屏查看器。新增 [conversation-list.tsx](packages/frontend/src/pages/conversation-list.tsx) 提取会话行/选择器，消息侧栏与转发弹窗共用；选择器使用 Fluent UI `List`/`ListItem` 单选 Checkbox 对勾，不再使用裸按钮。 [message-settings.tsx](packages/frontend/src/pages/message-settings.tsx) 回收站条目改为 `ReadOnlyMessage` 气泡。

**传输统一。** 移除独立 `forward-groups` HTTP 路由、端点与前端解包入口。聊天记录详情复用现有 `GET /conversations/:id/messages?forward_group=<groupId>`，返回与普通历史相同的 `messages: HistoryMessage[]` 设备密文包；发送者名称快照 `forward_sender_name` 位于加密 `MessageContent` 中，前端复用普通消息解码器与气泡。服务端仍从加密 `forward_groups` 快照按层组装响应，未新增第二套传输或存储协议。

**验证。** `node scripts/test-local.mjs` 全套通过：离线与三包类型检查 **260 项通过**，隔离 MySQL/Redis/Edge 集成 **4 项通过**（含新增转发配额/回收站子用例与 **55 个阶段**正式浏览器夹具，验证 Fluent 勾选会话、卡片跳转 `/messages/:id/forward/:groupId`、只读视图无输入框、返回恢复聊天及回收站恢复）。`node scripts/check-browser-fixture.mjs` **30 项契约通过**（Chromium/WebKit 各 15）。前端产物已重新构建。

**未验证/注意。** 远程 GitHub CI 与维护者人工浏览器验收尚未完成；本轮未改数据库结构，未执行 `db:sync`、未启动额外开发服务器、未提交 Git。

## 2026-12-15 真机转发失败修复（选择顺序与错误反馈）

**现象与根因。** 真机复现多选转发时出现“操作未完成/操作未能完成，请重试”。核对后发现两个实际缺陷：第一，选择集合按用户点击顺序保存，而转发协议要求 `seqs` 严格升序；用户先选较新消息再选较旧消息时整帧被 `parseClientFrame` 拒绝为 `invalid_frame`。第二，转发错误 Toast 把中文说明字符串传给 `toast.error`，该接口会再次调用 `describeError`；字符串落入通用兜底文案“操作未能完成，请重试”，真实原因被掩盖。

**修复。** [chat-pane.tsx](packages/frontend/src/pages/chat-pane.tsx) 在打开转发目标对话框前按源序号升序排列选择集合，[socket.ts](packages/frontend/src/socket.ts) 在构造封包帧与密文动作前再次排序作为传输层防线；转发错误处理改用 `toast.notify('error', ...)` 显示具体 code 对应中文，并补充 `invalid_frame`、`message_upgrade_pending`、`quota_exceeded`、`invalid_attachment` 等映射。回收站恢复失败和确认超时的同类 Toast 兜底也改为 `toast.notify`。正式浏览器夹具改为先选较新消息、再选较旧消息，回归验证任意选择顺序都能成功合并转发。

**验证与实际环境。** `node scripts/test-local.mjs` 全套通过：离线与三包类型检查 **260 项通过**，隔离 MySQL/Redis/Edge 集成 **4 项通过**（含新增转发配额/删除回收站子用例与 **55 个阶段**正式浏览器夹具，反向顺序多选合并转发成功）；`node scripts/check-browser-fixture.mjs` **30 项通过**（Chromium/WebKit 各 15）。只读 `db:plan` 显示部署库当前无待执行结构（sha256 `102784df736d1e8b72bbf74b16df9348d11d2ed0bb09dfbab74c0a390d6f8c03`），本次修复未改结构，无需再次同步数据库。前端产物已重新构建。

**注意。** 若真机开发服务进程没有热重载后端或仍缓存旧前端资源，需要刷新页面；后端若未热重载则需重新启动现有开发服务一次以加载新代码。本轮没有启动额外开发服务器，也没有执行数据库同步、Git 提交或推送。

## 2026-12-15 删除权限安全修复（仅本人可见性）

**现象与根因。** 上一轮把讨论稿中的“为对方删除/双删”直接实现成了可操作的 `scope=both` 路径，允许一个账号替会话另一方隐藏消息。这是对产品安全边界的误解，不是普通 UI 缺陷：删除必须是纯本账号可见性操作，任何跨账号隐藏都构成越权状态变更，禁止存在。

**修复。** 删除共享协议移除 `scope` 字段与 `both` 选项；解析器与网关显式拒绝旧帧或密文动作中夹带的 `scope`。MySQL 与内存仓储 `deleteMessages` 只写当前账号的 `message_visibility`，不再查询或遍历会话其他成员；网关删除/恢复事件只发给本人账号设备。前端确认框删除“仅为我删除/同时为对方删除”二选一，改为单一“删除”，文案明确不会影响对方聊天记录。旧路径 `both` 不保留兼容分支。

**验证（WSL Ubuntu-a10）。** `node scripts/test-local.mjs` 全套通过：离线套件与类型检查 **260 项通过**、隔离 MySQL/Redis/Edge 集成 **4 项通过**（含转发媒体/配额/分账号回收站子用例与正式浏览器夹具 **55 个阶段**）、`node scripts/check-browser-fixture.mjs` **30 项通过**（Chromium/WebKit 各 15）。新增安全回归断言：本人删除后对方历史与回收站不变、不收到删除/恢复事件；旧 `scope=both` 顶层帧与密文动作均返回 `invalid_frame`。

**未验证/部署。** 部署库尚未应用新增结构，故不存在本机制在部署库生成的历史双删行；隔离夹具每轮重建。远程 GitHub CI 与维护者人工浏览器验收尚未完成；`forward_groups`、`message_visibility`、`users.forward_privacy`、`messages.forward_batch_id` 仍需审阅 `db:plan` 后由维护者 `db:sync`。没有启动或重启开发服务器、未改 `.env`、未执行数据库同步或 Git 写操作。

**下一步（单一动作）。** 维护者确认新删除语义并在浏览器复查“删除只影响自己”，随后审阅并应用数据库计划。

## 2026-12-15 消息转发网关、MySQL 事务与媒体逻辑引用

**现象与根因。** 上轮只有共享卡片协议、原型与设计与文档，尚无消息转发真实落库或投递。现有图片媒体行以单个消息绑定、按发送者计量配额；转发必须为转发者建立逻辑引用行并重封文件密钥，才能既不复制对象字节又不误扣原作者配额。

**本轮实现。** [共享协议](packages/shared/src/protocol.ts)和[消息卡片设计](docs/chat/MESSAGE-CARDS-AND-FORWARDING.md)沿用上轮基线；[网关](packages/ws-server/src/gateway.ts)接入 `message.forward`：验密封动作与客户端帧一致、调用仓储、`message.forward.ack` 返回新序号与 `duplicate`、按原 `publishCommitted` 逐设备封包投递。[内存仓储](packages/ws-server/src/memory-store.ts)支持逐条与合并转发、重试幂等及根层合集读取。[MySQL 仓储](packages/api-server/src/mysql-store.ts)新增 `forward` 事务：锁发送者与两个会话、校验成员/好友/来源可见/撤回与系统行、按转发者创建共享物理位置的媒体逻辑引用并重封文件密钥、调用既有 `enforceCapacity` 结算转发者配额、写入带 `forward_source`/`forward_group` 的密文消息，并在新表 `forward_groups` 保存加密快照树；超过 `MAX_FORWARD_DEPTH` 的嵌套只保留可见摘要。结构真源新增 `forward_groups` 表与 `messages.forward_batch_id` 列。

**合集详情读取。** 新增共享端点 `EP.conversations.forwardGroup` 与 HTTP 路由 `GET /conversations/:id/forward-groups/:groupId`：服务端按当前账号验证会话成员、账号状态、消息未撤回与受众后，从 `forward_groups` 读取并只返回当前一层正文；响应正文以 `sealForDevice` 设备封包发出，不在明文包含正文或图片元数据。嵌套 `groupId` 使用 `root:index...` 路径，最多三层；超过深度返回不可读。该接口已在 [协议文档](docs/architecture/PROTOCOL.md)登记。

**消息删除与恢复。** [网关](packages/ws-server/src/gateway.ts)接入 `message.delete` 与 `message.restore`：解密封动作并匹配帧字段，调用仓储后在提交后返回 ack；双删向双方设备广播 `message.deleted`，单删只向本人设备广播，恢复只向执行恢复的本人设备广播 `message.restored`。[内存仓储与 MySQL 仓储](packages/api-server/src/mysql-store.ts)实现 `deleteMessages`、`restoreMessages`、`trash`；结构真源新增 `message_visibility` 表按账号记录 `deleted_at`、`deleted_by`，不修改消息内容、不释放媒体引用与配额。MySQL 历史查询、会话摘要、未读和合集详情读取都加入当前账号删除过滤；单方与双方删除、独立恢复以及回收站留存已通过内存仓储网关测试，MySQL 事务尚未连接真实数据库实跑。

**验证。** `node packages/ws-server/node_modules/typescript/bin/tsc -p packages/ws-server/tsconfig.json` 与 API 同法类型检查均退出 0；`node --test --test-isolation=none tests/s0/forward.test.ts packages/ws-server/tests/gateway.test.ts` **24 项全部通过**，覆盖逐条/合并转发、重试幂等、合集详情设备封包与越权拒绝、双方删除、回收站留存、单方恢复不覆盖另一方、回收站设备封包游标分页、离线同步删除快照；`node --test --test-isolation=none packages/api-server/tests/schema.test.ts` **8 项通过**。未运行构建、真实 MySQL/Redis/S3/浏览器集成或远程 CI；`pnpm` 包装器在沙箱内 spawn EPERM，未将其算作验证。

**回收站列表接口。** 新增共享端点 `EP.messageTrash` 与 HTTP 路由 `GET /message-trash?before=&limit=`：只返回当前账号的删除消息，正文经 `sealForDevice` 设备封包，响应外层只含会话、序号、时间与删除时间；`before` 使用 `deleted_at:conversation_id:seq` 稳定游标，多取一行准确判断下一页，非法游标返回 400。

**离线删除同步。** `sync.response` 新增可选 `deleted_messages` 快照，由两套仓储的 `deletedVisibility(accountId)` 提供当前账号所有非空删除标记；设备重连后据此隐藏旧消息或解除已被本人恢复的标记，恢复后不再出现在下一次快照。网关测试验证离线设备重连拿到标记，且本人恢复后同步快照为空。

**正式前端删除与回收站。** [socket.ts](packages/frontend/src/socket.ts)、[session-owner.ts](packages/frontend/src/session-owner.ts) 与 [session-channel.ts](packages/frontend/src/session-channel.ts) 接入删除/恢复封包请求，并让新标签页 bootstrap 同步更新 `deleted_messages`；[chat-timeline.ts](packages/frontend/src/pages/chat-timeline.ts) 消费实时 `message.deleted` / `message.restored` 与同步删除快照，移除或重读时间线；[message-list.tsx](packages/frontend/src/pages/message-list.tsx) 在消息菜单加入删除并通过统一确认对话框选择仅为我删除或同时为对方删除；[ui.tsx](packages/frontend/src/ui.tsx) 的确认对话框增加可选第二动作；[settings.tsx](packages/frontend/src/pages/settings.tsx) 与新增 [message-settings.tsx](packages/frontend/src/pages/message-settings.tsx) 接入设置“消息”页与 `/settings/messages/trash` 回收站页，正文经设备解包显示，条目可恢复并复用共享 `ImageFrame`。[route-path.ts](packages/frontend/src/route-path.ts) 增加两个设置路由。

**验证（新增）。** 前端 `tsc -p packages/frontend/tsconfig.json` 退出 0；`node --test --test-isolation=none tests/s0/route-path.test.ts` **5 项通过**。未进行真实浏览器操作，未构建前端产物，也未运行浏览器夹具。

**正式前端多选与转发。** [chat-pane.tsx](packages/frontend/src/pages/chat-pane.tsx) 增加多选模式、选择集合收缩、Escape 取消、逐条/合并转发目标会话对话框与全屏只读合集查看器；查看器复用设备封包按层读取 `GET /conversations/:id/forward-groups/:groupId`，支持返回与三层深度的不可打开卡片。 [message-list.tsx](packages/frontend/src/pages/message-list.tsx) 在消息菜单加入“选择消息”、桌面选择态点按切换与移动端长按进入多选，并渲染聊天记录卡片的单行摘要和“聊天记录”标识。 [socket.ts](packages/frontend/src/socket.ts)、[session-owner.ts](packages/frontend/src/session-owner.ts)、[session-channel.ts](packages/frontend/src/session-channel.ts) 接入 `message.forward` 封包请求；[api.ts](packages/frontend/src/api.ts) 与 [secure-projection.ts](packages/frontend/src/secure-projection.ts) 增加合集详情 HTTP 读取和唯一设备解包入口。

**验证（多选转发）。** 前端 `tsc -p packages/frontend/tsconfig.json` 通过；上述统一前端类型检查与 `tests/s0/route-path.test.ts` 5 项通过。本轮未运行真实浏览器、前端构建或真实集成。

**转发隐私设置。** [schema.ts](packages/api-server/src/schema.ts) 为用户增加 `forward_privacy` 布尔列；[social.ts](packages/api-server/src/social.ts) 新增 `GET/PUT /api/v1/settings/messages`，只接受布尔值并返回保存结果；[mysql-store.ts](packages/api-server/src/mysql-store.ts) 的转发事务在锁内读取该设置，开启后逐条转发只写不可链接的名称快照。[message-settings.tsx](packages/frontend/src/pages/message-settings.tsx) 增加真实开关，保存失败回滚并显示 Toast。离线测试 `message settings store and validate the forward source privacy flag` 验证读取、保存与非法值拒绝。`forward.test.ts` 9 项通过；WS/API/前端三包 `tsc -p` 通过。

**CI 与夹具推进。** [check-browser-fixture.mjs](scripts/check-browser-fixture.mjs) 的 `check:browser` 契约已新增聊天原型多选/合并转发/嵌套查看器与设置原型消息页/回收站恢复/空态检查；[identity.mysql.integration.test.ts](packages/api-server/tests/identity.mysql.integration.test.ts) 已新增隔离 MySQL 子用例，覆盖转发者配额不翻倍、媒体位置复用、跨账号合集读取拒绝、删除源消息后快照仍可读且配额不释放、账号独立回收站恢复。[chat.browser-fixture.ts](packages/api-server/tests/chat.browser-fixture.ts) 在好友关系可用阶段新增正式页面步骤：发送两条消息、通过消息菜单进入多选、点选第二条、打开合并转发目标对话框并选择 Peer、确认后等待聊天记录卡片、打开只读合集查看器并关闭；随后再发送删除测试消息、通过消息菜单选择“仅为我删除”、等待时间线移除、打开 `/settings/messages/trash` 恢复该消息、在设置消息页确认转发隐私开关存在，并验证恢复后的消息重新出现在聊天时间线。为避免类名依赖，消息列表与面板增加 `data-forward-card`、`data-selection-bar`、`data-group-viewer` 稳定标记。**实际验证（WSL Ubuntu-a10）。** `node scripts/test-local.mjs` 全套退出 0：离线套件与三包类型检查 **260 项通过**；隔离 MySQL/Redis/Edge 集成 **4 项通过**，含新增转发媒体/转发者配额/删除回收站子用例与正式浏览器夹具 **55 个阶段全部通过**。`node scripts/check-browser-fixture.mjs` **30 项契约通过**（Chromium 与 WebKit 各 15 项）。实际运行暴露并修复：HTTP 路由未把 `/api/v1/message-trash` 与 `/api/v1/settings/messages` 交给社交路由导致 404；回收站页在新标签页设备密钥就绪前提前请求并永久进入错误态；聊天时间线重连时可能把离线队列中的已删除消息重新合并回窗口（`apply`/`flushLive` 现按账号删除快照过滤）；正式夹具标题与原型契约文案/真实点击匹配。前端产物已由 `test:local` 重新构建。

**未实现/未验证。** 远程 GitHub CI 实跑与维护者人工浏览器验收尚未完成。`forward_groups`、`message_visibility`、`users.forward_privacy` 与 `messages.forward_batch_id` 尚未在部署库执行 `db:plan`/`db:sync`。内存仓储只保存根层合集正文，嵌套详情路径未用内存仓储验证，但 MySQL 路径与隔离集成已覆盖。没有启动或重启开发服务器、未改 `.env`、未执行数据库命令或 Git 写操作。

**下一步（单一动作）。** 维护者审阅 `pnpm run db:plan` 的摘要后执行 `pnpm run db:sync "--digest=<sha256>"`，再在现有开发页面完成人工浏览器验收并核对远程 CI。

## 2026-12-15 PR #8 集成夹具选择器修复

**同步与数据库。** 本地 main 快进到 PR #8 的 0fc13d2（领先 origin/main 3 个提交），包含服务器表情支持与单图无气泡展示。只读执行 pnpm run db:plan 得到 stickers 新表的计划摘要 096ca4763d1e3d97f9a35fa5db19cd32ae4bbb5da348eab19487404f54ec4a70；未执行 db:sync。表情对象走现有 MediaStorage 的 stickers/ 前缀，但前端表情面板尚未接入媒体缓存。

**CI 失败原因。** 远程集成测试在 lone image bubble 用例失败：bareRow.locator('[aria-haspopup="menu"]') 与 ordered.locator('[aria-haspopup="menu"]') 同时匹配消息气泡 div 和内部“更多消息操作”按钮，Playwright strict mode 报错；这不是消息气泡渲染逻辑回归。

**修复。** packages/api-server/tests/chat.browser-fixture.ts 中两处选择器收窄为 div[aria-haspopup="menu"]，只检查气泡容器。

**验证。** 在 WSL Ubuntu-a10 运行 pnpm run test:local，退出码 0：离线套件 248 项通过，隔离 MySQL、Redis、Edge 集成 3 项通过（约 51.24 秒）；夹具第 35 步 lone image bubble 通过。尚未在远程 CI 重跑该修复。

## 2026-12-15 表情库服务端

**需求。** 每个账号拥有服务端同步的静态 WebP 表情库（最多 100 张，不占聊天 5 GiB 配额）：支持从可见消息图片收藏、从相册上传添加、列表/下载/删除，并在发送时物化为普通图片消息媒体。表情库只存自己的 `sticker_id` 与独立对象，消息内容不出现 `sticker_id`。

**实现。** [schema.ts](packages/api-server/src/schema.ts) 新增独立 `stickers` 表（`owner_id`、独立 `stickers/` 对象前缀、`ready`/`expires_at` 暂存生命周期）；新增 [stickers.ts](packages/api-server/src/media/stickers.ts) 的 `ChatStickers`，由 `server.ts` 与 `http.ts` 接入 `/api/v1/stickers` 路由；共享 [endpoints.ts](packages/shared/src/endpoints.ts) 与 [protocol.ts](packages/shared/src/protocol.ts) 增加端点与 `StickerDownloadTicket` / `StickerUploadTicket` / `MAX_STICKERS_PER_ACCOUNT`。接口包括列表（设备封包）、消息图片收藏（复用消息查看授权并复制重加密）、相册上传 init/本地变体/complete（WebP 与尺寸复验、按账号+digest/proof 去重、101 张上限，账号行锁串行）、设备封包下载票据/密文中转、物化为 `media_objects` 暂存行（按 digest/proof 复用已有媒体位置并重封密钥，否则复制两个变体）、删除；文件密钥按 `closechat/stickers/v1` 独立派生，存储层键格式允许 `stickers/`。文档见 [STICKERS.md](docs/media/STICKERS.md)、协议表与数据库运维说明。本轮只完成服务端，浏览器表情面板、收藏/相册入口与发送端调用尚未接入。

**验证。** `pnpm run typecheck` 三包通过；`pnpm run test` 245 项全部通过（含 schema 测试断言 `stickers` 表、存储层 `stickers/` 键前缀测试，以及表情路由需登录且只分发已知子路径的 HTTP 测试）；`pnpm run check:workspace` 与 `git diff --check` 通过。

**未验证。** 真实 MySQL/Redis 隔离集成测试、S3 实际读写、HTTP 级表情接口与并发/上限/清理的实跑均未执行；新增 `stickers` 表必须在部署前按 `pnpm db:plan` → `pnpm db:sync` 审阅并应用，未同步时聊天进程会拒绝启动；客户端尚未接入，浏览器夹具无表情用例。

**下一步（单一动作，人工闸门）。** 在隔离测试库审阅并应用 `stickers` 表结构计划（`db:plan` 后 `db:sync`），据此补跑服务端表情接口集成验证。

## 2026-12-15 合并后 CI 触摸按下态断言时序问题

刚刚把工作区对齐 origin/main（26b48d4）后复现远程 CI 失败为：
主题菜单打开态背景断言实际和期望都是 rgba(0,0,0,0)。
嗯原因是 Fluent 按钮背景有 CSS transition，测试在菜单刚可见就读取 backgroundColor，抓到了过渡首帧
于是我把夹具改成等背景过渡完成后再读取，并把打开态按下背景规则移出 hover 媒体查询喵

## 2026-12-15 CI 触摸菜单按下态：无悬浮环境补显式背景

**现象。** GitHub Actions 的浏览器夹具在 `theme menu trigger shows its pressed background while open` 失败：`getComputedStyle` 背景在打开前后都是 `rgba(0, 0, 0, 0)`；本机 Windows Edge 触摸模拟能通过。

**根因。** 原样式只在 `aria-expanded="true"` 时“不覆盖” Fluent 的 subtle 变量，打开态背景仍依赖浏览器在 tap 后保留 `:hover`。headless Chromium/触摸模拟不保留时没有规则绘制打开态，夹具断言失败；本机 Edge 会保留，所以只在 CI 暴露。

**修复。** `styles.css` 在 `@media (hover: none)` 下给带 `data-subtle-menu-trigger` 且 `aria-expanded="true"` 的 subtle 菜单触发器显式设置 `var(--colorSubtleBackgroundPressed)` 背景；主题切换、账户菜单、文件操作、更多消息操作、管理端账号菜单等 subtle 菜单触发器加上 `data-subtle-menu-trigger`。

**验证。** 用本机 Edge（触摸上下文，`hasTouch`/`isMobile`）与 Chrome DevTools 触摸模拟验证：无 `:hover` 时程序化打开菜单，背景由透明变为按下色，关闭后恢复透明；`pnpm --filter @closechat/frontend run typecheck`、api-server 类型检查、`pnpm run test:frontend`、`git diff --check` 通过。

**未验证。** GitHub Actions Linux Chromium 的集成夹具（需推送后看 CI）。

## 2026-12-15 单张图片消息不渲染气泡

**需求。** 表情与相册单图消息按 QQ/微信习惯：消息只有一张图片、没有文字也没有引用时不画气泡；多图、带文字或带引用的单图仍保留气泡。

**实现。** 抽出纯函数 `isBareImageMessage()`（按 `text`、`attachment`/`inline_media`、`reply_to` 判定）供离线测试；`message-list.tsx` 对满足条件的 `bubble` 叠加透明无内边距样式（窄屏保留 6px 透明触区，避免窄屏点按消息菜单失去入口），气泡 DOM、菜单与操作按钮结构不变。表情库服务端与表情面板尚未开始。

**验证。** 新增 `packages/frontend/test/message-presentation.test.ts` 通过；前端类型检查、`test:frontend`、`git diff --check` 通过；浏览器夹具新增「单图无气泡专项」断言。维护者于 2026-12-15 经 `dev:frontend` 代理在 Windows Edge 手测通过单图无气泡与多图/引用单图保留气泡。

**未验证。** 浏览器夹具断言未在本机运行（待集成/CI）；窄屏与移动端未单独手测。下一步：进入表情库的服务端设计。

## 2026-12-15 移动端触摸菜单按压状态残留

**现象与根因。** Edge 移动设备模拟下点击主题切换或账户菜单，弹层打开时图标出现按下效果；弹层打开期间直接点其他 Tab，弹层关闭但按压背景仍粘在触发器上，连续操作后看起来会累计。根因是触摸浏览器会保留菜单触发按钮的 `:hover` / 按下样式，Fluent subtle 按钮的 hover/pressed token 在弹层关闭后仍生效；之前的夹具只使用窄视口和鼠标/点击，没有真正触摸上下文，没有覆盖这一路径。

**修复。** 保留弹层打开期间的按下效果：只有 `@media (hover: none)` 且菜单触发器没有 `aria-expanded="true"`（弹层已关闭）时，才把 Fluent 的 subtle hover/pressed/selected 背景变量清零；弹层打开时不覆盖。主导航链接的悬停背景改为只在 `@media (hover: hover)` 生效。浏览器夹具新增 390px、`hasTouch`、`isMobile` 的触摸上下文回归：验证主题和账户菜单打开时按钮确实显示按下背景、上一个弹层关闭后背景清除、点其他 Tab 关闭弹层后两个触发器都恢复普通背景。规范写入设置文档和前端纪律。

**验证。** 在 WSL `Ubuntu-a10` 运行 `pnpm run test:local`，最终退出码 0：离线套件 242 项通过，隔离 MySQL、Redis、Edge 集成 3 项通过（约 50.16 秒），夹具第 38 步执行真实触摸上下文断言；此前后端构建成功。文档链接与 `git diff --check` 通过。

**未验证。** 尚未由维护者在 Edge F12 移动设备模拟或真机上手动复测按压效果与弹层关闭后的清理；未运行远程 CI。没有提交 Git、重启开发服务器或修改 .env / 数据库。

**下一步（单一动作，人工闸门）。** 在 Edge F12 移动设备模式下打开主题切换或右上角账户菜单，确认弹层打开时按下效果仍在；保持弹层打开直接点其他 Tab，确认弹层关闭后旧图标的高亮立即消失且再次打开不叠加。

## 2026-12-15 移动端设置过渡与右上角账户菜单

**现象与根因。** 移动端从设置根页进入子页时先看到桌面端设置总览再淡入新页，返回时退场动画消失；根因是设置页按目标 section 立即隐藏移动端设置列表，同时右侧内容容器从隐藏改为显示，内部 `PageTransition` 在离场阶段仍渲染旧的桌面总览。移动端顶部的账户头像昵称行位于标签栏和页面顶栏之间，挤占了纵向空间。

**修复。** [settings.tsx](packages/frontend/src/pages/settings.tsx) 把设置导航内容抽成共享组件：桌面侧栏常驻，移动端根页把同一份列表放进右侧内容区的 `PageTransition`，桌面总览仅在桌面渲染；内容容器在移动端始终可见，根页与子页在同一容器内完成旧内容淡出和新内容淡入。移动端不再显示标签栏与页面顶栏之间的账户行；[ui.tsx](packages/frontend/src/ui.tsx) 把带头像和昵称的账户菜单移到顶部右上角，桌面端仍保留左侧底部账户区，点击账户菜单仍显示退出登录。设置文档和前端纪律新增移动端过渡与账户菜单位置约束。

**验证。** 在 WSL `Ubuntu-a10` 运行 `pnpm run test:local`，最终退出码 0：前端构建成功（约 8.58 秒），离线套件 242 项通过，隔离 MySQL、Redis、Edge 集成 3 项通过（约 45.82 秒）。浏览器夹具第 37 步在 390px 移动视口新增断言：根页不显示桌面总览、点击子页等待 60ms 过渡期间不闪桌面总览、返回根页重新出现设置列表、账户菜单位于右上角且可打开退出登录菜单。文档链接与 `git diff --check` 通过。

**未验证。** 尚未由维护者在真实手机或真实浏览器人工核对移动端设置过渡的视觉节奏和顶部右上角账户菜单的触控手感；未运行远程 CI。没有提交 Git、重启开发服务器或修改 .env / 数据库。

**下一步（单一动作，人工闸门）。** 在手机或窄屏上打开设置页，点击任意设置项再返回，确认没有桌面总览闪现、离场与入场都平滑，并确认右上角头像昵称菜单可以退出登录。

## 2026-12-15 换设备登录失败：设备上限与错误码误显示

**现象。** 账号 kanadex 在现有电脑可登录，换新手机登录失败并显示“用户名或密码不正确”；其他账号正常。只读查询业务库确认：账号状态 active、凭据记录存在，但 devices 表已有 10 台未撤销设备（最早创建于 2026-12-06，最新 2026-12-09），刚好达到上限；同时有 16 个未过期活跃刷新会话。

**根因。** `ensureDevice` 在已满 10 台时直接返回 false，登录接口把未绑定设备和凭据错误都返回 401 `invalid_credentials`，前端 `auth.tsx` 又把所有 401 强制替换成“用户名或密码不正确”。退出登录只撤销当前刷新会话，不减少 devices 中的未撤销设备，所以长期使用后旧设备会占满 10 个名额。

**修复。** [mysql-store.ts](packages/api-server/src/mysql-store.ts) 的 `ensureDevice` 改为事务内先锁账号行：已有设备直接复用；新设备满额时优先淘汰没有未过期刷新会话的最旧设备，全部活跃时淘汰创建时间最早的设备，撤销其刷新会话并提交后停用设备密钥；被淘汰设备可重新登录并替换下一台最旧设备。`handleLogin` 区分 `invalid_credentials`（401）、`device_limit_reached`（409）、`device_unavailable`（409）和 `login_unavailable`（503）。前端登录页不再覆盖 401 错误码，`describeError` 为设备上限和设备绑定失败提供明确文案。同步更新设置文档与架构安全文档。

**验证。** 会话 HTTP 测试新增 case：设备上限、设备绑定失败与服务不可用分别返回 409/409/503，密码错误仍为 401；前端错误映射新增三条文案断言。隔离 MySQL 集成新增真实事务用例：连续创建 10 台设备后第 11 台登录成功并淘汰最旧设备，活跃设备数保持 10，被淘汰设备可再次登录。完整本地门禁 `pnpm run test:local` 在 WSL Ubuntu-a10 退出码 0：前端构建成功（约 8.61 秒），离线套件 242 项通过，隔离 MySQL、Redis、Edge 集成 3 项通过（约 45.23 秒）。文档链接与 `git diff --check` 通过。

**未验证。** 尚未在真实部署服务上重新部署并实际用手机登录 kanadex；未在真实浏览器人工核对新错误文案；未运行远程 CI。只读查询没有修改生产库，没有提交 Git，没有重启开发服务器。

**下一步（单一动作，人工闸门）。** 将聊天服务更新到本轮代码并重新加载后，用 kanadex 的正确密码在手机重新登录，确认可以进入而不是显示密码错误。

## 2026-12-15 关于页仓库入口

**改动。** 在关于页版本号下方、技术栈上方新增居中的仓库入口：左侧是 GitHub Octocat 矢量图标和完整地址 https://github.com/kanadex/closechat，点击在新标签页打开仓库；右侧是“复制地址”按钮，优先通过 Clipboard API 复制，不可用时回退到临时文本框并使用统一 Toast 提示成功或失败。同步更新离线原型、设置文档与原型索引。

**验证。** 在本机 WSL `Ubuntu-a10` 运行 `pnpm run test:local`，最终退出码 0：前端构建成功（约 8.87 秒），离线套件 241 项通过，隔离 MySQL、Redis、Edge 集成 3 项通过（约 45.00 秒）；浏览器夹具在关于页断言仓库链接 href、target 和复制地址按钮存在。文档链接与 `git diff --check` 通过。

**未验证。** 尚未在真实浏览器手动点击复制地址并粘贴核对，也未核对窄屏下仓库地址换行；未运行远程 CI。没有提交 Git、重启开发服务器或修改 .env / 数据库。

**下一步（单一动作，人工闸门）。** 刷新现有页面打开 /settings/about，确认仓库入口位于版本号与技术栈之间，点击地址能跳转到仓库，点击“复制地址”后粘贴得到 https://github.com/kanadex/closechat。

## 2026-12-15 关于页彩蛋、开发者图标与归位按钮时序

**改动。** 个性化页移除浅色/深色的描述文案和外观模式本机保存提示，保留跟随系统说明。关于页删除说明文字和操作提示文字；开发者顺序改为 xfy2412、ddddqe2、kanadex，xfy2412 与 ddddqe2 使用简洁的 GitHub Octocat 内联 SVG 并链接各自 GitHub 主页，kanadex 链接改为 https://kanadex.github.io/、副标题为个人主页并使用简洁音乐音符矢量图标。3D 标志舞台与名称间距调整为舒服的距离，归位按钮默认不可见但保留占位；逻辑改为拖动中隐藏，松手后惯性旋转停止时淡入，已经出现后再次拖动先隐藏并在停止后重新淡入，点击重置立即复位并淡出；方向键调整后显示，Home 复位隐藏。相关实现、原型和文档同步更新。

**验证。** 在本机 WSL `Ubuntu-a10` 运行 `pnpm run test:local` 最终退出码 0：前端构建成功（约 8.61 秒），离线套件 241 项通过，隔离 MySQL、Redis、Edge 集成 3 项通过（约 44.75 秒）。浏览器夹具第 37 步新增关于页断言：默认隐藏占位、拖动期间保持隐藏、惯性停止后淡入、点击复位复位角度并淡出、再次拖动重新隐藏并在停止后出现。文档链接和 `git diff --check` 通过。

**未验证。** 尚未由维护者在真实浏览器人工核对关于页在浅色/深色下的最终间距与彩蛋观感、开发者图标和 kanadex 主页跳转，以及实际拖动手感；未运行远程 CI。没有提交 Git、重启开发服务器或修改 .env / 数据库。

**下一步（单一动作，人工闸门）。** 刷新现有页面打开 /settings/about，拖动标志后松手观察惯性停止时归位按钮淡入，点击重置后淡出，再拖动一次确认按钮再次隐藏并重新出现。

## 2026-12-15 非默认强调色色阶方向与标志外层包裹

**现象与根因。** 除默认海洋蓝外，其他强调色下自己发送的消息气泡在浅色模式变深、深色模式变浅，文字颜色却正常。根因是自造品牌色阶把低编号槽位做成浅色、高编号槽位做成深色，与 Fluent `brandWeb` 方向相反；Fluent 浅色主题的 `colorBrandBackground2` 取 brand[160]、深色主题取 brand[20]，于是气泡背景反色。关于页标志仍有明显的透明外层包裹，根因是 SVG 画布四边自带 6.25% 透明留白，而厚度切片铺满整个画布，比可见圆角标志大一圈；阴影使用固定深蓝色，在深色背景上几乎不可见。

**修复。** 新增强调色阶生成模块 [theme-ramp.ts](packages/frontend/src/theme-ramp.ts)，按 Fluent 方向生成：低槽深、高槽浅，基准色位于 80 槽位；[theme.tsx](packages/frontend/src/theme.tsx) 默认海洋蓝继续直接使用 `webLightTheme` / `webDarkTheme`。新增 [theme-ramp.test.ts](packages/frontend/test/theme-ramp.test.ts) 用亮度断言锁定 10 < 80 < 160 的方向，并检查浅色背景足够浅、深色背景足够深。关于页标志的 24 层厚度切片内缩 6.25% 并与可见圆角轮廓使用相同圆角，移除背板和内部核心层；玻璃高光留在原标志表面，投影改用绑定品牌色的渐变，在浅深主题都可见。同步更新离线原型与文档约束。

**验证。** `node --test --test-isolation=none packages/frontend/test/theme-ramp.test.ts packages/frontend/test/scroll-resume.test.ts` 5 项通过；在 WSL `Ubuntu-a10` 运行 `pnpm run test:local` 最终退出码 0，前端构建成功（约 8.36 秒），离线套件 241 项通过，隔离 MySQL、Redis、Edge 集成 3 项通过（约 43.25 秒）。用本机 Edge 查看离线原型关于页浅色与深色截图，确认标志无外层玻璃壳、表面有高光、深色模式下投影可见；浏览器夹具第 37 步验证标志 24 层切片、舞台边缘拖动仍可旋转。

**未验证。** 尚未在真实登录页面手动切换紫色、青色、莓果红等非默认强调色并核对浅深模式下自己发送气泡的对比度；关于页在真实应用中的最终观感仍需维护者确认；未运行远程 CI。没有提交 Git、重启开发服务器或修改 .env / 数据库。

**下一步（单一动作，人工闸门）。** 刷新已运行页面，在个性化里切换一个非默认强调色，分别查看浅色和深色模式下的自己消息气泡，再打开关于页切换深浅模式确认玻璃标志没有外层包裹且高光与阴影可见。

## 2026-12-15 设置缓存续航、侧栏对齐、默认主题与玻璃标志

**现象与根因。** 切换顶层 Tab 再回设置缓存页时列表回到顶部，因为缓存内容页没有接入 `tabResume`；设置侧栏拖拽用 5px 网格列和 `col-resize`，与消息列表的 1px 边框加 9px 覆盖热区不一致；退出区高度被弹性布局压缩且未与外壳账户区共用高度，上边框错开 20px；设置页用户名多出 `@` 前缀；默认主题走了自造品牌色阶，导致自己发送的消息气泡配色变化；3D 标志增加边框、焦点外框和不够干净的侧面。

**修复。** 新增共用 [scroll-resume.ts](packages/frontend/src/scroll-resume.ts)，文件页和设置缓存页共用同一套锚点快照；缓存内容页保存页码、清理范围和首条可见缓存卡片并在返回后恢复。设置侧栏拖拽改为与消息列表相同的覆盖式 9px 热区、`ew-resize`，底栏与外壳账户区共用 `accountBarHeight` 并禁止被压缩。设置页用户名改为普通小字且去掉 `@`。默认强调色直接使用 `webLightTheme` / `webDarkTheme`，只有其他强调色才从选中色派生 Fluent 品牌色阶。关于页标志重新用 30 层 1px 切片表达厚度，正面保留原标志并叠加玻璃高光，移除边框、描边和拖动/焦点外框，整个舞台可拖动旋转。相关规则写入设置文档、缓存文档、原型说明和本地前端纪律。

**验证。** 在 WSL `Ubuntu-a10` 运行 `pnpm run test:local` 最终退出码 0：前端构建成功，离线套件 240 项通过（含新增 scroll-resume 测试），隔离 MySQL、Redis、Edge 集成 3 项通过（约 44.86 秒）。浏览器夹具第 37 步验证设置缓存滚动恢复、用户名无 `@`、底栏与账户区对齐、拖拽指针为 `ew-resize`、玻璃标志 30 层切片以及从舞台边缘拖动改变旋转角。曾出现两个失败并修复：设置底栏 `flexShrink` 压缩 20px、夹具点击“本地缓存”命中设置导航与页面层级两个同名链接，均已修正后复跑通过。文档相对链接与 `git diff --check` 通过。

**未验证。** 仍需维护者在真实浏览器人工确认默认消息气泡配色、其他强调色下的气泡对比度、关于页整体观感和玻璃高光；未运行远程 CI。没有重启开发服务器，没有提交 Git，也没有修改 .env 或数据库结构。

**下一步（单一动作，人工闸门）。** 刷新现有页面，打开 /settings/data/cache-content 滚动后切到文件页再切回，再打开 /settings/about 拖动标志，核对位置恢复、侧栏线对齐、默认气泡颜色和玻璃观感。

## 2026-12-15 设置子页过渡、缓存预览与布局修正

**现象与根因。** 设置子页切换时整页（含左侧导航）参与淡入淡出，并出现新子页先渲染再播动画；根因是应用级 `PageTransition` 使用完整 `/settings/...` 路径，设置页内部没有独立的内容区过渡。安全概述页与指纹详情页重复展示当前设备卡片；关于页说明和开发者顺序未按维护者最终要求；设置正文缩在左侧未居中；缓存内容页只列元数据、没有解密缩略图和内存 Blob 复用，清理范围 Field 与按钮基线错位。

**修复。** 应用外壳对 `/settings` 使用稳定过渡路径，设置页内部用 `PageTransition` 只包裹右侧内容区，左侧导航和外壳保持挂载。设置正文改为 960 px 最大宽度并水平居中。指纹详情页只保留服务器公钥指纹与清除入口。关于页说明改为「CloseChat 是面向开发者的自部署私聊服务」，开发者顺序改为 kanadex、xfy2412、ddddqe2。缓存内容页复用文件页的 `ImageFrame` / `ImageViewer`，先重新申请服务器票据，再经共享 `MediaScheduler` 内存 Blob 缓存解密预览，按最近使用时间分页（每页 24 项），切换页面不会为设置页另建解密路径。清理工具栏改用 `align-items: flex-end` 的弹性工具栏，移除 Field 基线错位。相关约束写入 [设置文档](docs/settings/SETTINGS-AND-PERSONALIZATION.md)、[缓存文档](docs/media/ENCRYPTED-MEDIA-CACHE.md)、[原型说明](dev/ui/README.md) 和本地前端纪律。

**验证。** 在 WSL `Ubuntu-a10` 上运行 `pnpm run test:local`（最终一次完整门禁）退出码 0：前端生产构建成功，离线套件 236 项通过，隔离 MySQL、Redis、Edge 集成 3 项通过（约 43.33 秒）；浏览器夹具第 36 步确认整页刷新后重新申请票据但密文对象请求为零。首次门禁只发现旧夹具布局期望缺少新增的 `settingsPaneWidth`，已补为 252 后复跑通过。前端与 API/WS 类型检查通过；文档相对链接与 `git diff --check` 通过。

**未验证。** 尚未由维护者在真实浏览器人工核对设置子页渐变是否只作用于右侧内容区、960 px 居中、缓存缩略图分页与内存复用、清理工具栏对齐、关于页顺序和文案，以及 320/600/960 宽度和减弱动效；未运行远程 CI。本轮没有启动或重启开发服务器，没有修改 .env 或数据库结构，没有提交 Git。

**下一步（单一动作，人工闸门）。** 刷新已运行的开发页面，打开 /settings，切换到缓存内容与关于页面，核对子页过渡、居中、缩略图分页、清理按钮对齐和开发者顺序。

## 2026-12-14 加密持久缓存、设置分层与关于页面

**现象与需求。** 整页刷新后图片只能重新下载，内存缓存没有持久层；设置页只有一屏资料与隐私，缺少账户概览、独立编辑与指纹详情、本地缓存管理、可视个性化与关于页面。要求保持内存缓存职责不变，新增跨刷新加密缓存，并让设置、个性化、关于和 CI 夹具都能交付。

**实现。** 新增 [media-cache.ts](packages/frontend/src/media-cache.ts)：IndexedDB 分为密钥、元数据和密文仓库，按 accountId:deviceId 作用域使用不可导出 AES-GCM 密钥保存 WebP 密文；256 MiB / 4096 项有界 LRU，摘要变化、损坏、篡改、退出或账号切换会清理对应条目。api.image 在服务器票据校验后先查持久缓存，命中时不下载密文，未命中下载并解密后加密落盘；内存调度器仍负责并发与票据限流。设置页重构为桌面可拖拽左栏、移动分层标题导航，新增资料概要/编辑、隐私、安全与指纹、本地缓存内容与按 7/30 天清理、个性化主题卡片与六种强调色；关于页使用本地版本、技术栈、固定顺序的三位开发者本地头像与可拖动 3D 标志。新增设置原型与文档：[加密媒体持久缓存](docs/media/ENCRYPTED-MEDIA-CACHE.md)、[设置、个性化与关于页面](docs/settings/SETTINGS-AND-PERSONALIZATION.md)。

**验证。** 前端 tsc 退出码 0；API 与 WS tsc 退出码 0；相关离线批次（媒体、前端、路由、队列等）72 项通过；缓存配额重试改动后复跑路由、缓存与布局偏好 15 项通过，其中缓存专项 7 项、路由 5 项、布局偏好 3 项。文档相对链接全部解析，git diff --check 通过。既有对象存储到本地降级路径经只读核对，现有媒体测试覆盖本地回退、旧位置读取和分片规划。

**未验证。** 未运行完整 pnpm check 或隔离 test:integration（当前沙箱禁止 pnpm/Node 子进程）；新增浏览器夹具断言（刷新后重新取票但零密文重下载）已插入但未在真实隔离服务执行。未在真实浏览器手动核对设置桌面与 320/600/960 布局、浅深主题、减弱动效、键盘焦点、缓存确认清理和 3D 拖动；未运行远程 CI。没有启动或重启维护者开发服务器，没有修改 .env、数据库结构或执行 DB 命令，没有提交 Git。

**下一步（单一动作，人工闸门）。** 刷新已运行的开发页面，打开 /settings，在桌面和 320 宽度核对设置列表、资料编辑、个性化切换与关于页 3D 拖动，并记录第一处问题或确认通过。

## 2026-12-14 全屏大图缓存与刷新边界

大图查看器 closes 后重新打开同一媒体此前会再次申请 original 票据。调度器现在把 preview（512 张 / 64 MiB）与 original（16 张 / 64 MiB）分桶缓存，大图命中后直接在页面内存复用，互不挤占；仍按设备密钥挂载，整页刷新、退出登录或额度淘汰后重新授权下载。

文档补充了页面刷新、持久化与失效边界，以及若未来引入加密持久化缓存时的测试要求；当前不将解密图片写入 localStorage、IndexedDB 或 Cache Storage。验证：媒体专项 18 项通过，前端门禁 47 项通过；隔离 MySQL、Redis、Edge 的 `pnpm run test:integration` 3 项通过（42.40 秒）；尚未验证真机全屏查看、整页刷新后重新授权和多账号浏览器切换。

## 2026-12-14 多页预览缓存扩容

列表加载多页后往回滚动，前一段能命中本地缓存，但更早页面的预览会重新申请票据。原因是设备密钥下的预览 Blob 缓存上限为 64 张、16 MiB，而文件列表每页最多 40 项，多页后较早预览会被 LRU 淘汰；离屏图片框又只保留 32 张、8 MiB，DOM 淘汰后只能重新取票。

本轮把调度器预览缓存上限提高到 512 张、64 MiB，保留有界 LRU 回收和离屏 DOM 回收机制；已加载页面在缓存额度内滚回直接复用 Blob，不重新请求票据。新增超过旧 64 张上限的回归测试，验证第 1 张预览在加载 100 张后仍不会重新下载。

验证：`node --test tests/s0/media.test.ts` 17 项通过；`pnpm run check:frontend` 42 项通过。隔离 MySQL、Redis、Edge 的 `pnpm run test:integration` 3 项通过（41.44 秒），覆盖浏览器集成回归；尚未真机核对多页滚动及超过 512 张/64 MiB 时的淘汰表现。

## 2026-12-14 桌面点击发送按钮上方空白聚焦输入区

**现象。** 桌面端底栏是「编辑区 | 右侧按钮列」的网格，发送按钮贴在右列底部，上方是空白网格区域；点那里命中的是底栏容器而不是编辑区，焦点不进去，容易被当成输入区的一部分。

**修复。** `ChatComposer` 在底栏 `onClick` 上兜底：桌面端且点击目标不是编辑区、按钮/链接/输入框/菜单项/分栏拖柄时，聚焦编辑区并恢复之前的选区（`savedRange`）。移动端不改变。

**验证。** 前端类型检查与离线测试通过；浏览器夹具在「发送方式下拉专项」后新增「输入区空白点击专项」——先让编辑区失焦，再点击发送按钮上方空白，断言焦点回到编辑区。维护者于 2026-12-15 在 Windows Edge 经 `dev:frontend` 代理手测通过：点击发送按钮上方空白，焦点回到输入区。

**未验证。** 浏览器夹具断言本身未在本机运行（待集成/CI）；移动端未改未测。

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
