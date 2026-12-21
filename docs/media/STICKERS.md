# 表情库

账号级表情库：每个账号最多保存 100 张静态 WebP 表情，独立于聊天图片的 5 GiB 配额。浏览器在输入区提供表情入口与面板，支持从相册添加、从消息图片收藏、发送和删除；消息图片的“更多操作”与查看器工具栏也提供“收藏为表情”。

## 存储与密钥

- 表情资源保存在独立的 `stickers` 表，不使用 `media_objects`，也不会进入云文件列表或聊天配额统计。收起表情库只按 `owner_id + ready` 计算数量，已存在但未完成的上传在过期前也占用名额。
- 每张表情保存 `original` 与 `preview` 两个变体，沿用现有图片的 WebP 编码与信封格式：原图最长边 2560、预览最长边 512，单张编码后上限沿用图片上传上限。
- 对象键形如 `stickers/<UTC 年月>/<分片>/<UUIDv7>/<variant>.enc`，与 `media/`、`avatar/`、`export/` 一样经过存储层的键格式校验；私有桶策略、备份与迁移需覆盖这个新前缀，聊天云文件配额与清理不扫描它。
- 文件密钥使用 HKDF 上下文 `closechat/stickers/v1` 独立派生，再以 `sticker-key/<sticker_id>` 为 AAD 封存在 `descriptor.key`。文件内容仍由服务端加密保存，服务端能解密，因此不构成端到端加密。
- 表情对象不会被聊天消息直接引用。发送时物化出的媒体对象复制为新的密文（或复用已有聊天媒体位置并重封密钥），使用正常 `media_objects` 规则；之后撤回消息、删除表情或清理临时上传互不影响。

## 数据表

唯一真源是 [`schema.ts`](../../packages/api-server/src/schema.ts) 的 `stickers` 表：

| 列 | 说明 |
| --- | --- |
| `sticker_id` | BINARY(16)，主键，UUIDv7 |
| `owner_id` | 所属账号，外键到 `users.account_id` |
| `backend_id` / `key_prefix` | 加密对象的存储位置 |
| `descriptor` | JSON：附件元数据、封存文件密钥、变体长度与 SHA-256、`digest` / `proof`、`ready` |
| `ready` | 上传完成后置为真；只有完成行可列出、下载与发送 |
| `expires_at` | 未完成上传的过期时间；完成后为 NULL |
| `created_at` | 创建时间，用于列表倒序 |

这是新增表，部署时必须先执行 `pnpm db:plan` 审阅、再执行 `pnpm db:sync`；聊天进程启动不会自动建表，结构未同步时会拒绝启动。

## HTTP 接口

所有接口位于 `/api/v1` 下，必须携带登录态；除列表、下载票据与密文中转外，其余接口都只操作当前账号自己的表情。

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/stickers` | 当前账号已完成的 100 张表情，按设备封包的 `{ stickers: ImageAttachment[] }` |
| POST | `/stickers/collect` | 从可见消息图片收藏，请求体 `{ media_id }` |
| POST | `/stickers/uploads/init` | 相册添加上传初始化，返回与图片上传同形的票据与上传目标 |
| PUT | `/stickers/uploads/:stickerId/:variant` | 本地存储模式下写入密文变体 |
| POST | `/stickers/uploads/:stickerId/complete` | 提交两变体密文 SHA-256，校验 WebP、尺寸与摘要并完成 |
| GET | `/stickers/:stickerId/:variant/ticket` | 取得设备封包的下载票据，含文件密钥、对象键、长度与摘要 |
| GET | `/stickers/:stickerId/:variant` | 同源密文中转 |
| POST | `/stickers/:stickerId/materialize` | 把表情物化为可发送的暂存聊天媒体，请求体 `{ conversation_id }` |
| DELETE | `/stickers/:stickerId` | 从当前账号删除表情及其对象 |

`variant` 只有 `original` 与 `preview`。与聊天图片一样，上传初始化与完成返回 `ImageAttachment` 形状（`id` 为 `stickerId`），收藏与物化直接返回 `ImageAttachment`；列表由设备密钥封包。

## 浏览器界面

- 输入区图片按钮旁是表情按钮，打开锚定在底栏上方的表情面板；窄屏与桌面使用同一面板。面板打开时读取一次表情库快照，不使用定时拉取。预览经设备封包票据下载并在本机用 `api.sticker` 解密，加载由现有 `MediaScheduler` 调度。
- 点击表情会调用 `POST /stickers/:stickerId/materialize` 取得新的 `media_id`，再通过会话持有者的 `enqueue-media` 请求交给现有 outbox 发送；不写入输入框草稿、不携带当前文字或引用，也不会清掉正在编辑的草稿。发送时沿用普通图片的 WS 提交、重试与失败提示；单张图片消息继续走“不渲染气泡”的展示规则。
- 面板内的“添加表情”选择 JPEG、PNG 或 WebP 图片，复用浏览器图片的 WebP 编码与信封加密流程，经表情上传接口保存；成功后立即出现在面板里。面板会显示 100 张上限与上传进度。
- 消息菜单与图片查看器都提供“收藏为表情”：调用收藏接口后提示成功，重复收藏同一内容由服务端去重返回已有表情。点击“管理”后可以确认删除单个表情；已发送的消息不受删除影响。
- 表情库尚未接入跨设备实时推送；其他设备上的增删会在下次打开面板时看到。

## 授权与限制

- 列表、下载、物化、删除都要求 `owner_id` 等于当前账号；不属于自己的 ID 与不存在一样返回 404。下载还要求账号为 `active`。
- 收藏来源必须是当前账号能查看的消息图片：会话成员、账号为 `active`、消息未撤回、且满足受众限制。收藏复制密文并重新加密，原消息撤回不撤销已收藏表情。
- 物化要求当前账号是目标会话成员且与对方为好友；产出的暂存 `media_objects` 行与上传图片一样在 1 小时后未发送即过期，发送后由既有消息媒体链路负责配额、撤回与清理。
- 每账号最多 100 张；收藏/上传完成与数量检查在同一账号行锁下串行执行。超过时返回 409 `sticker_limit_reached`。
- 收藏、上传与物化沿用 `mediaUpload` 限速预算，票据与密文下载沿用 `mediaDownload` 预算。
- 表情库本身不计入聊天 5 GiB 配额；发送到消息中的图片仍按普通图片消息参与聊天媒体配额与自动清理。

## 生命周期

- 后台每 5 分钟清理过期且未完成的表情上传（删除行并尽力清理已写入对象）；服务关闭时清理定时器停止。
- 上传完成支持按相同 SHA-256 重试；收藏与上传完成都按 `owner_id + digest + proof` 去重，命中时返回已有表情并清理本次新对象。
- 删除表情只删除该表情行与其独立对象；已发送到消息中的媒体有独立对象或共享媒体位置，按消息规则保留或清理。
