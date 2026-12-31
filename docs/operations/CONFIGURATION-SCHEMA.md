<!--
status: active
version: 0.1.0
stage: S0
summary: "从配置声明追踪环境变量模板与实际读取位置。"
-->

# 配置真源与模板生成

> **现行**（版本 `0.1.0`，阶段 S0）
>
> 初次部署请看[安装向导](07-UBUNTU-DEPLOYMENT.md#安装后配置)，已有实例可在[管理面板](CONSOLE-CONFIGURATION.md)查看和修改常用设置。本文供维护配置模板和排查环境变量来源时查阅。
>
> 环境变量的键、默认值、注释和区段维护在 `config-schema.ts`。`pnpm run env:example` 从声明生成模板，启动补齐程序也直接读取声明。已有 `.env` 的实例值保留，只补缺失键并更新受管注释。
>
> 模板显式选择单库，不替既有实例迁移数据。升级时要分别核对现有库名、配置文件和运行进程实际读取的值。面板发布成功说明配置已写入，是否需要重新启动仍取决于使用该键的进程。

环境变量有三类读者：跑开发机的维护者、按文档部署的运维、以及启动时自动补齐缺失键的进程。过去这三者各拿一份文本，注释、默认值与区段标题迟早会互相不一致。现在它们读同一份声明。

## 1 真源在哪

2026-12-12，把配置声明和模板生成集中到同一处（[`07a4509`](https://github.com/kanadex/closechat/commit/07a45096ddc51a39bf2768849879a6547a8ee49c)）。追溯某个默认值时，应查声明的变更和实际读取点，生成文件的提交日期只能说明模板何时更新。

`packages/api-server/src/config-schema.ts` 是唯一真源。每个键在所属区段里声明为 `{ key, value, comments, title }`，并按用途声明 `control`、`secret` 或 `runtime`。`value` 就是开发默认值，`comments` 就是写进文件的注释行。

- **`.env.example` 是产物**，由 `scripts/build-env-example.mjs` 从 schema 渲染，仍然入库、仍然给人看。
- **启动补齐**（`env-reconcile.ts`）也从 schema 取键、默认值与注释，不再解析模板文本。
- **`.env` 保存实例配置**。同步时保留已有值，补齐缺失键并更新受管注释。

`.env.example` 随发布包分发，供部署者核对键名和开发默认值。改键、改默认值、改注释都改 schema，然后重新生成。

模板显式选择单库，业务库名与密码留空。首次部署请填写已创建的业务库名称，按[数据库布局](05-DATABASE-OPERATIONS.md)决定是否补充密钥库和审计库。现有部署升级时先核实原有库名、对象存储端点、区域与外显域名。自动补齐不会替换旧值，也不会替你选择服务商。

## 2 日常操作

源码仓库与生产归档均提供 `env:init`、`env:example`、`check:env`。打包时把配置声明和同步逻辑编入独立的 Node 脚本，解压后无需安装生产依赖即可使用。归档里的 `env:example` 只重建随包版本的模板，`check:env` 只校验模板。完整的 `check` 在源码仓库运行。

```powershell
pnpm run env:example                         # 改完 schema 后重新生成模板
pnpm run check:env                           # 只检查，模板与 schema 不一致就失败
pnpm run env:init                            # 首次创建 .env，或补齐缺失键
pnpm run check                               # 门禁已包含 check:env
```

模板文件开头有两行生成声明，写明它由 schema 产出、不要手改。`.env.example` 仍然入库：部署者在运行任何命令之前就需要看到全部键与注释，它属于“分发输入”，和 `pnpm-lock.yaml` 同类。防止它过期的不是人工纪律，而是 `check:env` 这条硬闸门。

`--check` 是这条链唯一的防漂移闸门：谁绕过生成器手改模板，CI 直接红。

`env:init` 不带参数继续执行初始化或补齐。需要先预览时使用 `pnpm run env:init -- --inspect` 获取版本，再将 JSON 草稿送入 `--document`。`--test`、`--preview`、`--apply` 共用 [文件发布协议](CONSOLE-CONFIGURATION.md)。只有显式应用才会改写已有赋值。

## 3 注释写在哪

修改示例地址时，只替换需要泛化的值。保留作者解释取舍的原话、括号里的备注和「喵」等语气。生成后对照修改前的模板逐行复核，尤其要看部署者还能否读懂什么情况下选 `direct`、什么情况下选 `relay`。`check:env` 能查出模板与真源不一致，无法发现两边一起删掉的说明。

只在 schema 的 `comments` 数组里。一条注释只属于一个键，会同时出现在：

- **`.env.example`**　键上方，逐行 `#` 开头
- **升级时追加进 `.env`**　同一批注释行随键一起写入
- **文档**　引用同一段措辞，不另写一遍

这解决了旧行为里的一个真实缺口：模板中被注释掉的键（例如 `#CLOSECHAT_PUBLIC_ORIGINS=...`）不会进入补齐全集，因为解析器只认 `KEY=` 行；那些注释于是成了孤儿，既不会被追加，也不会跟随任何键。

## 4 可选键用显式默认值，而不是注释掉

行为开关要给出明确值。部署者提供的库名、凭据和可选存储地址则保留空值，不能把某次部署的配置当作公共默认值。以下两个来源列表使用保留字表达“不额外启用”。

```dotenv
CLOSECHAT_PUBLIC_ORIGINS=self
CLOSECHAT_ADMIN_ORIGINS=self
```

`self` 表示只允许主入口，解析时展开成 `CLOSECHAT_PUBLIC_URL` / `CLOSECHAT_ADMIN_URL` 本身。这样它是生效键、有确定默认值，升级时会被追加，运维打开 `.env` 就能看见这个开关存在。


## 5 启动时的自举与拒绝

`.env` 不存在时按环境分流：

| 环境 | 行为 |
| --- | --- |
| `NODE_ENV` 不是 `production` | 按 schema 写出 `.env`（含注释、0600），日志一行说明，然后继续启动 |
| `NODE_ENV=production` | 拒绝启动，提示先运行 `pnpm run env:init` 并填写凭据 |

生产拒绝的理由：模板里的默认值是开发值（`NODE_ENV=development`、回环数据库、空凭据）。在服务器上自动生成，会把“没配好”变成“看起来能启动的开发部署”，而这正好会跳过 HTTPS 强制、WS 来源校验与 Secure cookie。

因此部署文档要求生产显式设置 `NODE_ENV=production`；这一条有测试固定：`tests/s0/env-bootstrap.test.ts` 覆盖开发自建、生产拒绝、既有文件不变三种情形。

## 6 补齐语义（升级契约）

1. 只追加本地 `.env` 从未出现过的键；被注释掉的键也算“已出现”，不会被追加第二次。
2. 既有键值不重写、不重排、不删除。受管注释按下一节规则刷新。
3. 追加内容带区段标题与键注释。启动时先补齐再读取。`explicit: true` 的升级项由 `env:init` 或面板显式补齐，旧文件缺失时使用声明的默认策略。仅[媒体策略](CONSOLE-CONFIGURATION.md)支持请求级更新，其他项需要重启。
4. `.env.example` 不再是补齐的前提：即便本地没有模板文件，补齐仍按 schema 执行。


## 7 受管注释区块

运维的 `.env` 里，schema 拥有的注释被两个哨兵包住；只有哨兵之间的行会被更新：

```dotenv
# >>> closechat managed: CLOSECHAT_PUBLIC_ORIGINS
# 可选：额外允许的来源，逗号分隔的规范 origin；self 表示只允许上面的主入口。
# 例：https://chat.example.com,https://m.example.com
# <<< closechat managed
CLOSECHAT_PUBLIC_ORIGINS=self
```

规则：

| 位置 | 是否会被改写 |
| --- | --- |
| 两个哨兵之间的行 | 会，换成 schema 当前文本 |
| 键值行 | 不会 |
| 哨兵之外的注释 | 不会，视为运维自己的内容 |
| `#KEY=` 这种被注释掉的键 | 不会，且会被报告为“当前不生效” |

旧文件没有哨兵时，首次同步只把**与 schema 声明完全一致**的注释行收进区块；对不上的行留在区块之外。因此手写备注不会丢，只是不再受生成器管理。

同步发生在 `env:init` 与进程启动时；两者都会打印一行说明。它是自动升级中唯一会改写既有 `.env` 行的操作，且改写范围被哨兵限制。

## 8 校验分层

| 阶段 | 检查什么 | 失败表现 |
| --- | --- | --- |
| `check:env` | 模板与 schema 是否一致 | 提示重新生成 |
| `check:workspace` | 模板结构与来源列表合法，无真实凭据、部署库名、存储地址和机器路径 | 列出具体键 |
| `check:local` | 本机 `.env` 的必填值与来源列表 | 列出具体键 |
| 启动校验 | `readOriginList` 等运行时解析 | 进程拒绝启动并指出值 |

## 9 新增一个键的步骤

1. 在 schema 对应区段声明键、默认值、说明、标题、控件、敏感性与生效阶段，验证未声明控件默认只读；
2. 在读取点使用 `readRequiredEnv` 或显式默认值；
3. 如果它是行为开关，在 `validateEnvironment` 或对应解析函数里加取值校验；
4. 重新生成模板，跑 `pnpm run check`；
5. 在相关设计文档写一行默认值与切换后果。

第 3 步缺了，空值与拼写错误就会静默落回默认；第 4 步缺了，模板与代码开始漂移。

## 10 与运维的关系

2026-12-25，增加管理面板配置入口（[`7f2e41a`](https://github.com/kanadex/closechat/commit/7f2e41a7bcd76a9d8412846984356a653ad294cd)）。修改声明时，除了检查模板，还要核对面板预览和进程对新值的采纳时机。

运维看到的仍然是一份扁平 `.env`：注释、区段、默认值与手写时完全一样。差别只在于这些内容来自 schema，而不是某个人上次编辑时顺手写的。

因此升级时不需要“复制模板覆盖”这种危险动作：补齐只追加缺失键，运维的值永远不会被模板冲掉。

## 11 判据

- **模板与真源一致**　`node scripts/build-env-example.mjs --check`
- **补齐只追加**　`tests/s0/workspace.test.ts`「appends missing keys with their schema comments」
- **注释随键进入 `.env`**　同一用例断言注释行出现在追加结果里
- **注释键不重复追加**　同一用例断言注释键只出现一次
- **`self` 等于主入口**　`tests/s0/listener.test.ts`「origin lists keep the canonical entry」

---

[文档索引](../index.md#运维)　[管理端配置、文件发布与媒体热更新](CONSOLE-CONFIGURATION.md)
