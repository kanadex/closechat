<!--
status: active
version: 0.1.0
stage: S0
summary: "使用 Linux 预编译归档完成首次安装、升级和恢复。"
-->

# 07 在 Ubuntu 部署 CloseChat

> **现行**（版本 `0.1.0`，阶段 S0）
>
> 本文适用于 Linux 预编译归档。自 2026-12-20 起，运维脚本随归档交付（[`6047c9a`](https://github.com/kanadex/closechat/commit/6047c9a734059dc41496190e62ed254fb3d52da2)）。先核对解压目录中的命令和运行环境，包含 `deps:ensure` 的归档才能使用下文对应的依赖准备步骤。
>
> 新装实例先确定数据库布局和服务身份。覆盖升级沿用原配置、密钥和持久化数据，不能通过修改 `CLOSECHAT_DB_LAYOUT` 迁移旧库。无法确认原库、密钥或备份时，先保留正在运行的版本。

本文使用已编译的 Linux 发布包，适用于首次安装、原地覆盖和切换版本。需要 Node.js 22.18 至 24、pnpm 10、MySQL 8、Redis 和提供 HTTPS 的反向代理。以下路径、域名与端口仅用于说明接线方式。请先确认你实际管理的服务目录、数据库、网络与备份位置。除特别注明外，命令在服务器的 Bash 中执行。

## 拓扑

```text
用户浏览器      HTTPS / WSS     chat.example.org     聊天进程 127.0.0.1:17880
运维浏览器      私网 HTTPS      admin.example.org    管理进程 127.0.0.1:17883
聊天进程        业务与密钥表     MySQL                 Redis
管理进程        业务与审计表     MySQL                 独立管理会话
```

聊天和管理进程分别托管各自的页面和 API。为管理域名设置独立证书和私网访问控制，仅授权运维人员可达。为各进程分别授予必要的数据库、配置与密钥访问权限。管理进程无需聊天解密材料。应用端口、MySQL 和 Redis 不向公网开放。

## 监听地址

`CLOSECHAT_HOST` 和 `CLOSECHAT_ADMIN_HOST` 接受 IP 字面量。同机反代时显式绑定 `127.0.0.1`。跨主机代理使用受控网卡地址，限制回源并保护跨机链路。`0.0.0.0` 监听所有 IPv4 接口，`::` 可用于双栈监听。实际可达性还取决于系统、防火墙和安全组，检查启动日志中的监听地址，再从预期网络验证。

## 0. 先确认库布局

新模板写入 `CLOSECHAT_DB_LAYOUT=single`。已有一个适用的空库且已授权时，可直接配置业务连接。需要分库隔离时显式设为 `separate`，配置业务、密钥和审计各自的连接。升级先核对原布局和库名，不要通过改布局迁移数据。见[数据库结构与运维](05-DATABASE-OPERATIONS.md)。

## 准备发布目录与覆盖升级

以下步骤适用于包含 `deps:ensure` 的新归档。以部署账户操作，确保它能写入发布目录和自己的 pnpm 缓存。不要混用 `sudo pnpm` 与普通用户。若遇到 `EACCES`，先核对报错的完整路径、文件属主和运行账户，保留密钥的 0600 权限。

首次部署解压 Linux 包到空目录。升级前备份现有发布目录、配置和密钥，优先在新目录解压完整包并接回原有配置与持久化路径。原地覆盖时先停止聊天和管理实例，暂停 MCS 自动重启，保留 `.env`、`.local/` 及其他业务数据。不要只覆盖 `dist`，还要更新清单、锁文件、隐藏文件和启动脚本。

```bash
cd /opt/closechat  # 替换为包含 package.json 和 pnpm-lock.yaml 的实际发布根目录
pnpm run deps:ensure
pnpm run deps:check
pnpm run env:init
# 审阅 .env，设置 NODE_ENV=production 并填写第 4 节的连接信息
# 全新实例按下文准备空库、结构和密钥，启动前完成第 4 节的配置
```

`env:init` 可在安装依赖前单独执行。新文件采用开发默认值，已有文件按[配置同步规则](CONFIGURATION-SCHEMA.md)补齐。升级无需重新生成密钥。若旧版本省略数据库名或使用存储服务商的隐式端点与区域，先填入原有目标。逐项核对媒体源站、外显地址和历史桶配置，见[媒体存储](../media/MEDIA-STORAGE-AND-CONFIGURATION.md)。部署完成后再启动两项服务。若升级失败，保持停服，恢复上一份完整发布目录及匹配的配置，确认数据库兼容后再启动。

### 启动时怎样补装

推荐在部署阶段执行上述检查，提前发现下载或权限问题。即使 MCS 直接执行 `node packages/api-server/dist/server.js` 或 `admin-server.js`，新包也会在加载服务模块前执行相同检查。旧包没有这些入口，需先更新整个归档。

- 首次启动、旧目录缺少成功记录、锁文件或依赖声明变化、平台或 Node ABI 变化、外部包入口缺失时，执行 `pnpm --filter @closechat/api-server... install --prod --frozen-lockfile`。例如升级新增 `ip2region/node` 时，即使保留了旧 `node_modules` 也会补装。找不到可用的 pnpm 10 时，Node 入口尝试通过 npx 调用清单指定版本。离线环境需事先准备 pnpm 和对应平台缓存。
- 安装后复查入口和清单，成功才写入 `node_modules/.closechat-production`。正常重启不调用包管理器。`deps:check` 只读，缺失、变化或正在安装时返回非零。它检查外部模块入口，不替代服务启动、原生库加载和数据库验收。
- 两个进程共用发布根的 `.closechat-install.lock`。等待方最多等待五分钟。安装失败时返回非零，修复网络、权限或归档问题后重新执行 `deps:ensure`，不要放宽锁文件校验。若进程被强制终止，先停两项服务并核对锁内 PID，确认没有安装器或子进程运行后才移除残留锁。
- 依赖安装不执行数据库变更。仅在有结构变更时按第 2 节审阅计划。

## 1. 准备 MySQL 账户与空库

已有库跳过创建。新实例请数据库管理员根据[建库示例](../../scripts/provision-databases.sql)准备空库，单独授权。脚本里的库名可替换，分库语句需要按布局选择；它不会从 `.env` 读取目标或为任意来源创建授权。

下面的命令用于验证服务身份。把主机、端口、用户名和库名替换成实际值。密码由客户端提示输入。远程数据库应同时指定受信 CA 和主机名校验。

```bash
mysql --protocol=TCP --host=127.0.0.1 --port=3306 --user=closechat --password \
  --database=closechat --execute='SELECT DATABASE(), CURRENT_USER(); SHOW GRANTS FOR CURRENT_USER();'
```

核对当前库、匹配的账户与授权。分库时分别核对每个连接。发现权限错误先修正授权，切勿把管理员密码填入服务配置。

## 2. 审阅数据库结构

在发布根运行。结构工具读取 `.env` 与进程环境，进程环境中的同名变量优先。先确认明确填写了原有目标库名和端口。使用独立结构账号时，仅给本次命令提供对应角色的 `SCHEMA_USER` 和 `SCHEMA_PASSWORD`。

```bash
pnpm run db:plan
```

检查输出和 `.local/db-plan.json`。各角色均为 `add=0 blockers=0` 时跳过同步。出现阻断项先核对目标和结构差异。仅当需要新增表、可安全补齐的列或普通索引，且已备份并审阅本次 SQL 时，单独执行下面的同步命令。

```bash
pnpm run db:sync "--digest=<替换为本次审阅的 sha256>"
pnpm run db:check
```

复查所有角色均为 `add=0 blockers=0`。摘要变化时重新生成并审阅计划。服务启动不执行 DDL。

若数据库仅允许服务器本机连接，优先在服务器执行检查。需要从授权工作站核查时，可在工作站建立 SSH 本地转发。示例中的远端端口要和数据库实际端口一致。

```bash
ssh -N -L 127.0.0.1:13306:127.0.0.1:3306 operator@host.example.org
```

仅给此次工作站检查进程指定 `127.0.0.1` 和本地转发端口，结束后关闭隧道。不要把转发端口写进服务器配置，也不要将生产连接交给测试命令。

## 3. 生成密钥（服务器，本机一次）

```bash
cd /opt/closechat
pnpm run secrets:init
chmod 600 .local/secrets.env .local/keys/server-rsa.pem
```

生成消息体密钥、KEK、JWT 访问/刷新、限速 HMAC、管理端会话密钥与 RSA-2048 私钥。脚本只补齐缺失项，不覆盖已有材料。
**RSA 私钥与数据库备份必须分开保存**；更换信任锚需要先规划客户端 pin 迁移。

## 4. 配置并运行

以下是单库、同机反代的示例片段。用它核对第 0 节生成的文件，保留其他配置。替换示例域名、目录、账号、口令与服务地址。已有实例保留原来的业务库名和密钥。

```dotenv
NODE_ENV=production
CLOSECHAT_HOST=127.0.0.1
CLOSECHAT_HTTP_PORT=17880
CLOSECHAT_ADMIN_HOST=127.0.0.1
CLOSECHAT_ADMIN_PORT=17883
CLOSECHAT_PUBLIC_URL=https://chat.example.org
CLOSECHAT_ADMIN_URL=https://admin.example.org
CLOSECHAT_DB_LAYOUT=single
CLOSECHAT_DB_MYSQL_HOST=127.0.0.1
CLOSECHAT_DB_MYSQL_PORT=3306
CLOSECHAT_DB_MYSQL_USER=closechat
CLOSECHAT_DB_MYSQL_PASSWORD=<替换为该实例的口令>
CLOSECHAT_DB_MYSQL_DATABASE=closechat
CLOSECHAT_REDIS_URL=redis://127.0.0.1:6379/0
```

生产 URL 应与浏览器访问的 HTTPS 来源一致。非标准端口写入 URL，不附加路径或尾斜杠。应用从安装位置推导静态文件路径，只有自行移动前端产物时才设置 `CLOSECHAT_WEB_ROOT` 和 `CLOSECHAT_ADMIN_WEB_ROOT`。数据库经非回环网络连接时为每组配置 `SSL_CA_FILE`，确保校验服务端身份。

在两个独立实例或终端分别执行一条命令，工作目录为发布根。发布包无需执行构建命令。

```bash
node packages/api-server/dist/server.js
node packages/api-server/dist/admin-server.js
```

用 systemd 时配置两个独立 unit，指向实际 Node 路径、发布根和对应入口，分别指定服务身份和访问权限。确认依赖与配置就绪后再启用失败重启策略。若 unit 分别命名为 `closechat-chat` 与 `closechat-admin`，可用 `journalctl -u closechat-chat -u closechat-admin` 排查启动错误。MCS 也使用这两个入口，分别设置工作目录。

## 5. 首次初始化管理端

先配置第 6 节的聊天反代和独立的私网管理 HTTPS 入口。首次启动管理进程后，以有权读取初始化材料的账户在服务器本机查看一次性令牌。

```bash
cat .local/admin-bootstrap.txt
```

通过受限管理域名打开 `https://admin.example.org/admin/`，完成根账号、强口令和验证器绑定。令牌有效期 60 分钟，用后失效。不要转发令牌或包含令牌的日志。创建邀请码、登录和找回验证器的步骤见[管理面板](06-ADMIN-CONSOLE.md)。

如果管理 HTTPS 代理仅监听服务器回环，可将其 TLS 端口转发到工作站。以下示例假设远端私有代理监听 8443。浏览器仍须使用证书覆盖的管理域名，令该域名在工作站解析到回环，`CLOSECHAT_ADMIN_URL` 也要包含实际浏览器端口。

```bash
ssh -N -L 127.0.0.1:8443:127.0.0.1:8443 operator@host.example.org
```

## 6. 反向代理

下面是已有 TLS 证书的聊天虚拟主机示例。替换证书位置、域名及回源端口，上传限制按实际媒体策略调整。

```nginx
server {
  listen 443 ssl;
  server_name chat.example.org;
  ssl_certificate /etc/nginx/tls/chat.fullchain.pem;
  ssl_certificate_key /etc/nginx/tls/chat.key;
  client_max_body_size 10m;
  location / {
    proxy_pass http://127.0.0.1:17880;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_read_timeout 75s;
  }
}
```

管理端口不要出现在任何公网监听或反代配置里。

### 登录设备的来源地址

HTTP 登录与 WS 升级必须经过相同的取址策略。按聊天进程看到的直接连接方选择一个模式。以下三种配置是相互独立的例子，同一地址不能加入多个模式。未列出的 TCP 来源一律忽略转发头。只把受控代理列入信任范围。信任回环地址意味着同机能访问该端口的其他进程也能提交该头，多租户主机应先隔离回源网络。

- **上面的 Nginx 单跳示例**。聊天进程设置 `CLOSECHAT_LOGIN_PROXY_IPS=127.0.0.1`。Nginx 覆盖 X-Real-IP。若前方还有 CDN，应先通过 [Nginx realip 模块](https://nginx.org/en/docs/http/ngx_http_realip_module.html)只信任经过验证的 CDN 上游，再将还原后的地址传给应用。
- **SamWaf 与 Cloudflare Tunnel 分别直连同一回环端口**。确认两个入口都覆盖 X-Forwarded-For 或把连接来源追加到最右端后，聊天进程只设置 `CLOSECHAT_LOGIN_XFF_PROXIES=127.0.0.1`。如果另有代理从 IPv6 回环接入，核实后可追加 `,::1`。IPv4 映射地址自动归一。这里只信任一跳，不能用来穿透任意级联代理。不要同时将同一回环地址指定为 Cloudflare 专用来源，另一入口的请求也能携带同名头。Cloudflare 的 Pseudo IPv4 使用关闭或 Add Header，避免覆盖真实 IPv6。
- **专用 Cloudflare 回源**。只有专用 tunnel 进程连接的回环入口才使用 `CLOSECHAT_LOGIN_CLOUDFLARE_PROXIES=127.0.0.1`。边缘直接回源时按实际网络维护 [官方地址段](https://www.cloudflare.com/ips/)，可填写逗号分隔的地址或 CIDR。回源应认证并限制访问。使用 CF-Connecting-IP，仅遇到伪 IPv4 才读取 CF-Connecting-IPv6。详见 [Cloudflare 对转发头的说明](https://developers.cloudflare.com/fundamentals/reference/http-headers/)。

验证时从不同网络分别登录，确认新卡片最近 IP，再切网触发 WS 重连，检查更新后的 IP 和不变的登录时间。配置错误时，已信任代理缺失所需头或末项格式错误会拒绝该次登录或 WS 鉴权，不采用另一种头。回退时清除新增的聊天进程环境变量并重启该进程，重新使用 TCP 对端。历史地址只在后续有效连接时更新。

## 7. 验收、备份与恢复

- 用实际监听端口在服务器检查两个进程的 `/health/live`。再通过 HTTPS 验证聊天登录、WS 收发、断线重连和历史附件回读。确认公网无法访问管理入口。
- 数据库、密钥、配置、媒体卷、私有桶和 `.local/plugins/store/` 要能对应到同一恢复点。单独保护 `.local/keys/server-rsa.pem` 和 `.local/secrets.env`，不要和数据库备份一起公开分发。
- 恢复时先停止两个进程，核对目标和所需版本，恢复配置与密钥、实际使用的库、媒体和插件包。确认结构兼容后再启动，复查旧消息、旧媒体、插件状态和管理登录。不得在部署库上做恢复演练、压测或写入测试数据。

---

[文档索引](../index.md#运维)　[数据库结构与运维](05-DATABASE-OPERATIONS.md)
