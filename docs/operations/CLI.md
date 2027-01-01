<!--
status: active
version: 0.1.1
stage: S1
summary: "从试装进入运维终端，核对实例、服务与插件，处理首次配置和命令路径。"
-->

# CloseChat 运维命令行

> **现行**（版本 `0.1.1`，阶段 S1）
>
> `clct` 是 `closechat` 的等价别名。两者选择同一个实例，接受相同的参数，返回相同的结果和退出码。
>
> 第一次安装见[安装与升级](07-UBUNTU-DEPLOYMENT.md)。已有实例先运行 `closechat status` 核对目录、版本和监听，再决定是否修改。配置密钥用于保存服务器设置。管理服务就绪后，另用初始化令牌创建根管理员。

## 安装后从哪里开始

| 当前进度 | 操作 |
| --- | --- |
| 终端已显示地址和配置密钥 | [打开管理面板](07-UBUNTU-DEPLOYMENT.md#打开管理面板)，核对入口，填写 MySQL 和 Redis |
| 正式实例刚保存配置 | 向导同步后自动启动服务，用 `clct admin token` [创建根管理员](07-UBUNTU-DEPLOYMENT.md#启动服务并创建根管理员)。只保存配置时用 `closechat setup --finish` 继续 |
| 两项服务已启动 | 用 `closechat status` 查地址，`closechat health` 查就绪状态。日常设置在[环境配置](CONSOLE-CONFIGURATION.md)中修改 |
| 从源码仓库试装 | 运行 `pnpm cli` 进入[试装终端](#在开发机调试安装后的命令)，用 `clct status` 查看本次实例 |

### 通过 SSH 管理服务器

在自己电脑的终端中登录服务器。将 `operator` 换成 SSH 用户名，`host.example.org` 换成服务器域名或 IP。

```bash
ssh operator@host.example.org
```

一键安装会为当前账号登记命令路径。在任意目录运行 `clct` 查看命令，或用 `clct status` 核对当前实例。`closechat` 和 `clct` 完全等价。通过 `sudo bash` 安装的系统实例，在普通账号下用 `sudo clct status` 查看。

如果原来的 SSH 窗口提示 `command not found`，可以在这个窗口载入命令路径。下面以默认目录为例，自选目录请换成安装结果中的路径。

```bash
export PATH="$HOME/.closechat/bin:$PATH"
clct path status
```

`clct path status` 输出的两行都应标明“当前实例”。0.1.0 的安装器只登记登录路径，因此已经打开的 SSH 窗口可能找不到命令。

从 0.1.1 起，安装器会优先使用当前 PATH 中的 `~/.local/bin` 或 `~/bin`。如果只能写入 `/usr/local/bin` 且需要 `sudo`，安装器会先征求同意。共享命令按调用账号选择实例，已有同名文件会保留。跳过授权不影响服务，当前窗口仍可使用上面的 `export` 命令。Windows 一键安装会同时更新当前 PowerShell 窗口的 PATH。

独立安装和手动解压的入口见[选择实例](#选择实例)。在 Linux 上用其他账号管理服务，见[Linux 用户服务](07-UBUNTU-DEPLOYMENT.md#linux-用户服务)。

使用这些命令无需转发端口。若要在自己电脑的浏览器中[打开服务器上的管理面板](07-UBUNTU-DEPLOYMENT.md#打开管理面板)填写安装配置，另开一个终端建立 SSH 隧道。

## 选择实例

| 当前环境 | 从哪里执行 | 使用哪份程序 |
| --- | --- | --- |
| 已在当前账号安装 | 在任意目录执行 `closechat help` | 安装目录的 `bin` 读取 `active`，定位当前版本和同目录下的 `instance` |
| 仅解压归档 | 解压目录内执行 `./closechat help` 或 `.\closechat.cmd help` | 当前目录中的预编译程序。使用该包要求的 Node.js |
| 独立安装 | 安装目录内执行 `./bin/closechat help` 或 `.\bin\closechat.cmd help` | 该目录的运行时、版本与实例。不会自动登记到 PATH |
| 最近一次试装 | 源码根目录执行 `pnpm cli` | 进入试装终端。源码试装读 TypeScript，归档试装调用安装好的版本 |
| 其他试装 | `pnpm cli --list`，再运行 `pnpm cli --instance <列出的名称>` | 只选中这个终端的目标，保留其他终端的选择 |
| 维护源码实例 | 源码根目录执行 `pnpm cli --source` | 当前仓库的运维入口，可能访问本机实际配置。只试装时不要选它 |

### 在开发机调试安装后的命令

已经试装过，直接运行 `pnpm cli`。没有试装时，先在仓库根运行下列命令之一。

```powershell
pnpm install:dev                 # 用源码调整终端交互
pnpm install:package --download  # 从本机 HTTPS 取得脚本、归档，再实际安装
```

先输入序号或本机 IP，选择管理面板的监听范围，输入 `Q` 可稍后继续。若端口冲突，输入 `R` 重试原端口，或输入 `C` 继续选择端口。依次确认管理端口和聊天端口，回车接受括号中的值，或直接输入端口号。

管理面板就绪后终端自动返回。用浏览器打开[管理面板地址](07-UBUNTU-DEPLOYMENT.md#怎样看管理面板地址)，输入本次密钥，用测试值完成配置。保存前可执行 `pnpm cli setup --listen` 重新选择监听地址。更多下载与归档选项见[本地试装](#本地试装)。

运行一次 `pnpm cli` 后，在同一窗口依次试用以下命令。可以自由替换两个命令名。

```powershell
clct help
closechat --version
clct status
clct guide
clct config show --json
clct doctor
clct plugin list
clct audit query --limit 5
clct help setup
exit
```

`exit` 退出子终端，原终端的命令解析保持不变。仅执行一次时可用 `pnpm cli status`，管道读取 JSON 时用 `pnpm -s cli status --json`。原有 `pnpm run clct:dev` 和 `pnpm run closechat:dev` 都定位最近一次试装。`pnpm clct` 与 `pnpm closechat` 都是源码入口。

**如何判读结果**　试装时可在本机打开管理面板。正式服务的管理和聊天地址标为试装预览。此时 `health` 返回 1，未填写数据库信息时 `doctor` 会列出待补项。保存后试装面板关闭，不会自动建表或创建根账号。试装命令行按范围列出帮助，不能从这里同步数据库或注册服务。

### 核对环境变量

在新终端执行以下只读命令。先看输出的实例目录，再比较监听地址。没有配置过的试装可先运行 `pnpm install:dev --dry-run`。

```powershell
pnpm cli --source init --dry-run      # 源码入口所用的实例目录
pnpm cli --source setup --dry-run    # 首次安装会采用的正式监听
pnpm cli status                      # 已选试装的地址和状态
pnpm cli config show                 # 脱敏配置与各字段的来源
```

- `pnpm cli --source` 使用当前工作区的源码，若提供 `CLOSECHAT_ROOT`，读取该绝对路径下的实例。服务启动时，非空进程变量优先于实例的 `.env` 和 `.local/secrets.env`。用 `setup --dry-run` 预览监听选择，用 `status` 核对正在运行的服务。首次配置优先显示当前向导或上次确认的端口，已保存的生产实例预览使用实例配置。
- `pnpm cli` 固定试装目录，不继承正式实例的根目录、连接串和密钥。新试装允许覆盖 `CLOSECHAT_HOST`、`CLOSECHAT_ADMIN_HOST`、`CLOSECHAT_DEV_HTTP_PORT`、`CLOSECHAT_DEV_ADMIN_PORT`。已有试装优先沿用上次确认的监听。
- 正式安装的两个启动器按安装位置选定实例，配置文件在 `instance` 下。正式监听使用 `CLOSECHAT_HTTP_PORT` 和 `CLOSECHAT_ADMIN_PORT`。长期配置请保存到目标实例或服务管理器的环境中。交互终端的临时变量不会自动成为后台服务配置。

### 从空库演练首次部署

在仓库根目录打开交互终端。先按工作区要求安装依赖。Windows 还需要 WSL，默认发行版内有 `mysql` 系统用户、MySQL 8 和 Redis。Linux 与 macOS 在本机运行这些工具，需要能找到 `bash`、`mysqld`、`mysqladmin`、`redis-server` 和 `redis-cli`。无需启动常驻数据库。

```powershell
pnpm -s run install:live --wizard
```

1. 自动检查本机归档与源码，需要时重建。安装器从本机 HTTPS 站点下载并校验归档，安装到临时目录。要复测指定归档，将路径追加到命令末尾。加 `--dry-run` 只查看流程和前提。
2. 仅本机访问选 `1`。用同一局域网的其他设备测试时，选择对应网卡 IP 或 `2`（全部 IPv4 网卡）。遇到端口冲突，按 `R` 重试，按 `C` 继续，分别确认管理和聊天端口。看到 CloseChat 字标后，打开「管理面板地址」，输入配置密钥。**临时 MySQL 和 Redis 已就绪**。向导已填好本次的单库连接和 Redis 连接。先在本机试用时，两个对外入口都可留空。用局域网 HTTP 地址填写凭据时，页面会提示传输风险。创建根管理员和绑定验证器请用本机地址或 SSH 转发。需要调整其他选项时，切换分类或搜索字段。
3. 在「环境配置」右下角点箭头预览配置，核对地址、端口和库名。点「检查数据库」，按表名或字段搜索，展开「待执行语句」查看 SQL。确认「同步并保存」后，两项服务按保存的监听设置启动。等终端显示**根管理员初始化令牌**，点「继续创建根管理员」，绑定验证器。等下一枚动态码出现后登录，核对仪表盘和「服务与运维」中的「数据库同步」。
4. 服务启动后，在 `CloseChat >` 提示符下试用 `closechat status`、`closechat health` 和 `closechat db check`。等待面板配置或使用命令行时，按一次 Ctrl+C 或输入 `exit`。等临时服务退出、数据目录和实例清理完毕即可重跑。每次从空库开始，本机只缓存本平台的试装归档和摘要。

向导使用新建的 MySQL 和 Redis 进程。可修改表单中的账号、凭据和命名空间，连接目标须保留本次分配的回环地址、端口、`closechat_test` 和 Redis 15。退出试装会销毁这些数据。使用其他数据库时，请单独部署实例。

**试装占用的空间**　`--wizard` 的程序和实例位于系统临时目录 `clct-live-*`。WSL 和 Linux 上，内存及共享内存空间充足时，数据库使用 `/dev/shm/closechat-wizard.*`，否则与 macOS 一样使用 `/tmp/closechat-wizard.*`。退出时先停服务，再确认数据库目录和临时实例已删除。若终端被强制关闭，可用 `du -sh /tmp/closechat-wizard.* /dev/shm/closechat-wizard.*` 核对残留，目录不存在时可以忽略提示。不要按通配符删除，其他终端可能正在运行试装。

需要自动走完建表、双服务启动、根账号创建和动态码登录时，运行 `pnpm -s run install:live --wizard --smoke`。这个模式拒绝外部测试库连接和 `--reset-fixtures`。已有测试连接的终端请另开干净的会话。缺少运行工具或临时端口不可用时，先检查对应的 WSL 发行版或本机工具，再重试。

### 试装升级与覆盖安装

在仓库根目录任选一条。运行环境与上面的首次部署试装相同。加 `--dry-run` 可先看版本和试装范围。

```powershell
pnpm install:dev --update                  # 从上一正式版更新，或覆盖安装原版
pnpm install:dev --repair                  # 用当前构建覆盖安装同一版本
pnpm install:dev --update --before-setup   # 在首次配置前更新
```

试装会自动完成首次配置，启动临时聊天和管理服务。给 `--update` 或 `--repair` 加上 `--before-setup`，则从刚装完程序、还没填写数据库的状态开始，不启动 MySQL、Redis 或双服务。

- **更新**　回车或输入 `Y` 安装工作区构建的新版。选 `R` 覆盖安装原版，版本号应保持不变。
- **同版覆盖安装**　回车或输入 `Y`，程序目录会改变，实例目录保持不变。
- **取消**　输入 `N`，程序目录和运行状态都应保持不变。

首次测升级时，从 GitHub Releases 下载上一正式版的本机归档和 `SHA256SUMS`，校验后缓存。选择 `R` 时，本机 HTTPS 镜像提供刚才安装的同一份归档。下载失败请先检查发行附件和网络。只测同版本覆盖时无需下载旧版。

切换后会核对配置、密钥和归档摘要。已完成首次配置的试装还会检查端口、数据库结构与两项服务的运行状态。试装结束自动清理临时实例和数据库，保留归档缓存。试装直接管理两个子进程，不注册系统服务，不修改 PATH。

### 联调真实聊天与管理服务

已有本机同版归档时，在仓库根执行 `pnpm install:live --dry-run` 确认目标，再执行 `pnpm install:live`。Windows 使用已有的 [WSL 夹具](03-POWERSHELL-AND-CI.md)。确认后会重建 `closechat_test`、`closechat_keys_test`、`closechat_audit_test`，清除其中原有的测试数据。Redis 使用库 15 和本次独立前缀。也可按 CI 文档同时提供四个测试 URL，指向回环地址上的专用空库，此时不调用 WSL。

1. 安装脚本从本机 HTTPS 站点下载归档，在临时目录安装。选择监听范围与端口，在管理面板核对三库计划并确认同步。只有自动验收模式会自行选择可用的回环端口并提交计划。
2. 打开终端列出的管理面板，用根初始化令牌创建测试账号并绑定验证器。登录时等验证器生成下一枚验证码。聊天账号在聊天入口另行注册。
3. 终端已指向这份安装的 `bin`。用 `closechat health` 核对两个 PID，用 `closechat db check` 检查结构，用 `closechat deps check` 检查生产依赖。还可以用 `closechat config set CLOSECHAT_MEDIA_MULTIPART 0` 预览热更新。
4. 输入 `exit` 结束联调，两个临时进程停止，试装目录清理。测试库保留到下次重建，临时密钥不保留。不要对这个临时目录注册系统服务或写入用户 PATH。

同一工作区的 `install:live`、`test:local` 和插件矩阵共用一把锁。若提示占用，等提示中的进程退出再试。重跑会自动回收已退出进程的锁。若无法识别 `.local/test-fixtures.lock`，先核对启动进程和临时服务，勿删除运行中任务的锁。CI 的 `--smoke` 会核对计划并提交，再检查两个服务和管理员登录。

## 本地试装

在安装了冻结依赖的源码根目录执行。已有实例直接运行 `pnpm cli`，见[安装后的调试方式](#在开发机调试安装后的命令)。使用 `pnpm -s run` 可隐藏包管理器的脚本标题。开发服务器保持原状。

| 要验证的内容 | 命令 | 观察结果 |
| --- | --- | --- |
| 只读预览 | `pnpm -s run install:package --dry-run` | 显示将要构建的部分。复用归档时列出文件路径和 SHA-256 |
| 验证本机下载 | `pnpm -s run install:download` | 真实归档经本机 HTTPS 限速传输。看到进度、大小、速度、用时和摘要校验结果后自动清理 |
| 无运行时的完整验收 | `pnpm -s run test:install:package --cold` | 用本机同版归档验证脚本下载、首次安装、双命令和同版修复。初装与修复都在子进程中隐藏系统 Node.js 和 pnpm。需要能访问 Node.js 和依赖源。保留当前工作区试装 |
| 下载后直接试装 | `pnpm install:package --download` | 从本机 HTTPS 取得引导脚本，下载并校验归档后直接安装，进入管理面板配置。追加 `--cold` 可在安装子进程里隐藏 Node.js 和 pnpm，实测运行时补齐 |
| 联调双服务 | `pnpm install:live` | 使用[隔离数据库与 Redis](#联调真实聊天与管理服务)验证聊天入口与根管理员登录。需要同版归档 |
| 试装实际发行包 | `pnpm -s run install:package` | 调用生成后的系统引导脚本，校验、解包、冻结安装依赖，切换到已安装的 CLI。归档过期时自动更新 |
| 指定本地制品 | `pnpm -s run install:package <归档路径>` | 仅使用可信的本机构建。试装按输入重新计算摘要，不用于验证外部来源 |
| 预览安装结果 | `pnpm -s run install:dev --dry-run` | 展示默认入口、服务状态和命令。不占用端口，不创建实例或签发密钥 |
| 调试当前源码 | `pnpm -s run install:dev` | 复用本机模块与管理端构建，缺少页面时构建一次。进入与发行包相同的首次配置流程 |
| 复查当前实例 | `pnpm cli status` | 独立显示两个端口和状态。命令读取最近一次安装成功的调试实例 |
| 调整监听和端口 | `pnpm cli setup --listen` | 先选择网卡和端口，确认后更换密钥。中途退出保留原密钥 |
| 调试后续命令 | `pnpm cli version`、`pnpm cli config show` | 归档试装使用其内置版本和实例，真实凭据不回显。用 help 核对试装可用命令 |

首次调试下载需要本机同版归档。尚未打包时运行一次 `pnpm run package`。下载测试先拉取并校验本次生成的安装脚本，再由该脚本取得对应平台的归档。使用系统 curl 和 OpenSSL，Windows 优先使用系统自带的 Windows PowerShell，并可从 Git for Windows 定位 OpenSSL。临时证书只交给测试子进程，不写入系统证书库。测试源只监听回环地址，端口由系统分配，退出后释放。这个端口与后面的管理、聊天端口无关。

| 追加到 `pnpm -s run install:download` 后 | 预期结果 |
| --- | --- |
| `--slow` | 约 30 秒的限速下载。中途按 Ctrl+C，检查没有发起第二次请求，临时目录已清理 |
| `--fallback` | 首个地址返回 404，显示备用路径并成功校验。两个地址都在本机 |
| `--corrupt` | 传输长度正确但内容被修改，拒绝该文件，不换源 |
| `--interrupt` | 两次响应都被截断，拒绝不完整的文件 |
| `--cold` | 只在安装子进程隐藏 Node.js 与 pnpm。核对预览、禁止自动补齐、拒绝损坏的运行时和临时目录清理。不会修改主机工具或创建实例 |
| `--all` | 自动核对上述传输结果及预览、重定向、拒绝 HTTP 和临时文件隔离。实际按键取消单独验收 |

调试命令把符合预期的拒绝判为测试通过。发布脚本遇到相同异常会返回失败。普通下载测试只校验归档。`--cold` 会在临时目录解压程序并尝试补齐运行时。两者都不会启动配置页或改变当前试装实例。正式来源和清理方法见[下载与中断恢复](07-UBUNTU-DEPLOYMENT.md#下载与中断恢复)。

**改了 CLI 文案，怎么检查效果？** 运行 `pnpm install:dev` 直接执行当前 TypeScript。已经打开的终端不会重绘，已安装的实例仍使用安装时的代码。浏览器开发服务器的热更新只作用于开发页面。

`pnpm install:package` 和 `pnpm install:live --wizard` 按文件内容检查前端、共享代码、依赖清单、服务端和打包脚本。源码变化后重新执行即可。只改运维 CLI 时可复用已核对的前端产物。自动打包使用 `.local/trial-build/<平台>/`，校验后替换缓存并回收解包目录。显式指定归档路径时始终使用该文件。要从头构建请用 `pnpm install:package --build`。

不带参数的 `pnpm install:dev` 和 `pnpm install:package` 在 `.local/install-tests/` 新建独立目录。切换实例会关闭上一次的临时页，保留文件。安装不改用户 PATH，不注册任务，不执行数据库同步。仅用测试值，关闭终端前记下实例路径。这两种试装保留实例，便于用 `pnpm cli` 继续调试。只想反复从空库开始时用 `pnpm install:live --wizard`。[升级与覆盖安装试装](#试装升级与覆盖安装)同样使用一次性实例。手动执行 `--isolated` 打包会另外保留 `release/verify-*` 验包目录。

试装从新实例的配置模板读取 `CLOSECHAT_DEV_ADMIN_PORT`、`CLOSECHAT_DEV_HTTP_PORT`，默认分别为 17883 和 17880。可在本次终端设置同名环境变量，见[核对环境变量](#核对环境变量)。正式安装读取 `CLOSECHAT_ADMIN_PORT` 和 `CLOSECHAT_HTTP_PORT`。试装不会从工作区复制数据库连接、口令或密钥。

端口冲突时，系统的监听错误显示在进程号和建议端口上方。输入 `R` 会重新读取监听表并检查原端口。输入 `C` 后若自选端口仍不可用，会再次提示冲突，保留已选网卡。试装也避开其他网卡已占用的端口。普通服务启动时遇到冲突会报错，不会自动换端口。

需要查看监听失败的完整调用栈时，在 Linux 或 macOS 运行 `NODE_DEBUG=closechat-install pnpm cli setup --listen`。在 PowerShell 中先运行 `$env:NODE_DEBUG = 'closechat-install'`，再运行 `pnpm cli setup --listen`，结束后用 `Remove-Item Env:NODE_DEBUG` 清除临时设置。诊断时可在端口确认前按 Ctrl+C 退出，避免重新签发密钥。

依赖检查、监听选择和入口分别展示。[入口输出](../../packages/api-server/src/log.ts)按实际网卡和来源区分本机、网络、反向代理和监听地址。管理入口沿用配置的路径。配置密钥有效 92 天，未保存时可运行 `pnpm cli setup` 重新获取，无需重装。安装命令等待后台管理页面就绪，交互终端另起一屏显示首次入口、密钥和运维命令。前面的端口和数据库检查仍可向上滚动查看，终端返回后可在浏览器继续。运行 `pnpm cli setup --stop` 可以提前关闭临时入口，再用 `pnpm cli setup` 重新打开。保存后检查新实例的配置，不能再用首次密钥操作。未指定实例的 `pnpm closechat setup` 也走隔离试装。设置了 `CLOSECHAT_ROOT`、指定 `--root` 或使用 `pnpm cli --source` 时操作对应的源码实例。

## 日常运维

`closechat help` 按当前版本和环境列出命令，`closechat help setup`、`closechat help db` 等查询具体用法。终端显示的入口、监听范围和服务状态各自独立。代理后的正式入口应使用配置好的 HTTPS 地址。

| 命令 | 作用 | 幂等 |
| --- | --- | --- |
| `closechat init` | 建根目录、`.env`、密钥材料，打印下一步 | 是 |
| `closechat env init` | 只处理 `.env`：缺则按 schema 生成，有则补缺失键 | 是 |
| `closechat env check` | 配置契约检查 | 是 |
| `closechat secrets init` | 只补齐缺失的密钥材料，不覆盖已有 | 是 |
| `closechat run serve` | 聊天进程 | — |
| `closechat run admin` | 管理进程 | — |
| `closechat db plan` | 生成本机计划文件与摘要，不改表 | 是 |
| `closechat db check` | 只读结构校验 | 是 |
| `closechat db sync --digest=<sha256> --confirm` | 按审阅过的计划执行 | 否 |
| `closechat admin reset-mfa -- <用户名> [--reason=…] [--confirm]` | 默认预演，确认后清除验证器并撤销管理会话 | 否 |
| `closechat doctor` | 离线检查实例、配置、磁盘、密钥、生产依赖及本机监听。数据库结构另用 db check | 是 |
| `closechat install --repair` | 在同一构建的可信解压目录执行，修复程序、依赖与缺失的启动器，恢复原先运行的托管服务 | 显式修复 |
| `closechat version --check [--mirror <地址>] [--key <公钥路径>]` | 从指定镜像查询稳定版，可要求验签 | 是 |
| `closechat update`（自 0.1.1 起） | 检查稳定版，核对目标版本和实例后确认更新 | 更新前确认 |
| `closechat install --upgrade` | 先备份。新版本在独立目录检查依赖和结构，通过后才暂停托管服务并切换 | 显式升级 |
| `closechat version` / `closechat help` | 版本与用法 | 是 |
| `closechat install [--prefix <绝对路径>] [--portable]` | 安装解压的当前平台制品。独立模式需明确目录 | 托管实例确认后覆盖或升级，独立模式同版复用 |
| `closechat setup [--listen]`、`closechat guide` | 首次配置及依赖指引。`setup --stop` 关闭临时页，`setup --finish` 在正式实例保存后引导结构审阅与服务注册 | 保存一次 |
| `closechat status`、`closechat health`、`closechat service status` | 核对两个进程、端口、角色和入口。health 要求两项均就绪 | 是 |
| `closechat config show`、`closechat config validate` | 脱敏查看、离线校验 | 是 |
| `closechat config set <键> <值> [--confirm]` | 只接受热更新项，默认预览。沿用管理端的版本检查、校验和发布逻辑 | 按版本 |
| `closechat admin token` | 在本机终端查看尚未过期且可用的初始化令牌 | 只读 |
| `closechat service install --confirm`、`closechat service remove --confirm` | 注册并启动或停用并移除两项[托管服务](07-UBUNTU-DEPLOYMENT.md#启动停止与恢复)，保留数据 | 核对注册状态 |
| `closechat rollback --confirm` | 停服后复核先前程序的依赖、配置与结构，切回程序 | 需先检查 |
| `closechat plugin list`、`closechat plugin info <ID>` | 离线校验预置包与依赖，显示版本、文档、权限及摘要。实际启用状态见管理面板 | 是 |
| `closechat audit query [--limit 20]` | 本机运维记录末尾 256 KiB 内的最近操作，最多 200 条，按写入顺序倒排 | 是 |
| `closechat path status` | 检查两个命令文件和 PATH 中解析到的位置 | 是 |
| `closechat path add --confirm`、`closechat path remove --confirm` | 登记或撤销本次安装的命令目录，当前账号下次登录生效 | 是 |
| `closechat deps check`、`closechat deps ensure` | 检查或按冻结锁文件补齐生产依赖，仅归档提供 | 检查后按需安装 |
| `closechat docs check`、`closechat docs index` | 检查文档或重新生成索引，仅源码提供 | 是 |

### 热更新边界

源码 CLI 每次执行均加载当前 TypeScript，已启动的配置页使用启动时的代码。修改后重新执行 `pnpm cli setup` 可更新未保存的临时页面。发行包按内置版本运行，更新程序需要停服、检查与切换。

[媒体策略](../../packages/api-server/src/env-command.ts)在后续操作取得策略时检查配置文件版本。通过 `closechat config set CLOSECHAT_MEDIA_MULTIPART 0` 预览，复核后加 `--confirm` 写入。外部进程环境覆盖优先，文件校验失败保留上一次有效策略。监听、数据库连接和密钥需要按配置契约重启对应服务。

### 版本检查与修复

更新托管实例，重新运行[安装命令](07-UBUNTU-DEPLOYMENT.md#重复安装修复与升级)即可。也可用 `clct update` 检查并更新。发现新版时，核对当前版本、目标版本和实例目录，回车更新，输入 `N` 取消。已是最新构建时，`clct update` 直接返回，需要覆盖安装请用安装命令。

**重装当前版本**　升级提示中的 `R` 按原版本和平台下载发行包，使用本机在安装时保存的 SHA-256 校验，再核对平台、版本和构建提交。旧包找不到或内容变了，修复会停止。旧实例缺少校验记录时，请用留存的原版脚本和归档，指定 `--repair` 或 `-Repair`。独立安装还需指定原目录和 `--portable` 或 `-Portable`，并先停服。

更新命令从发行包指定的安装站点取得稳定版清单和对应版本的安装脚本，校验脚本摘要后沿用原安装流程。归档仍可从镜像下载。若脚本校验失败，当前实例保持不变。请检查站点的版本目录与清单是否已同步。

正常运行 `closechat version` 只读本机版本。运行 `closechat version --check` 会查询稳定版，依次使用 `--mirror`、`CLCT_MIRROR` 和安装时登记的镜像根地址。未指定来源时会提示补充，不会请求 GitHub。以下域名和公钥路径需要替换。

```bash
closechat version --check --mirror https://get.example.org --key /etc/closechat/channel.pub
```

检查只读取 `/channel/stable.json`。可用 `CLCT_CHANNEL_PUBLIC_KEY` 指定本地 Ed25519 公钥文件。指定公钥后，缺签名或验签失败会停止检查。不指定公钥只校验 HTTPS 来源，JSON 结果中 `verified` 为 `false`。无法取得清单时仍可使用本机命令。确认要切换版本或修复当前构建时，按[重复安装、修复与升级](07-UBUNTU-DEPLOYMENT.md#重复安装修复与升级)操作。

## 配置、身份与恢复

- 未保存首次配置时，`closechat setup` 按所选监听范围打开管理面板并签发配置密钥。有效期 92 天，重新签发、主动关闭或保存后失效。过期无需重装。主机重启后重新运行该命令即可。
- 一键安装在面板同步并保存后自动注册两项服务。若只保存了配置，运行 `closechat setup --finish`，审阅结构计划，备份并确认，再选择是否注册服务。根初始化令牌由正式管理进程单独签发，未初始化时可在交互终端运行 `closechat admin token`。详见[管理员首次登录](06-ADMIN-CONSOLE.md)。
- 两个命令都找不到时，在安装目录调用 `./bin/closechat path status` 或 `.\bin\closechat.cmd path status`。这会列出两个命令的预期位置与当前 PATH 中找到的文件。Windows 还可以用 `Get-Command clct,closechat -All` 排查同名函数。使用绝对路径可以避免操作其他实例。
- 用户路径由安装器登记。Windows 使用当前用户 PATH，macOS 的 zsh 使用 `.zprofile`，Bash 使用登录配置文件。登记失败或需撤销时，用安装目录的命令执行 `path add --confirm` 或 `path remove --confirm`。移除路径不会停服，不会删除实例。服务按绝对路径启动。
- `service status` 显示平台命令和健康响应。启停、重启和开机策略见[原生服务](07-UBUNTU-DEPLOYMENT.md)。`rollback` 只切换程序，结构与数据不兼容时按[恢复流程](RELEASING.md#恢复)处理。

### 根目录解析

直接调用运维入口时，按以下顺序选择实例。

```text
指定 --root 绝对路径 → 仅供本次命令使用
CLOSECHAT_ROOT 有值 → 用它
已安装版本 → 按安装登记的实例目录定位，无法确定时报告错误
仓库开发 → 使用源码工作区根目录
```

[本地路径](../../packages/api-server/src/local-paths.ts)统一定位实例。`.env`、`.local/secrets.env`、`.local/keys/`、媒体数据根都以该根为基准。

### 首次初始化

```text
closechat init
  ├─ 创建根目录（0700）
  ├─ env init      → 无 .env 时按 schema 写出（0600）
  ├─ secrets init  → 只补齐缺失项
  └─ 输出 配置文件路径、密钥路径、下一步命令
```

`init` 不连接数据库、不执行 DDL、不启动进程。数据库仍由运维在审阅 `db plan` 后手动同步。

## 脚本与权限

数据写到标准输出，进度与错误写到标准错误。只读命令可加 `--json`。命令成功或正常取消返回 0，运行失败或服务未就绪返回 1，需要终端或确认返回 2，权限或实例范围不符返回 3，用法或配置校验错误返回 4。使用 `status` 收集现状，自动化就绪判断用 `health`。

配置发布、结构同步、验证器恢复、路径和服务登记变更、程序回退需要交互确认。结构同步还要求本次计划的摘要。运维记录存放于实例的 `.local/operations.jsonl`，记录本机账号、命令、请求号与结果。查询命令只返回操作摘要，不能清理记录。面板业务审计与本机运维记录分开，CLI 不签发业务授权。

## 与仓库脚本的映射

2026-12-31，增加了 `docs:index` 和 `docs:check`（[`6731841`](https://github.com/kanadex/closechat/commit/6731841c24721bee2546adf7ec16bb9abbd6396f)）。这两个脚本依赖源码树和 Git，相应命令只在源码工作区提供。

| 源码工作区 | 安装后（S1） |
| --- | --- |
| `pnpm run env:init` | `closechat env init` |
| `pnpm run env:example` | 现有归档和仓库均提供，全局 CLI 暂不另设模板生成命令 |
| `pnpm run check:workspace` | 工作区结构检查保留在源码。实例配置检查用 `closechat env check` |
| `pnpm run secrets:init` | `closechat secrets init` |
| `pnpm run docs:index`、`pnpm run docs:check` | 使用 `pnpm closechat docs index` 与 `pnpm closechat docs check`，仅在源码工作区调用同一生成器 |
| `pnpm run dev` / `dev:build` | 仅仓库使用 |
| `node packages/api-server/dist/server.js` | `closechat run serve` |
| `pnpm run db:plan`、`db:check`、`db:sync` | `closechat db plan`、`closechat db check`、`closechat db sync` |
| 归档的 `deps:ensure` 与 `deps:check` | `closechat deps ensure`、`closechat deps check`，安装与升级复用同一依赖检查 |
| `pnpm run admin:reset-mfa` | `closechat admin reset-mfa` |

开发和文档生成依赖源码工作区，安装包不带这些脚本。两套入口指向同一批函数，不复制逻辑。

---

[文档索引](../index.md)　[安装与升级](07-UBUNTU-DEPLOYMENT.md)　[打包分发与命令行](../plans/PACKAGING-AND-CLI.md)
