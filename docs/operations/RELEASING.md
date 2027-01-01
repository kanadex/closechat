<!--
status: active
version: 0.1.1
stage: S1
summary: "核对版本、代号、发行说明、归档校验与恢复流程。"
-->

# CloseChat 发行流程

> **现行**（版本 `0.1.1`，阶段 S1）
>
> 根包的 `version` 决定发布标签和归档名，`codename` 可以跨版本沿用。`0.1.0` 对应 `v0.1.0`，代号为 `Soule`。插件版本、插件协议和宿主兼容范围各自管理。
>
> 同一版本可以有多次构建。定位故障时先从关于页核对构建提交，发布时再将标签、发行说明、三平台实际解包结果与 `SHA256SUMS` 逐一对应。

## 版本、代号和构建来源

2026-12-26，将代号带入发行标题，关于页与诊断信息也可核对构建来源（[`6c8b252`](https://github.com/kanadex/closechat/commit/6c8b252df271734b45525fec4966b56a7f69c948)）。代号可能跨版本沿用，不能据此单独定位构建。

根目录 [package.json](../../package.json) 的 `version` 决定发布标签和包名，`codename` 是维护者选择的发行代号。首版使用 `0.1.0` 和 `Soule`。代号可跨多个版本使用，只在维护者决定更换时修改。插件、插件协议和宿主兼容范围单独管理。

| 位置 | 示例 | 用途 |
| --- | --- | --- |
| 发布标签 | `v0.1.0` | 定位源代码，关联发行说明和平台归档 |
| GitHub Release 标题 | `Soule 0.1.0` | 由发行代号和版本号组成。草稿正文从更新日志的标题下方开始 |
| 关于页 | `0.1.0-Soule-abcdef1(v0.1.0)` | 确认版本、代号、提交前七位和构建引用。开发时括号内通常为分支 |
| Sentry | `closechat@0.1.0+abcdef123456` | 两个浏览器入口和两个服务进程使用相同的提交前十二位，环境与来源单独筛选 |
| Windows 包 | `closechat-0.1.0-windows.zip` | Linux 和 macOS 分别以 `-linux.tar.gz`、`-macos.tar.gz` 结尾 |

[版本读取逻辑](../../scripts/build/revision.ts)在构建时取得当前提交。工作区未提交的更改不计入哈希。无 Git 元数据时省略未知部分。归档将完整提交和引用写入包内 `package.json` 的 `clctBuild`，安装后即使目录位于其他仓库也沿用发行时的身份。

## 准备一个版本

1. 使用 Node.js 22.18 以上的 22 系列或 24 系列，安装 pnpm 10，在仓库根运行 `pnpm install --frozen-lockfile`。
2. 只改根目录 `package.json` 的 `version`，如 `0.1.1` 或 `0.1.1-rc.1`。更换代号时一并修改 `codename`。聊天端和管理端共用这份构建信息。[打包时](../../scripts/build/package.mjs)会把根版本写入归档内的四份私有包清单。
3. 以 [v0.1.0](../changelogs/v0.1.0.md) 为例，编写 `docs/changelogs/v<版本>.md`。说明用户可见变化、配置、数据迁移、备份与恢复，以及需要注意的兼容限制。
4. 检查[遥测接收配置](SENTRY.md)、[许可](../../LICENSING.md)、[隐私政策](../PRIVACY.md)和[软件使用协议](../TERMS.md)。发行包只读取仓库根配置。本机覆盖不会随包分发。
5. 运行 `pnpm run docs:index` 更新文档索引，再运行 `pnpm run release:check` 检查版本、代号、说明和发行配置。预检会分别显示浏览器与服务端地址是否就绪。运行 `pnpm run test:local` 执行门禁与隔离集成，再按[归档验证](03-POWERSHELL-AND-CI.md)核验目标平台的初装和覆盖升级。

## S1 发布清单

| 顺序 | 交付物 | 通过依据 |
| --- | --- | --- |
| 1 | 版本与来源 | 标签、提交与发行说明一致，三包、两份引导脚本和版本清单均有摘要与构建证明 |
| 2 | 新装和手动部署 | 三个平台分别解出实包，在包外调用两个命令，校验失败不执行，重装不改密钥 |
| 3 | 首次配置 | 无库时可以打开管理面板并保存入口。检查来源、过期、重放和保存冲突，关闭后不能再写 |
| 4 | 业务就绪 | 复核结构后独立启动两进程，实测根初始化、验证器、邀请注册、登录及 Redis 故障路径 |
| 5 | 升级与恢复 | 原配置、密钥、媒体、外部插件、数据库快照可恢复。验证断网、缺依赖和服务重启，不向旧程序隐式回退数据库 |

发布前在实际标签上复核制品与签名状态。隔离联调覆盖两项服务、根账号和验证器。邀请注册、缓存故障、用户注销后托管与带数据跨版本恢复分别保留验收记录。首版没有上一正式版本时，注明使用的基线提交和模拟差异，保留后续真实升级验收。

### 单独验证升级和修复

在[隔离试装](CLI.md#试装升级与覆盖安装)中操作正式安装器。升级时分别验证确认、重装原版和取消，另用同一份构建验证覆盖安装。

```powershell
pnpm install:dev --update
pnpm install:dev --repair
```

单独跑自动回归用 `pnpm test:install:update`，需要 curl、tar 和 OpenSSL。测试在临时目录创建两个版本的安装记录和回环 HTTPS 下载源。修复应请求已装版本，镜像缺包时转到原发行源。下载到同名但内容不同的包、原包缺失或取消操作时，原配置、密钥和当前版本都应保留。服务顺序和切换失败用模拟任务验证，不会操作本机托管服务。

切换前先检查新目录的依赖、配置和数据库结构。准备失败时，旧服务继续运行。切换时先停管理，再停聊天。只恢复此前运行的服务，聊天就绪后再启动管理。切换或健康检查失败会尝试恢复原程序。排查时保留候选目录，清理前确认安装已结束，且 `active` 和 `previous` 都没有指向它。回退程序不会撤销数据库变更，见[恢复](#恢复)。

## 发行提交与签名标签

功能、修复和说明文档先分别提交。最后用一次独立的 `release > v<版本>` 提交记录根版本、本版发行说明，以及随版本变化的专题标识和索引。标签直接指向这次提交，名称用 `v<版本>`，代号留给发行标题。

以下命令在仓库根目录用 PowerShell 分段执行。先确认已为 Git [配置签名密钥](https://docs.github.com/en/authentication/managing-commit-signature-verification/telling-git-about-your-signing-key)，并在 GitHub 登记对应的签名公钥。私钥留在发布者本机。

```powershell
$pkg = Get-Content -Raw -Encoding UTF8 package.json | ConvertFrom-Json
$tag = "v$($pkg.version)"
git status --short
git add -- package.json "docs/changelogs/$tag.md" docs/index.md docs/_meta/doc-index.json
git add -p -- docs
git diff --cached
```

核对暂存内容和版本号。确认本次发行的改动齐全，也没有夹带其他文件，再签名提交。

```powershell
git commit -S -m "release > $tag"
if ($LASTEXITCODE -ne 0) { throw "发行提交失败" }
git show --show-signature --stat HEAD
```

确认 `HEAD` 是要发布的提交。走合并请求时，先合入主分支，再切到实际发布的提交核对版本和签名。若合并改写了提交，原提交的签名不代表合并后的签名。

```powershell
git tag -s $tag -m "$($pkg.codename) $($pkg.version)" HEAD
if ($LASTEXITCODE -ne 0) { throw "创建签名标签失败" }
git verify-tag $tag
if ($LASTEXITCODE -ne 0) { throw "标签签名验证失败" }
git show --no-patch $tag
```

`git commit -S` 签署提交，`git tag -s` [单独签署标签](https://docs.github.com/en/authentication/managing-commit-signature-verification/signing-tags)。只启用 `commit.gpgSign`，标签不会随提交自动签名。可用 `git config --local tag.gpgSign true` 为本仓库后续标签默认签名。签名失败时先核对密钥、邮箱和本机验证配置，不要移动已发布的标签。

直接从 `main` 发布时，确认提交和标签都正确后一起推送。若该提交已经合入远端主分支，只需执行 `git push origin "refs/tags/$tag"`。

```powershell
git push --atomic origin HEAD:refs/heads/main "refs/tags/$tag"
```

在 GitHub 的 Commits 和 Tags 页面分别核对 `Verified`。发布预检会把两项结果写入 Actions 摘要。也可在已登录 GitHub CLI 的仓库中运行 `pnpm run release:check -- --signatures`，查询根包版本对应的远端标签。`unsigned` 表示该对象未签名。查询失败时请直接核对远端记录。签名报告供维护者复核，归档摘要和构建证明仍须单独验收。

## 标签到发行草稿

首次发布请先确定[站点地址和镜像](#用自己的域名或国内镜像)。维护者确认待发布提交后，为该提交创建并推送与根版本一致的标签。请勿把本地工作区的临时构建当作该标签的制品。

[发布工作流](../../.github/workflows/release.yml)接受 `v*` 标签推送，也可在选定相同标签后手动执行。预检要求当前引用、检出的提交、根版本和说明一致。其后复用 [CI](../../.github/workflows/ci.yml)，并调用[平台打包](../../.github/workflows/package.yml)分别构建和解压验证。汇总任务用[同一份生成器](../../scripts/build/installers.mjs)准备两组文件，复核摘要和构建证明后才建立草稿。含 alpha、beta、rc 的标签标为预发布。

- **Release 下载区**　Linux、macOS 和 Windows 三份归档，以及仅覆盖这三份归档的 `SHA256SUMS`。
- **Actions 站点产物**　`install-site-v<版本>` 含同一批归档、[Bash](../../deploy/install.sh) 和 [PowerShell](../../deploy/install.ps1) 安装脚本、版本清单及独立的校验文件。脚本固定仓库、版本、Node 范围、六个运行时文件的官方摘要和归档的长度与 SHA-256。正式版另有两个根入口与稳定版清单，预发布只生成版本目录和 `prerelease.json`。

各平台在上传前运行[下载测试](../../tests/s1/download.mjs)，用本次归档验证回环 HTTPS 下载、镜像回退、重定向、截断与摘要错误。成功路径继续用刚下载的归档安装，检查两个启动器、带空格的实例路径、同版离线重跑、有其他进程占用端口时拒绝切换和密钥保留。首次安装和同版修复时，平台任务都会从子进程的 PATH 中移除 Node.js 和 pnpm，下载专用运行时并核对安装后的版本。Linux 归档通过后，独立任务立即下载该制品并运行[安装后联调](CLI.md#联调真实聊天与管理服务)。测试核对三库目标、结构摘要与 Redis，访问两端页面，以初始化令牌创建根账号，再使用下一枚动态验证码登录并核对会话身份。联调无需等待 macOS 和 Windows 排队。三个平台的归档和联调都通过后才能生成草稿。测试期间无需公开标签。更新运行时版本时，逐项核对 [Node.js 发布目录](https://nodejs.org/dist/) 中对应版本的 `SHASUMS256.txt`。

维护者逐项核对草稿中的提交、发布说明、附件及摘要后，在 GitHub 上正式发布。Windows 可用 `Get-FileHash -Algorithm SHA256 -LiteralPath <文件>` 逐项比较，Linux 可在下载目录运行 `sha256sum -c SHA256SUMS`。若任一制品不一致，停止分发并排查构建输入。已有同名发行记录时工作流不会覆盖附件。对已发布版本的修正使用新版本和新标签。

## 分发与来源校验

仓库中的脚本是模板，直接执行会拒绝。草稿阶段下载发行附件与同一任务的站点产物验收，正式发布后才可使用对应标签的下载地址。先从受信来源取得脚本，核对版本、实际仓库、工作流及标签。可逐件使用 `gh attestation verify install.ps1 --repo kanadex/closechat` 核验[构建证明](https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/use-artifact-attestations)，替换成待核验文件。仓库需支持该功能且允许发布任务写入证明，失败时停止草稿流程。摘要本身不能证明下载脚本的身份。

## 发布后启用一行安装

[安装指南](07-UBUNTU-DEPLOYMENT.md#一键安装)里的两条命令从安装站点取脚本。发布 Release 后，选择下面一种方式上线站点。首次使用自有域名时，请在**打标签前**配置下载地址。

### 用仓库的 GitHub Pages

1. 确认这个仓库的 Pages 没有承载其他网站。进入仓库 **Settings → Pages**，将 **Source** 设为 **GitHub Actions**。项目站点默认地址为 `https://kanadex.github.io/closechat`，派生仓库按实际所有者和仓库名生成。若 Pages 使用自定义域名，请在发布前按下一节指定实际地址。
2. 在 GitHub 发布已核对的草稿，确认它是最新正式版。打开 **Actions → install-site → Run workflow**，在默认分支运行一次。要在以后发布正式版时自动部署，可在 **Settings → Secrets and variables → Actions → Variables** 将仓库变量 `CLCT_INSTALL_PAGES` 设为 `true`。仅使用自有对象存储时留空。
3. [站点工作流](../../.github/workflows/install-site.yml)按最新正式版标签和提交查找原发行任务，从该任务取出 `install-site-v<版本>`，对照 Release 的摘要再次核对三个归档。检查通过后才部署。若仓库有部署审批，批准后查看 `deploy` 作业给出的站点地址。设置方法见 [GitHub Pages 工作流说明](https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages)。
4. 完成[上线核验](#上线核验)后再公布一行命令。Pages 每次部署会替换这个仓库的整个站点。需要长期提供旧版本脚本时，另行保存每次发行的站点产物，并用下节的版本目录托管。

### 用自己的域名或国内镜像

在发布前配置仓库变量。站点地址会写入脚本，安装者不需要设置环境变量。

| 仓库变量 | 示例值 | 用途 |
| --- | --- | --- |
| `CLCT_INSTALL_BASE` | `https://get.example.org` | 安装站点的 HTTPS 根地址，可以带路径。打包时写入发行包，供更新命令获取稳定版清单和安装脚本。打包与生成站点时使用同一地址 |
| `CLCT_NODE_MIRROR` | `https://get.example.org/node` | 可选。镜像需提供对应 Node.js 版本和平台的原始压缩包，保留官方目录结构。只托管 CloseChat 时留空 |

从 **Actions → release → 本次运行 → Artifacts** 下载 `install-site-v<版本>` 并解压。在受信的 HTTPS 对象存储或静态站点上，按下面的顺序上传**目录里的内容**，不要再套一层压缩包名。

| 顺序 | 放在站点上的路径 | 上线条件 |
| --- | --- | --- |
| 1 | `/v0.1.0/` 整个目录 | 固定版本的三份归档、两份脚本、清单和校验文件。上传后下载比对 `SHA256SUMS`，保留旧版本目录 |
| 2 | `/channel/stable.json` | 只在正式发布后更新。直接返回 HTTPS 200。预发布只上传对应版本目录 |
| 3 | `/install.sh` 和 `/install.ps1` | 上传站点根目录里的两份入口，刷新入口和清单的 CDN 缓存。Windows 根入口会下载并校验带版本号的脚本，两份文件用途不同，不能用版本目录里的文件覆盖根入口 |

把域名解析到该站点，配置 HTTPS 证书。若使用 CDN，可以按地区将**归档**路径 302 到自有镜像或固定标签的 Release 附件。入口和带版本号的 PowerShell 脚本请直接返回文件内容。安装器会在镜像传输失败时尝试官方源，摘要不符则停止。工作流不会替你申请域名、上传到私人存储或刷新 CDN。

以 `https://get.example.org` 为例，请将下列命令中的示例域名替换为已上线的域名。

```bash
curl -fsSL https://get.example.org/install.sh | bash
```

```powershell
irm https://get.example.org/install.ps1 | iex
```

### 上线核验

1. 从目标网络打开 `/channel/stable.json`，确认版本、三份文件的名称、大小和摘要与正式版一致。核对 `manifest.scripts` 中的 SHA-256 与版本目录下的 `install.sh`、`install.ps1`。根目录的 PowerShell 入口负责加载版本脚本，两者内容不同。取回两个根入口，逐字节比对发行任务中的站点副本。脚本地址返回 HTML 登录页或错误页时不要执行。
2. 取回固定版本的脚本，按[只下载模式](07-UBUNTU-DEPLOYMENT.md#下载与中断恢复)验证下载、镜像和校验。然后在独立账户按用户的一行命令完成安装。检查终端能选择网卡和端口、浏览器能保存配置、新登录终端能运行 `closechat status`。
3. 运行 `closechat version --check`，确认查的是安装时的站点。若入口或清单错误，恢复上次通过核验的两个入口和清单，保留版本目录。已安装实例不会随站点回退自动降级。

站点产物会随 Actions 保留期到期，请归档留存。需要重建时，在对应标签的干净检出中，把已验过摘要的三份正式归档复制到空的 `dist/` 目录，保留原校验清单在目录外。使用与发行时相同的站点地址、镜像和签名设置运行 `node scripts/build/installers.mjs --site dist site`。比对 `dist/SHA256SUMS` 与原清单后再验收新生成的 `site/`。本地重建不会自动获得原工作流的构建证明。

### 版本清单

发布任务从三份已验收归档生成清单，记录平台、文件名、字节数与 SHA-256。需要签名时，将 Ed25519 私钥 PEM 作为发布任务的机密 `CLCT_CHANNEL_SIGNING_KEY` 提供，通过独立渠道分发对应公钥。签名覆盖 UTF-8 编码的 `JSON.stringify(manifest)`。未设置私钥时清单不含签名，要求验签的客户端会拒绝。发布前核对签名策略与实际附件。

先同步固定版本的脚本和归档并重新核对摘要。正式发布稳定版后，再把同一份 `stable.json` 放到分发站点的 `/channel/stable.json`，用[版本检查](CLI.md#版本检查与修复)验证。该地址应直接返回 HTTPS 200，不能重定向。预发布清单不得替换稳定版。发行草稿不会更新线上入口。

## 恢复

上线前保存旧归档、数据库和媒体备份、配置及密钥。先在隔离目录演练升级。若新进程未能启动，保留日志与当前数据，核对配置、依赖和数据库兼容性。无数据结构变更时可用原归档和对应配置恢复服务。涉及数据迁移时按当版说明先恢复匹配的备份，再启动兼容版本。

---

[文档索引](../index.md#运维)　[在 Ubuntu 部署 CloseChat](07-UBUNTU-DEPLOYMENT.md)
