# 打包分发与命令行

> 状态：计划（S1）。当前 S0 只有仓库内脚本，本文不描述已实现行为。实现后，命令契约以本页为准。

## 1 目标与非目标

目标：把仓库里的 pnpm 脚本收敛成一套可安装的命令行，让服务器用一条命令完成“装好、初始化、起进程”。

非目标：不改变任何业务语义；不引入守护进程或自带更新器；不做多实例编排（systemd 或容器负责）。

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
否则 → 模块位置上推三层（仓库开发布局）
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

| 仓库内（S0） | 安装后（S1） |
| --- | --- |
| `pnpm run env:init` | `closechat env init` |
| `pnpm run env:example` | 仅仓库使用，不随包分发 |
| `pnpm run check:workspace` | `closechat env check` |
| `pnpm run secrets:init` | `closechat secrets init` |
| `pnpm run dev` / `dev:build` | 仅仓库使用 |
| `node packages/api-server/dist/server.js` | `closechat run serve` |
| `pnpm run db:plan|check|sync` | `closechat db plan|check|sync` |
| `pnpm run admin:reset-mfa` | `closechat admin reset-mfa` |

仓库开发继续用 pnpm 脚本：它依赖工作区与源码，安装包不带这些。两套入口指向同一批函数，不复制逻辑。

## 6 打包内容

- `bin` 指向编译后的 CLI 入口；进程入口仍是 `dist/server.js` 与 `dist/admin-server.js`。
- 自带 `config-schema` 编译产物，因此 `env init` 不依赖 `.env.example`；模板文件不随包分发。
- `argon2`、`sharp` 是原生模块，必须由目标机的包管理器按平台编译；文档禁止跨平台拷贝 `node_modules`。
- 归档与全局安装二选一：归档给离线部署，npm 包给有网络的服务器。两者共用同一套命令。

## 7 测试与门禁（S1 进入条件）

| 用例 | 判据 |
| --- | --- |
| 临时根目录 + `init` | 目录 0700、`.env` 0600、含 schema 注释、密钥文件存在 |
| 重复 `init` | 不覆盖任何已有值，退出码 0 |
| 生产缺 `.env` 直接 `run serve` | 退出码 1，提示 `closechat env init` |
| `CLOSECHAT_ROOT` 指向别处 | 所有读写都发生在该目录，仓库目录不被触碰 |
| `db sync` 缺 `--digest` | 退出码 1，不执行任何语句 |

CI 需要一条“装包 → `init` → `run serve --check`”的黑盒任务，证明命令面在脱离仓库布局后仍成立。

## 8 未决问题

1. 根目录默认值：`/var/lib/closechat`（Linux）与 `%ProgramData%\\closechat`（Windows）是否需要平台分支，还是统一要求显式 `CLOSECHAT_ROOT`。
2. 是否提供 `closechat doctor`：把 `env check`、`db check`、端口占用、密钥可读性合成一次只读体检。
3. 升级策略：包管理器升级后是否需要重跑 `init`（按当前设计，补键与补密钥都是幂等的，可以要求重跑）。

## 9 判据

本页只描述方向，不构成已实现声明。进入 S1 之前，仓库内命令仍以 [PowerShell 与 CI](../operations/03-POWERSHELL-AND-CI.md) 为准；任何命令面改动必须在 `STATUS.md` 写明实现了哪几条、验证到哪一步。
