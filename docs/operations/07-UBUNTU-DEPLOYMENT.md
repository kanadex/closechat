<!--
status: active
version: 0.1.0
stage: S1
summary: "在终端选择监听范围，到管理面板配置入口与数据库，启动、修复或升级三平台服务。"
-->

# 07 安装与升级 CloseChat

> **现行**（版本 `0.1.0`，阶段 S1）
>
> 第一次部署，在终端选择监听范围和端口，到管理面板填写服务地址、核对数据库并建表。确认同步后自动启动两项服务。在面板创建根管理员，绑定验证器并登录。
>
> 已经在使用 CloseChat？可以直接[修改配置](CONSOLE-CONFIGURATION.md)、[查看服务状态](CLI.md#日常运维)，或[修复与升级](#重复安装修复与升级)。

## 一键安装

第一次安装，在终端执行对应平台的一行命令即可。安装器会按需准备独立的 Node.js 和 pnpm，不会替换系统 Node.js。MySQL 8 和 Redis 可以稍后接入。

Linux 和 macOS 都支持 root 和普通用户安装。以 root 安装时，两项服务以 root 身份随系统启动。普通用户安装时，服务由当前用户托管。Windows 使用任务计划程序。

以下命令安装[最新稳定版](https://github.com/kanadex/closechat/releases/latest)。已有实例请先看[修复与升级](#重复安装修复与升级)。

**Linux 和 macOS**

```bash
curl -fsSL https://kanadex.github.io/closechat/install.sh | bash
```

如果从普通账号安装为系统服务，把末尾的 `| bash` 换成 `| sudo bash`。把 `sudo` 放在 `curl` 前只会改变下载进程的身份。已有实例请沿用原来的安装身份，切换账号会改变默认目录和服务范围。

**Windows PowerShell 5.1 或 PowerShell 7**

```powershell
irm https://kanadex.github.io/closechat/install.ps1 | iex
```

默认安装在当前用户主目录的 `.closechat` 下。这两条命令会运行站点提供的脚本。使用其他镜像时，请确认站点来源。需要先审阅、固定版本或更换安装目录时，见[安装选项与镜像](#安装选项与镜像)。系统缺少下载工具时，见[空白主机](#空白主机)。

从源码仓库[本地试装](CLI.md#本地试装)时，用 `pnpm install:package --download` 代替上面的在线命令。

### 安装后配置

安装器会分别列出 MySQL 和 Redis 的本机监听情况，以及当前系统上的检查和安装命令。已有数据库或使用远程服务，可以直接往下走。看到端口开放，只能确定有进程在监听，账号、口令和授权要等连接时才能验证。

**先选管理面板监听范围。** 输入列表中的序号或本机 IP。向导立即按此范围监听，保存时可为正式管理服务调整。聊天服务单独设置。

| 从哪里访问管理服务 | 选择 |
| --- | --- |
| 只在服务器上访问，或反向代理与 CloseChat 在同一台机器 | 仅本机 `127.0.0.1` |
| 让内网另一台机器上的代理访问 | 列表中对应的内网网卡 IP |
| 需要在所有 IPv4 网卡上接收连接 | 全部 IPv4 网卡 `0.0.0.0` |
| 使用 IPv6 | `::`，是否同时接受 IPv4 由系统决定 |

**再确认两个端口。** 先管理面板，后聊天服务。回车采用括号内的值，也可以直接输入端口号。两个端口不能相同。想稍后配置，可在选择网卡时输入 `Q`，下次用 `closechat setup` 继续。

端口冲突时，先看警告中的监听地址、系统错误和进程号（PID）。如果是正在运行的 CloseChat，先用 `closechat status` 核对实例目录。

- **保留原端口**　确认占用程序可以关闭后，释放端口，输入 `R` 重试。安装器重新检查两个端口，保留所选网卡。
- **换个端口**　输入 `C` 进入端口选择，再回车接受建议值，或输入自选端口。若已设置反向代理，记得同步修改代理的上游端口。
- **提示 `EACCES`**　系统拒绝监听。请核对当前账号的权限或改用允许监听的端口。

### 怎样看管理面板地址

「管理面板地址」显示可在浏览器中打开的入口。指定 IP 时使用该地址。选 `0.0.0.0` 时优先显示网卡上的公网 IPv4，其次是内网 IPv4。选 `::` 时优先显示 IPv6，缺少可用的 IPv6 网卡地址时回退到 IPv4。系统无法监听 `::` 时，按提示选 `2` 改用 IPv4。仅本机访问时直接显示本机地址。

「公网 IPv4」只反映所选范围内的网卡地址。云服务器的公网 IP 可能由网关映射，系统里只看到内网地址。需要从外网访问时，到云控制台核对公网 IP、端口映射和安全组，启动服务后从外网验证 HTTPS 入口。安装器不会向第三方查询出口 IP。

### 打开管理面板

看到「管理面板地址」和「配置密钥」后，安装命令退出，管理面板在后台运行。向导可通过局域网 HTTP 打开。此时页面显示橙色提醒，配置密钥和新凭据会以明文传输。远程部署建议使用下面的 SSH 转发。

- **在这台电脑上安装**　直接用浏览器打开终端给出的地址。
- **从局域网访问**　选择内网网卡或全部 IPv4 网卡后，打开终端列出的网卡地址。若本机能打开、另一台设备无法访问，先核对监听地址和端口，再检查防火墙与网络隔离。`127.0.0.1` 始终指向浏览器所在设备。
- **服务器选了仅本机**　在自己的电脑上另开终端，按安装结果中的示例建立 SSH 隧道。保持窗口打开，用浏览器访问服务器给出的回环地址，例如 `http://127.0.0.1:17883/admin/`。保存后按 Ctrl+C 关闭隧道。只想[登录服务器运行命令](CLI.md#通过-ssh-管理服务器)时，直接用 SSH 登录即可。

```bash
ssh -N -L 127.0.0.1:17883:127.0.0.1:17883 operator@host.example.org
```

`operator` 换成你的 SSH 用户名，`host.example.org` 换成服务器域名或 IP。`-N` 只建立转发，连接成功后终端会保持等待。`-L` 后的第一组 `127.0.0.1:17883` 是自己电脑上的浏览器入口，第二组是服务器本机的管理面板。面板会核对请求地址，两处端口和浏览器地址都要使用安装结果中的管理端口。若自己电脑上的端口已占用，可先在服务器运行 `closechat setup --listen`，选择两台机器上都空闲的端口，再用新命令和新密钥连接。

在欢迎页输入这次安装显示的**配置密钥**，选择「继续」。下图使用示例域名和空库，实际地址以你的安装结果为准。

![管理面板欢迎页，输入配置密钥后点继续](images/key.png)

| 遇到的情况 | 下一步 |
| --- | --- |
| 找不到 `closechat` 命令 | 默认目录可直接运行 `"$HOME/.closechat/bin/clct" status`。自选目录用安装结果中的完整路径。见[当前 SSH 窗口与命令路径](CLI.md#通过-ssh-管理服务器) |
| 还没保存，密钥找不到了、已过期或服务器重启了 | 运行 `closechat setup` 重新打开面板。配置密钥有效 92 天，签发新密钥会让上一枚失效 |
| 想改刚选的监听范围或端口 | 保存前运行 `closechat setup --listen` 重新选择 |
| 打算改天再配 | 点「退出向导」并确认，或运行 `closechat setup --stop`。本次输入不会保存，配置密钥失效。下次用 `closechat setup` 重新开始 |
| 已经保存过配置 | 继续[创建根管理员](#启动服务并创建根管理员)。已运行的实例从[环境配置](CONSOLE-CONFIGURATION.md)修改 |

### 在面板填写服务入口和数据库

进入「环境配置」后，按分类填写，或搜索字段名、模块和说明。右下角的试管按钮可测试配置，代码按钮可编辑配置文本。口令只在表单中填写。修改后点箭头预览，确认前不会写入实例。

**服务入口和管理端**　先核对监听 IP 和端口。没有域名时，两个主入口都可留空。面板会标出按监听端口生成的回环地址。远程访问时，回环地址要配合 SSH 转发使用。若服务只绑定某块网卡，请把转发命令的第二个地址换成该网卡 IP。

图中反向代理和 CloseChat 在同一台机器，所以两个服务都监听本机。配置反向代理时，填写浏览器访问的 HTTPS 地址。聊天主入口和管理主入口使用不同的域名或端口，只填协议、主机名和必要的端口。比如管理面板打开的是 `https://admin.example.org/admin/`，这里填 `https://admin.example.org`，省去路径和末尾的斜杠。

![服务入口示例，聊天和管理分别使用两个 HTTPS 域名，监听本机的不同端口](images/setup.png)

**MySQL 和 Redis**　新实例先[准备 MySQL 8 账户与空库](#1-准备-mysql-账户与空库)。填入主机、端口、限权账号、数据库口令和已创建的业务库名。Redis 使用本机默认连接时，凭据框留空即可。使用其他 Redis 服务时填写连接串，共用服务的不同实例要分开命名空间。分库和自定义 CA 见[数据库运维](05-DATABASE-OPERATIONS.md)。

**默认值提醒**　入口留空、Redis 沿用默认连接或未启用 S3 时，字段下方的红字提示当前选择，不影响继续。只有启用 S3 时才需要配齐存储桶、区域和凭据。连接远程 S3 源站的 HTTPS 校验与浏览器访问向导的协议无关。

![环境配置中的 MySQL 分类，选择单库并填写已创建的库名](images/database.png)

**预览配置**　核对两个入口、端口和库名。口令只显示是否已填写。展开「查看完整配置差异」检查改动。右下角的左箭头回到上一步，右箭头继续。填好库名和口令后，点右箭头检查数据库。

![核对配置，在右下角选择检查数据库](images/preview.png)

### 在向导中同步数据库

**检查只读取结构**。默认单库只显示一个目标库，业务、密钥和审计表一起检查。先看库名和地址，再核对待应用的变更数与阻塞项。已有分库部署请按[分库配置](05-DATABASE-OPERATIONS.md)核对各库连接与权限。

![数据库同步页，核对目标库、待应用项和字段差异](images/setup-schema.png)

1. 在「表结构与变更」搜索表名或字段，筛选「待处理」。展开「字段与约束」对照现有结构与目标结构，在「待执行语句」中查看 SQL。已有数据先备份。若有阻塞项，先核对目标库、表结构和授权，再点「重新检查」。
2. 点「同步并保存」，在弹窗中核对数量后点「确认同步」。点「取消」会留在计划页。全部表都已就绪时，点「保存并继续」即可。
3. 保存后配置密钥失效，向导显示「创建根管理员」。此时左箭头可回看已保存的配置，不会重复提交。

![同步确认弹窗，显示本次变更数量、备份提醒和中断后果](images/setup-approve.png)

数据库还没准备好，想下次继续用表单，可以返回填写页并退出向导。若选择「保存配置」或「仅保存配置」，本次向导会结束，建表留到终端完成。先在 `instance/.env` 中[补齐连接信息](#4-配置并运行)。向导只接受未编辑的新实例，已有实例请在登录后使用[数据库同步](06-ADMIN-CONSOLE.md#数据库同步)或终端命令。

**开发机试装**　`pnpm install:dev` 和 `pnpm install:package` 只保存试装配置，可用 `pnpm cli status` 查看目录。要从下载开始，实际建表、创建根账号和登录，请运行 [`pnpm install:live --wizard`](CLI.md#从空库演练首次部署)。

### 启动服务并创建根管理员

一键安装会在确认同步后复查数据库结构，自动注册并启动聊天和管理服务。安装终端可以关闭。对外提供服务时，先配置两个入口的 [HTTPS 反向代理](#6-反向代理)，把聊天请求和 WebSocket 转给聊天服务，把管理请求转给管理服务。

![根管理员创建指引，列出管理地址和获取一次性令牌的命令](images/setup-root.png)

1. 用安装账号登录服务器，在任意目录运行下面的命令。根管理员初始化令牌由管理服务签发，60 分钟内有效，创建成功后失效。

   ```bash
   clct admin token
   ```

2. 远程部署且管理主入口留空时，先在自己的电脑上运行向导提供的 SSH 转发命令。命令末尾默认使用浏览器访问的主机。若 SSH 账号与本机用户名不同，在该地址前加上 `用户名@`。保持连接，点向导右下角的右箭头，或打开提示的回环地址。已配置管理 HTTPS 入口或直接在服务器本机操作时，可直接继续。局域网 HTTP 可以配置服务，绑定验证器需要 HTTPS 或回环地址。
3. 按[初始化与登录图解](06-ADMIN-CONSOLE.md#初始化与登录)填写令牌、根管理员用户名和口令，绑定验证器。根账号保存在业务库。等下一枚动态码出现后登录，进入仪表盘。从「账号与访问」创建邀请码，或从「服务与运维」进入[环境配置](CONSOLE-CONFIGURATION.md)。

**只保存了配置**　运行 `closechat setup --finish`，在终端核对目标库、SQL 和摘要，完成备份后再确认执行，按提示启动服务。

**管理服务尚未就绪**　用 `clct status` 核对实际端口、入口和进程号，再运行 `clct health`。任一服务未就绪时，健康检查会返回非零，按下文[查看对应服务的状态](#启动停止与恢复)。

**中途退出了怎么办？** 查看计划用 `closechat db plan`。备份并核对后执行 `closechat db sync --digest=<已核对摘要> --confirm`，再用 `closechat db check` 复查。MySQL DDL 可能部分生效，执行失败后先重新读取结构和计划，不要重放旧摘要。已通过结构检查但服务注册失败时，排除故障后，运行 `closechat service install --confirm` 即可。

### 启动、停止与恢复

一键安装并完成数据库同步后，聊天服务和管理服务会自动启动。维护时可以单独启停其中一项。

#### Linux 系统服务

以 root 安装时，聊天服务和管理服务由系统托管，以 root 身份随系统启动。安装器会在确认前说明运行身份。普通账号管理系统服务时，可在下面的命令前加 `sudo`。

```bash
systemctl status  closechat-{chat,admin}    # 查看状态
systemctl start   closechat-{chat,admin}    # 启动
systemctl stop    closechat-{chat,admin}    # 停止
systemctl restart closechat-{chat,admin}    # 重启
```

只管理其中一项时，使用对应的服务名。例如，`systemctl restart closechat-admin` 只重启管理面板，`journalctl -u closechat-admin -n 50` 查看最近 50 条日志。

#### Linux 用户服务

普通账号安装时，安装器会在启用 linger 前说明其影响。退出 SSH 后，两项服务仍可运行。`--user` 让 `systemctl` 管理当前用户的服务。

```bash
systemctl --user status  closechat-{chat,admin}    # 查看状态
systemctl --user start   closechat-{chat,admin}    # 启动
systemctl --user stop    closechat-{chat,admin}    # 停止
systemctl --user restart closechat-{chat,admin}    # 重启
```

只重启管理面板时，保留 `closechat-admin` 即可。聊天服务继续运行。

```bash
systemctl --user restart closechat-admin
journalctl --user -u closechat-admin -n 50    # 查看最近 50 条日志
```

管理员也可以从其他账号用 `sudo` 管理。将 `alice` 换成服务所属的用户名，保留 `@.host`。这需要本机的 [systemctl](https://man7.org/linux/man-pages/man1/systemctl.1.html) 支持该写法，且该用户的 systemd 正在运行。

```bash
sudo systemctl --user --machine=alice@.host status closechat-{chat,admin}
```

#### Windows 计划任务

两项任务在安装账号登录时启动。可以在「任务计划程序」中管理，也可以在 PowerShell 中执行以下命令。

```powershell
Get-ScheduledTask   -TaskName CloseChat-chat,CloseChat-admin    # 查看状态
Start-ScheduledTask -TaskName CloseChat-chat                    # 启动聊天服务
Start-ScheduledTask -TaskName CloseChat-admin                   # 启动管理服务
Stop-ScheduledTask  -TaskName CloseChat-chat                    # 停止聊天服务
Stop-ScheduledTask  -TaskName CloseChat-admin                   # 停止管理服务
```

重启时先停止对应任务，确认状态从 `Running` 变为 `Ready` 后再启动。只想查看状态时，也可运行 `Get-ScheduledTask -TaskName CloseChat-*`。

#### macOS 系统服务

以 root 安装时，两个 LaunchDaemon 随系统启动。以下以管理服务为例。

```bash
launchctl print system/org.closechat.admin                                      # 查看状态
launchctl kickstart -k system/org.closechat.admin                               # 重启
launchctl bootout system /Library/LaunchDaemons/org.closechat.admin.plist       # 停止
launchctl bootstrap system /Library/LaunchDaemons/org.closechat.admin.plist     # 恢复
```

#### macOS 用户服务

普通账号安装时，两个 LaunchAgent 在登录桌面后启动。管理聊天服务时将 `org.closechat.admin` 换成 `org.closechat.chat`。

```bash
launchctl print gui/$(id -u)/org.closechat.admin           # 查看状态
launchctl kickstart -k gui/$(id -u)/org.closechat.admin    # 重启
```

需要暂停服务时卸载对应的 LaunchAgent。恢复时重新载入，服务会随之启动。

```bash
launchctl bootout gui/$(id -u) "$HOME/Library/LaunchAgents/org.closechat.admin.plist"      # 停止
launchctl bootstrap gui/$(id -u) "$HOME/Library/LaunchAgents/org.closechat.admin.plist"    # 恢复
```

#### 核对服务状态

启动或重启后，运行 `clct status` 核对监听地址和进程号，再用 `clct health` 确认两项服务均已就绪。服务注册失败时核对已有同名任务、登录会话和系统权限。先检查已启动的进程，勿再重复启动。需要不同系统身份或独立密钥挂载时，参照[手动部署与维护](#手动部署与维护)分别托管。

手动部署可保持下文的 pnpm 命令。含 CLI 的归档在解压目录内直接运行 `./clct help` 或 `.\clct.cmd help`，全新目录依次执行 `init` 和 `setup`，再在两个终端运行 `run serve` 与 `run admin`。也可在解压目录运行 `./clct install` 或 `.\clct.cmd install` 注册当前用户命令。手动进程退出终端后可能停止，请使用自己的托管工具。

### 重复安装、修复与升级

同一安装目录只维护一个实例。操作前备份 `instance`、外置数据、媒体与数据库。程序可以重装，实例的密钥一旦丢失，重新生成也找不回原来的身份。

**使用 0.1.0 发行版的脚本**　归档摘要与安装记录相同时，重复执行会直接返回。要重装程序和生产依赖，先[取得原版脚本](#安装选项与镜像)，执行 `bash install.sh --repair` 或 `.\install.ps1 -Repair`。指定过安装目录的，传入原路径。升级使用新版脚本的 `--upgrade` 或 `-Upgrade`。

**使用本分支的安装器**　在原账号下再次执行[一键安装命令](#一键安装)。安装器会找到已登记的目录，按版本选择覆盖或升级。核对目录和版本，按 `Y` 继续，直接回车保持现状。

- **覆盖安装**　重新准备同版程序、生产依赖和缺失的启动命令，保留原配置、密钥和数据。归档摘要一致时，确认前不重复下载。配置或密钥缺失时先从备份恢复。
- **升级**　发现新版时直接显示当前版本和目标版本。已提供 [`clct update`](CLI.md#版本检查与修复) 的实例也可以从命令行更新。升级会检查配置和数据库结构。需要改表时，在新解压目录用 `./clct db plan --root=/实际路径/instance` 审阅，按当版说明迁移，复查后再试。

显式指定的归档仍会校验。旧安装缺少摘要记录时可能需要解包核对。版本号相同、构建不同时，请核对提交号和发布来源再确认覆盖。若同一构建的归档摘要冲突，安装器会停止。请先核对下载源与发行包。

独立安装（`--portable` 或 `-Portable`）重复安装同一构建时保留原状。需要修复时指定原目录和 `--repair` 或 `-Repair`。

**托管服务**　确认修复或升级后，安装器先在独立目录准备程序并检查依赖。切换时先停管理、再停聊天，只恢复此前运行的服务。聊天服务就绪后再启动管理服务。命令校验或服务健康检查失败时，安装器尝试切回原程序并恢复服务。用 `clct status` 和 `clct health` 核对结果。便携安装和自行托管的进程需由原管理工具停启，安装器不会终止占用端口的其他进程。

如果终端提示“准备失败，未切换版本”，原服务仍按原状态运行。先按提示检查依赖源、配置或数据库结构。诊断用的候选目录会保留在 `versions` 下。清理前先确认安装已结束，且 `active` 和 `previous` 都没有指向它。`instance` 保存的是正在使用的配置和密钥，请勿一并清理。

手动退回时，先停服、确认数据兼容，再运行 `clct rollback --confirm`。该命令只切程序。结构或数据不兼容时按第 7 节恢复匹配备份。`clct service remove --confirm` 只停用和移除托管，无权代替数据清理。

## 安装选项与镜像

如需传入参数，请从安装站点下载**固定版本**的脚本。先按[发行指南](RELEASING.md#分发与来源校验)核对来源和版本。以下以 v0.1.0 为例，在空目录中执行。

```bash
curl -fSLO https://kanadex.github.io/closechat/v0.1.0/install.sh
bash install.sh --dry-run
```

```powershell
irm https://kanadex.github.io/closechat/v0.1.0/install.ps1 -OutFile install.ps1
.\install.ps1 -DryRun
```

若 Windows 限制执行脚本文件，先核对下载脚本及其构建来源，使用已批准的 PowerShell 环境。核对平台、归档、目标目录和 SHA-256 后去掉预览参数。脚本支持 x64、arm64 选择，实际支持范围以发行记录的系统、CPU 和原生模块验证为准。本机缺少合适的 Node.js 或包管理工具时，脚本下载固定版本的运行时，用发布时写入的官方 SHA-256 校验文件，不覆盖系统 Node。

| 目的 | Bash | PowerShell |
| --- | --- | --- |
| 指定目录 | `--prefix /srv/closechat` | `-Prefix D:\Apps\CloseChat` |
| 使用已下载的同版包 | `--archive ./closechat-0.1.0-linux.tar.gz` | `-Archive .\closechat-0.1.0-windows.zip` |
| 只下载并核对发行包 | `--download-only` | `-DownloadOnly` |
| 切换 Node.js 下载源 | `--node-mirror https://get.example.org/node` | `-NodeMirror https://get.example.org/node` |
| 切换归档源 | `--mirror https://get.example.org` | `-Mirror https://get.example.org` |
| 本次安装指定 npm 源 | `--registry https://registry.npmmirror.com/` | `-Registry https://registry.npmmirror.com/` |
| 仅安装到目录 | `--portable` | `-Portable` |
| 禁止补装系统工具、Node.js 与 pnpm | `--no-auto-install` | `-NoAutoInstall` |
| 备份后修复同一构建 | `--repair` | `-Repair` |
| 备份后安装新版本 | `--upgrade` | `-Upgrade` |

默认目录为用户主目录下的 `.closechat`。安装先核对归档、准备新版本、安装冻结依赖、实际载入原生模块，最后登记 `bin` 和 `active`。安装器实际执行 `closechat` 和 `clct` 核对版本。两个命令完全等价。命令查找、手动部署与诊断见[运维命令行](CLI.md)。独立目录模式不改 PATH，使用安装目录下的 `bin/closechat setup` 打开管理面板。已下载的归档仍需要生产依赖或本机包缓存。

### 空白主机

在线安装需要 Bash、curl 和 HTTPS 根证书，Windows 使用 PowerShell 和 curl.exe。Windows 解压优先使用系统 tar.exe，缺少时使用 .NET 的 ZIP 支持。

如果连获取脚本的工具也没有，在 Debian 或 Ubuntu 先执行 `sudo apt-get update && sudo apt-get install bash curl ca-certificates`，也可从其他机器传入已核验的脚本。已是 root 时省略 `sudo`。脚本会按本次操作检查校验工具、tar、gzip 和下载条件。Debian 与 Ubuntu 的交互安装会列出缺少的系统包，确认后调用 apt-get 补齐并复查。便携安装、预览与非交互环境不会代为安装系统包。macOS 使用系统工具，不自动安装 Homebrew。

有兼容 Node.js 时优先使用锁定版本的 pnpm，其次通过 npx 取得指定版本。两者均不可用或 Node.js 不兼容时，安装器下载并校验专用运行时。禁止自动补齐时请预先准备符合要求的 Node.js 和指定版本的 pnpm。此选项仍按锁文件安装项目生产依赖，离线部署还需准备本机缓存。MySQL 与 Redis 由部署者选择本机或外部服务，安装器不会改动现有数据库。

终端会显示实际执行的 pnpm 命令。`reused` 是复用缓存的包数，`downloaded` 是本次下载数，`added` 是放入安装目录的包数。即使全部命中缓存，也会检查服务端能否加载原生模块和数据库驱动。下载的压缩包只暂存在系统临时目录，正常退出时清理。长期使用的程序和配置在安装目录内。

Windows 发行包只为 API、WebSocket 和共享包安装生产依赖。专用 Node.js 可从发布根目录的 `node_modules` 直接加载原生模块。前端已编译，安装时保留冻结锁文件检查。手动升级到这种布局时请解压到新目录，沿用原配置、密钥和数据，重新安装依赖。不要复制旧的 `node_modules`。

### 下载与中断恢复

| 网络环节 | 如何选择来源 |
| --- | --- |
| 安装脚本 | 从安装站点或可信镜像直接获取。固定版本使用站点下的 `/v0.1.0/` 目录。归档镜像参数只在脚本启动后生效 |
| CloseChat 归档 | `--mirror` 或 `CLCT_MIRROR` 指定 HTTPS 根地址。镜像保留 `/v0.1.0/closechat-0.1.0-linux.tar.gz` 等相对路径 |
| Node.js | `--node-mirror` 或 `CLCT_NODE_MIRROR` 指向与 `https://nodejs.org/dist` 布局相同的目录，包含版本子目录和各平台的压缩包 |
| 生产依赖 | 归档中的 `.npmrc` 配置了 `https://registry.npmmirror.com/`。可用 `--registry` 为这次安装指定其他 HTTPS registry，不改用户或系统设置 |

使用上表中的 PowerShell 同名选项可获得相同效果。命令行参数优先，其次是本次终端的环境变量，最后是安装站点随脚本提供的默认镜像。镜像传输失败时分别尝试 GitHub 和 Node.js 官方站。下载完成但摘要不符时立即停止，请重新核对标签、脚本来源和镜像内容。自建 HTTPS 源使用内部 CA 时，可在本次终端设置 `CLCT_CA_FILE` 指向 curl 可读取的 PEM 证书包，需包含备用源所需的信任链。

预览不联网。只下载模式会实际传输并校验归档，随后删除下载副本，不解压或安装。已有兼容 Node.js 时，终端按请求显示来源、可用的解析结果、连接地址与端口、HTTP 响应、长度、类型和落盘路径。进度行显示已传大小、速度和预计剩余时间，完成时显示总用时。窄终端按宽度收起次要字段，重定向时只保留诊断与汇总。缺少运行时时使用系统 curl 自带进度，结束后列出节点、响应和传输统计。网络慢时可先运行 `bash install.sh --download-only` 或 `.\install.ps1 -DownloadOnly` 确认链路。

下载过程中按 Ctrl+C 可以取消，重试仍用原命令。成功、传输失败或正常中断都会清理本次临时目录，手工指定的归档不会删除。断电或强制结束进程可能留下文件。确认安装进程已退出，按日志里的完整路径检查系统临时目录中的 `clct.XXXXXXXX` 或 Windows 的 `clct-<GUID>`，只清理该次目录。若已进入版本安装阶段，先查 `clct status`、实例和活动版本，再按[恢复步骤](RELEASING.md#恢复)处理。不要把实例目录、安装锁或其他下载任务当作缓存清理。

## 手动部署与维护

自 2026-12-20 起，运维脚本随归档交付（[`6047c9a`](https://github.com/kanadex/closechat/commit/6047c9a734059dc41496190e62ed254fb3d52da2)）。先核对解压目录中的命令和运行环境，包含 `deps:ensure` 的归档才能使用下文对应的依赖准备步骤。

新装实例先确定数据库布局和服务身份。覆盖升级沿用原配置、密钥和持久化数据，不能通过修改 `CLOSECHAT_DB_LAYOUT` 迁移旧库。无法确认原库、密钥或备份时，先保留正在运行的版本。

以下以 Ubuntu 为例，使用已编译的 Linux 发布包，适用于首次安装、原地覆盖和切换版本。需要 Node.js 22.18 至 24、pnpm 10、MySQL 8、Redis 和提供 HTTPS 的反向代理。以下路径、域名与端口仅用于说明接线方式。请先确认你实际管理的服务目录、数据库、网络与备份位置。除特别注明外，命令在服务器的 Bash 中执行。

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

远程部署可先通过 SSH 转发打开管理面板，或配置第 6 节的聊天反代和独立的私网管理 HTTPS 入口。首次启动管理进程后，以安装账号在服务器上获取一次性令牌。手动解压时，在归档根目录运行。

```bash
./clct admin token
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
