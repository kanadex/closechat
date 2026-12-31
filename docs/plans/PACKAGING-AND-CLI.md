<!--
status: planned
version: 0.1.0
stage: S1
summary: "记录原生分发的设计约束、多用户安装与后续验收条件。"
-->

# 打包分发与命令行

> **计划**（版本 `0.1.0`，阶段 S1）
>
> 全局 `closechat` 命令尚未发布。S1 候选实现可从工作区或含 CLI 的预编译归档验证。旧实例只使用其实际提供的脚本。已实现的命令见[运维命令行](../operations/CLI.md)，交付顺序与恢复要求见[社区发布与验收](COMMUNITY-RELEASE.md)。
>
> 2026-12-12 记录了命令设计（[`07a4509`](https://github.com/kanadex/closechat/commit/07a45096ddc51a39bf2768849879a6547a8ee49c)）。2026-12-20 随归档提供了运维脚本（[`6047c9a`](https://github.com/kanadex/closechat/commit/6047c9a734059dc41496190e62ed254fb3d52da2)）。发行验收要求从任意工作目录定位正确实例，无法确定时停止写入，断网或版本不兼容时保留原程序与数据。

## 本地试装

[试装命令和隔离夹具](../operations/CLI.md#本地试装)随运维命令维护。

## 1 目标与非目标

原生安装器负责一次完成程序、运行环境和依赖安装，注册可从任意目录调用的 `closechat`。实例初始化和进程启动分别执行，部署者可在启动前核对配置、权限和结构。

保持原有业务语义。进程由 systemd、面板或容器托管。升级可以调用原安装工具，不在聊天进程中常驻更新器。

[命令入口](../../packages/api-server/src/operations/cli.ts)独立编译，与服务端共用配置、路径和运维命令。现阶段没有独立的 npm 分发周期，继续使用宿主包。服务进程不导入命令分发器。[安装编排](../../packages/api-server/src/operations/installation.ts)负责首次配置和程序切换，[平台适配](../../packages/api-server/src/operations/native-services.ts)负责系统探测及服务定义。安装脚本只处理取得可信包和运行环境。

## 2 命令语法

完整的[命令表与参数](../operations/CLI.md#日常运维)按作用范围列出当前实现。两个命令名共用一份[分发逻辑](../../packages/api-server/src/operations/cli.ts)。试装、源码与安装版本的差异来自实例和可用制品，不按别名分流。普通进程与管理进程各自独立，构建时只允许运维入口引入 `src/operations/`。

安装脚本解决目标机还没有 Node.js 的问题。下载和归档校验结束后，由发行包自己的运维程序准备版本与配置。开发终端只为子进程提供命令目录，启动器固定当前实例，切换试装不修改已打开终端的目标。

### 热更新边界

配置策略按[热更新边界](../operations/CLI.md#热更新边界)复用管理端发布路径。程序升级需要停服检查，数据库迁移另行审阅。

## 3 根目录解析

[实例定位顺序](../operations/CLI.md#根目录解析)适用于单账户安装。系统级安装还要明确服务账户能否读写实例、切换版本后如何保持挂载目录，以及普通账户同时安装时的命令优先级。

## 4 首次安装流程

[首次初始化](../operations/CLI.md#首次初始化)与[部署流程](../operations/07-UBUNTU-DEPLOYMENT.md#s1-候选版安装)分开验收。新平台需要从空目录走到管理员首次登录，重复执行同一版本时核对服务 PID、实例身份和命令路径。

## 5 与仓库脚本的映射

[仓库脚本与运维命令对照](../operations/CLI.md#与仓库脚本的映射)按实际交付范围维护。新增入口应从不含源码、Git 和开发依赖的目录验证。仅在仓库运行的构建和索引操作不应成为安装前提。

## 6 打包内容

- `bin` 指向编译后的 CLI 入口；进程入口仍是 `dist/server.js` 与 `dist/admin-server.js`。
- 自带 `config-schema` 编译产物，因此 `env init` 不依赖 `.env.example`；现有归档继续携带模板。
- `argon2`、`sharp` 是原生模块，由目标机按平台安装并验证载入，禁止跨平台拷贝 `node_modules`。
- 预编译归档继续支持现有启动命令。全局安装和手动解压复用运维命令。容器部署仍在规划中。

## 7 测试与门禁（S1 交付条件）

- **临时根目录 + `init`**　目录 0700、`.env` 0600、含 schema 注释、密钥文件存在
- **重复 `init`**　不覆盖任何已有值，退出码 0
- **生产缺 `.env` 直接 `run serve`**　退出码 1，提示使用 `closechat init` 或 `pnpm run env:init`
- **`CLOSECHAT_ROOT` 指向别处**　所有读写都发生在该目录，仓库目录不被触碰
- **`db sync` 缺 `--digest`**　退出码 4，不执行任何语句

离线测试见[命令与隔离](../../tests/s1/installation.test.ts)。[浏览器夹具](../../packages/api-server/tests/installation.browser.ts)验证独立配置页的密钥、来源、预览和提交。[制品检查](../../scripts/check-package.mjs)覆盖解压、拒绝错误摘要、实际安装、两个命令、重装和覆盖升级。[安装后联调](../../tests/s1/instance.mjs)检查回环双服务、管理员初始化、验证码和会话。正式业务开通还需系统托管与管理员人工验收。

## 8 权限与后续范围

CLI 依赖本机部署账户的文件权限，复用原有配置命令、结构工具和应急恢复。没有新增绕过验证的业务接口。消息转发继续使用已鉴权的消息操作及插件授权，工具不接收聊天密钥，不提供解锁、批量转发、裸 SQL、关闭审计或启用未知插件的选项。后续若开放远程业务命令，必须先由宿主提供与面板相同的鉴权、范围限制、短时授权和审计，验证失败不得降级。

待决事项

1. 多用户系统级安装的根目录候选为`/var/lib/closechat`（Linux）与 `%ProgramData%\\closechat`（Windows）是否需要平台分支，还是统一要求显式 `CLOSECHAT_ROOT`。
2. `closechat doctor` 如何区分离线检查和需要连接已授权服务的检查，如何导出脱敏结果。
3. 系统包分发如何委托系统包管理器，如何在断网或版本不兼容时保留旧程序与实例数据。

## 9 判据

本页区分候选实现和后续范围。以实际版本的 `closechat help` 核对入口。仓库内命令以 [PowerShell 与 CI](../operations/03-POWERSHELL-AND-CI.md) 为准；任何命令面改动必须在 `STATUS.md` 写明实现了哪几条、验证到哪一步。

---

[文档索引](../index.md#计划)　[CloseChat 社区发布与验收](COMMUNITY-RELEASE.md)
