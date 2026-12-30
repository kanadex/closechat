<!--
status: planned
version: 0.1.0
stage: S0
targetStage: S1
summary: "规划全局命令与安装器，区分当前仓库命令和后续入口。"
-->

# 打包分发与命令行

> **计划**（版本 `0.1.0`，阶段 S0，目标 S1）
>
> 全局 `closechat` 命令尚未发布。当前维护实例请使用源码工作区或预编译归档实际提供的脚本。下表按任务对照拟议命令和已有入口，交付顺序与恢复要求见[社区发布与验收](COMMUNITY-RELEASE.md)。
>
> 2026-12-12 记录了命令设计（[`07a4509`](https://github.com/kanadex/closechat/commit/07a45096ddc51a39bf2768849879a6547a8ee49c)）。2026-12-20 随归档提供了运维脚本（[`6047c9a`](https://github.com/kanadex/closechat/commit/6047c9a734059dc41496190e62ed254fb3d52da2)）。安装器还要解决从任意工作目录定位正确实例、无法确定时停止写入，以及断网或版本不兼容时保留原程序与数据。

## 1 目标与非目标

原生安装器负责一次完成程序、运行环境和依赖安装，注册可从任意目录调用的 `closechat`。实例初始化和进程启动分别执行，部署者可在启动前核对配置、权限和结构。

保持原有业务语义。进程由 systemd、面板或容器托管。升级可以调用原安装工具，不在聊天进程中常驻更新器。

## 2 命令语法

按资源分组，生命周期动词归到 `run` 下，避免命令名互相碰撞：

| 命令 | 作用 | 幂等 |
| --- | --- | --- |
| `closechat init` | 建根目录、`.env`、密钥材料，打印下一步 | 是 |
| `closechat env init` | 只处理 `.env`：缺则按 schema 生成，有则补缺失键 | 是 |
| `closechat env check [--local]` | 配置契约检查 | 是 |
| `closechat secrets init` | 只补齐缺失的密钥材料，不覆盖已有 | 是 |
| `closechat run serve` | 聊天进程 | — |
| `closechat run admin` | 管理进程 | — |
| `closechat db plan` | 只读结构计划与摘要 | 是 |
| `closechat db check` | 只读结构校验 | 是 |
| `closechat db sync --digest=<sha256>` | 按审阅过的计划执行 | 否 |
| `closechat admin reset-mfa -- <用户名> [--reason=…] [--confirm]` | 清除验证器并撤销管理会话 | 否 |
| `closechat doctor` | 只读检查实例、配置、依赖、端口、密钥可读性和数据库结构 | 是 |
| `closechat update` | 识别安装来源，准备新版本和依赖，遇到需审阅的数据库变更时暂停 | 同版本跳过 |
| `closechat version` / `closechat help` | 版本与用法 | 是 |

规则：

- 只有两级：`closechat <组> <动作>`。不设三级，也不为兼容再挂短别名——别名会让帮助、日志与文档出现第二套叫法。
- 写操作必须显式确认参数（`--digest`、`--confirm`），缺失即失败退出，不交互提问。
- 所有命令退出码只有 0 与 1；错误走 stderr，一行一条，不打印堆栈。

`init` 与 `env init` 的分工：前者是首次安装编排（目录 + 配置 + 密钥），后者只负责配置。`secrets init` 不并入 `env`，因为密钥材料不是环境变量。

## 3 根目录解析

打包后模块位置不再等于部署根，因此只认一条规则：

```text
CLOSECHAT_ROOT 有值 → 用它
已安装版本 → 按安装登记的实例目录定位，无法确定时报告错误
仓库开发 → 模块位置上推三层（仅现有仓库布局）
```

解析集中在单一模块，`config.ts`、`local-paths.ts`、`env-reconcile`、`init-env`、`schema-cli` 全部调用它。`.env`、`.local/secrets.env`、`.local/keys/`、媒体数据根都以该根为基准。

## 4 首次安装流程

```text
closechat init
  ├─ 创建根目录（0700）
  ├─ env init      → 无 .env 时按 schema 写出（0600）
  ├─ secrets init  → 只补齐缺失项
  └─ 打印：配置文件路径、密钥路径、下一步命令
```

`init` 不连接数据库、不执行 DDL、不启动进程。数据库仍由运维在审阅 `db plan` 后手动同步。

## 5 与仓库脚本的映射

2026-12-31，增加了 `docs:index` 和 `docs:check`（[`6731841`](https://github.com/kanadex/closechat/commit/6731841c24721bee2546adf7ec16bb9abbd6396f)）。这两个脚本依赖源码树和 Git，表中相应的全局命令仍是预留名称。

| 仓库内（S0） | 安装后（S1） |
| --- | --- |
| `pnpm run env:init` | `closechat env init` |
| `pnpm run env:example` | 现有归档和仓库均提供，全局 CLI 暂不另设模板生成命令 |
| `pnpm run check:workspace` | `closechat env check` |
| `pnpm run secrets:init` | `closechat secrets init` |
| `pnpm run docs:index`、`pnpm run docs:check` | 预留 `closechat docs index` 与 `closechat docs check`，仅在源码工作区调用同一生成器 |
| `pnpm run dev` / `dev:build` | 仅仓库使用 |
| `node packages/api-server/dist/server.js` | `closechat run serve` |
| `pnpm run db:plan`、`db:check`、`db:sync` | `closechat db plan`、`closechat db check`、`closechat db sync` |
| 归档的 `deps:ensure` 与 `deps:check` | 安装和升级自动处理依赖，`doctor` 只读核对 |
| `pnpm run admin:reset-mfa` | `closechat admin reset-mfa` |

仓库开发继续用 pnpm 脚本：它依赖工作区与源码，安装包不带这些。两套入口指向同一批函数，不复制逻辑。

## 6 打包内容

- `bin` 指向编译后的 CLI 入口；进程入口仍是 `dist/server.js` 与 `dist/admin-server.js`。
- 自带 `config-schema` 编译产物，因此 `env init` 不依赖 `.env.example`；现有归档继续携带模板。
- `argon2`、`sharp` 是原生模块，必须由目标机的包管理器按平台编译；文档禁止跨平台拷贝 `node_modules`。
- 预编译归档继续支持现有启动命令。全局安装、归档、容器复用同一套运维逻辑，按安装来源区分升级方式。

## 7 测试与门禁（S1 进入条件）

- **临时根目录 + `init`**　目录 0700、`.env` 0600、含 schema 注释、密钥文件存在
- **重复 `init`**　不覆盖任何已有值，退出码 0
- **生产缺 `.env` 直接 `run serve`**　退出码 1，提示 `closechat env init`
- **`CLOSECHAT_ROOT` 指向别处**　所有读写都发生在该目录，仓库目录不被触碰
- **`db sync` 缺 `--digest`**　退出码 1，不执行任何语句

CI 需要一条“装包 → `init` → `run serve --check`”的黑盒任务，证明命令面在脱离仓库布局后仍成立。

## 8 未决问题

1. 根目录默认值：`/var/lib/closechat`（Linux）与 `%ProgramData%\\closechat`（Windows）是否需要平台分支，还是统一要求显式 `CLOSECHAT_ROOT`。
2. `closechat doctor` 如何区分离线检查和需要连接已授权服务的检查，如何导出脱敏结果。
3. `closechat update` 如何委托系统包管理器，如何在断网或版本不兼容时保留旧程序与实例数据。

## 9 判据

本页只描述方向，不构成已实现声明。进入 S1 之前，仓库内命令仍以 [PowerShell 与 CI](../operations/03-POWERSHELL-AND-CI.md) 为准；任何命令面改动必须在 `STATUS.md` 写明实现了哪几条、验证到哪一步。

---

[文档索引](../index.md#计划)　[CloseChat 社区发布与验收](COMMUNITY-RELEASE.md)
