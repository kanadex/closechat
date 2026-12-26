# 06 管理面板

管理端是独立应用，使用独立进程、端口、前端产物与会话。业务访问限定为身份、设备、授权、邀请码、插件目录及审计所需的元数据。部署配置经[文件发布命令](CONSOLE-CONFIGURATION.md)处理。管理端没有消息正文、设备密钥或消息解密路径。

## 管理工作台

仪表盘保留小时级消息和审计趋势，侧栏下一项“用户活跃”单独展示本实例的账号窗口、流量和逐日记录。查询定义、缺测、重试和保留时间见[本实例统计](DEPLOYMENT-ACTIVITY.md)。用户、邀请、授权和审计的表格与任务切换见[管理列表](ADMIN-LISTS.md)。

## 指定账号的登录设备

用户详情的登录设备页仅对有 `users.devices` 的 admin 与 superadmin 开放。非根管理员不能查看根账号设备，这里禁止撤销根账号。对其他账号点退出登录，按服务端返回的方式验证，默认只输入验证器动态码。票据绑定具体登录会话且只能使用一次。审计动作是 `user.devices.view` 和 `user.device.revoke`，不保存设备密钥、刷新令牌或验证码。

管理端和聊天端共用每台设备最后一次签发的登录判定。旧凭据不会在新登录退出后恢复。两端共用[设备列表](../../packages/frontend/src/login-device-list.tsx)，按最后在线或登录时间分组排序，展示机型、系统、在线状态、最近连接 IP、归属地和精确到秒的最后在线记录。数据来源和操作授权由各自入口负责。详见[登录设备与重连](../settings/LOGIN-DEVICES.md)。

独立管理监听接收同来源 WS 升级，路径为 `/admin/api/v1/users/<账号 UUID>/devices/events`。代理必须转发 Upgrade、Origin 与管理 Cookie。通知只含 changed，握手和通知前重新检查管理身份和权限。界面打开或获通知后经管理 API 读取该账号的白名单字段。数据库角色需要读取 users、devices 与 chat_refresh_sessions 的设备元数据，撤销写权限限于 revoked_at。禁止给管理进程授权密钥库。管理和聊天使用同一 Redis 服务与前缀传递变更，恢复订阅时重新校验。

## 进程与产物

| 项 | 值 |
| --- | --- |
| 后端入口 | `packages/api-server/src/admin/admin-server.ts` |
| 后端源码 | `packages/api-server/src/admin/`，依赖共享契约、限权仓储、管理事件、部署命令和管理认证 |
| 前端入口 | `packages/frontend/admin.html` → `dist-admin/`，构建命令 `pnpm --filter @closechat/frontend build:admin` |
| 监听 | `CLOSECHAT_ADMIN_HOST`:`CLOSECHAT_DEV_ADMIN_PORT` / `CLOSECHAT_ADMIN_PORT`（可绑任意网卡；默认建议回环，公网必须经独立 TLS 入口） |
| 路径 | 页面挂在 `CLOSECHAT_ADMIN_PATH`（默认 /admin），API 固定为 `/admin/api/v1` |
| 静态根 | `CLOSECHAT_ADMIN_WEB_ROOT=packages/frontend/dist-admin` |

聊天进程不加载管理路由，对 `CLOSECHAT_ADMIN_PATH` 一律 404；管理进程只提供管理事件连接，不装载聊天消息、设备握手和聊天 WS 入口。

## 初始化与登录

1. 首次启动时若根槽位未初始化，管理进程生成 32 字节一次性令牌，摘要写入 `admin_root_state.bootstrap_digest`，
   明文打印到控制台并写入 `.local/admin-bootstrap.txt`（0600），60 分钟内有效。
2. 开发环境打开 `http://127.0.0.1:17883/admin/`，生产环境使用与 `CLOSECHAT_ADMIN_URL` 一致的受限 HTTPS 入口和配置的管理路径。页面进入初始化：令牌 + 根用户名 + 强口令（≥16 位、四类字符中至少三类）+ 验证器密钥与动态码。
3. 初始化成功后根身份写入 `admin_root_state.account_id`，令牌立即作废；再次提交返回 `bootstrap_already_initialized`。
4. 日常登录：口令（Argon2id）+ 验证器动态码，独立 cookie `closechat_admin_session`，HttpOnly、SameSite=Strict、生产 Secure，会话与闲置期限均为 14 天，随有效请求同步续期。
5. 新授权账号首次登录先进入 MFA 登记（10 分钟一次性票据），绑定后才签发会话。
6. 登录失败对"账号不存在 / 无授权 / 口令错误"给同一响应；失败与成功都进审计。

## 权限

角色来自 `admin_grants`（`account_id + role + granted_by + granted_at + expires_at`），根身份独立记录在 `admin_root_state`，不是 grant，也不存在 `users.is_admin`。

| 权限 | viewer | moderator | admin | superadmin | 根 |
| --- | --- | --- | --- | --- | --- |
| 查看用户/邀请码/审计 | ✓ | ✓ | ✓ | ✓ | ✓ |
| 变更账号状态 |  | ✓ | ✓ | ✓ | ✓ |
| 创建/撤销邀请码 |  |  | ✓ | ✓ | ✓ |
| 查看授权 |  |  | ✓ | ✓ | ✓ |
| 授予/撤销角色 |  |  |  | ✓ | ✓ |
| 转移根身份 |  |  |  |  | ✓ |
| 查看仪表盘与用户活跃 | ✓ | ✓ | ✓ | ✓ | ✓ |
| 读取配置与版本 |  |  | ✓ | ✓ | ✓ |
| 测试、预览、补齐与媒体策略发布 |  |  |  | ✓ | ✓ |
| 启动参数、凭据替换和文件布局 |  |  |  |  | ✓ |

敏感写先调用 `POST /admin/api/v1/reauth` 换取绑定动作和目标的一次性票据，5 分钟内单次消费。登录和 `/me` 返回的 `actor.reauth_method` 决定验证表单。所有敏感操作默认用 `totp`，只输入验证器动态码。管理服务可通过 `AdminServiceDeps.reauthMethod` 选择 `password_totp`，同时校验口令与动态码。服务端按自身策略验证，客户端不按动作推断，也不能提交验证方式来改变策略。管理前端与服务端应同步升级。日常登录和首次登记的要求不变。缺票据返回 428，过期、复用或目标不符返回 401。授权和根转移以目标账号 UUID 绑定，提交时重新解析用户名并检查账号状态。

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | /bootstrap/state | 是否已初始化、令牌是否可用 |
| POST | /bootstrap/redeem | 一次性令牌 + 根口令 + MFA 证明 |
| POST | /login | 口令 + 动态码；无 MFA 时返回登记票据 |
| POST | /mfa/enroll | 登记票据 + 客户端生成的密钥与动态码 |
| POST | /logout | 撤销当前管理会话并清 cookie |
| GET | /me | 当前 actor 与到期时间 |
| POST | /reauth | 换一次性动作票据 |
| GET | /overview | 按权限提供聚合计数、管理与聊天进程状态、最近七天逐小时消息和审计活动 |
| GET | /activity | 最近 30 个部署时区自然日的汇总、跨日去重结果、最近采样时间和缺测状态 |
| GET | /environment | 字段、文件版本、受保护文本和历史 |
| POST | /environment/document | 生成候选文件，预览补齐或解析文本，返回行差异 |
| POST | /environment/test | 校验草稿、执行媒体策略样本、检查当前连接 |
| POST | /environment/preview | 生成差异和再认证目标 |
| POST | /environment | 重新核对目标、消费票据并发布 |
| GET | /users?query=&status=&role=&order=&limit=&offset= | 用户名或昵称前缀搜索。选择器传 picker=1，每页至多 8 项 |
| POST | /users/:id/status | 停用/恢复，需动作票据 |
| GET/POST | /invitations | 列表可传 status、mine、order 与分页参数。创建返回一次明文邀请码 |
| POST | /invitations/:id/revoke | 撤销邀请码 |
| GET/POST | /grants | 列表可传 status、role、order 与分页参数。写入授予角色 |
| POST | /grants/:id/revoke | 撤销角色（只删 grant） |
| GET | /audit?outcome=&action=&actor_id=&from=&to=&limit=&offset= | 审计查询 |
| GET | /audit/export?since_hours= | 白名单字段 NDJSON 导出 |
| POST | /root/transfer | 根身份转移（确认词 TRANSFER） |

所有非 GET 请求必须带 `x-closechat-admin-request: 1`，并校验同源 Origin；响应统一 `{ code, message, data, request_id }`。

## 审计

- 配置文件写入与数据库不能共用事务。`configuration.prepare` 先记录目标和变更范围，`configuration.apply` 记录结果。成功响应中的 `auditRecorded=false` 表示文件已发布，须核对审计记录，避免重复写入。
- 数据库内的业务写与审计写入同一事务的 `audit_outbox`（固定字段：action、actor、target、outcome、request_id、occurred_at、metadata 白名单）。
- 管理进程每 5 秒投递到独立审计库 `admin_audit_events`，(request_id, action) 唯一，重放幂等。
- 待投递积压 > 500 时，敏感写直接 503 `audit_backlog`，不静默丢弃。
- 审计查询与导出只读审计库；导出字段与页面完全一致，不含正文、密钥、令牌或口令。
- 管理端不提供"查看消息/导出私钥/解密"入口，代码中也没有对应端口。

## 验收步骤

1. `pnpm run dev` 启动，控制台出现一次性令牌，管理入口 <http://127.0.0.1:17883/admin/>。
2. 打开管理页完成初始化；刷新页面应进入登录页，令牌不可再用。
3. 用根账号登录 → 邀请码页创建 1 个邀请码（明文只出现一次）→ 用它在聊天端注册。
4. 授权页给新账号授予 viewer → 新账号登录需先绑定验证器 → 只能看不能写。
5. 用户页停用该账号（需再认证）→ 该账号的聊天会话立即失效。
6. 审计页能看到 bootstrap、登录、建码、授权、停用、导出等记录；导出为 NDJSON。

## 更换或丢失验证器设备

第二因素只有一份密钥。设备更换分两种情况，处理方式不同：

| 情况 | 做法 |
| --- | --- |
| 旧设备还在（换手机、重装 App） | 在旧设备或备份里取出那串 32 字符密钥，在新验证器里"手动输入密钥"重新添加，服务器不动 |
| 旧设备丢了 | 在**服务器本机**执行下面的重置命令，清掉该账号的绑定与会话，然后用口令登录并绑定新设备 |

```powershell
# 先预演，不写任何数据
pnpm run admin:reset-mfa -- example_admin

# 确认后执行；--reason 会进审计
pnpm run admin:reset-mfa -- example_admin --reason="手机更换" --confirm
```

命令做的事：删除该账号的 TOTP 凭据、撤销它所有未失效的管理会话、写一条
`admin.mfa.reset` 审计（带操作原因，来源标记 `local-cli`）。之后用口令登录，服务端返回
"需要先绑定二次验证"，页面会给出新的密钥并要求输入一次验证码，绑定即恢复。

这条路径要求**能登录服务器并读到部署凭据**，它是断链恢复，不是后门：不经过 HTTP，
不产生会话，也不能用来读取任何消息或密钥材料。普通管理员没有服务器权限时，由根管理员在
本机执行同一条命令（把用户名换成对方账号）即可。

### 那串 32 字符密钥是什么

`<32 位大写字母与 2–7>` 这种 32 字符、只含 A–Z 与 2–7 的字符串，就是 TOTP 的
共享密钥（20 字节的 Base32 表示），也就是验证器里那条账号的全部内容。保存它等于保存第二因素：

- 有用：换设备时直接导入，不必在服务器上重置；
- 敏感：它与口令合起来就能登录管理端，**不写进仓库、不写进 `.env`、不同步到云笔记**；
- 泄露后按"设备丢失"处理：跑上面的重置命令，用新密钥重新绑定。

## 运维命令

以下命令从源码仓库根目录执行。使用编译归档时，在发布根运行 `pnpm run admin` 或 `node packages/api-server/dist/admin-server.js`。生产入口、证书和访问控制见 [Ubuntu 部署](07-UBUNTU-DEPLOYMENT.md)。

```powershell
pnpm --filter @closechat/frontend build:admin
node packages/api-server/src/admin/admin-server.ts
```

首次升级先用 `pnpm run db:plan` 核对 `admin_sessions` 等表。仅在发现新增结构且完成备份与审阅后，按[数据库运维](05-DATABASE-OPERATIONS.md)应用本次摘要。

## 插件管理与运行日志

侧栏的插件和日志位于审计之后。首次进入插件页先阅读来源与权限提示。选择安装后可导入本地 JSON 或指定 GitHub 仓库的完整提交，核对 README、变更权限、运行端及兼容范围。首次安装默认关闭。纯客户端插件由用户在聊天面板本机安装，管理端不代为分发；带服务端程序的插件安装在服务端，双端插件的客户端部分由客户端随目录自动同步。启用、停用、策略与版本切换只要求 plugins.write 权限与管理会话，不再重复再认证。返回版本冲突时刷新目录，重新阅读变更再批准。

策略页单独配置托管客户端的必需、推荐、可选或禁止状态。更改客户端策略与关闭服务端程序的效果不同。用户不能通过聊天面板修改全站策略。有关启动、结构未就绪和权限不足的反馈见[管理接口与策略](../plugin-loader/PROTOCOL.md)。

插件列表与详情的数据表入口会打开独立的“插件数据库”子路由，列出该插件声明的表名、字段、主键、索引、待应用 SQL 与 blocker。存在待同步项时，卡片和详情中的数据库按钮显示未同步字段数量角标；数据库未同步的插件不会加载其客户端界面、主题或菜单，卡片同时显示缺少的表。插件数据库子页点击“同步数据库结构”后，与创建邀请码一样只要求当前验证器动态码换取一次性票据，票据绑定当前计划摘要，服务端重新计算一致才执行，并记录 `plugin.schema` 审计；不叠加口令，也不使用插件专用通行密钥。存在需要回填、改类型或删除的 blocker 时只显示原因，不提供执行入口。插件基础表尚未建立与某个插件数据库待同步是两种状态：前者仍需部署者走数据库结构流程，后者可由具有 plugins.write 的管理员在该子页完成。只读角色看不到同步按钮。

侧栏日志页按时间合并本页面记录、服务端插件生命周期日志与管理审计事件。服务端插件日志来自 `plugin_logs`，包含聊天与管理进程的启动装载、目录变更、策略刷新、结构同步、命令执行、插件通过 `host.log` 提交的业务日志、扫描完成和校验入口故障；管理审计只显示受控动作与结果。日志保留最近约 2000 条且只存固定说明、插件标识与级别，不记录口令、消息正文、请求体、设备封包或个人规则。原始终端输出不送入浏览器。
