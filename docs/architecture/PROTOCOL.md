<!--
status: active
version: 0.1.0
stage: S0
summary: "查找聊天、设备、WebSocket 与管理进程的对外契约。"
-->

# 后端接口

> **现行**（版本 `0.1.0`，阶段 S0）
>
> 聊天 HTTP 使用 `/api/v1`，管理请求使用独立会话和 `/admin/api/v1`。两边的写请求标记也不同。聊天连接通过 `auth` 后还要发起 `sync.request`，收到 `sync.response` 才能发送消息。
>
> 旧客户端对照 2026-12-09 的接口清单（[`7bfc4de`](https://github.com/kanadex/closechat/commit/7bfc4de752f704ee86c35f9c5e97040215cb482b)）时，要另核对重连后的增量同步。`more_pending` 表明仍有后续批次，`message.ack` 只证明发送事务已提交。设备收妥与账号读位按[投递与未读](../chat/DELIVERY-AND-UNREAD.md)分别核对。

聊天 API、WebSocket 与独立管理进程的对外契约集中在这一篇。路径常量来自 `packages/shared/src/endpoints.ts` 与 `packages/shared/src/admin.ts`，任何地方都不得手写字符串拼路径。

## 1 通用约定

| 项 | 取值 |
| --- | --- |
| 聊天 HTTP 前缀 | `/api/v1` |
| 管理 HTTP 前缀 | `/admin/api/v1` |
| WebSocket 路径 | `CLOSECHAT_WS_PATH`，默认 `/ws` |
| 健康检查 | `GET /health/live`（不带版本前缀） |
| 响应包络 | `{ code, message, data, request_id }`，`code = 0` 表示成功 |
| 鉴权 | `Authorization: Bearer <access token>` |
| 写请求标记 | 非 GET 需 `x-closechat-request: 1`；管理端用 `x-closechat-admin-request: 1` |
| 刷新令牌 | HttpOnly、SameSite=Strict、`Path=/api/v1/auth` 的 cookie |
| 时间 | 一律 Unix epoch 毫秒 |

失败响应示例：

```json
{ "code": "not_friends", "message": "Friendship is required", "data": null, "request_id": "8f3c..." }
```

## 2 聊天 HTTP

### 2.1 认证与握手

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| POST | `/auth/register` | 邀请码注册；16 KiB 体积上限；先过 Redis 准入 |
| POST | `/auth/login` | 口令核验并绑定设备，返回短期访问令牌并写刷新 cookie |
| POST | `/auth/refresh` | 轮换刷新令牌；重复使用旧令牌会撤销整个会话 |
| POST | `/auth/logout` | 撤销会话并清 cookie |
| GET | `/auth/handshake` | 返回 RSA 公钥（SPKI DER base64）与指纹 |
| POST | `/auth/handshake/start` | 下发 `pq`、`server_nonce`、`salt` 与指纹 |
| POST | `/auth/handshake/dh` | 校验 RSA 加密的分解结果，返回 `g`、`dhPrime`、`gA` 与临时密钥封装的 `sealed` |
| POST | `/auth/handshake/complete` | 校验 `g_b`，落设备 `auth_key`，返回 `authKeyId` |

握手是设备级密钥协商：`auth_key` 从不上网，服务端只保存 KEK 封装后的材料。三步各自 120 秒内有效，`server_nonce` 一次性。

### 2.2 资料

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/me/profile` | 读本人资料（短信封包投影） |
| PATCH | `/me/profile` | 改昵称、简介、头像、隐私项；只接受 JSON |
| GET | `/profiles/lookup?username=` | 精确用户名发现，返回关系态 |
| GET | `/profiles/by-name/:username` | 公开主页；`?view=card` 对好友放宽到基础身份 |

### 2.3 好友

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/friends` | 好友列表 |
| POST | `/friends/directory` | 当前登录会话的设备封包，支持查找、分页、摘要、头像、通知确认及活动日历 |
| GET | `/friends/requests` | 申请首页的设备封包，翻页改用目录命令 |
| POST | `/friends/request` | 发起或刷新申请，反向申请仅在原申请未过期时等同接受 |
| POST | `/friends/cancel` | 撤销本人发出的待处理申请 |
| POST | `/friends/accept` | 接受 |
| POST | `/friends/reject` | 拒绝 |
| POST | `/friends/remove` | 删除好友，保留会话与历史 |

好友变更的内层命令包含 `username`。只有 `friend.request` 允许可选的 `verification` 字符串，长度上限和有效天数见[共享契约](../../packages/shared/src/profile.ts)。服务端按双方身份绑定验证信息密文。申请页条目的 `request` 给出相对查看者的方向 `outgoing`、过期标志 `expired` 和可展开的验证信息。状态取自 `relationship`。过期项允许重新申请。其他目录、普通账号投影、管理端和变更事件均不含验证信息。摘要中的可选 `expiresInMs` 表示下一个未决申请的剩余有效时间。

好友变更命令只接收 `{ ciphertext }`。解包后按路径核对 `friend.request`、`friend.accept`、`friend.cancel`、`friend.reject` 或 `friend.remove`，同时校验当前登录、设备和时间。目录命令的类型为 `directory`。成功响应也使用设备封包，失败无明文回退。旧客户端需同步升级。详见[查找和申请](../chat/GLOBAL-SEARCH.md)。

目录命令 `activity` 接受目标用户名、年份和可选日期。服务端用当前设备身份校验[主页、热力图和会话权限](../settings/PROFILE-ACTIVITY.md)。关闭展示时访客只收到隐藏状态、当前日期与请求年份等公共边界，不含历史年份、活动日和明细。允许展示时年度格子提供日期、数量、等级与下限标志。指定日期后只列当前可读的会话动作，其他部分返回私有合计。

`window: "recent"` 返回从 `recentFrom` 到 `today` 的日格和当月明细。`current` 仍取当年，`year` 取指定自然年。日期范围允许选到当年年底，服务端只读取截至今天的记录。详见[跨年日历与时间轴](../settings/PROFILE-ACTIVITY.md#跨年时日历和时间轴各看哪一段)。

日明细的 `conversations[]` 按[活动对象契约](../../packages/shared/src/profile.ts)返回。会话 `id` 只用于打开已有会话。私聊的 `target.kind` 为 `direct`，`target.counterpart` 相对主页主人取值。另一方即查看者时仅给 `"viewer"`，本人查询时给 `{accountId, username}` 或在账号不可用时给 `null`。不传会话标题、私人备注或头像。旧版 `peer` 没有收件人语义。预留的 `group` 目标仅包含授权标题，不含成员列表，当前服务不产生群聊数据。详见[身份解析、备注边界和群聊接入条件](../settings/PROFILE-ACTIVITY.md#活动对象与显示身份)。

目录命令 `summary` 返回本人设备可读的完整隐私快照和待处理通知。隐私设置变更使用 `acknowledgePrivacy` 提交一个偏好修订号和非空的 `items`。每项包括通知 ID、通知版本及与该项匹配的选项。单条 `acknowledge` 仍可使用。字段由[服务端通知目录](../settings/CLCT-NOTICES.md#多个变更同时到达)绑定。已处理一部分、版本改变或偏好冲突时拒绝整批并重新读取，不会替未展示的通知补写回执。更新时先部署支持合并回执的服务端，再部署对应的前端。


### 2.4 会话与历史

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/conversations` | 会话列表，摘要与头像按设备封包 |
| POST | `/conversations` | 按用户名打开或创建会话 |
| GET | `/conversations/:id/messages` | 历史分页：`before_seq`、`after_seq`、`around_seq`、`limit`；`forward_group=<groupId>` 读取当前账号可见的一层聊天记录快照，嵌套 `groupId` 为 `root:index...`，最多三层可打开。普通历史的 `reading=1` 可返回[设备封包的阅读索引](../chat/DELIVERY-AND-UNREAD.md#列表历史与已读)，同次访问用 `reading_from` 与 `reading_to` 固定范围 |
| GET | `/settings/messages` | 当前账号的 `forward_privacy`、`desktop_sticker_direct` 和只读的 `sticker_setting_available` |
| PUT | `/settings/messages` | 仅接受一个可写布尔字段，回读最新设置并通知同账号设备。缺少桌面偏好列时写该项返回 409 |
| GET | `/message-trash?before=&limit=` | 当前账号消息回收站；条目正文设备封包，`before` 为 `deleted_at:conversation_id:seq` 稳定游标，`limit` 1-100，默认 50 |
| POST | `/conversations/:id/read` | 前台跟随最新页时上报累计已读，服务端用 `LEAST(seq, conversations.seq)` 夹住，返回当前设备的封包摘要并通知同账号设备 |

无游标时返回最新一页（页内升序）；`around_seq` 用两次有界索引查询，两侧各给一个续页指示。`forward_group` 不再另设独立 HTTP 端点：它返回同一 `messages: HistoryMessage[]` 列表与设备密文包，解包后仍是普通 `MessageContent`（发送者名称快照位于密文内容内），前端复用普通消息解码器与聊天气泡组件。

### 2.5 媒体

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| POST | `/media/uploads/:conversationId` | 旧入口。鉴权与会话检查后返回 415，改用下方初始化和密文 PUT |
| POST | `/media/uploads/:conversationId/init` | 设备封包返回上传票据与单图密钥，或已复用的附件 |
| PUT | `/media/uploads/:mediaId/original` | 本地模式写入密文大图 |
| PUT | `/media/uploads/:mediaId/preview` | 本地模式写入密文预览 |
| POST | `/media/uploads/:mediaId/complete` | 校验大小与 SHA-256，回读确认原图格式、帧预算及 WebP 预览 |
| GET | `/media/:mediaId/:variant/ticket` | 取设备封包票据（含单图密钥、对象键、长度、摘要） |
| GET | `/media/:mediaId/:variant` | 同源密文中转 |

`variant` 只有 `original` 与 `preview`。两条下载路径都只返回密文，浏览器校验长度与摘要后自行解密。

### 2.6 表情库

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/stickers` | 列出当前账号已完成的表情，设备封包 |
| POST | `/stickers/collect` | 从可见消息图片添加到表情（`{ media_id }`） |
| POST | `/stickers/uploads/init` | 相册添加表情的上传初始化 |
| PUT | `/stickers/uploads/:stickerId/:variant` | 本地模式写入密文变体 |
| POST | `/stickers/uploads/:stickerId/complete` | 校验摘要、格式、单帧预览与原图尺寸并完成上传 |
| GET | `/stickers/:stickerId/:variant/ticket` | 取设备封包的下载票据 |
| GET | `/stickers/:stickerId/:variant` | 同源密文中转 |
| POST | `/stickers/:stickerId/materialize` | 物化为暂存聊天媒体（`{ conversation_id }`） |
| DELETE | `/stickers/:stickerId` | 从当前账号删除表情 |

表情库按账号隔离，每账号最多 100 张，不占聊天 5 GiB 配额；物化结果解包后为带有 `presentation: "sticker"` 的 `ImageAttachment`，消息引用物化后的媒体 ID。普通图片不带此标记，不能按 MIME 推断来源。库内条目可带 24 × 24 位的 `outline`，不进入消息。引用头内可选的 `reply_media` 取 `image`、`sticker` 或 `mixed`，与引用正文一同受到投影限制。设计与鉴权细节见[表情库](../media/STICKERS.md)。

上传初始化请求可声明 `mime`，原图只允许 `image/webp` 或 `image/gif`，省略时按 WebP 校验。下载票据按变体给出 MIME，预览固定为 WebP。图片和表情的初始化、完成、从消息添加与物化成功时，`data` 只含 `ciphertext`。服务端使用当前设备封包，浏览器必须先解包再读取结果。细节见[动态图片](../media/ANIMATED-IMAGES.md)。

## 3 WebSocket

2026-12-20，恢复了重连后的增量同步（[`bda8f35`](https://github.com/kanadex/closechat/commit/bda8f3512f4838265ae1a4beef850b7b007f9557)）。收到 `more_pending: true` 时还有后续批次，不能把首批响应当作本次同步结束。

连接后必须先 `auth`，再 `sync.request`，收到 `sync.response` 后才允许发送；`message.send` 在提交事务后才回 `message.ack`。

```text
auth ──▶ connection.ready ──▶ sync.request ──▶ sync.response ──▶ 可发送
                                                   │
message.send ──▶ 校验封包 ──▶ 事务写入 ──▶ message.ack
                                   │
                                   └──▶ message.new（逐设备封包）+ conversation.update
```

### 3.1 客户端帧

| 帧 | 关键字段 | 说明 |
| --- | --- | --- |
| `auth` | `token`、`device_id`、`protocol` | 连接后第一条 |
| `sync.request` | `request_id`、`cursors[]`、可选 `bounded: true` | 每会话 `after_seq`，最多 200 个游标。声明支持大缺口快照与批量投递 |
| `sync.accept` | `request_id`、`token` | 解开快照后原连接确认一次，范围由网关保存 |
| `message.send` | `client_msg_id`、`conversation_id`、`chat_type`、`ciphertext` | 密文上限 1 MiB |
| `message.recall` | `conversation_id`、`seq`、`ciphertext` | 只能撤回自己发送的 |
| `message.forward` | `client_msg_id`、`conversation_id`、`source_conversation_id`、`seqs[]`、`mode`、`include_source`、`ciphertext` | 客户端帧字段与密文动作 `{action:'forward', ...}` 一致；逐条模式 `include_source=false` 表示按普通消息转发且不写来源署名，合并模式固定为 `true`；目标会话须为好友且来源与目标均为成员；批内重试复用同一 `client_msg_id` |
| `message.delete` | `conversation_id`、`seqs[]`、`ciphertext` | 密文动作 `{action:'delete', conversation_id, seqs}`；只隐藏当前账号自己的消息可见性并进入本人回收站，绝不修改对方列表或回收站；不得携带 `scope`，旧客户端带 `scope` 或替对方删除的动作必须拒绝 |
| `message.restore` | `conversation_id`、`seqs[]`、`ciphertext` | 密文动作 `{action:'restore', ...}` 一致；只恢复当前账号自己的可见性 |
| `message.view` | `request_id`、`conversation_id`、`ciphertext` | 密文内为 `{action:'view',conversation_id,pivot,visible}`，至多 100 个严格升序的可见序号，空数组仅查询 |
| `message.read` | `conversation_id`、`seq` | 兼容累计已读，只接受真实序号 |
| `sync.ack` | `message_ids[]` | 按设备确认投递 |
| `ping` | `nonce` | 25 秒心跳 |

### 3.2 服务端帧

| 帧 | 关键字段 | 说明 |
| --- | --- | --- |
| `connection.ready` | `session_id`、`device_id`、`server_salt` | 建立连接级盐与序号 |
| `sync.response` | `messages`、`conversations`、`deleted_messages`、`friends`、`requests`、`presence`、`cursor`、可选 `visibility`、`more_pending`、`checkpoint` | 首轮快照；`deleted_messages` 是当前账号权威删除标记（`conversation_id`、`seq`、`deleted_at`），恢复后该条不再出现 |
| `message.ack` | `client_msg_id`、`server_msg_id`、`seq`、`duplicate` | 提交成功才发 |
| `message.new` | `message` | 逐设备封包 |
| `sync.slice` | `request_id`、`conversations`、`checkpoint` | 后续会话摘要与独立确认令牌，增量合并，不替换首批列表 |
| `message.batch` | `messages[]` | 协商后同一次逐条转发可合并成一帧，每条独立封包。见[重连与未读](../chat/DELIVERY-AND-UNREAD.md) |
| `message.recall.ack` | `request_id` | 撤回事务完成 |
| `message.forward.ack` | `request_id`、`seqs[]`、`duplicate` | 转发事务提交后返回新建或首次提交的消息序号 |
| `message.delete.ack` | `request_id`、`conversation_id`、`seqs[]` | 删除事务提交后确认 |
| `message.restore.ack` | `request_id`、`conversation_id`、`seqs[]` | 恢复事务提交后确认 |
| `message.deleted` | `conversation_id`、`seqs[]` | 仅推给执行删除的本人账号设备，不向会话另一方广播 |
| `message.restored` | `conversation_id`、`seqs[]` | 仅推给执行恢复的本人设备 |
| `message-settings.changed` | 无 | 本账号的消息设置有变化，正在使用该快照的界面重新读取 |
| `conversation.update` | `conversation` | 摘要、未读、关系变化 |
| `presence.update` | `account_id`、`status`、`devices` | 仅好友且对方开启共享 |
| `directory.changed` | `data` 设备封包 | 校验账号后重读摘要和打开的列表。同步完成时另读一次，`requests` 保留空数组。旧的 `friend.*` 事件仅留客户端接收兼容 |
| `pong` | `nonce` | 心跳回应 |
| `error` | `request_id`、`code`、`message` | 见错误码表 |

### 3.3 错误码

`auth_required`、`auth_failed`、`protocol_mismatch`、`invalid_frame`、`not_a_member`、`not_friends`、`secret_unsupported`、`duplicate_conflict`、`rate_limited`、`invalid_reply`、`invalid_attachment`、`recall_forbidden`、`message_upgrade_pending`、`server_busy`、`internal`、`invalid_forward`、`forward_too_deep`、`invalid_selection`、`delete_forbidden`。删除与恢复帧已接入网关、内存仓储与 MySQL 事务；`forward_too_deep` 保留给后续显式深度错误。

## 4 管理端

独立进程、独立端口、独立 cookie 会话；不加载聊天消息、握手或 WS 模块，也不具备解密能力。

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/bootstrap/state` | 是否已初始化、令牌是否可用 |
| POST | `/bootstrap/redeem` | 一次性令牌 + 根口令 + 动态码 |
| POST | `/login` | 口令 + TOTP；无 MFA 时返回登记票据 |
| POST | `/mfa/enroll` | 登记票据 + 生成密钥与动态码 |
| POST | `/logout` | 撤销会话并清 cookie |
| GET | `/me` | 当前操作者与到期时间 |
| POST | `/reauth` | 根据登录或 `/me` 返回的 `actor.reauth_method` 提交 `totp`，仅在 `password_totp` 模式附加 `password`，换一次性动作票据 |
| GET | `/users?query=&limit=&offset=` | 用户列表 |
| POST | `/users/:id/status` | 停用或恢复，需动作票据 |
| GET/POST | `/invitations` | 列表；创建时明文只返回一次 |
| POST | `/invitations/:id/revoke` | 撤销邀请码 |
| GET/POST | `/grants` | 列表；授予角色 |
| POST | `/grants/:id/revoke` | 撤销角色，只删 grant |
| GET | `/audit?action=&limit=&offset=` | 审计查询 |
| GET | `/audit/export?since_hours=` | 白名单字段 NDJSON 导出 |
| POST | `/root/transfer` | 根身份转移 |

敏感写操作（改状态、建/撤邀请码、授/撤权、根转移）必须先 `POST /reauth` 换票据，票据绑定动作与对象、5 分钟、单次消费。

## 5 不变量

1. `seq` 在会话内单调；回退视为客户端缺陷。
2. `message.ack` 只在事务提交后发出；未提交不得本地假确认。
3. 幂等键是 `(sender_device_id, client_msg_id)`；同键不同内容返回 `duplicate_conflict`。
4. 已读位写入前夹在 `conversations.seq` 以内；乐观消息的合成序号永不发出。
5. 媒体消息必须引用已完成校验的对象；未认领对象按 TTL 清理。
6. 线上只有设备封包：正文、摘要、引用、系统行、头像都不以明文出现。
7. 管理端没有任何消息正文、设备密钥或解密入口。
8. HTTP 与 WS 共用同一套协议语义与错误码，不各写一份。

## 6 相关文档

- [私聊契约与验收](../chat/02-PRIVATE-CHAT-CONTRACT-AND-ACCEPTANCE.md)：页面级状态与验收判据。
- [消息时间线](../chat/MESSAGE-TIMELINE.md)：`seq`、`anchor_seq` 与撤回。
- [消息卡片、多选与转发](../chat/MESSAGE-CARDS-AND-FORWARDING.md)：消息类型、来源资料实时/快照、嵌套读取、删除与回收站。
- [发件箱与上传队列](../chat/MESSAGE-OUTBOX-AND-UPLOAD-QUEUE.md)：客户端两段式发送。
- [传输保密](../chat/MESSAGE-TRANSPORT-SECRECY.md)：封包投影与解包单点。
- [管理面板](../operations/06-ADMIN-CONSOLE.md)：进程隔离与审计。

---

[文档索引](../index.md#架构)　[架构、部署与安全](01-ARCHITECTURE-DEPLOYMENT-SECURITY.md)
