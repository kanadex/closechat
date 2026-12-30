---
status: active
version: 0.1.0
stage: S0
summary: "核对版本、代号、发行说明、归档校验与恢复流程。"
---

# CloseChat 发行流程

## 版本、代号和构建来源

根目录 [package.json](../../package.json) 的 `version` 决定发布标签和包名，`codename` 是维护者选择的发行代号。首版使用 `0.1.0` 和 `Soule`。代号可跨多个版本使用，只在维护者决定更换时修改。插件、插件协议和宿主兼容范围单独管理。

| 位置 | 示例 | 用途 |
| --- | --- | --- |
| 发布标签 | `v0.1.0` | 定位源代码，关联发行说明和平台归档 |
| 关于页 | `0.1.0-Soule-abcdef1(v0.1.0)` | 确认版本、代号、提交前七位和构建引用。开发时括号内通常为分支 |
| Sentry | `closechat@0.1.0+abcdef123456` | 两个浏览器入口和两个服务进程使用相同的提交前十二位，环境与来源单独筛选 |
| Windows 包 | `closechat-0.1.0-windows.zip` | Linux 和 macOS 分别以 `-linux.tar.gz`、`-macos.tar.gz` 结尾 |

[版本读取逻辑](../../scripts/build/revision.ts)在构建时取得当前提交。工作区未提交的更改不计入哈希。无 Git 元数据时省略未知部分。归档将完整提交和引用写入包内 `package.json` 的 `clctBuild`，安装后即使目录位于其他仓库也沿用发行时的身份。

## 准备一个版本

1. 使用 Node.js 22.18 以上的 22 系列或 24 系列，安装 pnpm 10，在仓库根运行 `pnpm install --frozen-lockfile`。
2. 运行 `pnpm run version:set 0.1.0`，同步根包和四个工作区包的版本。可用预发布形式如 `0.1.0-rc.1`。命令不会提交、打标签或联网发布。更换代号时只改根包的 `codename`，并同步本版说明的标题。
3. 以 [v0.1.0](../changelogs/v0.1.0.md) 为例，编写 `docs/changelogs/v<版本>.md`。说明用户可见变化、配置、数据迁移、备份与恢复，以及需要注意的兼容限制。
4. 检查[遥测接收配置](SENTRY.md)、[许可](../../LICENSING.md)、[隐私政策](../PRIVACY.md)和[软件使用协议](../TERMS.md)。发行包只读取仓库根配置。本机覆盖不会随包分发。
5. 运行 `pnpm run release:check` 检查版本、代号、说明和发行配置。预检会分别显示浏览器与服务端地址是否就绪。运行 `pnpm run test:local` 执行门禁与隔离集成，再按[归档验证](03-POWERSHELL-AND-CI.md)核验目标平台的初装和覆盖升级。

## 标签到发行草稿

维护者确认待发布提交后，为该提交创建并推送与根版本一致的标签。请勿把本地工作区的临时构建当作该标签的制品。

[发布工作流](../../.github/workflows/release.yml)接受 `v*` 标签推送，也可在选定相同标签后手动执行。预检要求当前引用、检出的提交、各包版本和说明一致。其后复用 [CI](../../.github/workflows/ci.yml)，同时在三个平台分别构建并独立解压验证。所有任务通过后才生成 SHA256SUMS，连同三个归档和对应发行说明建立 GitHub Release 草稿。含 alpha、beta、rc 的标签标为预发布。

维护者逐项核对草稿中的提交、发布说明、附件及摘要后，在 GitHub 上正式发布。Windows 可用 `Get-FileHash -Algorithm SHA256 -LiteralPath <文件>` 逐项比较，Linux 可在下载目录运行 `sha256sum -c SHA256SUMS`。若任一制品不一致，停止分发并排查构建输入。已有同名发行记录时工作流不会覆盖附件。对已发布版本的修正使用新版本和新标签。

## 恢复

上线前保存旧归档、数据库和媒体备份、配置及密钥。先在隔离目录演练升级。若新进程未能启动，保留日志与当前数据，核对配置、依赖和数据库兼容性。无数据结构变更时可用原归档和对应配置恢复服务。涉及数据迁移时按当版说明先恢复匹配的备份，再启动兼容版本。

---

[文档索引](../index.md#运维) · [在 Ubuntu 部署 CloseChat](07-UBUNTU-DEPLOYMENT.md)
