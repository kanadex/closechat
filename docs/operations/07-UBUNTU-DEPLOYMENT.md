# 07 生产部署（Ubuntu）

业务库 `qzx_croom` 位于 Ubuntu 服务器 `192.168.1.185:7777`，**是生产数据库，不是测试库**。本文所有命令都在服务器上以 bash 执行；开发工作站只通过 SSH 隧道访问，不直接对生产库做跨网 DDL。

## 拓扑

```text
Ubuntu 服务器 192.168.1.185
  MySQL 8        127.0.0.1:7777   三套库：qzx_croom / qzx_croom_keys / qzx_croom_audit
  Redis          127.0.0.1:6379
  chat 进程      127.0.0.1:17880   页面 + /api/v1 + /ws
  admin 进程     127.0.0.1:17883   页面 /admin，API /admin/api/v1（本方案绑回环）
  Nginx          443              只反代聊天入口，保留 Upgrade
```

管理端**不**发布到公网。运维通过 `ssh -L` 隧道在浏览器打开 `http://127.0.0.1:17883/admin/`。

## 监听地址

`CLOSECHAT_HOST` 与 `CLOSECHAT_ADMIN_HOST` 只接受 IP 字面量。反代形态下两者都写 `127.0.0.1`，只有一个端口对外。
不走反代、直接暴露端口时写 `::`：Node 双栈在同一监听上同时收 IPv4 与 IPv6，客户端解析到哪一族都连得上；
写 `0.0.0.0` 只有 IPv4 套接字，IPv6 客户端连不上。

启动日志按可达性打印地址，只有 `其他设备 →` 那一行是别的设备能打开的地址。云服务器还要在安全组放行该端口，
端口放行和监听是两件事：日志里有地址不等于外部能连。

## 0. 先确认库布局

默认是三库布局。如果服务器上只有一个已有的 `qzx_croom`，在 `.env` 设 `CLOSECHAT_DB_LAYOUT=single`，
跳过第 1 节（不需要 root、不需要建新库、不需要授权），直接从第 2 节的结构同步开始。
单库布局的隔离代价见 [05](05-DATABASE-OPERATIONS.md)。

## 1. 建库与授权（仅三库布局，服务器 root）

把仓库里的脚本传到服务器，再执行：

```bash
# 工作站（PowerShell）
scp .\scripts\provision-databases.sql <ubuntu-user>@192.168.1.185:/tmp/closechat-provision.sql

# 服务器
ssh <ubuntu-user>@192.168.1.185
sudo mysql -h 127.0.0.1 -P 7777 -u root -p < /tmp/closechat-provision.sql
```

脚本默认授权给 `croom@'%'`；服务账号不同就先改脚本顶部的 `@app_user` / `@app_host`。
MySQL 的 root 若使用 `auth_socket`（Ubuntu 默认），可去掉 `-h` 与 `-p` 直接 `sudo mysql`；若设置了密码，保留 `-p` 交互输入，不要把口令写进历史。

验证（用服务账号，不用 root）：

```bash
mysql -h 127.0.0.1 -P 7777 -u croom -p -e "SHOW DATABASES LIKE 'qzx_croom%';"
mysql -h 127.0.0.1 -P 7777 -u croom -p -e "SHOW GRANTS FOR CURRENT_USER();"
```

应看到三个库，以及 `qzx_croom`、`qzx_croom_keys`、`qzx_croom_audit` 上的权限。出现
`Access denied for user 'croom'@'%' to database 'qzx_croom_keys'` 说明授权没有生效。

## 2. 结构同步（生产库，先审阅再执行）

推荐在服务器上、仓库目录执行，连接走本机回环：

```bash
cd /opt/closechat
corepack enable && pnpm install --frozen-lockfile   # 首次
pnpm run db:plan                                    # 只读，输出 SQL 与 sha256
pnpm run db:sync "--digest=<上一步的 sha256>"
pnpm run db:check                                    # 期望 add=0 blockers=0
```

只允许新增表、可安全补齐的列和缺失的普通索引；类型、主键、唯一键或同名异定义会进 blocker 并阻止执行。
执行前先备份三套库；同步不会删除或改写已有数据。

如果仓库只在开发工作站上，先建 SSH 隧道再执行，不要让工作站直连 7777：

```powershell
# 工作站 PowerShell，保持窗口打开
ssh -N -L 13306:127.0.0.1:7777 <ubuntu-user>@192.168.1.185
```

然后把本地 `.env` 的三套 `HOST/PORT` 改成 `127.0.0.1:13306`。回环目标不需要 TLS；之前为跨网直连写的
`CLOSECHAT_*_MYSQL_TLS=off` 可以保留（对回环无效），也可以删掉。

## 3. 生成密钥（服务器，本机一次）

```bash
cd /opt/closechat
pnpm run secrets:init
chmod 600 .local/secrets.env .local/keys/server-rsa.pem
```

生成消息体密钥、KEK、JWT 访问/刷新、限速 HMAC、管理端会话密钥与 RSA-2048 私钥。脚本只补齐缺失项，不覆盖已有材料。
**RSA 私钥与数据库备份必须分开保存**；更换信任锚需要先规划客户端 pin 迁移。

## 4. 运行

服务器上的 `.env` 至少满足：

```dotenv
NODE_ENV=production
CLOSECHAT_HOST=127.0.0.1
CLOSECHAT_HTTP_PORT=17880
CLOSECHAT_ADMIN_HOST=127.0.0.1
CLOSECHAT_ADMIN_PORT=17883
CLOSECHAT_PUBLIC_URL=https://<聊天域名>:<对外端口>
CLOSECHAT_ADMIN_URL=https://<管理域名>:<对外端口>
CLOSECHAT_DB_LAYOUT=single
CLOSECHAT_DB_MYSQL_HOST=127.0.0.1
CLOSECHAT_DB_MYSQL_PORT=7777
CLOSECHAT_DB_MYSQL_USER=croom
CLOSECHAT_DB_MYSQL_PASSWORD=<强口令>
CLOSECHAT_DB_MYSQL_DATABASE=qzx_croom
CLOSECHAT_REDIS_URL=redis://127.0.0.1:6379/0
```

客户端产物路径由代码从安装位置推导（`packages/frontend/dist`、`dist-admin`），
只有把产物放到别处才需要写 `CLOSECHAT_WEB_ROOT` / `CLOSECHAT_ADMIN_WEB_ROOT`。
对外地址必须写全协议与端口：自部署常用非 443 端口，判定只看协议与是否存在内嵌凭据。

生产模式强制 HTTPS 公网地址与 Secure cookie；三套库都在本机回环，因此不需要 CA，也不接受把 `TLS=off` 用在非私有网段。

```bash
pnpm run build:server                  # 编译后端到 packages/api-server/dist
node --env-file=.env packages/api-server/dist/server.js               # chat
node --env-file=.env packages/api-server/dist/admin-server.js         # admin
```

用 systemd 托管时，两个 unit 分别指向上面两条命令，工作目录 `/opt/closechat`，`User=closechat`，
重启策略 `on-failure`。日志用 `journalctl -u closechat-chat -u closechat-admin`。

## 5. 首次初始化管理端

```bash
journalctl -u closechat-admin -n 50 | grep -A2 bootstrap-token
# 或
sudo cat /opt/closechat/.local/admin-bootstrap.txt
```

在工作站建隧道后在浏览器打开管理页：

```powershell
ssh -N -L 17883:127.0.0.1:17883 <ubuntu-user>@192.168.1.185
# 浏览器 http://127.0.0.1:17883/admin/
```

用令牌完成根账号、强口令与验证器绑定；令牌一次性、60 分钟失效。之后邀请码、用户状态、授权与审计全部在管理端操作。

## 6. 反向代理

只反代聊天入口：

```nginx
server {
  listen 443 ssl;
  server_name <聊天域名>;
  client_max_body_size 10m;
  location / {
    proxy_pass http://127.0.0.1:17880;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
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

## 7. 生产库红线

- 不要在部署库上跑测试、压测或演示数据；测试只用隔离夹具。
- 结构变更先 `db:plan` 审阅，再按摘要同步；执行前备份三套库。
- 审计库与密钥库不得和业务库共用同一个 database 名称；连接工厂会拒绝共用。
- 备份与恢复演练要把 `.local/keys/server-rsa.pem` 单列，恢复顺序为密钥 → 三库 → 服务。
