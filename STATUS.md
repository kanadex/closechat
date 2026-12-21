# 当前交接

最新一轮写在最前，往下是更早的轮次，判据以最新一轮的证据为准。

## 2026-12-21 表情选择器、动画表情、文件页日期与登录提示

- **现象**　桌面表情弹层首次打开及重开有停顿，两端不能保持页签，普通图片与账号表情在摘要中无法区分。窄屏文件页滚动时日期条上沿露出卡片。另有旧版在入口返回 HTML 403 时提示账号无权限。
- **根因**　原网格将未解码的按钮挤入自动行高，观察器对过多行发起请求，且每张图各自创建组件和进度指示。旧目录缺少透明轮廓，物化附件缺少展示用途。日期背景未覆盖整条滚动区域。满库滚到末尾时遮罩可能截获表头点击。原登录错误处理把未识别的 403 统一解释为没有权限。
- **修复**　[统一输入面板](docs/ui/DESKTOP-COMPOSER-AND-MOBILE-MESSAGE-ACTIONS.md#桌面弹层与本机页签)保留标准动画与模糊，本机只记住符号或 GIF。按行预留尺寸，只在视野附近挂载，异步解码并用[加密轮廓](docs/media/STICKERS.md#轮廓骨架屏)显示 Fluent 扫光。账号表情物化后按“动画表情”显示，转发、引用、查看器和文件页区分同一内容的两种用途。[日期条](docs/media/CLOUD-FILES.md#文件导航与卡片)覆盖两侧和上沿取整缝隙。表头与滚动区隔离，遮罩不接收指针。[登录拒绝](docs/settings/LOGIN-DEVICES.md#登录请求被拒绝的定位)按登录、公钥读取、设备握手和资料读取分别反馈，不向页面转交拒绝正文，未改账号和授权策略。
- **验证**　弹层遮罩与登录提示调整前，本地 `pnpm run check` 通过，含三包类型检查、16 项插件测试、366 项离线测试和双引擎 42 项浏览器契约。65 项专项均通过。合成百项目录中，Edge 四次打开的预览调用合计从 100 降至 24，两个队列仍可同时发起 8 个预览和 2 个动图请求。最后两项改动后，前端和 API 类型检查、9 项认证与反馈测试、16 项本地隔离集成通过。浏览器完成 109 步，覆盖拒绝页、满库滚动和关闭。维护者刷新桌面开发页面后确认表情弹层弹出和加载流畅，滚动后能正常关闭。维护者核对旧部署的同一条登录 POST，SamWAF 记录阻止，命中扫描工具。
- **未验证**　旧表情缺少透明轮廓时仅按比例占位。无头图形驱动冷开和 WebKit 多图就绪耗时仍有波动。未验证真机键盘、移动端回复和图片落点的真机观感、隔离 MinIO、远端 CI 和发布。未同步部署库，未重启开发服务。扫描工具的具体命中特征和调整后登录未验证，未修改线上防护。
- **下一步**　在受影响的 Windows 上用干净的浏览器配置复测一次登录并比对同一请求的入口处置。

## 2026-12-21 移动回复和图片的发送落点

- **现象**　回复对方或发送图片，气泡过渡终点偏高，发送转圈消失时引文闪动。
- **根因**　旧版测量时引用栏和待发图片还在占高。回执先到时只剩本地引用链接，设备回推尚未恢复预览。旧门禁只有短句轨迹和节点复用检查。
- **修复**　[落点测量](docs/ui/DESKTOP-COMPOSER-AND-MOBILE-MESSAGE-ACTIONS.md#引用和图片的落点)等同一客户端消息的本地行与底栏布局都准备好。选图复用尺寸探测。[引用预览](docs/chat/MESSAGE-OUTBOX-AND-UPLOAD-QUEUE.md#从回执到消息回推)在本地确认阶段仍按当前窗口计算，收到正式投影后停止补全。
- **验证**　工作区与前端、API 类型检查通过。49 项离线专项、双引擎 42 项浏览器契约通过。合成布局中旧版上偏约 36、91、127 像素，修复后偏差至多约 0.1 像素。隔离集成 16 项通过，浏览器 108 步。第 99 步追加回复、横图和竖图加文字回复，239 毫秒边界至静止的最大差值约 0.16 CSS 像素，落位、回执与回推后三次测量一致，未发现引文丢失或节点替换。
- **未验证**　维护者浏览器的回复、图片与表情面板性能待复核。未运行真机键盘、远端 CI、MinIO 或发布流程，未同步部署库、重启开发服务或撤销已有改动。
- **下一步**　在已运行的窄屏会话中实测回复、发图及转圈结束时的气泡和引文连续性。

## 2026-12-21 移动表情面板的首次打开与滚动

- **现象**　点击表情按钮后面板迟到，快速滑动时字符和账号表情预览跟不上滚动。
- **根因**　首次打开一次创建 744 个按钮，滚动回调反复读标题位置，初次绘制系统彩色字符开销较大。账号表情逐格观察，进入可见区后才取预览，离开就释放显示 URL。
- **修复**　[表情符号](docs/ui/DESKTOP-COMPOSER-AND-MOBILE-MESSAGE-ACTIONS.md#表情符号的排版和绘制)保留全表高度、按可见行挂载，快滑时沿移动方向补行。可用时由本地 Worker 分批绘制内置字符，保留原生字符路径。[账号表情](docs/media/STICKERS.md#预览调度)共用观察器，滚动范围上下 160 像素内可预取静态缩略图，符合条件的 GIF 进入视野后才加载原件。保留原输入、键盘、发送和图片按钮动画。
- **验证**　前端与 API 类型、工作区及 27 项媒体专项通过。390 像素宽的隔离组件对照中，首屏按钮由 744 个降到 63 个。Edge 与 WebKit 的分段滚动均覆盖 744 个候选，峰值 180 个按钮，未检出整屏空白。 `pnpm run test:local -- --skip-offline` 通过 16 项集成，浏览器 108 步。第 95 步确认临近行只取静态图，第 98 步检查正式图集、快滑、分类、搜索、组合退格和库内发送，第 99 步复核气泡衔接。
- **未验证**　隔离样本无法代表实体手机的帧率和内存占用，维护者浏览器的连续快滑观感待核对。未执行远端 CI、发布或数据库同步，未重启开发服务，未撤销已有改动。
- **下一步**　维护者在已有开发页刷新窄屏好友会话，打开表情后快速滑到底再滑回，核对首屏等待和滑动中是否出现空白。

## 2026-12-21 移动端选图按钮与发送气泡衔接

- **现象**　窄屏空草稿的图片按钮比相邻笑脸小。发送短句时看得到文字移动，气泡底色到历史区域才出现。
- **根因**　选图按钮虽为 40 像素，Fluent 默认槽内的图形只占 14 像素。原发送过渡用临时文字层和已排好的气泡交替显隐，忽略了录屏中气泡从栏内显色、收拢、穿过上沿的过程。
- **修复**　移动端使用 28 像素图标槽和对应规格的 Fluent 图片图标，实际轮廓 22 像素，与 21 像素笑脸居中对齐。桌面不变。[发送过渡](docs/ui/DESKTOP-COMPOSER-AND-MOBILE-MESSAGE-ACTIONS.md#从输入框到气泡)保持列表占位，让同一条消息的实际气泡从正文起点收拢并上移。右缘稍后收回，头像和状态跟随落位。同步更新原型、采样夹具、文档和前置规范。
- **验证**　前端与 API 类型检查通过。首次隔离运行在逐条转发提示等待超时。对目标会话和来源消息按 ID、序号定位，点击前登记结果等待，随后两次隔离运行均通过。最新一轮两个引擎的 40 项原型契约和 16 项本地集成全部通过。浏览器 108 步，覆盖 320、548、600 像素宽的图形边界、六个时刻的气泡位置与可见性、回执复用和减少动态效果。已检查[合成会话取帧](docs/operations/03-POWERSHELL-AND-CI.md)，首帧正文与占位文字无重叠。维护者反馈窄屏浏览器的图片按钮和短句发送衔接均通过人工验收。
- **未验证**　实体手机输入法切换和快速连发尚未单独验证。未重启开发服务，未同步部署库，未运行远端流水线或发布流程，未撤销已有改动。
- **下一步**　按[验收表](docs/ui/DESKTOP-COMPOSER-AND-MOBILE-MESSAGE-ACTIONS.md#验收)在实体手机从表情面板切回系统键盘后连续发送两条短句，检查底栏位置与正文衔接。

## 2026-12-21 移动输入与气泡过渡、桌面双区拖图、账号表情和动图

- **现象**　窄屏笑脸落到输入行中央，键盘、面板与发送时的正文缺少连续过渡。桌面无法拖图或先编辑账号表情。GIF 随静图转码后只剩一帧。
- **根因**　图标定位参考了整行，列表排版没有输入文字的起点。表情点击只有物化直发路径。图片原件和预览均从同一帧重绘，读取端也按 WebP 处理。
- **修复**　[输入区](docs/ui/DESKTOP-COMPOSER-AND-MOBILE-MESSAGE-ACTIONS.md)按按钮定位，提供基础表情符号与 GIF 两栏、图标变形、键盘接力和 240 毫秒输入框到实际气泡的过渡。桌面底栏落图插入草稿，历史区落图确认后独立发送。[账号表情](docs/media/STICKERS.md)默认插入，桌面直发开关随账号同步。移动端点库内表情直接发送。[动图](docs/media/ANIMATED-IMAGES.md)分离多帧原图与静态预览，超过 1.5 MiB 且未缓存时等待手动下载。上传结果只接受设备封包。同步原型、协议、配置运维、插件与 CI 说明。
- **验证**　`pnpm run check` 通过环境、工作区、三包类型、16 项插件、359 项离线及两引擎合计 40 项浏览器契约。补充断言后重新检查 API 类型、工作区与媒体专项 35 项。`pnpm run test:local -- --skip-offline` 使用回环 MySQL、Redis 15 和 Edge，通过 16 项集成。首次构建聊天产物，扩展测试后复用，最终浏览器 107 步。第 95–98 步验证拖放与取消、跨页同步、动图刷新复用、320/548/600 像素几何、图标过渡事件、组合字符退格、库内 GIF 增删和正文轨迹。完整测试与脚本见[本地检查](docs/operations/03-POWERSHELL-AND-CI.md)。首轮类型导入与测试声明错误已修复，无撤销改动。
- **未验证**　实体设备真实键盘与连续发送的体感、维护者已有实例升级、CI 的 MinIO 和第三方桶、管理入口重建与发布制品。未同步部署库。旧库缺少 `users.desktop_sticker_direct` 时开关禁用，前后端应配套更新。
- **下一步**　维护者在已启动的开发服务刷新好友会话，按[窄屏验收表](docs/ui/DESKTOP-COMPOSER-AND-MOBILE-MESSAGE-ACTIONS.md#验收)核对真机键盘、图标和发送过渡。

## 2026-12-21 表情面板与临时授权的合并核对

- **现象**　表情面板和插件开发记录同时追加到本页开头。合并后临时查看图片的菜单和大图查看器也会提供收藏入口。
- **根因**　两个入口只检查图片和回调。服务端收藏仍要求普通读取权限，临时展示票据不授权创建持久副本。
- **修复**　保留两侧记录、表情面板和插件定位能力。两个收藏入口均检查消息的通用保护标记。普通图片保留收藏操作。
- **验证**　与合并前的差异比对，三个重叠文件的本地新增内容和远程表情记录均保留。`pnpm run check` 通过三包类型检查、16 项插件测试、354 项离线测试与 38 项浏览器契约。`pnpm run test:local -- --skip-offline` 通过 16 项，浏览器验证普通图片菜单可收藏，临时查看时菜单和大图均不提供收藏。
- **未验证**　未在用户的生产实例或实体设备上操作。
- **下一步**　在移动设备对比普通图片和临时显示图片的菜单与大图操作。

## 2026-12-21 插件设置页退场与中途返回

- **现象**　切换页签时已验证设置闪回口令表单，从上锁消息列表定位到聊天时消息气泡提前消失。
- **根因**　路由仍在显示上一个页面，装载器已将授权撤销通知同步发给该文档。列表也按实时地址提前卸载。
- **修复**　[设置文档退场](docs/plugin-loader/UI-SURFACES.md#设置文档退场)时立即停止桥接、丢弃本机票据并尝试关闭服务端授权。路由保留不可交互的旧文档及列表至淡出结束。中途返回重建文档，窗口失焦或页面隐藏时清除退场内容。同一设置文档内的子页沿用原有授权。
- **验证**　`pnpm run check` 通过三包类型检查、16 项插件测试、351 项离线测试与 38 项浏览器契约。`pnpm run test:local -- --skip-offline` 通过 16 项，约 285 秒。暂停实际退场动画时，浏览器检查了不可交互状态、授权关闭响应、保留的设置和消息气泡，以及中途返回重新验证。变更文档的 578 个相对链接均可解析，`git diff --check` 通过。
- **未验证**　未在实体手机或生产环境执行。没有用自动化结果代替人工视觉验收。
- **下一步**　在实体机上从插件设置快速切换页签再返回，检查退场画面和新授权边界。

## 2026-12-21 上锁消息列表与设置授权

- **现象**　菜单刚展开时无法临时解锁，切换列表、会话设置和全局设置有时重复要求验证。列表只显示短摘要，图文消息无法查看图片。
- **根因**　计数未返回与已确认零条共用禁用条件。旧短地址、默认地址与完整地址按不同页面处理，公用电脑还将 iframe 失焦当成切走窗口。摘要接口没有提供宿主只读气泡。在第一次接入原生气泡后，缺少图片打开动作仍使图片框不启动读取。
- **修复**　[插件](plugins/builtin/veil/docs/architecture/03-CONVERSATION-ACCESS.md)提供入口和范围，计数异步更新。预装插件自行声明旧地址，在同一设置文档内保留授权并串行轮换票据。顶层窗口报告失焦。[宿主桥](docs/plugin-loader/UI-SURFACES.md)新增原生列表接口，与最近删除共用日期、头像和只读气泡。图片按当前设置票据授权，定位回聊天时不转交票据。
- **验证**　`pnpm run check` 通过三包类型检查、16 项插件测试、351 项离线测试与 38 项浏览器契约。`pnpm run test:local -- --skip-offline` 通过 16 项，约 286 秒。隔离数据库验证其他账号及设置授权关闭后的图片请求被拒绝。浏览器覆盖旧短地址、面包屑、公用电脑失焦、缩略图和大图解码、列表与两级设置之间一次验证、会话筛选及定位后恢复遮蔽。变更文档的 574 个相对链接均可解析，`git diff --check` 通过。
- **未验证**　顶层窗口失焦使用浏览器模拟。未在实体机、生产环境或跨进程部署验收。
- **下一步**　在真实 Edge 公用电脑模式下对比点击会话选择器和切换系统窗口时的授权状态。

## 2026-12-21 插件权限审核与实时通知

- **现象**　托管插件升级后开关变灰，用户需要自己找到警告卡片。暂不处理和主动停用混在一起。只变更复核策略时也会重复下载原包。
- **根因**　旧决定仍缺少新增权限，界面又禁止操作开关。管理进程提交后等待聊天进程下次核对，客户端没有全局询问入口。缓存清理把暂停执行的资源一并删除。
- **修复**　[权限协议](docs/plugin-loader/PROTOCOL.md#授权与实时通知)区分管理端包审核、本机批准和[运行时申请](docs/plugin-loader/UI-SURFACES.md#运行期间请求权限)。注册表提交后通过 Redis 通知聊天进程，原有 WS 提醒客户端核对。暂缓保留入口，未批准不下载新版。复核期间可保留已验证的同摘要资源。本机记录按账号比较写入序号。会话列表支持撤回与按需再申请。
- **验证**　`pnpm run test:local -- --skip-offline` 通过 16 项，约 274 秒。隔离注册表拒绝缺失和错误审核摘要。浏览器在好友页收到升级提示，暂缓、重载、确认、重新提示后资源请求仍为两个不同版本各一次。隔离页验证撤回、取消、重新授权和未声明权限拒绝。`pnpm run check` 通过三包类型检查、16 项插件测试、351 项离线测试和 38 项浏览器契约。独立页面在 320、600、960 像素下复测授权、切换范围及分页。变更文档的 541 个相对链接均可解析，`git diff --check` 通过。
- **未验证**　完整联调构建后新增的消息锁授权按钮由插件独立浏览器用例覆盖。未在生产、真实多节点 Redis 故障、管理端人工点选及旧管理前端上验收。独立撤回仅覆盖会话列表。内置服务端包随制品升级仍需部署者审阅。
- **下一步**　在隔离环境中演练管理进程提交期间 Redis 断连和恢复后的目录一致性。

## 2026-12-21 消息锁 1.2.0，设置授权与跨页查看

- **现象**　Windows 登记和使用的选项不一致。会话设置和全局设置重复验证，聊天菜单只能看已载入消息，取消另一项操作时已显示的消息也被锁回去。
- **根因**　登记限制平台认证器，验证按站点已有凭据发起。菜单把历史窗口末尾的 100 条当作会话范围。两个设置入口分别挂载隔离文档，关闭弹窗与清除展示共用出口。
- **修复**　登记允许系统选择支持用户验证的认证器。按站点筛选，登记设备仅作引导。会话和全局共用一个受保护设置文档。新增 [消息集合协议](docs/plugin-loader/PROTOCOL.md#会话范围与管理页)，宿主按会话计数、限时读取、轮换设置票据并定位。插件提供 [设置与上锁消息页](plugins/builtin/veil/docs/architecture/03-CONVERSATION-ACCESS.md)。取消只清输入和交互，展示与弹窗各自维护失焦策略。升级需审阅新增集合权限，无表结构变更。
- **验证**　`pnpm run check` 通过 16 项插件测试、351 项离线测试和 38 项浏览器契约。`pnpm run test:local -- --skip-offline` 通过 16 项集成测试，用时约 295 秒。隔离 MySQL 核对 121 条同时间戳消息、跨页读取、单行撤销、跨会话和设备拒绝、站点与挑战用途。插件独立页面覆盖 320、600、960 像素下长预览和翻页。端到端浏览器夹具保留真实验证频率限制，单独的长消息场景等到下一窗口。
- **未验证**　弹窗与展示的失焦条件拆分后已重跑隔离集成，16 项通过。Windows Hello 真机、手机扫码、USB 密钥、真实同步提供方、旧版实体凭据和多实例切换待验。嵌套记录只显示卡片。未连接生产服务。
- **下一步**　在同一站点的两台设备上验收 Windows Hello 登记及同步后的跨设备验证。

## 2026-12-21 表情前端：面板、收藏、相册添加与物化发送

**现象。** 服务端表情库已经可用，但浏览器没有入口：输入区不能发送表情，消息图片不能收藏，也没有添加/删除表情的界面。

**实现。** 输入区图片按钮旁新增表情按钮与锚定面板（[sticker-panel.tsx](packages/frontend/src/pages/sticker-panel.tsx)）：打开时读取一次设备封包的账号表情库，预览经新增 `api.sticker` 下载并在本机解密，沿用 `MediaScheduler`；面板支持“添加表情”（[image-upload.ts](packages/frontend/src/image-upload.ts) 复用 WebP 编码与信封加密，新增 `prepareAndUploadSticker`）、上传进度、100 张计数、管理确认删除与加载失败重试。点击表情先调用 `POST /stickers/:id/materialize` 取回新媒体 ID，再通过新增的 `enqueue-media` 会话请求交给现有 outbox 发送（[outbox.ts](packages/frontend/src/outbox.ts)、[session-owner.ts](packages/frontend/src/session-owner.ts)、[session-channel.ts](packages/frontend/src/session-channel.ts)），不写输入草稿、不带文字或引用。消息“更多操作”与图片查看器工具栏新增“收藏为表情”（[message-list.tsx](packages/frontend/src/pages/message-list.tsx)、[chat-images.tsx](packages/frontend/src/pages/chat-images.tsx)、[chat-pane.tsx](packages/frontend/src/pages/chat-pane.tsx)）；[api.ts](packages/frontend/src/api.ts) 增加表情列表、收藏、上传、物化、删除、下载解密与错误码文案，429 冷却覆盖 `/stickers`。文档更新 [STICKERS.md](docs/media/STICKERS.md) 与[输入区文档](docs/ui/DESKTOP-COMPOSER-AND-MOBILE-MESSAGE-ACTIONS.md)。

**验证。** `pnpm run check` 通过：环境契约、工作区检查、三包类型检查、353 项离线测试与 19 项 Chromium 浏览器契约通过（WebKit 未安装而跳过）；新增离线测试覆盖表情 API 路径与载荷、表情票据直连/中转解密、`enqueueMedia` 直接进入发送队列。用 `dev:frontend` 代理连接 `https://closechat.geometryos.cn` 后在 Chromium 浏览器 MCP 中实测：一张测试 WebP 图片作为相册测试图上传成功（1/100，预览加载为 512px）；在输入框保留“草稿保留测试”时点击表情发送，草稿仍在，服务端确认 12:41 的 seq 1079 消息只有一张图片、无气泡（透明背景 0 内边距、无文字）；在两张图片的消息菜单点“收藏第 2 张为表情”后表情库变为 2（重复收藏不增加）；管理→确认删除后回到 1；390×780 触摸视口下面板宽 360、完整位于视口内，触发按钮 36×36。测试后已关闭代理与临时静态服务并清空测试草稿；账号保留 1 张测试表情，聊天中保留 12:41 的测试表情消息。

**未验证。** 图片查看器工具栏的“收藏为表情”按钮未单独点击（菜单入口已测）；跨设备实时刷新未做（打开面板才重新读取快照）；未跑远端 CI、WebKit/Safari 或真机触摸；未验证 S3 与本地两种存储后端下的表情上传，也未在无表情表结构同步的旧服务上验证失败提示。

**下一步（单一动作，人工闸门）。** 在真机或移动浏览器触摸环境中复测表情面板的打开、收藏与发送。

## 2026-12-20 路由返回、登录设备与插件移动视口

- **现象**　设置、好友、登录设备及插件切换后回到顶部，聊天主动重开却续读历史。Edge 设备模拟中口令框和操作区被截断。
- **首个失败与根因**　旧逻辑按 URL 复用位置，部分容器没接入，异步数据与临时验证页抢先消耗位置。退场页面也能立即读到新路径。最初移动夹具误从隐藏的聊天导航点击，修正操作路径后补测设备模拟。420 像素宽时，外框 396 × 347，沙箱只得到 198 × 174。仅放大外框后按钮可点击，边缘仍未绘制。
- **修复**　[导航](docs/ui/CHAT-LIST-RENDERING.md)按访问编号区分返回与新开，切换前保存，旧画面保留原路由。登录设备重读快照后恢复排序与偏移。插件冷启动等待完整目录，后台同步保持列表。新增[临时画面尺寸通知](docs/plugin-development/HOST-API.md)，验证与正文分开恢复。宿主核对两端设备像素偏差，按需校正[沙箱绘制范围](docs/plugin-loader/UI-SURFACES.md)与横滑，维持独立授权撤销。
- **运行与验证**　`pnpm run check` 通过 16 项插件、350 项离线测试和 38 项浏览器契约。`pnpm run test:local -- --skip-offline` 通过 16 项隔离集成。覆盖好友返回、登录设备切换、聊天重开与重连、插件目录完整性、子页退场及返回、重新验证后的列表位置。Edge 模拟 320、390、420 像素宽，检查正文尺寸、操作行截图边缘、框内横滑和退出模拟后的清理。
- **未验证**　未跑远端 CI、MinIO 或真机 Safari、Android 浏览器。没有访问生产环境，根 README 保持原有改动。
- **下一步**　在真机 Safari 复测窄屏插件设置经子页返回和重新验证后的阅读位置。

## 2026-12-20 聊天重连保留阅读位置与旧登录核对

- **现象**　阅读历史时断开 WS，续连后短暂显示空记录，再回到最新一条。
- **首个失败与根因**　维护者在聊天页复现。宿主为了补查断线期间错过的可见性变化，对每批 `sync.response` 清空行并重新定位。列表从零行恢复时触发首次贴底。只追踪新序号会漏掉旧消息和远处引用的保护变化。
- **修复**　[时间线](docs/chat/MESSAGE-TIMELINE.md#断线补发与阅读位置)原地合并补发、删除和恢复。网关在首批附带按账号查询、按设备封包的可见性标记。保留阅读窗口，解除遮挡时重新请求相应投影。没有修改登录策略、插件业务或数据库结构。[旧版登录说明](docs/settings/LOGIN-DEVICES.md#为什么更新-web-后仍然登录)列出凭据沿用、替代与吊销条件。
- **运行与验证**　两轮 `pnpm run check` 均通过 16 项插件、347 项离线、38 项浏览器契约。两轮 `pnpm run test:local -- --skip-offline` 各通过 16 项隔离集成。第二轮增加离线新消息，浏览器第 3 步通过两次断连、4401 续期、跨页引用遮挡与恢复、补发、原节点保留和偏移不超过 2 个 CSS 像素的检查。
- **未验证**　未跑远端 CI、MinIO、移动真机以及完整旧版本部署升级。未访问生产环境。旧服务端和超出标记上限的兼容分支只做了离线逻辑验证。
- **下一步**　在 iOS Safari 真机停留于历史中段，切到后台断网再恢复，核对原消息位置与新消息补发。

## 2026-12-20 受保护消息的回复与引用定位

- **现象**　原消息上锁后无法回复，已有回复丢失引用卡片，关闭客户端提供者后原气泡缩成一条窄边。
- **首个失败与根因**　维护者在聊天页面复现。数据库仍保留引用编号和快照，但写入校验拒绝保护目标，投递、搜索、临时查看和实时通知均删除引用头。旧单测甚至断言引用头应消失。空白气泡没有文字撑起行高。
- **修复**　[共享协议](packages/shared/src/protocol.ts)保留引用目标和发送者，遮住正文与图片提示。写入保留原有会话、好友和撤回约束。[时间线](packages/frontend/src/pages/chat-timeline.ts)按引用消息自己的序号重取可见快照。[引用卡片和编辑器](docs/chat/MESSAGE-TIMELINE.md#引用目标受保护时)复用提供者占位，停用时保留定位与回复。新待发草稿不保存引用正文。原有数据库结构和聊天记录无需迁移。
- **运行与验证**　`pnpm run check`、`pnpm --filter @closechat/api-server run typecheck` 和 `pnpm run test:local -- --skip-offline` 均退出 0。16 项插件测试、346 项离线测试、38 项浏览器契约通过。两轮隔离集成各通过 16 项。第二轮浏览器第 76、86、87 步覆盖草稿目标上锁、保护期间回复、停用后保留卡片、定位、空白气泡高度及再次回复。隔离 MySQL 另验两个账号可见性、搜索、移除保护与重新扫描。
- **未验证**　未跑远端 CI、MinIO 及真机人工验收。旧版加密草稿只在读取时过滤引用预览，未重写历史密文。未操作生产环境。
- **下一步**　在移动端真机复核跨页引用与锁定切换时的输入焦点。

## 2026-12-20 会话在线状态、并发登录与配置原文

- **现象**　上锁或解锁后会话标题变成「未知」。浏览器集成另有一次并发登录后等待引导页超时。整理部署示例时还误删了作者对直连和中继的解释及 README 的语气词。
- **根因**　插件触发摘要更新时遗漏了可见性查询，HTTP 投影又覆盖了已查询的状态。旧夹具给 HTTP 返回空状态，未核对标题。隔离 MySQL 另行复现了首次绑定与签发的索引间隙死锁。模板校验只能证明真源和模板一致，不能发现同步删改。
- **修复**　[会话契约](docs/chat/02-PRIVATE-CHAT-CONTRACT-AND-ACCEPTANCE.md)统一摘要可见性和逐设备封包，WS 同步与推送按状态所属方的共享选择返回。[设备绑定和签发](docs/settings/LOGIN-DEVICES.md)保留账号与设备行锁，针对下一次事务使用读已提交。恢复[配置真源](packages/api-server/src/config-schema.ts)的手写说明并重新生成模板，协作入口补充原文复核规则。
- **首个失败**　远端集成日志中 `chat.browser-fixture.ts` 等待「稍后再说，先进入聊天」10 秒超时，未记录登录响应。本地并发复现修复前 16 次绑定有 8 次死锁，16 次签发有 3 次死锁，修复后同规模均为 0 次。夹具在引导失败时仅输出固定接口名和状态码。
- **运行与验证**　`pnpm run env:example`、`pnpm run check:env`、`pnpm run check`、`pnpm run test:local -- --skip-offline` 均退出 0。16 项插件测试、344 项离线测试、38 项浏览器契约和 16 项本机隔离集成通过。浏览器第 76 步验证了真实对端断开前后上锁、临时查看、重新上锁和移除保护的标题状态。对照 `94bff49` 复核 53 行注释，仅泛化示例域名，35 项现行配置值与顺序不变，临时目录连续两次补齐保留手写备注和中继设置。
- **未验证**　未重跑远端 CI、MinIO 分支或维护者真机。原超时日志不足以确认死锁就是该次失败的唯一原因，也没有证据证明改写注释会导致登录超时。未操作生产环境。
- **下一步**　在远端 integration 作业复测并发首次登录，若再超时核对引导前各阶段的 HTTP 状态。

## 2026-12-20 部署方向进入日常设计评审

- **现象**　只强调发布前验收，容易把持续完善手动解压流程当成社区部署的最终方向。
- **根因**　兼容现有归档和减少未来用户手工操作缺少独立的判断标准。
- **修复**　前置第 16 章将原生一键安装、全局 CLI 与官方 Docker 部署列为当前设计依据，补充依赖、配置、运维、持久化和插件五类决策。归档维护单独记录。
- **验证**　对照[社区发布计划](docs/plans/COMMUNITY-RELEASE.md)核对两条主线的定位、依赖处理时机与索引引用。
- **未验证**　仅修订文档，未实现或运行原生安装器与官方镜像。
- **下一步**　梳理现有发布入口，标明可复用的依赖检查及归档专属的安装步骤。

## 2026-12-20 开源发布与部署验收纪律

- **现象**　原型验收与用户反馈规则分散，原生安装、Docker 部署和带数据升级缺少集中审查入口。
- **根因**　仅凭开发环境或单个平台的成功记录，无法证明社区用户能独立安装、升级和恢复。
- **修复**　本机前置文档合并界面与反馈判据，单列开源发布红线。仓库读者通过[社区发布计划](docs/plans/COMMUNITY-RELEASE.md)查看各交付路径及当前进度。
- **验证**　逐项对照合并前的 6 条界面检查、4 类反馈位置和 7 条浏览器验收用例。章节编号连续，旧文件名无残留引用，相关文档的相对链接可解析。
- **未验证**　本轮仅整理文档，未执行安装、升级、容器重建或数据恢复。
- **下一步**　按社区发布计划在隔离 Linux 环境复验预编译归档的首次安装。

## 2026-12-20 社区部署文档与实例配置边界

- **现象**　公开说明引用个人实例，模板、开发检查和数据库说明对布局与目标的要求不一致。源码、预编译归档和计划中的全局命令容易混用。
- **根因**　把单次部署经验写成通用要求，连接解析和工作区检查还绑定了同一库名。模板和媒体读取逻辑预置特定源站，建库示例混合了建库和通配授权。
- **修复**　README 和文档索引分开引导部署者与开发者。[社区发布计划](docs/plans/COMMUNITY-RELEASE.md)列明原生安装、容器、升级、诊断、恢复和插件兼容验收。更新协作要求、配置真源、建库示例和运维手册。升级前需明确原库名，使用对象存储的实例需核对原端点、区域与外显域名。示例 SQL 不再创建授权。
- **验证**　重新生成模板后，完整检查通过 16 项插件测试、341 项仓库测试和 38 项浏览器契约。在 Windows 独立打包并解压 Linux 格式归档，通过配置、并发安装、覆盖升级和失败退出测试。合成实例重复执行两次归档 `env:init`，既有库名、端口、用户和对象存储设置不变。公开文档相对链接和差异空白检查通过。
- **未验证**　本轮未在真实 Ubuntu、生产服务器、数据库或存储桶上操作，未执行数据库同步。全局 CLI 和官方镜像仍为计划。
- **下一步**　在隔离 Linux 环境按部署手册完成一次从空目录到登录和媒体回读的验收。

## 2026-12-20 发布包依赖命令速查

- **现象**　README 中难以直接找到两条生产依赖命令的用途与运行目录。
- **根因**　原说明仅在开发命令后的一段文字中列出命令，未明确区分源码与归档。
- **修复**　在 [README](README.md) 增加生产包依赖管理小节，列明按需安装、只读检查及 MCS 直接启动行为。
- **验证**　对照本地 Linux 和 Windows 发布目录的清单及入口文件，确认两条命令均为发布包专用。
- **未验证**　本轮仅改文档，未重新执行生产部署或完整测试。
- **下一步**　核对三个平台的归档工作流结果。

## 2026-12-20 生产包运维命令与升级补装

- **现象**　发布包找不到 `env:init`，保留旧安装覆盖升级后直接运行服务会缺少 `ip2region/node`。Windows 制作的 Linux 包中启动脚本也缺少执行权限。
- **根因**　打包重写 scripts 时漏掉配置工具，API 子目录沿用根目录相对路径，原启动脚本只判断 `node_modules` 是否存在，MCS 直接调用 Node 还会绕过脚本。Windows tar 从 NTFS 读不到 POSIX 执行位。
- **修复**　配置工具与声明一起编译，校验 12 条运维命令及入口。用构建依赖图和清单指纹驱动生产包按需安装，两项服务及运维入口共用安装锁。Windows 跨平台归档显式写入启动权限。两个发布工作流上传前均验证解压产物，见[部署步骤](docs/operations/07-UBUNTU-DEPLOYMENT.md)。
- **验证**　`pnpm run check` 通过，16 项插件测试、339 项仓库测试和 38 项浏览器契约通过。Windows ZIP 和本机 WSL Ubuntu x86_64 的 Linux tar.gz 用真实 pnpm 10.24.0 跑过独立解压、缺配置拒启、并发首启一次安装、保留旧安装新增 ip2region、丢失入口补装、普通重启跳过、锁文件不符拒绝和配置密钥保留。Linux 复测直接执行了两个 .sh 入口。
- **未验证**　macOS、远端 CI、ARM 和真实 MCS 服务。未连接生产服务器，未运行数据库同步。
- **下一步**　核对三个平台的归档工作流结果。

## 2026-12-20 登录设备时间、代理取址、排序和插件页滚动

- **现象**　设备卡片的最后在线早于登录，公网经反代和隧道访问时记录回环地址。设备排序使用原生下拉框。插件设置上下出现固定裁切区。
- **根因**　UTC 心跳按 MySQL 会话时区二次转换，登录排序字段混用本地与 UTC 日历值。到期比较也混入两种基准。两条入口在同一回环地址回源，旧服务只采信明确配置的 X-Real-IP，无法使用单跳 X-Forwarded-For。插件 iframe 在纵向 flex 容器中被压缩，形成内外双滚动。
- **修复**　[设备时间](docs/settings/LOGIN-DEVICES.md)按不滑动的固定期限还原签发毫秒，心跳取 UTC 纪元差。到期比较使用与存储一致的基准。列表默认最近在线优先，未记录排最后，切换复用日志来源的 ChoiceMenu。[三种代理模式](docs/operations/07-UBUNTU-DEPLOYMENT.md)按真实连接对端互斥，HTTP、WS、登录限速共用一个解析器。[插件设置页](docs/plugin-loader/UI-SURFACES.md)保留上报高度，由设置容器滚动。
- **验证**　隔离 MySQL 原心跳读法在东八区、西五区和 UTC 分别偏移 −28800、+18000 和 0 秒，新读法三组均差 0 毫秒。覆盖重登、续期、到期前后半小时、末跳 IPv6、伪造头和两路重连。桌面与窄屏检查弹层和设置底部留白。pnpm run check 通过插件 16 项、离线 339 项和浏览器契约 38 项，后端 5 个入口内存构建通过。隔离联调 pnpm run test:local -- --skip-offline 共 15 项通过，无跳过。
- **未验证**　只读核查了生产实例、代理日志及健康检查。未改生产配置、重启或部署，未读取生产业务数据。真实隧道到新版应用的请求头、手机实测及数据库时区曾被改动的旧记录尚未验证。
- **下一步**　部署新版后在受控的单跳代理环境下分别经两条入口登录和重连，核对设备卡片地址和时间。

## 2026-12-20 消息锁移除保护的对勾退场

- **现象**　移除保护时，旧动画先开锁再盖上对勾，最终画面与上锁确认相同。
- **根因**　两个确认片段都正向播放卡片入场，未把退笔、锁身放大和锁梁弹开分开计时。
- **修复**　[插件的移除保护片段](plugins/builtin/veil/src/client/bubble.ts)从完整对勾起步，反向播放卡片轨迹，原稿第 570 毫秒起放大闭锁，第 722 毫秒起正向开锁。[播放时长](plugins/builtin/veil/docs/interface/01-SETTINGS-AND-SHARED-COMPUTER.md#聊天动画与账号设置)约 2.16 秒。保留 0.77 倍速、主题色和提交成功后确认的规则。
- **验证**　原稿按 2 毫秒间隔取样 832 次，另核对实际输出的 261 帧，动态路径坐标最大误差小于 0.0005 个 SVG 单位。临时查看、重锁、上锁确认序列化后与改前逐帧一致。`pnpm run check` 通过，插件 16 项、离线 336 项、浏览器契约 38 项。`pnpm run test:local -- --skip-offline` 通过 14 项，覆盖同一条图片消息的四段反馈和移除保护的开锁末帧。
- **未验证**　未在真实 iPhone Safari 上检查流畅度，未执行生产部署。
- **下一步**　在 iPhone Safari 上从消息菜单移除保护，核对对勾退场、锁梁弹开与确认按钮的相对位置。

## 2026-12-20 登录设备去重、活动信息与退场

- **现象**　登录设备数超过账号限制，已退出的设备仍可能出现在列表中。换网后地址滞留，在线时间显示“现在”。关闭确认框时设备名消失，深色模式下确认按钮禁用后变黑，“当前设备”也呈黑块。
- **根因**　设备绑定和会话记录的基数不同，旧客户端可能保留多条未过期凭据。只过滤未撤销记录会让旧登录在较新登录退出时恢复有效。地址仅在登录时写入，发送心跳与断开连接也刷新时间。确认框依赖即刻清除的业务目标，Fluent 的按钮禁用规则在指针悬停时覆盖强调色。“当前设备”是独立的文字标识，单独使用了深色中性背景。
- **修复**　[登录设备](docs/settings/LOGIN-DEVICES.md)按照所有签发记录确定每个设备的最新登录，再判断权限。WS 每次通过鉴权时更新最近 IP、型号和最后在线，心跳收到回应后更新时间。时间线和时分秒复用聊天日历。[对话框](docs/ui/FEEDBACK-AND-ERROR-DISPLAY.md)保留展示数据至退出完成。设备卡片的操作使用主题强调色，“当前设备”只复用等待态的淡主题背景，设置页底部本机退出保留原样。
- **验证**　隔离库构造 17 条登录对应 10 台设备，撤销最新登录后剩 9 台，旧凭据仍失效。覆盖地址切换、满额回收、心跳推送、深色禁用色、桌面与 360 px 窄屏的当前设备标识底色、取消时的中间帧、设置页底部原样及远端退出。`pnpm run check` 通过，插件 15 项、离线 336 项、浏览器契约 38 项。`pnpm run test:local -- --skip-offline` 通过 14 项，无跳过。
- **未验证**　未在用户账号上执行踢出操作，未做 iOS 真机跨网、跨主机容灾与管理端双因素整链路验收。本轮无需新增数据库结构。
- **下一步**　在 iOS 真机切换 Wi-Fi 与蜂窝网络，核对重新连接后的地址、最后在线时间及设备总数。


## 2026-12-20 开发启动缺少登录设备列

- **现象**　`pnpm run dev` 启动失败，管理端报告结构缺项，聊天端同时出现 Vite 依赖扫描中断和反复重启。
- **根因**　只读计划仅缺 `chat_refresh_sessions.login_ip`、`last_seen_at` 两个可空列。聊天端在审查结构前开启依赖扫描，结构失败引发关闭，开发脚本将固定的结构错误当作临时故障。
- **修复**　两个入口共用必需结构判定并列出缺项，管理端失败时释放连接池。聊天端在校验后修复历史已读位，在监听前才启动 Vite。开发脚本识别专用退出码 78，首次启动停止重试，热重载时保留健康的另一端。见[开发启动说明](docs/operations/03-POWERSHELL-AND-CI.md)。
- **验证**　只读复查三角色均为 add=0、blockers=0。回放原计划识别两列。两个服务的 /health/live、页面入口及聊天主模块均返回 200。启动预览、API 类型检查和 pnpm run check 通过。
- **未验证**　没有在真实库重建缺列故障，未验证生产部署与真机登录。未代执行 db:sync。
- **下一步**　在隔离库对比同一开发脚本在迁移前后的冷启动行为。

## 2026-12-20 登录设备、双向翻页与插件跨版联调

- **现象**　触顶时继续滑动会越过一整页。后台恢复偶发误退登录、附件停在发送中。没有可实时撤销的登录列表。旧目录无法可靠判断兼容性，异常堆栈难以定位源码。
- **根因**　触摸取消被当作手指离开，历史行先插入，补偿和下一次滚动分离。短期令牌拒绝与登录撤销混用，上传领取和 WS 恢复缺少共同边界。设备登录、连接和账号在线缺少分层事件。历史内联目录里单个契约不兼容会中断整页，SDK 未保留映射。
- **修复**　[翻页](docs/ui/CHAT-LIST-RENDERING.md)等触摸、惯性和越界结束后按同一条消息提交，双向有加载指示。[登录设备](docs/settings/LOGIN-DEVICES.md)增加加密列表推送、定向退出、独立管理授权、续期与上传接管。新增可空 login_ip 和 last_seen_at，部署前审核数据库计划。[装载器](docs/plugin-loader/plan/03-EVIDENCE.md)新增历史矩阵、兼容项隔离、签名交替和缓存修复、双端程序源码位置。
- **验证**　pnpm run check 通过，334 项离线测试、15 项插件测试、38 项浏览器契约。pnpm run test:local -- --skip-offline 在 WSL 隔离夹具通过 13 项，含模拟触摸翻页、设备变化不额外发 GET、远端退出、握手拒绝和上传 401 恢复。pnpm run plugin:matrix 通过两代 Web 与服务端的四组目录、历史读写与插件拦截联调。构建与站内链接检查通过。
- **未验证**　iOS 真机手势、长时间真实挂起、管理端多进程全链路、旧生产库和原发布包、远端 CI 均未验证。未改业务库。[主设备](docs/plans/PRIMARY-DEVICE.md)和[第四阶段剩余项](docs/plugin-loader/plan/04-BACKLOG.md)继续保留。
- **下一步**　在 iPhone Safari 上连续慢拉、快速甩动并在请求途中反向滑动，录屏比对首条可见消息与分页请求。

## 2026-12-20 第四阶段目录降级、发布治理与插件异常栈

- 现象　缺少能力的客户端可能收到无法解析的目录。升级新增权限时缺少独立确认。两端异常只剩固定失败提示，管理端失败审计无法直接关联运行记录。
- 根因　公开接口混合清单与可执行资源，旧读取器严格拒绝 journal。QuickJS 错误句柄在保留调用位置前释放，线程和隔离界面没有传回有效帧。管理失败另建请求号。
- 修复　按[协议](docs/plugin-loader/PROTOCOL.md#能力协商与资源下载)拆分索引与资源，增加能力降级、增权同意和再提示、来源固定与签名撤销。接入服务发现、命令线程、任务撤销、升级结构检查和分段桶。按[插件文件位置](docs/plugin-loader/README.md#从异常定位插件代码)记录有界来宾栈。消息锁只在自身清单标出可选槽位，动画偏好沿用账号文档。范围见[十五项台账](docs/plugin-loader/plan/04-BACKLOG.md#四分发治理平台与运维)。
- 验证　`pnpm run check` 通过 329 项离线测试、15 项插件测试与 38 项浏览器契约。`pnpm run test:local -- --skip-offline` 通过 12 项隔离测试。另通过 1.0.0 公开目录读取器回放及 `node scripts/build/build-server.mjs --check` 内存构建。 [逐轮证据](docs/plugin-loader/plan/03-EVIDENCE.md)保留旧解析器首轮失败和修复记录。
- 未验证　历史客户端与旧版完整服务、原生端、远端 CI、真机人工验收、生产迁移恢复、跨进程容灾、容量长跑和完整 TypeScript 源映射未验证。自动更新、交互式管理页、全站媒体驱动和市场尚未实现。
- 下一步　用上一版浏览器制品与隔离服务执行 [4.1 跨版本目录联调](docs/plugin-loader/plan/02-STAGES.md)。

## 2026-12-20 第三方保护工程与消息锁在场展示

- 现象　原有异名测试仍借用内置程序，外部作者从新建到恢复缺少完整演练。自动规则命中后，即使正在看会话也只能再次验证。
- 根因　工程导出、SDK 夹具、引擎验证和安装升级各自运行。浏览器测试预设了设置操作名，编译器向宿主查找依赖。持久保护没有区分已经在场的页面和后来打开的页面。
- 修复　[第 0 步](docs/plugin-loader/plan/04-BACKLOG.md)增加空目录生成、签收箱、版本报告和归档恢复。引擎和 SDK 升到 1.1.0。消息锁用[通用在场授权](docs/plugin-loader/PROTOCOL.md#在场授权)实现会话覆盖、离开和闲置上锁。入库立即保护，断线后服务端独立截止。先在旧宿主核查精确锁定 1.0.0 的外部包及上一版。
- 验证　`pnpm run check` 通过 320 项离线测试、15 项插件测试和 38 项浏览器契约。签收箱和消息锁独立构建及 320、600、960 像素隔离界面通过，字数助手与签收箱用新旧解析器对照。`pnpm run test:local -- --skip-offline` 通过 12 项隔离测试，含浏览器发送新命中、当前可见、重进遮蔽及非好友拒发。 详见[逐轮记录](docs/plugin-loader/plan/03-EVIDENCE.md)。
- 未验证　旧版完整服务、生产备份恢复、进程强杀、真机休眠、多实例撤权、远端 CI 和人工验收未验证。
- 下一步　按 4.1 用新旧客户端两套能力声明验证目录降级。

## 2026-12-20 聊天阅读锚点、插件交互退场与分端运行日志

- 现象　长消息收起后阅读位置偏移，口令弹窗退场时缺少内容。普通行悬停出现锁头，反馈和请求串行，隔离页偶发白闪。运行日志缺乏可核对的结果。
- 根因　可见性通知重置分页窗口，旧补偿只处理行数增加。对话框布局声明和输入一起清除。场景计算、主题握手、实际装载和事务日志缺少对应的生命周期控制。
- 修复　[聊天列表](docs/ui/CHAT-LIST-RENDERING.md)按真实行高和下方存活行校正。宿主立即清除输入，退场结束释放界面声明。插件只为受保护行提供底边按钮，最终提交与动效并行，回执等待双方完成。隔离页应用主题后显示。补齐[分端事件表](docs/plugin-loader/README.md#事件对照)、命令和授权结果关联、调度及回滚记录。
- 验证　[本轮证据](docs/plugin-loader/plan/03-EVIDENCE.md)记录插件 13 项、离线 318 项、双引擎契约 38 项、隔离联调 11 项通过。独立导出 8 项和三档页面通过。长消息上锁、临时展示、重新遮蔽、撤回与删除均量测下方行位置。
- 未验证　真机触摸回弹、GPU 帧率和闪白逐帧检查、实际 Windows Hello、管理端权限与日志长跑、生产升级和远端 CI。后续阶段按[台账](docs/plugin-loader/plan/04-BACKLOG.md)保留。
- 下一步　建立新旧两种客户端的能力协商目录夹具，验证缺少交互协议时仍保持服务端遮蔽。

## 2026-12-20 消息锁四段反馈、设置系统验证与插件弹窗原点

- 现象　设置只能输入口令，聊天动效无法表达原稿的四种状态，异步和跨框对话框偏离触发按钮。插件推进计划与开发手册分散。
- 根因　原有反馈只支持短图层，设置桥缺少专用断言用途，全局点击原点会过期或无法跨框。联调还发现连续验证耗尽同一操作预算。
- 修复　作者工程按原稿提供 0.77 倍速轨迹和成功回执，宿主渲染受限场景并保留弹窗原点。设置与聊天分别申请挑战，通行密钥和口令分组限流。计划并入[插件装载器](docs/plugin-loader/plan/README.md)，保留原开发与插件手册，补齐[六阶段验收](docs/plugin-loader/plan/02-STAGES.md)与[需求台账](docs/plugin-loader/plan/04-BACKLOG.md)。
- 验证　[本轮证据](docs/plugin-loader/plan/03-EVIDENCE.md)记录插件 13 项、离线 316 项、浏览器契约 38 项、隔离联调 11 项通过。独立导出 8 项和三档界面通过。四段原稿对照共 491 个时刻，最大几何数值差约 0.0005。
- 未验证　真实 Windows Hello、移动平台认证器、触屏与读屏、远端 CI、存量部署和多实例撤销。采样不代表逐像素一致。后续阶段仍有未实现项目。
- 下一步　建立新旧两种客户端声明的目录夹具，验证不支持交互时保护仍然生效。

## 2026-12-20 插件装载器与消息锁前三阶段

- 现象　更名保护操作或账号表、去掉聊天顶栏、给保护程序增加普通命令都会遇到固定假设。普通插件也无法定义相同的聊天交互。
- 根因　共享类型和聊天宿主固定了业务字段与操作，清单将保护、普通服务和界面槽位捆绑。
- 修复　由插件维护规则、状态机、动作、提示与验证交互。宿主校验 access、服务权限、凭据和消息归属，密封表不进入普通数据桥。提供[交互回调与迁移指南](docs/plugin-development/CHAT-INTERACTIONS.md)。另见[进度](docs/plugin-loader/plan/01-STATUS.md)与[完整台账](docs/plugin-loader/plan/04-BACKLOG.md)。
- 验证　[本轮证据](docs/plugin-loader/plan/03-EVIDENCE.md)记录完整门禁通过，插件 12 项、离线 314 项、浏览器契约 38 项，隔离联调 11 项。独立导出 7 项及三档界面通过。未对业务库执行结构同步。
- 未验证　远端 CI、旧第三方包迁移、真实 Windows Hello 与移动端、多实例撤权。旧版保护包需要适配新清单后重编。保留原设置地址兼容跳转。
- 下一步　用新旧客户端目录夹具验证能力协商与保护界面的降级。

## 2026-12-20 插件权限、设置导航与消息临时查看

**现象。** 聊天进入本会话设置后容易回到错误页面或丢失阅读位置。敏感操作反复索要口令。通行密钥失败原因不清。已保护的图片在验证后只剩类型文字。旧附件扫描、插件对象存储和独立工程门禁有缺口。

**根因。** 会话和全局设置共用返回目标，子页状态与宿主导航脱节。临时查看把插件的文字摘要当作了消息内容，取图链路没有本次验证的授权范围。历史扫描的同名匹配函数丢失附件信息。浏览器安全上下文与凭据域校验被混为一谈。根工程原先只编译内置插件，漏掉独立工程才会报告的类型错误。

**修复与变更。**

- [装载器](docs/plugin-loader/README.md)提供会话作用域路由、子页返回、进度、顶栏菜单、会话选择、声明式气泡与受限反馈。聊天按可见消息和相对偏移恢复。转发支持预览、留言与退出动效。调色板和消息锁独立打包，工程各自维护浏览器步骤，增加内置工程类型门禁。
- [消息锁设置](plugins/builtin/veil/docs/interface/01-SETTINGS-AND-SHARED-COMPUTER.md)使用可撤销、逐次轮换的设置授权。口令重置与立即上锁通过顶栏菜单进入。WebAuthn 允许浏览器尝试安全上下文中的 IP，校验部署来源、挑战、RP ID 与签名。Edge 在回环 IP 返回无效域名，开发入口优先显示 localhost。登记页可通过受限的 `passkey.openLocal()` 切换同端口的 localhost。仅续接规范设置路径与子页，独立登录及首次引导后仍需解锁设置。
- [附件流程](plugins/builtin/veil/docs/architecture/02-MESSAGE-LOCKING-AND-RECEIVE-FLOW.md)复用设备封包、消息行、缩略图、原图、取票及缓存校验。临时图不进入共享明文缓存和持久层。首张取票中断时仅补一个请求，等待者在发起下载前重查冷却。上锁仅给出空正文与提供者标识，提示、锁头和动画声明由插件提供。修正历史扫描类型条件，支持按游标续扫。
- [对象桶](docs/plugin-development/OBJECTS.md)提供私有配额、版本、分段、回滚与跨插件服务。声明的桶表需管理员核对计划并显式同步。未对业务库执行同步。

**验证。** `pnpm run check` 通过，包括插件测试 11 项、离线测试 312 项和 Chromium / WebKit 契约 38 项。两个插件独立导出、检查及三档宽度的模拟宿主测试通过。`pnpm run test:local -- --skip-offline` 在隔离库通过 11 项。Edge 虚拟认证器覆盖回环 IP 切换、独立登录与引导、登记、签名断言、普通气泡样式、解码缩略图和原图、重锁及停用插件后的隐藏。使用真实账号配置或硬件不在这次自动测试的范围内。

**未验证。** 未在维护者实际浏览器配置、Windows Hello 真机、远端 CI、生产多实例与真实远端对象桶上验收。服务端仍能解密。临时查看授权在单个进程内有效。尚无合并记录正文临时展开、任意文件上传与预览、逐条独立加密、延迟上锁和手机审批。其他装载器边界见能力表。

**下一步。** 在维护者的真实系统认证器上复核登记、查看图片与超时重锁。

## 2026-12-18 插件包改为 ccplug 归档案

**现象。** SDK 之前把清单、README、程序字符串和界面 HTML 全部塞进 `closechat.plugin.json`，安装器也只接收这个单文件。它更像开发期中间产物，无法作为真正可归档、可分发、可核对内容的插件包；界面资源也没有作为包内文件出现。

**根因。** 包文件层没有独立格式，`PluginPackageStore` 和浏览器安装器都直接读写单个 JSON；发布脚本、CI 与测试夹具因此把 JSON 当成插件包。

**修复与变更。**

1. 新增 [package-file.ts](packages/plugin-loader/package-file.ts)：定义存储模式 ZIP 格式 `.ccplug`，包含 `closechat.package.json` 格式标识、`manifest.json`、`README.md`、按需的 `client.js` / `server.js` 与每个界面入口 HTML。读写校验 ZIP 签名、CRC32、UTF-8 文件名、路径逃逸、加密/压缩方法、条目数量、单文件与总大小，拒绝未知文件；解包后还原完整 `Bundle` 再走原 `parseBundle`。
2. [SDK](plugins/sdk/cli.mjs) 输出 `dist/closechat.plugin.ccplug` 与覆盖归档字节的 `dist/sha256.json`，不再生成单 JSON 安装包；`.ccplug` 归档保持确定性条目顺序，安装包体积上限 384 KiB，归一化 Bundle 上限 262144 字节。
3. [服务端包存储](packages/api-server/src/plugins/store.ts)改为落盘 `.ccplug` 并从归档还原执行程序；[浏览器安装器](packages/frontend/src/plugins/center.tsx)与 [GitHub 固定提交下载](packages/frontend/src/plugins/runtime.ts)改为读取并解包 `.ccplug`，管理请求体上限提高到 400 KiB；公开目录接口仍传归一化公开 `Bundle`，不改变运行时协议。
4. 构建脚本、发行归档检查、CI、集成测试、浏览器夹具、插件文档与 `.local/ui-lab`、`.local/data-lab` 全部改用 `.ccplug`；预装目录只保留 `.ccplug` 与 README，旧的 `closechat.plugin.json` 已清理。

**验证。**

- `packages/api-server` 与 `packages/frontend` 的 `tsc --noEmit` 通过。
- `node --test --test-isolation=none tests/s0/plugins.test.ts tests/s0/plugin-loader-contract.test.ts plugins/builtin/palette/test/client.test.mjs`：35 项通过；新增归档条目、归档与 Bundle 往返、篡改拒绝、路径逃逸拒绝和未知旧文件不存在断言。
- `node scripts/build/plugins.mjs` 通过并生成 `plugins/dist/store/<id>/<version>/closechat.plugin.ccplug`；两个 `.local` 测试工程已重建为 `.ccplug`，宿主解包后得到预期 ID、版本与文件列表。

**未验证。**

- 未在本轮重新运行 `pnpm run check`、`node scripts/check-browser-fixture.mjs` 或 `node scripts/test-local.mjs`；未在真实浏览器里通过管理端/聊天端上传新的 `.ccplug` 完成安装与启用，也未运行 GitHub 下载分支和发行归档工作流。
- 还未实现包内逐文件 SHA-256 清单或作者签名；ZIP 外层完整性由 CRC32 与安装界面的规范化摘要保证，供应链真实性仍依赖 HTTPS/Git 提交与人工审阅。

**下一步。** 在现有开发实例分别用管理端和聊天端安装 `.local/plugin-projects/{ui-lab,data-lab}/dist/closechat.plugin.ccplug`，核对上传、审阅、启用、设置页和主导航工作正常；把旧的本地 store 或数据库中指向 JSON 包的安装记录按需清理后重新安装。

## 2026-12-18 隔离插件界面、主导航路由与宿主桥

**现象。** 插件装载器虽然已有清单、QuickJS 命令、声明式槽位与保护服务，但客户端插件不能提供真正的自有页面；调色板的外观设置仍由宿主绘制色块，任意 HTML/CSS/JS（包括 React 构建产物）无法安装，插件也不能增加独立页面或主导航入口。界面测试没有进入浏览器契约，SDK 只打包两端程序。

**根因。** 清单与编译器只理解 `client.program`、声明式控件和静态槽位，没有界面产物与路由模型；浏览器缺少与隔离环境配套的窄桥；旧打包限制 64 KiB、管理请求 72 KiB，无法容纳自包含界面文档。

**修复与变更。**

1. [共享清单](packages/shared/src/plugins.ts)新增 `client.surfaces`、`ui.surface.v1` 与 `primary.navigation` 槽位；[注册表](packages/plugin-loader/registry.ts)校验界面标识、槽位、权限、构建产物与公开清单，拒绝重复、缺产物、越权槽位和缺权限。
2. [隔离文档封装](packages/plugin-loader/ui-surface.ts)新增不透明来源 iframe 的 CSP 注入与协议常量；[宿主界面框架](packages/frontend/src/plugins/surface.tsx)只接受来源窗口匹配的 JSON 请求，开放已声明命令、主题令牌、本插件强调色、站内跳转、Toast、本地插件偏好与受限高度上报。
3. [SDK 构建器](plugins/sdk/cli.mjs)支持把 `ui/` 下的 HTML、CSS、TypeScript/React 脚本和本地图片内联成自包含文档，注入 `window.closechat` 运行时，拒绝远程资源、自声明 CSP 与路径逃逸；安装包上限提高到 262144 字节。纯界面插件可以没有 `src/client.ts`；[界面运行时](plugins/sdk/plugin-ui.js)与[类型声明](plugins/sdk/index.d.ts)随 SDK 分发。
4. [聊天应用](packages/frontend/src/app.tsx)、[应用外壳](packages/frontend/src/ui.tsx)、[设置页](packages/frontend/src/pages/settings.tsx)与[路由解析](packages/frontend/src/route-path.ts)接入设置子路由 `/settings/plugins/<标识>/<界面>`、主导航路由 `/plugins/<标识>/view/<界面>` 与个性化强调色位置；主导航项排在“日志”之后，详情、插件卡片和构建导出识别界面。
5. [调色板插件](plugins/builtin/palette/manifest.json)现在提供自己的 `ui/accent/index.html`、CSS 与脚本，通过主题桥选择色板；宿主仍保留没有界面文档时的原生色块降级。README 与[设置文档](docs/settings/SETTINGS-AND-PERSONALIZATION.md)同步说明。
6. 新增[隔离插件界面设计文档](docs/plugin-loader/UI-SURFACES.md)，并更新[插件装载器](docs/plugin-loader/README.md)、[协议](docs/plugin-loader/PROTOCOL.md)、[插件清单](docs/plugin-development/MANIFEST.md)、[宿主接口](docs/plugin-development/HOST-API.md)、[开发指南](docs/plugin-development/README.md)、[前置纪律](_audit/18-插件系统与独立工程红线.md)与 SDK 文档。离线导入、导出与构建脚本同步复制 `ui/` 资源和 SDK 运行时。
7. 不随仓库发布的人工测试工程放在 `.local/plugin-projects/ui-lab`（纯客户端界面、设置页与主导航）与 `.local/plugin-projects/data-lab`（双端、声明账号表与客户端同步）；两者已生成独立安装包，清单可被宿主解析。

**验证。**

- 前后端 `tsc --noEmit` 通过。
- `node --test --test-isolation=none tests/s0/plugins.test.ts tests/s0/plugin-loader-contract.test.ts plugins/builtin/palette/test/client.test.mjs`：35 项通过；新增界面编译、内联资源、远程资源拒绝、CSP 顺序、清单正反例与公开清单验证。
- `node scripts/check-browser-fixture.mjs`：Chromium（本机 Edge 通道）与 WebKit 各 19 项契约通过；新增真实 iframe 测试验证作者脚本、主题令牌与 CSS 变量、本地存储、Toast、导航、强调色和高度消息，并确认无法读取父页面文档。Windows 上 Playwright 启动的 Edge 在创建不透明来源 iframe 时会因站点实例断言退出，契约脚本仅对该测试进程加入 `--disable-site-isolation-trials`；普通浏览器未在本轮手工验收。
- `pnpm run check`：插件检查、环境、工作区、三包类型检查均通过；离线测试 301/302 通过，唯一失败为 `tests/s0/auth.test.ts:101` 的 Argon2 `Memory allocation error`，随后单文件重跑 6/6 通过，判为并行内存瞬时压力，不把整次门禁写成绿。浏览器契约由上面的独立运行覆盖。
- `node scripts/build/plugins.mjs` 通过，调色板预装包包含内联界面，插件工程测试与独立构建入口已接入既有 CI 命令。修正调色板界面类型后再次重建预装包；未再次运行完整门禁。

**未验证。**

- 未运行 `node scripts/test-local.mjs` 或真实 MySQL/Redis 集成；未在维护者浏览器里安装 `.local` 两个测试插件，也未在真实双端安装流程中验证表同步后的客户端自动同步；调色板独立工程的远端 CI 安装类型检查未在本机执行。
- 界面文档目前随公开目录内嵌下发，未做按需资源端点、压缩下载或大包性能验收；React 页面只在构建器层面支持，没有仓库内 React 示例工程。
- 尚未开放对象存储后端、作者签名/撤销与自动更新；消息菜单、气泡标记、工具栏仍通过宿主保护槽位承载，未迁成通用插件协议；藏墨仍缺延迟上锁、逐条独立加密信封、附件与合并记录临时查看，平台通行密钥与公用电脑模式仍是宿主桥接的专用页面流程。
- PowerShell/Edge 上的沙箱 iframe 普通界面仍未做 320/600/960 三档人工检查与滚动恢复验收。

**下一步。** 由维护者在现有开发实例中安装 `.local/plugin-projects/ui-lab/dist/closechat.plugin.json` 和 `.local/plugin-projects/data-lab/dist/closechat.plugin.json`，验证设置页、主导航、主题切换、数据表同步与客户端自动同步；确认可用后再推进插件自有 `README`/依赖详情页与管理端策略页的重构。


## 2026-12-18 保护存储插件自声明、数据库子路由与再认证收敛

**现象。** 管理端每个插件详情用一段“宿主提供的账号保护存储，无需单独建表”文案跳过数据库结构，藏墨的加密设置仍存在宿主 `plugin_accounts` 表；插件列表顶部出现全局数据库面板，数据库未同步时不能准确统计缺失字段；插件启用/停用/策略切换和数据库同步都要多层再认证；纯客户端插件被服务端管理面板当作可分发插件；`127.0.0.1` 上通行密钥被前端判定阻断。

**根因。** 保护提供者的账号设置由宿主 schema 预先声明，没有走插件清单 `storage.tables`；目录只检查表是否存在，不检查列、索引和阻塞项，也没有待同步字段数量；管理端把插件目录配置当成需要动作票据的敏感写，还把只属于客户端的插件装进了服务端分发目录。

**修复与变更。**

1. 藏墨清单新增 `storage.schema.v1` 与 `settings` 表声明（`slot`、`settings`、`revision`，账号作用域，主键 `slot`），[保护服务](packages/api-server/src/plugins/protection.ts)改读写该声明表；`schema.ts` 删除宿主 `plugin_accounts`，schema 契约要求保护提供者声明完整 `settings` 表。新增通用 `blob` 列类型（MEDIUMBLOB，宿主桥以 Base64 文本读写）。
2. [存储状态](packages/api-server/src/plugins/storage-status.ts)基于实际数据库快照计算每个插件的待同步字段/索引/阻塞项数量与就绪状态；[目录](packages/api-server/src/plugins/loader.ts)、[管理端](packages/api-server/src/admin/admin-service.ts)返回 `storageReady`、`missingTables`、`pendingFields`；[宿主](packages/api-server/src/plugins/host.ts)在保护命令、发送钩子、校验、任务和路由前统一检查，未同步即不加载。
3. [插件中心](packages/frontend/src/plugins/center.tsx)保持原有“数据库”按钮样式，未同步时显示未读式角标与字段数量；新增独立数据库子路由 `plugins/<id>/database`，由[数据库子页](packages/frontend/src/admin/plugin-storage.tsx)列出声明表、字段、类型、可空、主键、索引、待应用 SQL 与 blocker，SQL 保留展示。
4. 插件启用/停用、策略和版本切换不再要求动作票据或再认证，只校验管理会话与 `plugins.write`；数据库结构同步与创建邀请码共用同一再认证路径（仅当前验证器动态码换一次性票据）。插件专用管理员通行密钥接口与界面已删除，相关原则写入[管理面板红线](_audit/10-管理面板与授权边界.md)。
5. 管理端拒绝安装只有客户端部分的外部包；双端插件归入“客户端自动安装”分栏，纯客户端插件由聊天面板本机安装；内置插件仍默认预装且加载路径相同。移除插件列表顶部全局数据库面板。
6. 修复通行密钥来源判定：[passkeys.ts](packages/frontend/src/plugins/passkeys.ts)不再按主机名/IP 预拒绝，[webauthn.ts](packages/api-server/src/plugins/webauthn.ts)接受回环 IPv4 与 localhost；相关说明同步到[插件装载器](docs/plugin-loader/README.md)、[藏墨保护](docs/plugin-loader/PROTECTION.md)、[管理端说明](docs/operations/06-ADMIN-CONSOLE.md)与[清单](docs/plugin-development/MANIFEST.md)。
7. 新增版本化跨插件 RPC：清单 `server.provides`/`server.uses` 与 `server.rpc.provide.v1`/`server.rpc.v1` 权限，宿主 `host.rpc.call` 在调用方事务内嵌套执行提供方命令，校验依赖声明、服务名、版本范围、启用状态与表就绪，输入 8 KiB、输出 16 KiB、最多 3 层，错误映射为 `plugin_rpc_denied`/`plugin_rpc_unavailable`/`plugin_rpc_depth`；协议与接口说明写入[宿主要求](docs/plugin-development/HOST-API.md)、[清单](docs/plugin-development/MANIFEST.md)、[协议](docs/plugin-loader/PROTOCOL.md)与[红线](_audit/18-插件系统与独立工程红线.md)。

**验证。** 以下命令退出码为 0。

- API 与前端 `tsc --noEmit` 通过。
- `node --test --test-isolation=none tests/s0/plugins.test.ts tests/s0/plugin-loader-contract.test.ts`：33 项通过，覆盖保护提供者必须声明 `settings` 表、RPC 清单校验与隔离桥重放。藏墨插件单测另含 6 项页面与保护流程测试通过。
- `node --test --test-isolation=none tests/s0/http.test.ts tests/s0/social.test.ts tests/s0/mfa.test.ts`：此前已通过，RPC 之后仅重跑插件与契约套件。
- `node scripts/build/plugins.mjs --check` 通过并重建 `plugins/dist`。

**未验证。** 完整 `pnpm run check`、浏览器夹具与 `node scripts/test-local.mjs` 未运行；数据库子路由、角标、纯客户端拒绝与再认证收敛未做真实浏览器验收；已有部署的旧 `plugin_accounts` 数据没有自动迁移脚本；藏墨设置表需要管理员在数据库子页同步后插件才会加载；消息菜单/气泡仍由宿主保护插槽承载，延迟上锁、逐条加密信封、附件/合并记录临时查看仍未实现；对象存储后端、作者签名与自动更新、桌面与移动客户端宿主仍未开放；跨插件 RPC 缺少真实数据库集成与真实插件验收。

**下一步。** 在隔离 MySQL、Redis 与浏览器环境运行 `node scripts/test-local.mjs`，确认藏墨 `settings` 表同步、未同步角标、数据库子页和插件加载阻断，再处理旧表数据迁移说明。

## 2026-12-18 插件页面协议、数据库就绪与管理员同步入口

**现象。** 藏墨设置页进入后提示“请检查插件设置”；声明了数据表但尚未同步的插件仍会出现在界面里、加载设置页或参与消息处理，直到第一次使用才失败；管理端插件页顶部出现一个不属于具体插件的“插件存储与管理员验证”面板，要求登记独立的插件通行密钥，且通行密钥按钮在 `127.0.0.1` 上被前端判定为不可用；设置页加载失败使用自定义内嵌提示，与重试通知不一致。

**根因。** 浏览器拿到的是剥离 `server` 段的公开清单，页面宿主用 `bundle.server.guard` 判断是否走保护命令桥，导致藏墨设置页 `status` 被误发成普通 `plugin.command.v1` 并返回 `plugin_invalid`。目录只给出全局就绪状态，没有按插件报告声明表是否已同步，浏览器与服务端都照常加载；管理端把数据库同步放在列表页全局面板并另建了插件通行密钥；前端 `passkeysSupported` 与 `rpIdForOrigin` 把 IPv4 回环地址错误排除。

**修复与变更。**

1. [插件页面宿主](packages/frontend/src/plugin-web.tsx)改为通用 `render`/`event` 协议：宿主只渲染校验后的声明式控件、维护表单与清理，页面逻辑、口令流程、规则编辑、扫描和通行密钥步骤由藏墨页面程序（当时的 `plugins/builtin/veil/src/client/page.ts`）拥有；[隔离执行](packages/plugin-loader/isolate.ts)新增受限页面事件桥（命令、通行密钥、最多 16 次宿主调用）与共享 [preferences](packages/frontend/src/plugins/preferences.ts) 跨标签偏好。藏墨客户端与服务端拆为 [client.ts](plugins/builtin/veil/src/client.ts)、client/page.ts、client/selection.ts、[server.ts](plugins/builtin/veil/src/server.ts)、server/state.ts、server/rules.ts、server/adapter.ts，移除旧 `src/web.ts` 与 `src/host.ts`；[清单](plugins/builtin/veil/manifest.json)申请 `client.conversations.v1` 与 `client.context`。
2. [目录](packages/api-server/src/plugins/loader.ts)、[管理服务](packages/api-server/src/admin/admin-service.ts)与[表检查](packages/api-server/src/plugins/storage-status.ts)按插件返回 `storageReady`/`missingTables`。[浏览器运行时](packages/frontend/src/plugins/runtime.ts)在该值为假时完全不激活插件，因此页面、主题、快捷入口和消息插槽都不出现；[插件宿主](packages/api-server/src/plugins/host.ts)与[调度器](packages/api-server/src/plugins/scheduler.ts)在表缺失时跳过发送钩子、校验、命令、周期任务与 HTTP 路由；插件卡片显示缺少的表和同步入口。管理端移除列表顶部全局数据库面板，插件详情提供“插件数据库”计划与“同步数据库结构”按钮。
3. 删除与插件绑定的管理员通行密钥接口、动作和登记界面，数据库同步沿用管理端已有的密码与验证器动态码再认证（与邀请码等敏感操作一致）。修复 [passkeys.ts](packages/frontend/src/plugins/passkeys.ts)、[webauthn.ts](packages/api-server/src/plugins/webauthn.ts)：不再按主机名/IP 预拒绝，`http://127.0.0.1`、`localhost`、`[::1]` 回环地址均可作为源站，浏览器真正不支持时才提示不可用。
4. 设置页初始读取失败改为一次 Toast 加共享 `ErrorState` 重试；使用 `initRef` 合并严格模式下的重复初始化请求，避免刚进入页面就触发重复命令。插件详情与卡片统一使用“数据库/数据库尚未同步”文案，不再出现“插件存储/管理员验证”的混合面板。
5. 同步更新[宿主接口](docs/plugin-development/HOST-API.md)、[页面与保护](docs/plugin-development/VIEW-AND-PROTECTION.md)、[清单](docs/plugin-development/MANIFEST.md)、[开发指南](docs/plugin-development/README.md)、[装载器说明](docs/plugin-loader/README.md)、[协议](docs/plugin-loader/PROTOCOL.md)、[保护说明](docs/plugin-loader/PROTECTION.md)与[管理面板](docs/operations/06-ADMIN-CONSOLE.md)。

**验证。** 以下命令退出码为 0。

- API 与前端 `tsc --noEmit` 通过。
- `node --test --test-isolation=none tests/s0/plugin-loader-contract.test.ts tests/s0/http.test.ts tests/s0/social.test.ts tests/s0/mfa.test.ts`：26 项通过。
- `node --test --test-isolation=none tests/s0/plugins.test.ts plugins/builtin/veil/test/protection.test.mjs`：22 项通过，新增页面程序流程、缺表报告与回环地址通行密钥源站断言。
- `node scripts/build/plugins.mjs --check` 在本轮重建藏墨分发文件后通过。

**未验证。** 未运行完整 `pnpm run check`、浏览器夹具和 `node scripts/test-local.mjs`；真实浏览器里通过 `127.0.0.1` 的系统认证器登记通行密钥未实测；管理端新的插件数据库面板与权限不足状态未做浏览器验收；数据库未同步时停止加载的集成场景尚未在隔离 MySQL 上执行；插件消息菜单与气泡本身仍由宿主保护协议插槽承载，藏墨设置页之外的界面重构尚未完成。

**下一步。** 在隔离 MySQL、Redis 与浏览器环境运行 `node scripts/test-local.mjs`，并先确认刷新后的开发实例能打开藏墨设置页。

## 2026-12-18 插件服务端扩展点与版本依赖

**现象。** 服务端插件只能声明命令与发送钩子，不能提供 HTTP 路由、周期任务或受控出网；依赖只按插件标识解析，没有版本范围；关闭纯客户端调色板后外观设置出现宿主硬编码的“管理调色板插件”入口；插件设置页按钮被网格拉满整行，藏墨通行密钥列表用间隔号拼接。

**根因。** 清单和权限枚举没有路由、任务与网络声明；宿主命令入口只服务于客户端封包命令；依赖图只比较标识；外观页把插件缺失解释成管理入口；动态视图容器默认拉伸网格子项。

**修复与变更。**

1. [共享清单](packages/shared/src/plugins.ts)、[端点](packages/shared/src/endpoints.ts)与[注册表](packages/plugin-loader/registry.ts)新增 `server.routes`、`server.tasks`、`server.network` 及 `http.route.v1`、`http.public.v1`、`server.task.v1`、`network.fetch.v1` 权限；路由、任务与命令引用、公开路由权限、源站 HTTPS 归一化、重复项和边界逐项校验。依赖条目支持 `{ id, version }`，版本范围与必需/可选提供者的存在性在解析和启用时检查，版本不满足返回 `plugin_incompatible`。
2. [隔离执行](packages/plugin-loader/isolate.ts)为服务端命令增加可重放的 `host.network.fetch` 桥；带出网权限的命令总预算为 10 秒，仍受 8 次宿主调用与单轮 CPU 预算限制。新 [出网模块](packages/api-server/src/plugins/network.ts) 只访问声明的 HTTPS 源站，拒绝凭据、Cookie、Host、代理与来源头，不跟随重定向，请求体最多 4096 字节，响应正文最多 32 KiB，超时 5 秒。
3. [插件宿主](packages/api-server/src/plugins/host.ts)抽出统一命令执行入口，支持无账号上下文的公开路由与周期任务；[数据表桥](packages/api-server/src/plugins/tables.ts)在无账号时只允许 `scope: "global"` 的表；`mutates` 命令仍写 `plugin.access` 审计，公开路由与任务的操作者为空。
4. 新 [HTTP 路由分发](packages/api-server/src/plugins/http.ts) 把 `/api/v1/plugin/<标识>/<路径>` 精确映射到声明路由，账号路由复用聊天令牌，未登录返回 401，公开路由不需要登录但需要公开路由权限，两类路由共享每分钟 2400/360/180 的全局、来源与主体限流预算（[限流器](packages/api-server/src/rate-limit.ts)）。路由命令输入为 `{ method, path, query, body }`，输出受 `{ status, body?, contentType? }` 契约约束，错误只返回稳定码。 [聊天入口](packages/api-server/src/http.ts)与[进程启动](packages/api-server/src/server.ts)接入分发。
5. 新 [周期任务调度](packages/api-server/src/plugins/scheduler.ts) 随聊天进程启动，每 5 秒读取目录，按任务间隔执行已声明命令，同一任务不重叠、不补跑失败轮次，失败只写固定警告日志；[服务端](packages/api-server/src/server.ts)在停机时清理定时器。
6. [浏览器运行时](packages/frontend/src/plugins/runtime.ts)按提供者版本判断依赖阻塞；[插件中心](packages/frontend/src/plugins/center.tsx)展示新权限与路由、任务、出网声明；[设置页](packages/frontend/src/pages/settings.tsx)移除禁用调色板后的硬编码管理按钮；[动态视图](packages/frontend/src/plugin-web.tsx)按钮不再拉满整行；藏墨视图（当时的 `plugins/builtin/veil/src/web.ts`）去掉间隔号拼接并重新生成插件分发文件。
7. 文档同步更新：[装载器原理](docs/plugin-loader/README.md)、[协议](docs/plugin-loader/PROTOCOL.md)、[运行原理](docs/plugin-loader/PACKAGE-RUNTIME.md)、[清单](docs/plugin-development/MANIFEST.md)、[宿主接口](docs/plugin-development/HOST-API.md)、[开发指南](docs/plugin-development/README.md)、[保护与视图](docs/plugin-development/VIEW-AND-PROTECTION.md)与[插件红线](_audit/18-插件系统与独立工程红线.md)。

**验证。** 以下命令退出码为 0。

- `tsc --noEmit -p packages/api-server/tsconfig.json` 与 `tsc --noEmit -p packages/frontend/tsconfig.json` 通过。
- `node --test --test-isolation=none tests/s0/plugin-loader-contract.test.ts tests/s0/http.test.ts tests/s0/social.test.ts`：20 项通过，新增 7 项覆盖路由/任务/出网清单边界、路由分发错误映射、版本依赖、出网源站与头部过滤、隔离桥重放、任务间隔与失败处理。
- `node scripts/build/plugins.mjs --check` 通过并重新生成 `plugins/dist` 的调色板、藏墨与示例包。
- `node --test --test-isolation=none tests/s0/plugins.test.ts`：15 项通过（在 `.local` 之外的本机工作区运行；沙箱内首次运行因 esbuild 子进程 `spawn EPERM` 失败，放开该次命令权限后通过）。
- 新增数据库集成用例已写入 [集成测试](packages/api-server/tests/identity.mysql.integration.test.ts)，覆盖公开路由、账号路由的未登录拒绝、限流回调、周期任务写入全局表与无操作者审计；本轮没有在 MySQL、Redis、浏览器环境执行它。

**未验证。** 未运行完整 `pnpm run check`、浏览器夹具和 `node scripts/test-local.mjs`；运行中的聊天服务器上的真实 HTTP 路由与调度器未实测；真实外部 HTTPS 源站未实测，出网测试使用替换的 `fetch`；集成用例尚未取得隔离数据库通过结论；管理端与聊天端插件详情页的新字段未做真实浏览器验收。仍未开放：任意 React 组件与插件自有页面协议、跨插件 RPC、对象存储后端、作者签名与自动更新、桌面和移动客户端宿主；藏墨仍缺公用电脑跨标签持久化、延迟上锁、逐条独立加密信封与附件临时查看。

**下一步。** 在具备隔离 MySQL、Redis 与浏览器的环境执行 `node scripts/test-local.mjs`，确认新增路由、任务集成用例并记录首个失败点。

## 2026-12-18 独立插件包、统一保护服务与动态视图

**现象。** 调色板和藏墨虽有作者工程，旧版仍把插件程序或专用模块编入宿主，导出时缺少关键文件。外部包无法用相同的保护能力。卡片也没把宿主服务和插件依赖分开。

**根因。** 构建期注册表同时负责身份、能力与代码装载。专用特权入口绕过外部包的隔离接口。预装身份本应只决定分发、保留命名和固定版本的管理方式。

**修复与变更。**

- [构建](scripts/build/plugins.mjs)、[包文件](packages/api-server/src/plugins/store.ts)、[注册表](packages/api-server/src/plugins/loader.ts)及[发行组装](scripts/build/package.mjs)改用索引和独立文件。去掉生成的程序表及两端原生模块注册，开发监听和 CI 跟进。持久注册数据剥离程序，读取不回退数据库旧代码。
- [权限与依赖](packages/plugin-loader/registry.ts)、[隔离调用](packages/plugin-loader/isolate.ts)、[保护服务](packages/api-server/src/plugins/protection.ts)和[宿主投影](packages/api-server/src/plugins/host.ts)分工。验证前不给查看正文，变更受限于本次选取或扫描。最终遮蔽由宿主按持久标记强制执行。
- [调色板](plugins/builtin/palette/README.md)走纯客户端入口。[藏墨](plugins/builtin/veil/README.md)保留规则、状态转移、凭据流程、选择与动态视图，清单声明 14 项权限、6 项宿主服务，必需和可选插件均为 0。普通外部 ID 可用相同契约。保护接口仍有固定命令族和控件集合。旧 `/settings/veil` 仅做路由兼容。
- [浏览器](packages/frontend/src/plugins/runtime.ts)按账号保存目录与本机安装，启用时隔离执行。[会话插槽](packages/frontend/src/plugins/web-slots.tsx)保持输入框挂载。[设置](packages/frontend/src/plugin-web.tsx)处理凭据、失焦、计时与系统提示。[原理](docs/plugin-loader/PACKAGE-RUNTIME.md)和[开发实作](docs/plugin-development/VIEW-AND-PROTECTION.md)补齐文件、审批、协议、失败与恢复。
- [离线专项](tests/s0/plugins.test.ts)增加文件替换、缺失、外部身份同程序、越权视图和实际宿主投影断言。[集成](packages/api-server/tests/identity.mysql.integration.test.ts)在独立包目录运行外部保护程序，[浏览器](packages/api-server/tests/chat.browser-fixture.ts)在不同标签页和另一设备验证口令恢复、公用电脑与虚拟认证器。

**首个失败与定位。** 初次组装后端报 `Cannot access 'checkOnly' before initialization`（`.local/plugin-package.log`），已修正初始化顺序。浏览器首次在发送前丢失草稿（`.local/plugin-fixture.log`），因异步目录替换输入框父节点。第二处为通行密钥设置页超时，诊断显示 HTTP 429（`.local/plugin-final-fixture.log`），保留真实限流，将恢复操作移至前面的同账号标签页。另修正含点号设置页的 HTML 入口。首次门禁的历史夹具为保护查询返回了占位对象（`.local/plugin-check.log`），已按查询区分空标记和设备存在。移除重复遮蔽函数后将引用、附件及空正文断言迁至实际宿主。未回滚用户改动。

**运行与验证。** 下列最终命令退出码均为 0。

- `pnpm run check` 通过。10 项工程测试、环境与工作区契约、三包类型检查、290 项离线测试和 36 项浏览器契约，见 `.local/plugin-gate-final.log`。
- `node scripts/test-local.mjs --skip-offline` 通过。仅本机隔离三库及 Redis 15，9 项通过、0 跳过，浏览器记录至第 68 步，见 `.local/plugin-window.log`。未启动或重启维护者开发服务，未执行 `db:sync`。
- 三个工程分别导出到 `.local/plugin-projects/verified-{palette,veil,workbench}`，执行 `pnpm install --ignore-scripts --prefer-offline` 和各自 `pnpm run check`，见 `.local/plugin-verified.log`。开发文档里的计数示例经 SDK、公开包校验、QuickJS 命令与视图返回“共 2 个码点”。
- `pnpm run build:server`、管理端构建与聊天前端夹具构建通过。最后仅修订藏墨 README 的计数和历史范围说明，重新核对两端程序字节未变。`node scripts/build/plugins.mjs --check` 和 `node scripts/build/package.mjs --skip-build --platform linux` 通过。`release/closechat-0.0.0-linux.tar.gz` 共 2861367 字节，SHA-256 为 `39d3d1f33243269426786c1413c1058e1635d5dbce2671b0daefcaeb8758f22e`。归档含索引、两份独立包和说明，发行包规范化摘要与独立工程一致。宿主 JS 中未命中 `CloseChatExtension=`。相对链接按本地路径检查。

**未验证。** 远端 CI、其他平台归档、生产升级、真实设备通行密钥及维护者浏览器验收。未实现作者签名、自动更新、任意原生组件或网络代理、延迟上锁、逐条独立信封、附件与合并记录的限时查看。历史扫描没有跨次游标。旧部署若只有内联程序须找回对应安装包。服务器可解密云聊内容。

**下一步。** 维护者在现有开发实例的浏览器验收插件管理和消息保护全链路。

## 2026-12-18 装载器 fixture 契约测试

**现象。** 插件装载器只有示例工程与少量失败用例，缺少按失败模式组织的 fixture 契约套件；版本范围四态、清单越权、公开目录、依赖环、策略绑定、隔离崩溃/循环/内存和钩子非法输出没有统一回归入口。

**修复。** 新增[插件装载器契约测试](tests/s0/plugin-loader-contract.test.ts)，以合成 fixture 替代真实业务插件，覆盖：版本范围 compatible/incompatible/undeclared/invalid-range、畸形清单与权限不匹配、客户端动作与公开目录命令/槽位校验、依赖缺失/循环/重复与可选依赖、四种策略矩阵与修订号/审批绑定/回滚/固定包拒绝、客户端崩溃/死循环/内存占用/越界输出、服务端钩子非法返回与重复失败熔断。加入根 `test`、`test:server`、`check:api` 脚本；`scripts/test-local.mjs` 的离线自动发现也会运行它。

**验证。** `node --test --test-isolation=none tests/s0/plugin-loader-contract.test.ts` **7 项通过**；本轮未重跑完整 `pnpm run check`、浏览器夹具或隔离集成。

**未完成的硬约束。** 当前预装插件仍通过构建期 `trusted-server.ts` / `trusted-web.ts` 获得外部安装包没有的宿主模块能力，编译产物也仍进入宿主构建；这与“内置插件和其他插件加载方式、能力不能有区别”的要求冲突，不能视为已修复。下一步必须把受信能力改造成所有插件可申请的统一能力契约，并把预装插件的编译产物作为独立插件包文件由同一装载器读取，而不是继续在宿主里按内置身份分流。

## 2026-12-18 插件边界重建：藏墨宿主模块、浏览器界面与构建注册表

**现象。** 藏墨的规则、口令状态与大部分界面仍位于宿主：`plugins/builtin/veil/src/host.ts` 同时承担通用插件运行时与藏墨保护、WebAuthn 挑战和 SQL，`plugins/builtin/veil/src/web.tsx` 承担全部藏墨界面；插件工程虽然有清单和纯逻辑入口，却无法独立提供自己的宿主适配与设置页/消息菜单，宿主页面还直接导入藏墨组件并硬编码 `protected_by: 'closechat.veil'`。

**根因。** 之前只有隔离 QuickJS 命令桥和声明式槽位，没有给受信预装插件提供“随宿主编译的模块 + 通用宿主能力”的加载层。结果每遇到新业务就只能把逻辑继续写进宿主，或者把界面硬编码在 `pages/` 中。

**修复。**

1. 新增受信服务端扩展契约（旧路径 `packages/plugin-loader/trusted.ts`，已移除），宿主只提供数据库连接、加解密、口令散列与校验、匹配函数、WebAuthn 签名验证、启停查询、审计与日志；新增[通用聊天插件宿主](packages/api-server/src/plugins/host.ts)，保留隔离命令、发送钩子、守卫查询与通用投影，并删除宿主内的 `plugins/veil.ts`。藏墨的 SQL、规则命中、口令/恢复码/通行密钥状态和协议处理现在全部位于插件宿主适配（当时的 `plugins/builtin/veil/src/host.ts`）。
2. 构建脚本按 `src/host.ts`、`src/web.tsx` 是否存在生成 `packages/api-server/src/plugins/trusted-server.ts` 与 `packages/frontend/src/plugins/trusted-web.ts`，并移除按 `closechat.veil` 选择浏览器/服务端程序的硬编码；导出插件工程时跳过这两个受信文件。
3. 新增[浏览器插件 SDK](packages/frontend/src/plugin-web.tsx)与[通用界面插槽](packages/frontend/src/plugins/web-slots.tsx)；把原宿主 `plugins/veil.tsx` 的功能全部移入插件 Web 模块（原 `src/web.tsx`，现为 视图程序（当时的 `plugins/builtin/veil/src/web.ts`）），宿主 `chat-pane`、`message-list`、`settings`、`center` 改为消费通用槽位/注册表，不再导入藏墨组件或判断藏墨 ID。
4. `plugins.changed` 帧新增 `plugin_id` 与 `locked`，聊天时间线不再硬编码 `protected_by:'closechat.veil'`；`parseBundle`、初始启用逻辑、公开目录和构建脚本不再按藏墨 ID 特判，改为受信权限/模块存在性判断。
5. 同时补齐平台通行密钥：宿主提供通用 [WebAuthn 验证](packages/api-server/src/plugins/webauthn.ts)，挑战状态、登记与解锁状态机在插件 `host.ts`/`server.ts`，浏览器适配在 [passkeys.ts](packages/frontend/src/plugins/passkeys.ts)，设置页与解锁弹窗在插件 `web.tsx`。

**验证。** `tsc --noEmit` 对 API 与前端均退出 0；`node scripts/build/build-server.mjs --check` 退出 0（聊天进程包含插件宿主与受信扩展，管理端不包含）；`vite build` 聊天与管理端产物均通过；快速测试 `tests/s0/plugins.test.ts`、`tests/s0/dev-frontend.test.ts`、`plugins/builtin/veil/test/protection.test.mjs` 共 **24 项通过**。本轮未启动完整隔离集成（MySQL/Redis/Edge 夹具），因为它耗时较长且用户要求不要在非交付阶段反复跑；因此 **界面插槽迁移后的真实浏览器链路尚未验证**。此前同一轮通行密钥的数据库集成（无浏览器虚拟认证器步骤）曾通过；浏览器虚拟认证器步骤在加入后未再次取得通过结果。

**未验证与下一步。** 必须先跑一次完整 `scripts/test-local.mjs`，确认迁移后的表单、恢复码、通行密钥和插件管理浏览器步骤；再补受信模块的隔离测试；之后定义可供外部插件使用的通用声明式保护能力，避免外部作者只能做纯命令/表单而无法实现等价于藏墨的插件。受信 `host.ts`/`web.tsx` 目前只属于随主仓库发布的预装模块，不会进入导出包，这是有意保留的信任分级，不是简化。

## 2026-12-18 藏墨恢复码与浏览器恢复流程

**现象。** 藏墨只有独立口令，忘记后没有自助恢复入口；更换口令也没有轮换恢复通道。共享电脑场景只有口令一道保护，没有可安全保存的一次性恢复凭据。

**根因。** 插件命令从新没有恢复码状态或重置命令，宿主也没有向可信插件提供随机凭据的入口；设置页只有口令和规则表单，没有恢复码展示、复制与忘记口令分支。

**修复。**

1. [藏墨协议](packages/shared/src/plugins.ts)与[SDK 类型](plugins/sdk/index.d.ts)新增 `recover`、`newRecovery`、`recoveryCode` 与 `recoveryAvailable`；[服务端状态机](plugins/builtin/veil/src/server.ts)成为恢复码生命周期的唯一实现：设置、更换口令与显式重置生成新恢复码，恢复成功后旧口令和旧恢复码同时失效，只保存 Argon2 散列。
2. 宿主适配（当时的 `plugins/builtin/veil/src/host.ts`）提供 `random()` 生成 32 位十六进制恢复码；恢复命令继续复用限速、设备封包与审计。
3. 设置界面（原 `src/web.tsx`，现为 视图程序（当时的 `plugins/builtin/veil/src/web.ts`））增加一次性恢复码区块、复制按钮、忘记口令分支、生成/重置恢复码入口与状态提示；恢复码与口令字段进入既有的一分钟、页面隐藏、导航和手动清空路径，不写浏览器存储。
4. 插件状态机测试、数据库隔离集成与真实浏览器夹具覆盖恢复码生成、恢复口令、旧口令/旧恢复码失效、新恢复码展示。

**验证。** `pnpm run check` 退出 0：插件工程测试 **9 项**、离线套件 **279 项通过**、浏览器夹具契约 **36 项通过**。`node --test --test-isolation=none plugins/builtin/veil/test/protection.test.mjs` **4 项通过**。`node scripts/test-local.mjs --skip-offline` 通过 **8 项集成**与 **66 个浏览器步骤**，新增藏墨设置口令、恢复码展示/复制、用恢复码重置口令与换发新恢复码步骤。

**未验证。** 恢复码界面未单独做 320/600/960 像素几何验收；没有真实通行密钥、公用电脑模式、可信设备撤销、延迟上锁、逐消息独立加密信封、附件与合并记录临时查看；藏墨设置页与消息菜单仍由宿主组件承载。

**下一步。** 实现藏墨的平台通行密钥与公开/私人设备模式，再处理延迟上锁的服务端触发边界。

## 2026-12-18 插件表单、消息钩子与服务端包目录

**现象。** 插件只能打开文本框工具页或执行声明式动作，不能声明图形设置页；服务端插件只在消息写入后收到数量校验，不能在发送前拒绝或改写，也收不到写入后的序号；外部安装包的可执行程序仍保存在注册表 JSON，服务器没有按包与版本归档的插件目录。

**根因。** 客户端清单只有 page、slots 与 actions，没有结构化表单与命令引用校验；浏览器对公开目录仍复用完整安装清单校验，会误拒带服务端命令的双端插件。服务端消息路径只有 `validateMessage` 与保护标记，没有可安全调用宿主桥的钩子入口和失败边界。注册表数据库同时承担安装状态与包体存储，缺少文件系统的原子写入、读取还原与版本清理。

**修复。**

1. 服务端包目录：新增[PluginPackageStore](packages/api-server/src/plugins/store.ts)，把完整安装包与 README 原子写入 `.local/plugins/store/<插件 ID>/<版本>/`；[PluginRegistry](packages/api-server/src/plugins/loader.ts) 在注册表保存去可执行程序的清单，读取时从包目录还原并重新校验；[schema-cli](packages/api-server/src/schema-cli.ts) 同样从包目录还原；更新保留当前与上一版，卸载清理未引用版本，缺失或损坏返回 `plugin_store_missing` 或 `plugin_store`，[公开目录](packages/api-server/src/social.ts) 返回 503 而不静默降级。管理进程与聊天进程需要共享该目录。
2. 声明式设置表单：清单新增 `client.forms`，支持文本、多行文本、数字、布尔、选择和口令字段；宿主在[插件中心](packages/frontend/src/plugins/center.tsx) 按 Fluent 规范渲染读取、校验、保存、字段错误与口令清空；[注册表](packages/plugin-loader/registry.ts) 校验字段、选项与命令引用。新增 `parsePublicBundle`，浏览器按公开命令列表验证客户端表单与动作，不再误拒服务端程序已剥离的双端插件。
3. 消息钩子：清单新增 `server.hooks` 与 `message.before_send.v1`、`message.after_send.v1`；SDK 编译器导出 `beforeSend`/`afterSend`。`beforeSend` 在封包与写入前接收正文、图片数、转发标记、会话与发送者，可拒绝或改写正文，失败回滚发送；`afterSend` 在写入后接收序号，在每插件保存点内运行，失败只回滚自己的写入并记警告。钩子复用[宿主桥](packages/plugin-loader/isolate.ts) 与 `host.tables` 只读查询、`host.log`，数据表写入仍只属于 `mutates` 命令。
4. 字数助手新增 `client.forms` 的统计记录表单与表单输入解析；新增集成夹具插件，真实浏览器安装服务端插件后读取预填值、选择、开关、修改、保存并校验服务端日志；数据库集成覆盖包目录、钩子改写、拦截回滚与后置钩子失败不丢消息。
5. 文档同步到[插件清单](docs/plugin-development/MANIFEST.md)、[宿主接口](docs/plugin-development/HOST-API.md)、[装载器](docs/plugin-loader/README.md)、[协议](docs/plugin-loader/PROTOCOL.md)、[数据库](docs/operations/05-DATABASE-OPERATIONS.md)、[发布验收](docs/plugin-development/RELEASE.md) 与[开发者指南](docs/plugin-development/README.md)；前置纪律新增表单、钩子、包目录与公开目录校验红线。

**验证。** `pnpm run check` 退出 0：插件工程测试 **9 项**、离线套件 **279 项通过**、浏览器夹具契约 **36 项通过**。`node --test --test-isolation=none tests/s0/plugins.test.ts` **11 项通过**，覆盖表单清单、公开目录校验、钩子隔离与编译、包目录写入清理。`node scripts/test-local.mjs --skip-offline` 通过 **8 项集成**，浏览器夹具 **65 个步骤**通过，新增服务端插件设置表单（预填读取、字段修改、选择与保存结果）以及包目录、钩子数据库断言。

**未验证。** 现有开发实例未执行 `db:plan`/`db:sync`，新包目录未在分机部署验证共享卷、备份恢复与只读目录失败；声明式表单未单独做 320/600/960 像素几何验收；消息钩子只通过存储层集成验证，没有单独的 HTTP/WS 浏览器发送步骤。藏墨仍缺平台通行密钥、公用电脑模式、延迟上锁、逐条独立加密信封、附件与合并记录临时查看、忘记口令恢复，设置页与消息菜单仍由宿主组件承载。

**下一步。** 推进藏墨的平台通行密钥、恢复口令与公用电脑模式，再处理延迟上锁与服务端历史读取触发边界。

## 2026-12-18 插件数据表宿主桥与业务日志

**现象。** 服务端插件命令只能读写一份账号状态文档，清单里的 `storage.tables` 虽然能被规划与同步，命令运行时仍无法读写这些表；账号表没有宿主管理的归属列；插件不能写自己的业务日志，共享日志只有宿主生命周期事件。

**根因。** QuickJS 命令同步执行，不能直接等待宿主数据库；原命令协议只接收 JSON 输入与状态，没有受控的数据调用通道。表结构只生成作者列，账号隔离只能靠插件自觉。日志路径也只有宿主调用，guest 没有受控的日志入口。

**修复。**

1. [清单与权限](packages/shared/src/plugins.ts)新增 `storage.data`、`storage.data.v1` 与表 `scope`，默认账号范围；[注册表](packages/plugin-loader/registry.ts)校验数据权限必须有表、权限与声明精确对应，并保留 `plugin_account_id` 列名；[结构规划](packages/api-server/src/plugins/schema.ts)为账号表追加 `plugin_account_id`，主键与索引以该列开头，全局表不追加。
2. [隔离执行](packages/plugin-loader/isolate.ts)新增 `invokeHostedCommand`：guest 通过 `host.tables.query/insert/update/delete` 发出命名请求，宿主在同一事务内执行并把结果重放回 guest。每次命令最多 8 次调用、最多进入 9 次、总预算 500 毫秒；参数或方法在重放中变化按 `plugin_execution` 拒绝。`host.log` 收集固定级别日志，`host.now` 提供调用内固定的时间。
3. 新增[插件表数据宿主](packages/api-server/src/plugins/tables.ts)：只接受清单声明的表与列，按列类型校验值，账号表自动注入并校验归属条件，支持带行数、结果与参数上限的查询、插入、更新、删除；更新删除必须给条件，写入只允许在 `mutates: true` 的命令中，表缺失返回 `plugin_storage_missing`，主键冲突返回 `plugin_duplicate`。
4. 聊天插件宿主（当时的 `plugins/builtin/veil/src/host.ts`）的通用命令改走受控重放；数据操作与状态保存共用事务，提交后把 `host.log` 写入 `plugin_logs`；[错误映射](packages/api-server/src/social.ts)、[前端错误文案](packages/frontend/src/api.ts)与[权限说明](packages/frontend/src/plugins/center.tsx)补齐新错误码和数据权限。
5. [字数助手](plugins/examples/workbench/manifest.json)新增账号范围的 `records` 表、`archive` 命令与日志演示；[SDK 类型](plugins/sdk/index.d.ts)与[宿主接口文档](docs/plugin-development/HOST-API.md)、[清单](docs/plugin-development/MANIFEST.md)、[装载器](docs/plugin-loader/README.md)、[协议](docs/plugin-loader/PROTOCOL.md)、数据库与管理端文档同步。

**验证。** `pnpm run check` 退出 0：插件工程测试 9 项、离线套件 **276 项通过**、浏览器夹具契约 **36 项通过**（Chromium 与 WebKit 各 18）。`node --test --test-isolation=none tests/s0/plugins.test.ts` **8 项通过**，`node --test --test-isolation=none plugins/builtin/*/test/*.mjs plugins/examples/*/test/*.mjs` **9 项通过**，API 与前端 `tsc --noEmit` 通过。`node scripts/test-local.mjs --skip-offline` 的插件隔离集成段通过，覆盖未同步表拒绝、账号隔离的增删改查、主键冲突、越权读写拒绝、插件日志与管理审计；同次运行在后续浏览器步骤导航 `/settings/about` 时以 `ERR_INSUFFICIENT_RESOURCES` 失败，整次命令退出 1。本轮没有改动该页面或浏览器夹具，浏览器步骤没有取得通过结论。

**未验证。** 新权限与账号表结构尚未在现有开发实例执行 `db:plan`/`db:sync`；浏览器中插件数据表的人工操作未验证；新增的错误码没有单独浏览器夹具；服务端消息钩子、声明式设置表单、任意页面组件、服务端出网与定时任务、作者签名/自动更新仍未实现；藏墨仍缺平台通行密钥、公用电脑模式、延迟上锁、逐条独立加密信封、附件与合并记录临时查看、口令恢复，界面仍由宿主组件承载。

**下一步。** 实现插件声明的设置表单与宿主渲染，接入工具页与浏览器夹具，再考虑服务端消息钩子与藏墨安全能力。

## 2026-12-18 通用命令、声明式存储、界面动作与插件工程归位

**现象。** 插件装载器只有清单、注册表和同步隔离执行；服务端入口只理解藏墨保护命令，外部插件不能声明命令、不能保存按账号状态，也不能声明自己的数据表。客户端只能在聊天顶栏、消息菜单和多选栏打开工具页，不能直接执行服务端命令。插件工程文件散在根目录，测试和产物缺少统一结构；藏墨的命令状态机仍在宿主。内嵌插件卡片只有 2 项权限，界面贡献与保护能力混在同一权限里。客户端目录同步没有整体状态，只有装载失败提示。

**根因。** 命令协议、状态存储、数据表规划和界面动作没有进入共享清单契约；`POST /api/v1/plugins` 的分派被固定为 `message.protect.v1`。宿主把藏墨的 `setup/configure/scan/lock/reveal/release` 转移逻辑直接写在自己的类里。插件作者工程的入口和测试约定停留在单层文件，SDK 只认根目录入口。权限模型把受信插件的会话顶栏、消息菜单、气泡标记和多选栏都并入 `message.protect.v1`，没有独立的界面权限声明。

**修复。**

1. [共享清单与协议](packages/shared/src/plugins.ts)新增 `server.commands`、`storage.kv`、`storage.tables`、`client.actions` 与对应权限；新增来源、主页、许可证、图标和类别元数据，权限上限同步调整。客户端插件可以在 `client.actions` 声明直接执行服务端命令的聊天顶栏、消息菜单、多选栏动作；服务端命令只在清单声明后由宿主隔离调用。
2. [装载器](packages/plugin-loader/registry.ts)严格校验命令名、命令与权限、动作槽位、数据表、主键、索引和权限集合；新增 `pluginTableName` 生成 `plugin_<命名空间>__<表名>`。`ui.chat.toolbar.v1`、`ui.message.menu.v1`、`ui.selection.menu.v1` 从 `message.protect.v1` 拆出并只授予受信预装藏墨；藏墨清单现在是 5 项权限、0 项插件依赖。
3. [隔离执行](packages/plugin-loader/isolate.ts)新增 `command(name, input, state)`：输入 8 KiB、状态 64 KiB、输出 16 KiB、执行 100 毫秒，每次新建 QuickJS 上下文，状态只在宿主事务中保存。客户端工具页和菜单动作通过[加密命令通道](packages/frontend/src/secure-projection.ts)调用，不直连服务端或携带令牌。
4. 聊天宿主（当时的 `plugins/builtin/veil/src/host.ts`）新增通用命令执行与 `plugin_storage` 行锁读写；[聊天入口](packages/api-server/src/social.ts)接受 `plugin.command.v1` 与原有 `message.protect.v1`，按稳定错误码返回。声明 `mutates` 的命令写 `plugin.access` 审计；[藏墨命令状态机](plugins/builtin/veil/src/server.ts)已移入插件，宿主适配器只提供事务、加密设置、口令散列、消息查询、保护标记读写、审计与广播；藏墨插件测试覆盖 setup、口令拒绝、规则过期、扫描、临时查看、移除保护与轮换。
5. [声明式结构](packages/api-server/src/plugins/schema.ts)把清单数据表展开为只增不改的 MySQL 计划，拒绝核心表、外键、`DROP`、类型变更和需要回填的列；[管理接口](packages/api-server/src/admin/admin-service.ts)新增 `GET/POST /admin/api/v1/plugins/schema` 与 `plugin.schema.apply` 敏感动作，再认证票据绑定计划摘要，成功后写 `plugin_migrations` 与 `plugin.schema` 审计。管理页增加只读计划和“同步插件结构”按钮，存在 blocker 时只显示原因。[db:plan](packages/api-server/src/schema-cli.ts) 读取已保存目录，把插件声明表纳入同一份计划和摘要。
6. [数据真源](packages/api-server/src/schema.ts)新增 `plugin_storage` 与 `plugin_migrations`，`pluginTableNames` 同步到五张宿主底座表；聊天与管理启动允许插件数据表待同步但不关闭聊天。旧的四表部署必须先审阅并应用新的底座表。
7. [客户端运行时](packages/frontend/src/plugins/runtime.ts)增加整体同步状态与上次同步时间，记录目录发现、同步完成和失败事件；[插件中心](packages/frontend/src/plugins/center.tsx)显示“正在同步服务器插件目录…”和同步修订号，详情显示图标、类别、主页、许可证和新增权限说明。[快捷入口](packages/frontend/src/plugins/shortcuts.tsx)支持直接动作并用统一 Toast 显示结果。
8. [插件工程](plugins)统一为 `manifest.json`、`package.json`、`tsconfig.json`、`README.md`、`src/`、`test/` 和生成的 `dist/`；SDK 支持 `src/client.ts` 与 `src/server.ts`。字数助手新增 `remember` 命令、`storage.kv` 和消息菜单直接动作。[导出器](scripts/build/plugins.mjs)为独立工程生成 `.github/workflows/ci.yml`。[插件作者文档](docs/plugin-development/README.md)补充规范目录、命令、存储、直接动作、调试和发布说明；[装载器文档](docs/plugin-loader/README.md)补充协议、隔离边界与缺口；前置纪律新增[插件系统与独立工程红线](_audit/18-插件系统与独立工程红线.md)。

**验证。** 最终代码上 `pnpm run check` 退出 0：插件预装产物重算、插件工程测试 8 项、离线套件 **275 项通过**、浏览器契约 **36 项通过**（Chromium 与 WebKit 各 18）。`node packages/api-server/node_modules/typescript/bin/tsc --noEmit -p packages/api-server/tsconfig.json` 与前端同口径检查退出 0，`node --test tests/s0/plugins.test.ts` **7 项通过**。在最终权限拆分之前启动的 `node scripts/test-local.mjs --skip-offline` 通过 **8 项集成**、浏览器夹具 **64 个阶段**，覆盖注册、收发、媒体、搜索、多选转发、设置、插件命令状态、审计、声明式结构计划应用与清理、藏墨保护、快捷入口；日志 `.local/integration-run-2.log`。该次集成失败过一处夹具竞态：新页面搜索框 `isVisible()` 在异步渲染稳定前返回 false，导致 `打开搜索` 未点击；已改为短等待后按不可见分支点击，产品代码未改，重跑通过。最终权限拆分后只运行了离线门禁、插件测试和类型检查，没有再次跑集成。

**未验证。** 维护者尚未在真机浏览器验收本轮新增的客户端同步状态、服务端命令按钮、消息菜单直接动作和管理端“同步插件结构”面板；管理端再认证加结构同步的真实 HTTP 流程没有浏览器夹具；`client.actions` 没有浏览器夹具；独立导出的插件工程还没有在干净运行器执行新增 CI（`pnpm run check` 只运行主仓库插件构建与测试）；没有真实内置插件使用声明式数据表，结构同步只由集成夹具验证；远端 GitHub CI 未运行；部署库未执行 `db:plan`/`db:sync`。藏墨仍缺平台通行密钥、公用电脑模式、延迟上锁、逐条消息独立加密信封、附件和合并记录临时查看、口令恢复路径，旧消息一次最多扫描 1000 条；设置页和消息菜单等界面仍由宿主组件承载。

**下一步。** 维护者先只读执行 `pnpm run db:plan`，确认新增的 `plugin_storage`、`plugin_migrations` 与既有四张插件表，再在现有开发实例验收“插件 → 同步状态/直接动作”和“管理端 → 插件 → 同步插件结构”；不要把本轮通过写成已部署。

## 2026-12-18 插件日志、声明式快捷入口与藏墨历史扫描

**现象。** 上一轮之后插件装载器仍缺少可观测性：聊天的 插件 日志只保存在终端，管理面板日志页看不到服务端插件启动、目录变更和校验失败。客户端插件只能提供色板或静态工具页，不能在聊天顶栏、消息菜单或多选栏添加入口。藏墨没有把旧消息按规则批量上锁的入口，插件 README 只写了几行。集成夹具在上一轮未运行的改动后仍假定主导航只有三个入口，并且短视口会把侧栏账户条推出可视区。

**根因。** 装载器日志只走 `log()` 标准输出，没有共享存储和管理端读取接口。插件清单的权限映射只覆盖色板与设置页，没有声明式菜单入口。藏墨只有写入时的即时规则匹配，没有按规则扫描历史消息的协议与事务。角色入口数量、侧栏高度和消息行挂载时序的旧夹具假设没有随上一轮界面一起更新。客户端隔离预算从上下文创建前开始计时，并行全量测试时偶发把模块加载算成执行超时。

**修复。**

1. 新增 [plugin_logs](packages/api-server/src/schema.ts)（UUID 主键、时间、级别、来源、说明）与有上限的 [PluginLogStore](packages/api-server/src/plugins/loader.ts)，聊天启动与刷新、管理目录变更、校验入口故障、历史扫描完成都写固定说明。管理端新增 `GET /admin/api/v1/plugins/logs`，[日志页](packages/frontend/src/plugins/center.tsx) 合并服务端插件日志、本页记录与管理审计；聊天日志页仍只读当前浏览器事件。结构就绪检查仍以三张核心表为准，`plugin_logs` 可单独缺失，此时插件照常工作，只失去共享日志投影。
2. 藏墨新增 `scan` 命令与设置页“历史消息”区域：确认范围（全部会话或当前会话）后按当前规则扫描最近 1000 条尚未保护的消息，超过上限可再次扫描；只插入当前账号的保护标记，返回扫描数、上锁数和变更会话，写审计并广播 `plugins.changed`。规则匹配与展示标签移动到[插件服务端入口](plugins/builtin/veil/src/server.ts)，宿主只保留事务、加密、口令、审计与存储。扩展[藏墨 README](plugins/builtin/veil/README.md)、测试与模块说明。
3. 新增 `ui.shortcut.v1`：客户端插件在具备工具页时可声明聊天顶栏、消息菜单和多选栏入口；[快捷入口组件](packages/frontend/src/plugins/shortcuts.tsx) 只打开插件自己的工具页，消息文本或所选文本只在内存中作为初始输入，用户点击运行后才进入隔离程序。清单校验、插件中心权限说明、SDK 类型与 [宿主接口文档](docs/plugin-development/HOST-API.md) 同步更新。
4. [服务端构建检查](scripts/build/build-server.mjs) 断言 QuickJS 隔离运行时只进入聊天服务包；[隔离执行](packages/plugin-loader/isolate.ts) 在上下文创建后才开始 50 ms 执行预算，避免把模块加载计入插件执行时间。
5. 侧栏主导航可收缩滚动，保留底部账户条；集成夹具更新导航数量、等待消息行与动作按钮挂载、等待转发消息行增长，并新增客户端插件快捷入口打开工具页并运行的浏览器断言。数据库与管理员文档补充四表、日志页与扫描协议；测试坑表补入本轮四类夹具形状。

**验证。** 最终代码上 `pnpm run check` 通过：插件预装目录重算、`plugin:test`、环境模板与工作区检查、三个包 `tsc` 全部通过，离线套件 **274 项通过**，浏览器契约 **36 项通过**（Chromium 与 WebKit 各 18）。`node scripts/build/build-server.mjs --check` 通过四个入口并确认隔离运行时只进入聊天包。`node scripts/test-local.mjs --skip-offline` 在 WSL 隔离 MySQL/Redis 与 Edge 上通过 **7 项集成**，浏览器夹具 **64 个阶段**通过，覆盖目录提交与公开投影、共享日志写入、历史扫描与重复扫描、搜索与投影、调色板 QuickJS、客户端插件快捷入口与工具页运行、嵌套聊天记录与多选转发、设置页脚与 320 像素导航对齐。测试使用独立测试库与 Redis 库 15，前端产物由脚本重建。

**未验证。** 维护者尚未在现有开发实例人工验收本轮新增的扫描对话框、快捷入口和日志页显示；远端 GitHub CI 未运行；部署库没有执行 `db:plan` 或 `db:sync`；管理端日志页与 `plugin_logs` 的真实浏览器显示未单独验收；无代码改动的登录阶段夹具在本轮多次运行中偶发超时（错误口令 Toast 或首次引导按钮），同代码重跑通过，原因未定位，需要在 CI 观察；尚未实现平台通行密钥、延迟上锁、逐条消息独立加密信封、插件通用私有存储、服务端命令和定时任务、任意 React 组件贡献。未改 `.env`，未起停维护者开发服务，未执行 Git 写操作。

**下一步。** 维护者只读执行 `pnpm run db:plan`，确认新增的 `plugin_logs` 与既有插件三表，再在现有开发实例做一次浏览器人工验收（设置 → 藏墨 → 历史消息、聊天顶栏/消息菜单/多选入口、两端日志页），将结果记录在本节。



## 2026-12-18 插件工程、装载与开发路由

**现象。** 调色板原先只有描述和说明，第三方作者无法脱离宿主开发。管理目录的数据库提示没有指出受影响的插件。开发页面加载失败，Vite 在 index.html 标题处报告无法解析 JavaScript。

**根因。** 色阶逻辑留在宿主，插件没有独立程序入口和交付物。数据库就绪状态使用了整页提示。带点号的详情路由使用尾部匹配，误将 `/src/plugins/runtime.ts` 等模块请求改写成 HTML。两端现有监听的该模块在修复前返回 404。

**修复。** [装载器](docs/plugin-loader/README.md)统一包校验、依赖和生命周期。新增[独立工程、SDK 与示例](docs/plugin-development/README.md)，在[预装构建](scripts/build/plugins.mjs)分离客户端和服务端产物。两端插件中心提供使用提示、分组筛选、README 详情、安装预审、策略及日志。调色板承担色阶计算。藏墨按查看者保护新消息和手工选择，读取前检查可见性。浏览器临时查看仅驻留于当前界面。主机适配和权限限制见[保护路径](docs/plugin-loader/PROTECTION.md)。开发回退现在检查真实挂载点、请求目标和 HTML 接受类型，保留模块与 HMR 查询。未关闭错误浮层，未撤销原有改动。

**验证。** `node scripts/check-workspace.ts`、`node scripts/build-env-example.mjs --check`、`node scripts/build/plugins.mjs --check` 通过。三个 workspace 分别以 `tsc -p … --noEmit` 通过。`node scripts/build/build-server.mjs --check` 在内存核对过四个入口。分批运行 `node --test`，插件工程、插件宿主、协议、路由、搜索、主题、结构共 34 项，开发入口 6 项，HTTP、工作区、转发、传输、WS、媒体与社交 61 项通过。测试分阶段运行，未在最终改动后重跑全套。开发服务器 17880、17883 的 runtime.ts、center.tsx、veil.tsx 返回 200 和 JavaScript，聊天详情和工具页返回 200 和 HTML。离线原型曾在三个宽度检查 24 个条目。测试结论不覆盖正式 UI。

早期导出的字数助手已执行独立依赖安装与 `pnpm run check`，编译结果通过真实隔离调用。最终导出工程复核源码及归档内容，并用本机 TypeScript 显式指向各自 SDK 通过无输出检查。下列源码归档位于忽略目录 `.local`，仅本机存在，未上传。

| 源码归档 | 字节 | SHA-256 |
| --- | ---: | --- |
| CloseChat-workbench.zip | 10310 | e2553d2fe73674440d73fdefa22c2c9b44ee1c3594bb2d585ac9a1875a4d0801 |
| CloseChat-palette.zip | 11104 | 717b9332c00b463f133029a21bbd6179bda033a3d35dd233109cc63f1e9e3023 |
| CloseChat-veil.zip | 11282 | bd0841fd310fbbdfa424471c9661b9fde81b7fa038e1e268b23e6f677b905477 |

**未验证。** 独立调色板安装和根 `pnpm run check` 的自动审批在发送请求时断流，命令未执行。后续离线浏览器门禁被中断。新增 MySQL、Redis 和正式浏览器夹具、全量 CI、最终压缩包在仓库外干净安装、实际升级和跨设备体验尚未验证。未改本机配置、未执行数据库同步、未另起开发服务或提交。没有实现自动更新与签名、系统通行密钥、延迟锁、全历史扫描或附件临时解锁。隔离执行当前用进程内 QuickJS，第三方 UI 仅开放工具页和色板。保护路径通过真实多设备负例前不应依赖它存放敏感内容。

**下一步。** 在现有开发机的聊天页面刷新一次并进入“插件 → 调色板 → 详情”，核对模块加载、README 和数据库提示归属，将结果记录在本节。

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

**下一步。** 维护者在仓库根目录用项目 pnpm 10 执行 `pnpm run db:plan` 并审阅 `.local/db-plan.json`。上一轮结构已齐时只应新增 `search_terms`、`search_accounts`、`messages.search_indexed`、`messages_search_backlog`，无阻断项。不得复用旧计划。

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
