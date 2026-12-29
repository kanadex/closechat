# CloseChat UI 原型

```powershell
Start-Process ./dev/ui/chat/index.html
Start-Process ./dev/ui/stickers/index.html
Start-Process ./dev/ui/search/index.html
Start-Process ./dev/ui/community/index.html
Start-Process ./dev/ui/queue/index.html
Start-Process ./dev/ui/settings/index.html
```

从工作区根目录执行。这是一个独立静态页：不构建、不连接服务端、不读取真实账号，全部数据是页面内的合成夹具。

## 联系人、申请与年度活动

[社区原型](community/index.html)提供合成联系人、申请、名片和年度活动。检查 320、600、960 和 1900 像素宽度下分组标题吸顶、滚动区贴边、可用行宽、重复申请去重和深浅主题。在「申请」展开长留言，在「已发送」中重新申请。先取消一次，再修改留言发送。核对同一人只出现一次、日期组末行保留底线和「已过期」提供重发操作。点前两位联系人的头像，对照有昵称和仅有用户名时的名片。再点头像进入主页，核对在线状态与用户名的间距明显大于昵称与用户名的间距。窄屏下检查底部主操作与资料两侧对齐。打开主页先看十二月，选择一天后点「显示更多活动」追加十一月，通过「跳至」跨过连续空月。翻到最早记录之前，仍可继续按月追加，空月保留月份和空状态。点「查看全年」核对闰年包含第 366 天。用「选择时段」或 Shift 点选两个日期，中途可切换年份。跨多年时先显示最近一段，继续追加至选区起点后再按月翻阅。再在「我的主页」切换本人、共享会话、其他访客和关闭热力图，核对日期提示、活动行、私有合计和整块隐藏。打开「隐私变更」检查搜索、资料和主页三组是否连续显示。关闭模糊匹配后昵称搜索一并关闭。将生日设为仅自己，确认后再切换主页的查看身份核对。原型选择仅保留到刷新，实际账号按[通知版本](../../docs/settings/CLCT-NOTICES.md)保存回执。[主页活动日历](../../docs/settings/PROFILE-ACTIVITY.md)解释这些场景各自允许查看的内容。生产组件与数据契约见[全局搜索](../../docs/chat/GLOBAL-SEARCH.md)。原型不验证设备密钥、授权和多端同步。

## 聊天原型

选择「长文本」往返滚动，核对 12 px 顶距、同段换时和下一枚时间胶囊连续推顶；系统行随内容离开。正式行为见[时间轴规则](../../docs/chat/TIME-LADDER-AND-TIMELINE-SEPARATORS.md)。

消息多选与转发的设计基线、合集卡片和嵌套深度见[消息卡片、多选与转发](../../docs/chat/MESSAGE-CARDS-AND-FORWARDING.md)。聊天原型随后在同一页面演示消息行菜单进入选择模式、逐条/合并转发预览、嵌套卡片的只读展开和深度上限；它只使用虚构消息，不代表服务端功能已经接入。

在 [聊天原型](chat/index.html) 查看消息、回复、图片和撤回。新增独立交互域使用自己的子目录与入口，索引保留到该区域的链接。

在深浅两种主题下，把鼠标移到自己和对方的引用区。悬停和按下时整块底色随气泡变色，移开后还原。姓名、时间、摘要与图片始终可见。桌面点整块定位，窄屏点箭头定位、点单图查看、点说明留在原处。用长文本检查回复栏只占编辑区上方的两行，取消按钮始终可用。设备封包、媒体权限和跨端撤回由[正式夹具](../../docs/chat/MESSAGE-TIMELINE.md)验证。

桌面选中草稿中的几个字后点快捷回复，直接键入应替换原选区。编辑器失焦后重复回复同一条，每次都应回到正文。窄屏从气泡菜单重复回复同一条，或打开表情面板后回复，焦点都应回到正文。原型演示焦点归属，实际菜单退出和视口联动由正式组件夹具验证。

[多选规范](../../docs/ui/MESSAGE-SELECTION.md)要求双方的对勾同列，同行留白可切换选择，操作层沿用原输入区。正式夹具另外核对键盘、长按和草稿恢复。

[贴纸原型](stickers/index.html)用合成数据演示第三个页签、空库、两层弹窗、归档与恢复。缩到 320 像素后，热门表情切换为独立页。实际设备票据、播放和消息配额由[正式夹具](../../docs/media/STICKER-PACKS.md)验证。

[会话摘要示例](stickers/index.html#summaries)可在浏览器离线打开。依次点「加载中」「已加载」「失败」，对照普通消息、单张贴纸和同字混排的行高。示例用内置封面的透明区域演示轮廓和渐变。正式[会话列表](../../packages/frontend/src/pages/conversation-list.tsx)与转发目标共用摘要，使用可见消息的静态预览。长列表、解码失败与滚动位置由[浏览器夹具](../../scripts/check-browser-fixture.mjs)验证。

用 `Start-Process ./dev/ui/chat/index.html` 打开聊天页。桌面在历史区与编辑区之间拖动图片，对照高亮、收件人确认、取消和草稿保留。桌面打开浮层，窄屏打开底栏面板。在两个宽度分别切换表情符号和 GIF 后刷新，核对还原上次页签。原型只写入 `closechat.prototype.input-tab.v1`。用原型的 320 和 600 像素按钮检查左侧图形跟随按钮、右侧图片轮廓在 40 像素点击区内居中，检查输入后的图标变化。窄屏符号页可用左下角关闭、右下角退格，关闭后核对草稿仍在且没有主动聚焦。正式页面另测 548 像素宽度。另用 `Start-Process ./dev/ui/settings/index.html` 核对设置开关。

在 960 像素下清空正文，点 GIF 页的合成表情，不再点编辑器，直接打字。字符应出现在图片右边。在 320 和 600 像素下从已聚焦的正文打开面板，点符号后面板保持打开，点键盘键后焦点回到正文。关闭途中重开，旧动画不得移走新面板。原型仅演示面板尺寸和焦点归属，文件选择器返回、视觉视口平移和软键盘高度按[正式验收步骤](../../docs/ui/DESKTOP-COMPOSER-AND-MOBILE-MESSAGE-ACTIONS.md#可见高度与阅读位置)另测。

在[文件页原型](files/index.html)连续滚过两个日期分组。日期条贴着工具栏下沿，卡片左右两侧不会从条内露出。核对下一组日期推走前一组，向上滚动能恢复原位置。

正式版在 [ChatComposer](../../packages/frontend/src/pages/chat-composer.tsx) 保存选区和草稿，[移动输入面板](../../packages/frontend/src/pages/mobile-input.tsx) 跟随真实键盘遮挡，[拖入](../../packages/frontend/src/pages/composer-interactions.tsx)与[发送过渡](../../packages/frontend/src/pages/send-motion.ts) 对齐发件箱和消息列表。原型和正式页面在窄屏均使用真实气泡节点，在原行内保持头像旁的右缘，先将左缘和正文向右收拢，再向上离开输入栏。历史滚动到末尾时为胶囊留位，回看时可从胶囊背后通过。打开面板前分别在底部和历史中部停留，核对跟随和保留阅读位置两种结果。原型采用合成消息与简化的离散坐标，正式页面测量正文首行、工具区和最终气泡，并在回执到达后保留同一节点。原型没有真实设备会话、IME 或发件箱。账号同步、密文读写、缓存命中与发送坐标由[服务集成夹具](../../packages/api-server/tests/chat.browser-fixture.ts)核对，系统输入法交接需要实体设备。

无需登录即可在仓库根运行 `pnpm run check:browser`。脚本在独立页面挂载正式输入栏，重放延迟、分步收缩、顶边平移、相册返回旧视口与反向切换。验收看每帧的运动方向和边界。此项与外观原型分开，详见[交接过程](../../docs/ui/DESKTOP-COMPOSER-AND-MOBILE-MESSAGE-ACTIONS.md#交接过程中不得越过落点)。

## 消息页全局搜索

打开[搜索原型](search/index.html)，先聚焦空输入框查看最近会话，再输入关键词核对分组与更多入口。切换 320、600、960 px，检查列表与记录预览的切换、会话选择和点击定位。原型演示合成结果，不测后台算法。账号记录、设备投影、旧消息索引和高亮由[正式实现](../../packages/frontend/src/search/search.tsx)与[服务端契约](../../docs/chat/GLOBAL-SEARCH.md)共同定义。

## 文件与云空间

在[离线原型](files/index.html)检查卡片菜单与固定标题栏。滚动 `#files-scroll` 检查日期标题推顶；正式页面从文件操作菜单进入关联记录，切至队列再回来，最后通过标题栏返回父页核对筛选和阅读位置。

`Start-Process ./dev/ui/files/index.html` 打开[离线原型](files/index.html)。切换主题、空列表、断线和空间已满，核对窄屏入口、筛选和清理确认。正式 [Files 页面](../../packages/frontend/src/pages/files.tsx) 复用聊天预览和设备票据，合成数据不参与 [云空间裁决](../../docs/media/CLOUD-FILES.md)。

## 上传队列原型

[队列原型](queue/index.html) 是独立静态页，没有外层控制条。场景与主题用查询参数切换：

| 参数 | 取值 | 看什么 |
| --- | --- | --- |
| `state` | `uploading`、`failed`、`empty`、`long`、`multi` | 进行中、失败可重试、空态、长文件名与长会话名、多会话滚动 |
| `state=entry` | — | 桌面侧栏底部与移动端顶栏两个入口形态及角标 |
| `theme` | `light`、`dark` | 深浅主题 |

```powershell
Start-Process './dev/ui/queue/index.html?state=failed&theme=dark'
Start-Process './dev/ui/queue/index.html?state=entry'
```

版式约定：

- **一条消息一个分组**，同一会话的多条消息各自成组，不合并；分组头显示对方名称、附件数量与整体百分比。
- 展开后**逐附件一行**，显示文件名、大小与各自进度；后续文件类型沿用同一行结构。
- **取消只到消息级**，附件行没有独立取消；取消即整条消息离开队列。
- 折叠用 200 ms `cubic-bezier(.33,0,.67,1)` 的网格行高过渡，箭头同步旋转；`prefers-reduced-motion` 下全部关闭。
- 角标是活动附件数，桌面入口与移动顶栏入口都要有；超过 99 显示 `99+`。
- 已发送完成的条目不出现在列表里，队列只显示进行中与失败。

| 原型里的东西 | 正式实现（待接） |
| --- | --- |
| 分组与附件行 | `OutboxView.content.inline_media` 与 `uploads[]`，来源是会话所有者的发件箱快照 |
| 整体百分比 | 各附件进度的平均值，对应 `UploadQueueItem.progress` |
| 失败与重试 | 条目 `status === 'failed'`，重试复用同一 `client_msg_id` |
| 取消 | 丢弃发件箱条目，未认领的媒体对象由服务端 TTL 清理 |
| 入口与角标 | 桌面在账户行上方，移动端在顶栏主题按钮左侧，数量取活动条目数 |
| 路由 | `/queue`，与聊天同级；桌面入口是导航项，移动端入口在顶栏 |

## 设置、个性化与关于原型

在[设置原型](settings/index.html)打开「消息」，核对聊天记录、发送、转发、搜索四组。切换“桌面端点击表情直接发送”，检查开关与说明在窄屏的对齐。点击模糊搜索，方向键移动、回车选择，重新打开后按 Escape 返回触发器。隐私与缓存共用同一合成单选交互。正式子页使用 ChoiceMenu 和 AppMenu，入口、保存语义和窄屏规则见[设置规范](../../docs/settings/SETTINGS-AND-PERSONALIZATION.md)。首页维持原有布局。

[设置原型](settings/index.html) 是离线静态页，覆盖桌面左栏与移动列表两种布局、资料概要、隐私、安全、本地缓存、缓存内容、个性化与关于。点击设置导航或卡片切换页面；窄屏进入子页后左栏隐藏，标题栏出现返回设置的入口。缓存页可以模拟清理本地缓存，个性化页可切换主题卡片和强调色，关于页的标志可拖动或用方向键旋转。正式设置缓存页还会用 `tabResume` 保存页号和滚动锚点，原型只演示视觉。

本地缓存页头“清理缓存”覆盖所有本机副本。进入“查看缓存内容”，在图片卡展开“清理范围”，取消应保留三项，确认清理 30 天未使用的图片应剩两项，返回后聊天记录用量不变。原型以 12 月 24 日为模拟日期，刷新即复原。[正式页面](../../packages/frontend/src/pages/settings.tsx)按实际最近使用时间操作[本地加密缓存](../../docs/media/ENCRYPTED-MEDIA-CACHE.md#设置页入口)。

设置原型的“消息”项目包含转发来源隐私、合并卡片预览和消息回收站入口；回收站合成数据允许逐条恢复。恢复仅演示当前账号的消息可见性变化，不操作媒体或云空间。正式目标路由为 `/settings/messages` 与 `/settings/messages/trash`，实现状态以[设置设计](../../docs/settings/SETTINGS-AND-PERSONALIZATION.md)和[消息卡片设计](../../docs/chat/MESSAGE-CARDS-AND-FORWARDING.md)为准。

| 原型里的东西 | 正式实现 |
| --- | --- |
| 桌面设置左栏与移动列表 | [settings.tsx](../../packages/frontend/src/pages/settings.tsx)，同一路由按桌面与移动断点切换展示 |
| 账户卡片、资料概要、编辑资料 | 设置页的 `/settings/profile` 与 `/settings/profile/edit`，复用 `profile-fields.tsx`；右侧正文与文件页一样限宽居中，子页切换只过渡右侧内容区 |
| 隐私可见范围 | `/settings/privacy` 调用 `api.updateProfile({ privacy })`，字段来自服务端真实隐私契约 |
| 安全与服务器指纹 | `/settings/security` 与 `/settings/security/fingerprint`，读取 `rememberedFingerprint()` |
| 本地缓存占用与清理 | `/settings/data` 与 `/settings/data/cache-content`，数据来自 `mediaCache.stats()` 与 `mediaCache.list()`；缩略图复用共享 `ImageFrame`/内存 Blob 缓存并分页 |
| 消息设置与回收站 | `/settings/messages` 与 `/settings/messages/trash` 分别由 [消息设置及回收站](../../packages/frontend/src/pages/message-settings.tsx) 提供，原型只演示本页状态 |
| 外观模式与强调色 | [theme.tsx](../../packages/frontend/src/theme.tsx)，写入 `closechat.theme` 与 `closechat.accent` |
| 关于页仓库入口、版本、技术栈、开发者 | [about.tsx](../../packages/frontend/src/pages/about.tsx)，版本号下方、技术栈上方展示带 GitHub 图标的仓库地址 https://github.com/kanadex/closechat 和复制地址按钮；版本由构建注入，开发者顺序为 xfy2412、ddddqe2、kanadex；前两位链接 GitHub 并使用简洁 Octocat 矢量标记，kanadex 链接个人主页并使用音乐音符标记 |
| 立体标志 | 关于页 `Logo3D`，原型同步 24 层贴合原标志轮廓的玻璃厚度切片、表面高光与整块舞台拖动；不加外层外壳、边框和焦点外框；重置视角按钮默认占位隐藏，拖动时隐藏、惯性停止后淡入，再次拖动重新隐藏并在停止后出现，点击复位并淡出 |

原型使用合成账号、合成缓存占用和假头像字母，不读取真实账号、缓存或服务端。正式页面的资料保存、隐私保存、指纹清除、缓存清理确认、错误提示与真实 IndexedDB/WebFetch 不复制到原型中；原型中的“清理”只改变页面内的合成列表。正式实现使用 Fluent 卡片、字段和确认对话框，原型用原生按钮与选择框表达交互位置。设置页桌面拖拽宽度与刷新恢复由 [布局偏好](../../packages/frontend/src/ui-preferences/layout.ts) 负责，原型只表达分栏关系。

## 切换什么

- **视图**：聊天、好友、资料引导。三者在正式实现里是不同路由，原型用同一切换条并列比较。
- **状态**：默认、空、加载、失败、断线、非好友、长文本。断线时消息列表顶栏出现“已断开，点击重连”，聊天页顶栏显示的是对方在线状态，不是连接状态。
- **宽度**：320、600、960。320 下侧栏隐藏、按钮不拆行、气泡换行不横向滚动。
- **主题**：浅色与深色，对应正式实现的 Fluent tokens。

## 与正式实现的对应

| 原型里的东西 | 正式实现 |
| --- | --- |
| 会话行、未读、非好友标记 | `GET /api/v1/conversations` 与 `conversation.update`，数据在 `conversationsStore` |
| 聊天顶栏与在线三态 | `ConversationState.presence` 与 `presence.update` |
| 日期分隔、气泡时间、发送中/失败重试 | `message.new`、`message.ack`、8 秒确认超时、同 `client_msg_id` 重试 |
| 气泡两侧头像（点开资料） | `AvatarView` + `ProfileDialog`，数据来自 `GET /api/v1/profiles/by-name/:username` |
| 窄屏独立聊天页 | 路由 `/messages/:id`：窄屏展开同一聊天面板，返回到消息列表 |
| 个人主页 | 路由 `/:username`（保留名走 `/profiles/:username`），字段由服务端可见性投影决定 |
| 断线与重连按钮 | `socketStore` 状态机；重连后 `sync.request` 补偿 |
| 历史窗口与引用定位 | `GET /api/v1/conversations/:id/messages` 支持 `before_seq`、`after_seq` 和 `around_seq`。原型只滚动到已摆放的示例消息。 |
| 图片与图文 | 正式实现先按消息中的尺寸创建固定框，再由 `prepareAndUploadImage` 编码、加密并直传。原型延迟 600 毫秒加载合成图。 |
| 撤回与复制 | 同一时间线中的居中系统消息，位置等于被撤回的那一行；正式界面复用 Fluent 菜单和资料卡，复制只操作当前消息文本。 |
| 悬浮工具条 | 原型里位于输入区上沿之上的右侧，圆形按钮、容器无底色；“返回引用消息”只在从引用条跳走后出现，“回到最新消息”只在离开底部后出现。 |
| 请求失败 | 统一使用右上角 Fluent Toaster；非好友禁发和媒体未启用使用阻断对话框。见 [反馈规范](../../docs/ui/FEEDBACK-AND-ERROR-DISPLAY.md)。 |
| 好友行、待处理请求、接受/拒绝 | `GET /api/v1/friends`、`/friends/requests`、`/friends/accept|reject` |
| 资料引导三步 | `/welcome` 路由与 `api.updateProfile` |

## 本轮同步的差异

- 气泡结构改为 `头像 + （气泡 + 时间）` 两列：自己一侧头像在右，对方在左，时间始终在气泡下方，不再跑到气泡左侧。
- 窄屏聊天不再与列表同屏，正式路由 `/messages/:id` 使用响应式覆盖层；原型只模拟单页布局。
- 个人主页与资料弹窗共用同一份可见性投影，删除好友收进「更多」菜单，在线状态紧跟用户名。
- 消息操作在粗指针和 767px 以下常显，不再依赖 hover；会话行改用可键盘操作的容器，避免嵌套按钮。
- 图片上传改为浏览器编码和加密后直传；原型只表达加载前后同一几何，不复制真实加密逻辑。
- 消息多选、转发合集与消息回收站为新增设计域；正式数据结构、权限、媒体引用和 CI 状态以对应文档为准，原型不假装完成业务操作。
- 定位后的返回入口从列表末尾移到输入区上沿之上的悬浮工具条；撤回提示改画在原消息的位置，原型同步了这一处。

桌面原型演示分界线拖拽、无边框正文、独立发送列和有序图文。选图或粘贴图片时使用合成样图。窄屏附件在输入行上方单独预览，点气泡打开独立消息浮层。正式页面另外提供全屏图片缩放。见 [布局与验收](../../docs/ui/DESKTOP-COMPOSER-AND-MOBILE-MESSAGE-ACTIONS.md)。

原型桌面视图展示独立的导航折叠和会话列表宽度手柄。正式页面额外验证账户菜单、退出确认和刷新后的布局恢复。

## 纪律

- 正式组件是唯一实现；原型只用于在动手前定版式和状态。改动自定义版式、状态机或动效时，原型与正式组件同轮更新，差异写在本页。
- 原型不是正式页面，原型截图也不能当验收证据；验收必须在真实浏览器里走完注册→登录→资料→加好友→互发→删好友→重加。
- 页面不连服务端是刻意设计：它验证的是布局与状态表达，不是业务准入。
- 设置与关于原型同样只用合成数据；正式缓存条目、设置项和开发者资料以代码及设置文档为准。

## 插件与日志

[设置和转发原型](plugins/workflows.html) 展示验证页、分组列表、选择会话及转发预览。用 `?forward` 直接查看转发，用 `?chat` 查看两侧气泡、图标、动画和偏好。原型只使用合成数据，正式版采用宿主会话行、Fluent 弹层和路由动画。页面验证、授权过期和转发结果由独立门禁与隔离服务夹具核对。

[插件原型](plugins/index.html) 使用 24 个合成条目。`?state=intro` 进入使用引导，`empty`、`loading`、`failed`、`offline` 分别检查无记录、加载、错误和断连。`?theme=dark` 切换深色。320、600、960 三档核对搜索、分组吸顶、详情返回、筛选保留及日志。卡片与详情分列宿主服务和其他插件依赖，数量为合成数据。真实授权、安装、同步与自动重锁须在独立实例完成，原型不读写真实目录。

## 管理原型

直接打开 [admin/index.html](admin/index.html)。页面使用合成数据，独立展示仪表盘、用户活跃、用户、邀请、授权、审计、部署配置与数据库同步。展开多个分组，再折叠「服务与运维」，核对待处理角标。进入数据库同步，检查右侧箭头、字段和语句开合，使用模拟复查核对角标消失。对照[列表与筛选](../../docs/operations/ADMIN-LISTS.md)核对横向标签、局部滚动和卡片布局。切换浅深主题、侧栏和页面状态，检查窄容器、长名称、危险动作分区与配置差异。原型不读取工作区配置，不产生真实授权或发布记录。

在「用户活跃」对照万级摘要、完整账号数和逐日记录，核对旧版数据的说明。正式 React 入口、交互和复验路径见[管理端清单](../../docs/operations/ADMIN-CONSOLE-IMPROVEMENTS.md)。登录、插件管理和日志在各自既有入口验收。
