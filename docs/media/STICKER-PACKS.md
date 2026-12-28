# 动画贴纸的构建、分发与消息

“贴纸”位于输入面板的第三页。新账号从空列表开始，点加号打开热门表情，添加整包后按子分类选图。“笑脸与人物”包含 8 组 215 张贴纸，热门表情展示包内选定的 4 张。这里的“热门”由发行方选定，没有收集全站使用记录。

账号按包管理，消息按附件管理。移除一个包后，收件人仍可以打开以前收到的贴纸。对方无须安装同一个包。原有的 [GIF 表情库](STICKERS.md) 独立保存个人图片和动图。

## 使用和同步

| 入口 | 行为 |
| --- | --- |
| 聊天输入面板 → 贴纸 | 顶部切换包，搜索按分组、名称和替代文字过滤。点分类滚动到该组，滚动时选中对应分类。手机端右上角的关闭键只收起面板，输入区左侧的键盘键切回文字输入。“常用”按当前设备会话内的选择次数和新近程度排序，最多十张 |
| 设置 → 消息 → 贴纸与表情 | 两端使用 `/settings/messages/stickers`。聊天面板齿轮也到这里。点封面或包名打开预览，右侧管理菜单可归档或移除，移除需确认 |
| 热门表情 | 设置中，桌面点“浏览”打开下一层弹窗，移动端点整行进入 `/settings/messages/stickers/popular`。点精选图或预览图标可浏览全包，再点单张放大 |
| 已归档贴纸包 | `/settings/messages/stickers/archived` 可恢复或移除。归档隐藏输入面板里的包，仍占一个名额。暂未随当前版本分发的包可移除，恢复前需重新提供对应归档 |
| 桌面端点击表情直接发送 | 与 GIF 使用相同的账号开关。默认插入编辑器，开启后直发。移动端点选直接发送 |
| 大号表情 | 默认开启。无引用的单张动画贴纸沿用 GIF 的透明布局，正方形长边 156 CSS 像素。纯短表情消息可以放大，混排按行内尺寸显示 |
| 贴纸包动态顺序 | 默认开启。成功提交消息时把用过的包移到已安装列表前面。关闭后发送保持顺序。打开预览、选择后取消、发送失败都不提升包顺序 |

新表 `sticker_pack_libraries` 位于业务库，主键 `owner_id` 关联账号，`library` 为已安装和归档的有序包 ID、两个开关的 JSON。首次写入才建该账号的记录。两个列表合计最多 100 包。添加、归档、移除、设置更新与发送后的排序均使用行锁。变更通过已有的 `stickers.changed` 通知在线设备，重新读取设备封包中的目录。包详情按归档摘要缓存，设备身份变化时取消旧请求并清空目录。

## 从源文件构建

单独开发或审阅作品见[贴纸开发与放映室](../stickers/AUTHORING.md)和[源工程与分发格式](../stickers/FORMAT.md)。以下步骤用于把已审阅的作品编入宿主目录。

源目录为 [stickers/builtin](../../stickers/builtin/)。新增一包时复制目录结构，给目录和条目分别取稳定 ID。小写英文字母或数字开头，可含连字符，最多 63 个字符。包 ID 取自目录名。改名会改变账号订阅指向。每次修改前核对 [授权说明](../../stickers/builtin/smileys-people/CREDITS.md)，尤其是注明需确认使用范围的四份参考素材。

```text
stickers/builtin/<pack>/
  manifest.json    version、title、groups、primary、items
  CREDITS.md       作者、许可证、改动和分发条件
  json/<id>.json   每张独立的 Lottie 矢量源
  thumbs/<id>.svg  每张对应的静态封面源
```

[现有清单](../../stickers/builtin/smileys-people/manifest.json) 中 `group` 是从零开始的分组序号，`primary` 列出 1 至 8 个包内 ID。条目的 `symbol` 可以是一个完整的 Unicode 表情字素。没有对应字符的作品可以省略它，使用带方括号的名称作文字占位。不同包甚至同一个包里的不同条目都可以用相同占位。

```powershell
pnpm install --frozen-lockfile
pnpm run stickers:build
Get-Content -LiteralPath 'stickers/dist/index.json' -Raw -Encoding UTF8
```

[构建脚本](../../scripts/build/stickers.mjs) 按目录名排序扫描，将 JSON 压缩为 TGS，解压回读并比对。SVG 生成 160 × 160 的透明 WebP，提取 24 × 24 位的透明度轮廓供骨架使用。每包写入一个仅存储模式 ZIP，文件名为 `stickers/dist/<SHA-256>.ccpack`。归档里只有清单、署名、TGS 和 WebP。索引最后发布，只装载索引列出的版本。旧目录中的散落文件不会自动上架。

[读取器](../../packages/api-server/src/media/sticker-archive.ts) 核对索引、包摘要、清单、资源哈希和动画结构。单包最多 512 张、32 MiB，目录最多 256 包、合计 128 MiB。动画画布为 512 × 512，60 帧每秒，1 至 180 帧，TGS 上限 64 KiB，解压上限 1 MiB，限定为独立形状图层，拒绝外部引用和表达式。仅从可信构建部署，摘要校验无法替代发行来源验证。未开放用户或管理端上传。

开发启动、后端构建及发布门禁会构建归档。发行包携带索引及其实际引用的归档，浏览器产物只含界面、播放器和加载器。源码工作区按锁文件安装构建依赖。发行包里的 `pnpm run deps:ensure` 和 `pnpm run deps:check` 分别补齐和检查服务端生产依赖，无法代替源码安装或重建前端。

## 从目录到聊天记录

```mermaid
sequenceDiagram
  participant UI as 输入面板
  participant API as 聊天进程
  participant Media as 媒体存储
  participant DB as 业务库
  UI->>API: 读取热门目录、账号选择及指定版本详情
  API-->>UI: 设备封包内的尺寸、轮廓、条目和资源 ID
  UI->>API: 可见项申请 preview 或 original 票据
  API->>Media: 本地 packs 前缀准备加密变体
  API-->>UI: 设备封包内的票据
  UI->>API: 按票据中转下载密文
  UI->>API: materialize 指定条目与会话
  API->>DB: 核对成员、好友、已安装、容量和可复用对象
  opt 没有可复用的聊天附件
    API->>Media: 以聊天媒体密钥体系写入桶或本地
  end
  API->>DB: 新建待发媒体记录
  API-->>UI: 设备封包内的待发附件描述
  UI->>API: 已鉴权 WS 发送封包中的文字和附件位置
  API->>DB: 校验附件所有者及范围，提交消息、绑定附件、更新排序
  API-->>UI: 回执和按设备投影的消息
```

[HTTP 契约](../../packages/shared/src/endpoints.ts) 使用已有的 `/api/v1/stickers` 前缀。GET `/packs` 获取目录，GET `/packs/<revision>` 获取单包详情，POST `/packs` 接受 `install`、`archive`、`remove` 加 `pack`，或 `large`、`dynamic` 加布尔 `enabled`。下载沿用 `/<id>/<variant>/ticket` 和密文对象端点。未安装也能预览热门包，必须已安装才能申请 `/<id>/materialize`。服务端从归档按需准备密文，使用本地媒体后端的 `packs/` 前缀。浏览端收不到归档文件或本地路径。

| 标识 | 用途和生存期 |
| --- | --- |
| 包 ID、条目 ID | 包内 ID 只要求在对应包内唯一。显示名称和 emoji 都可以重复 |
| 归档 revision | 整个归档的 SHA-256，用于索引与详情缓存 |
| 资源 ID | `pack-` 加包 ID、条目 ID、替代文字、原件和封面摘要共同计算的 SHA-256，供目录预览和申请发送使用 |
| 消息 media_id | 每次发送独立申请。即使复用已有媒体位置也产生新的待发记录，绑定消息后按会话可见性授权 |

浏览时，[加载器](../../packages/frontend/src/media/sticker-assets.tsx) 预留行高，用轮廓过渡到静态封面，拿到可显示的动画帧再淡入。滚出视口时保留已加载封面，释放该项播放器。网格、编辑器和消息气泡在支持时共用最多两个 Worker 和 OffscreenCanvas，其他环境退回 light SVG。全屏查看采用可缩放的矢量播放器。查看器进场时暂停背景播放器，退场结束后恢复，避免与弹窗同时重绘。启用系统减少动态效果时列表使用静态封面。预览和动画复用媒体调度器和设备范围的缓存，内置动画原件的内存缓存上限为 512 条、16 MiB，超限、清缓存或更换设备后可能重新读取。

TGS 和封面沿用[加密媒体持久缓存](ENCRYPTED-MEDIA-CACHE.md)，以设备票据校验同一密文或跨信封的相同内容。

发出后，聊天附件归 [附件去重与云空间](CLOUD-FILES.md) 管理。包订阅不占聊天云空间。消息原件按发送者和已有内容复用规则计量，不按包计费。复用物理对象时还要比对静态封面摘要。两包即使动画完全一致，也可以保留各自的不同封面。原件和封面沿用聊天媒体的对象生命周期、密文校验和授权下载。服务端持有解密所需的密钥，消息锁仍执行服务端可见性策略，不能提供端到端加密保证。

## 文字占位与渲染

单发和混排都保留文字。以下是送入设备封包前的逻辑结构，尖括号内为示例占位，实际值为待发附件 UUID。

```json
{
  "text": "你好😀世界",
  "inline_media": [{ "offset": 2, "media_id": "<待发附件 UUID>" }]
}
```

“你好”占两个 UTF-16 码元，😀 占两个。编辑器只记录原子节点位置，[发件箱](../../packages/frontend/src/outbox.ts) 按顺序插入替代文字，后续位置加上已经插入的码元数。单发时也有位置 0 和完整替代文字。每条消息最多 6 个附件，插入后的文字最多 8000 个 UTF-16 码元。普通图片和 GIF 不消耗替代文字。

服务端从待发附件取 `lottie.pack`、`lottie.item`、`lottie.alt`，校验替代文字完全匹配且范围不交叠。客户端按这些范围切分文字，只替换被标记的部分。输入相同的普通 emoji 不会自动变成贴纸。准备附件时，界面使用本地草稿的贴纸资源引用。发送完成后使用消息附件。会话摘要和回复通过设备投影携带可见的静态封面引用。被锁定、撤回或不可见的内容遵循原有遮罩规则，不能从目录绕过消息授权。纯文字复制、搜索或缺少图像资源时仍有可读内容。

### 实时与历史的兼容显示

新页面的 WebSocket 在鉴权帧中声明 `inline_stickers: true`。历史、合并转发、回收站和临时查看请求用 `x-closechat-inline-stickers: 1` 表达相同能力。它只选择显示格式，不能授权访问媒体或解锁消息。[设备投影](../../packages/shared/src/projection.ts) 在权限过滤之后、缓存版本计算与加密之前处理兼容格式。保留原始消息，避免修改已有的回复、搜索和转发语义。

旧版会把每个附件插在文字之前，无法消费贴纸的文字范围。对未声明能力的连接，服务器只在显示副本中移除贴纸覆盖的文字，并重新计算后续附件位置。旧版仍能看静态封面。同一条消息中，自己输入的相同符号原样保留。服务器还在设备密文中保留按附件位置对齐的 `sticker_spans`。如果浏览器更新了页面，已有的 SharedWorker 仍沿用旧连接，[客户端解包](../../packages/frontend/src/secure-projection.ts) 可用这些标注无损还原正文和贴纸。已经下发到旧版的本地画面要在重新获取消息后才会更新。

同一条消息中的贴纸按包 ID、条目 ID 和出现顺序保留布局位置。回执到达时，资源从贴纸库预览切换为已授权的消息附件，外框持续挂载。若移除外框再插入，即使两次渲染最终高度一致，WebKit 也可能按中间缩短的内容高度截断滚动位置。回执不触发额外的滚动到底部操作，发送后上滑阅读的位置应保持不变。

贴纸和 GIF 消息复用列表的轮廓骨架。透明度掩码在媒体描述符中单独加密，转发时绑定新媒体 ID，设备取得的消息封包内才包含可显示的掩码。没有掩码的历史消息按附件显示尺寸占位。加载期间不改变并排或混排尺寸，也不需要先把贴纸包添加到接收方账号。

[会话列表和转发目标](../../packages/frontend/src/pages/conversation-list.tsx)按摘要的文字行高为每张贴纸留一个正方形。静态封面由制包时指定的 SVG 生成，即使动画第一帧为空白也能识别。[行内预览](../../packages/frontend/src/pages/chat-images.tsx)只读取消息已授权的 WebP 封面。进入滚动容器附近后才订阅预览，优先加载可见项。滚远后解除订阅并释放对象 URL，返回时沿用设备范围的预览缓存。

[封面引用](../../packages/shared/src/protocol.ts)的 `outline` 复用消息附件的 24 × 24 单色掩码。每张贴纸的轮廓为 72 字节，编码为 96 个 Base64 字符。生成可见摘要或回复时从已有附件读取，和媒体 ID、文字位置、替代文字一起放进[设备封包](../../packages/shared/src/projection.ts)，无需按会话另查贴纸库。锁定或撤回后不下发对应的封面引用，遮罩回复也不保留轮廓。

等待下载和解码时，[贴纸骨架](../../packages/frontend/src/media/sticker-assets.tsx)用掩码裁出真实形状，沿用 Fluent 的渐变和系统减少动态效果偏好。两张贴纸即使用同一个 emoji，也各自使用自己的轮廓。旧快照没有轮廓或掩码无法解析时，保留同尺寸的矩形骨架。读取或解码失败时在同一位置显示贴纸图标。名称或 emoji 留作无障碍名称与悬停提示，不会临时插入摘要。回复引用复用此预览，保留引用的原有尺寸。缺少封面引用的历史文字仍按原文显示。

用 `node scripts/check-browser-fixture.mjs --stickers-only` 运行[浏览器夹具](../../scripts/check-browser-fixture.mjs)。用两张内置封面生成不同的轮廓，经过设备封包和前端解包后检查遮罩与渐变位移。对照普通消息、贴纸与同字混排，等待、成功和失败三种状态下逐行检查高度和位置。跳到列表深处后，封面出现前后的总高度与滚动位置必须相同。折叠到隐藏摘要时不保留封面图片，展开后可恢复。受保护的摘要不读取封面。另见[摘要封包测试](../../tests/s0/transport-secrecy.test.ts)和[消息锁与引用集成用例](../../packages/api-server/tests/identity.mysql.integration.test.ts)。

## 升级和恢复

新部署和已有实例都先按 [README](../../README.md) 准备配置、数据库和依赖。启动不会执行 DDL。新建表位于业务库，既有消息表沿用附件和密文内容列。以下在工作区或发行包根目录分两段运行。

```powershell
pnpm run db:plan
if ($LASTEXITCODE -ne 0) { throw '生成计划失败' }
$plan = Get-Content -LiteralPath '.local/db-plan.json' -Raw -Encoding UTF8 | ConvertFrom-Json
$sha256 = $plan.digest
if ($sha256 -notmatch '^[0-9a-f]{64}$') { throw '计划摘要异常' }
$sha256
$plan.plans | ConvertTo-Json -Depth 30
```

核对目标库和全部变更，先备份。已有实例若无待执行项，直接运行 `pnpm run db:check`。有变更且已确认时，在同一窗口继续。

```powershell
pnpm run db:sync -- "--digest=$sha256"
if ($LASTEXITCODE -ne 0) { throw '结构同步未完成，请重新核对计划' }
pnpm run db:check
```

检查通过后重启聊天进程，关闭旧版标签页再打开以切换共享发送进程。计划摘要只对应这一次数据库计划，不能用归档版本替代。

| 现象 | 处置 |
| --- | --- |
| 贴纸包等待结构同步 | 核对业务库计划和授权。同步中断后重新生成并审阅剩余计划，保留账号数据 |
| 启动报告归档校验失败 | 恢复同一构建的索引及所有引用的归档后重启。源码环境可重新构建。保留数据库和已发消息媒体，不能用删除账号库来修复归档 |
| 发送返回 `invalid_attachment` | 核对待发记录的账号、会话、有效期和正文范围。点击重试会重新准备附件。错误时不会去掉附件发送纯文字 |
| 发送准备返回 429 | 贴纸包管理和上传分开计数。服务器明确拒绝且给出 1 至 60 秒的等待时间时，发件箱等候后重试一次。离线或取消时按原有队列规则处理 |
| 已安装的包在新版缺失 | 恢复该包 ID 对应的归档并更新索引，或从设置中移除。旧聊天记录通过自己的媒体记录读取 |

验证使用 `pnpm run check` 和 `pnpm run test:local`。离线覆盖[归档与配额](../../tests/s0/media.test.ts)、[范围、待发投影及重试](../../tests/s0/outbox.test.ts)。隔离集成见[真实存储和权限](../../packages/api-server/tests/identity.mysql.integration.test.ts)与[浏览器发送、回滚列表和归档恢复](../../packages/api-server/tests/chat.browser-fixture.ts)。真机验收应检查慢网下发送中的图文顺序、贴纸首帧、滚动返回、消息锁临时查看过期、移除后的历史可读性和同账号另一台设备的同步。
