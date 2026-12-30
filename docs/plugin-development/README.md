<!--
status: active
version: 0.1.0
stage: S0
summary: "从空目录创建、调试和导出插件，按能力选择开发入口。"
-->

# 从独立工程开发插件

> **现行**（版本 `0.1.0`，阶段 S0）
>
> 内置与外部插件共用 SDK。界面、普通命令、消息校验和保护操作各有自己的输入与权限范围。纯客户端工具可以独立开发，只有需要服务端状态或受控操作时才加入相应入口。
>
> 自 2026-12-20 起，创建工程和导出示例共用生成器（[`1c05be9`](https://github.com/kanadex/closechat/commit/1c05be9353f13713794e03e057c18b795bebfbd3)）。交付前要从空目录安装依赖、运行工程自己的检查、生成 `.ccplug`，再在目标宿主上验证安装和授权。主仓能编译示例只覆盖其中一段。

开发聊天按钮、交互回调或保护程序时，从[聊天交互和授权声明](CHAT-INTERACTIONS.md)开始。文中含最小工程片段、回调时序、负例与旧包迁移说明。

先确定运行位置和最小权限。只增加色阶可从[调色板](../../plugins/builtin/palette/README.md)起步。希望在本机运行文字工具、在服务端验证发送条件并演示通用命令与按账号状态，可使用[字数助手](../../plugins/examples/workbench/README.md)。[消息锁](../../plugins/builtin/veil/README.md)展示外部工程同样能申请的[动态视图与消息保护](VIEW-AND-PROTECTION.md)。清单细节见[声明与兼容性](MANIFEST.md)，实际入参与返回值见[宿主接口](HOST-API.md)，编程与动态调试见[入口与调试](DEBUGGING.md)，交付见[发布与验收](RELEASE.md)。

## 从空目录创建

在安装过工作区依赖的 CloseChat 根目录运行。路径可指向仓库外，目标须不存在或为空目录。第二个参数是正式插件标识，使用点分小写命名，首字符为字母，不能使用保留前缀 `closechat.`。模板为物理表名预留空间，标识最多 50 字符。

```sh
pnpm run create-plugin ../paper-delivery paper.delivery
pnpm --dir ../paper-delivery install --ignore-scripts
pnpm --dir ../paper-delivery run check
pnpm --dir ../paper-delivery run test:browser
pnpm run plugin:compat ../paper-delivery/dist/closechat.plugin.ccplug
```

浏览器测试需要本机 Edge 或 Playwright 的 Chromium。生成后可把整个目录放到独立 Git 仓库，包含本地 SDK、工作区边界、类型检查、测试、打包脚本和 CI。宿主侧的兼容报告是可选复核步骤。安装只提交构建出的归档。独立工程模板[签收箱](../../plugins/examples/dispatch/README.md)使用自己的界面、设备绑定和来信规则，生产发布前替换示例作者、文案、业务和测试。

1. 管理端安装归档，单独预览并批准账号表计划。应用前不可运行服务，安装和启动都不执行 DDL。
2. 在设置页建立口令与行首标记。从对方发一条带标记的消息。用另一台设备尝试查阅，再在指定设备核验。重新指定设备需要验证当前口令，签收后取消该条保护。
3. 升级要同时修改清单和工程版本。保留 ID、表和旧版可读的数据格式。更低版本的安装会被拒绝，回退使用管理端上一版。卸载后保护标记和密封表保留，重新安装同 ID 的可信原包后验证原口令和规则。误删数据库或密钥需要独立备份恢复。
4. 有完整本地历史时可在兼容命令末尾添加 `--baseline`，对同一归档复跑固定旧版和当前解析器。只读指定提交的三个 TypeScript 文件，在临时目录使用当前锁定的 Zod 执行。浅克隆没有这条提交时会明确失败。核对旧版公开目录可在宿主根执行 `node scripts/build/plugins.mjs --catalog-baseline`，会同时编译预装工程与两个独立示例，使用旧解析器复核实际保留项。结果解释见[验收台账](../plugin-loader/plan/04-BACKLOG.md)。

## 源码栈和轮换发布

SDK 为两个程序入口生成 esbuild 外部映射，去除名称表和源码，只在对应侧保留 sources 与 mappings。每侧最多 128 个项目内模块、路径 112 字符、映射 196608 字符。文件和路径段使用 ASCII 字母、数字、短横线及下划线，入口扩展名使用 TS 或 JS 系列。构建校验路径，归档签名和摘要覆盖映射。记录使用从 1 开始的行列，保留压缩位置以便核查。示例形态为 `at f (server.js:1:83) → src/server.ts:12:7`。不要在源码路径或主动日志中写入秘密。iframe 仍使用 HTML 坐标。

轮换签名时在部署 trust.json 的原插件 ID 与来源下设置 publicKeys 数组，可同时放置 1 至 4 个 Ed25519 公钥 PEM。单键 publicKey 格式继续有效。先加入新键，试装并读回新归档，再决定何时从信任集合移除旧键。revoked 中的指纹始终优先。撤销后旧版本不可再回退，须准备受信版本。服务端检查目录修订和信任文件变动，变更后通知客户端重读。安装前写入并读回校验，提交记录包含前后摘要与签名指纹。文件系统和 SQL 之间没有共同事务，断电仍可能产生孤立归档。

## 拿到工程

使用 CI 的 `closechat-plugin-sources` 源码制品，选取其中一个完整目录即可。每个目录自带 `sdk/`，可独立建立版本库。拿到维护者导出的工程后，无需下载 CloseChat 源码。运行环境为 Node.js 22.18 至 24 和 pnpm 10。先在可写的工作目录解压，确认当前目录存在 `manifest.json`。

```sh
pnpm install
pnpm run check
pnpm run dev
```

`check` 依次检查类型、编译程序、运行测试。`dev` 是常驻文件监听器，不占用聊天服务端口。工具只处理本地工程，不会向实例上传内容。若拿到陌生源码，先审阅依赖、脚本和测试入口。作者本机测试使用 Node 权限，运行前应按普通源码审查。

维护者从仓库生成同样的独立目录时，在仓库根目录运行下列命令。第二个名字是可选的输出目录名。已存在的目录不会被覆盖，避免误删作者修改。

```sh
pnpm run plugin:export workbench my-extension
pnpm run plugin:export palette my-colors
```

输出位于 `.local/plugin-projects/`。导出器复制工程内的 TS、TSX、JavaScript、CSS、HTML、JSON、Markdown 源文件和 SDK，将 SDK 依赖改为 `file:./sdk`，写入独立工作区配置。预装项目在主仓库中通过 `file:../../sdk` 使用相同 SDK，独立插件工程使用自己复制出的 `sdk/`；两边共用同一份作者 SDK。SDK 尚未发布到公共包仓库。

导出的目录同时带 `.github/workflows/ci.yml`、`.npmrc`、`.gitignore` 与 `pnpm-workspace.yaml`，可以直接作为一个独立版本库推送。仓库 CI 在干净运行器执行 `pnpm install --ignore-scripts`、`pnpm run check`，并验证 `dist/closechat.plugin.ccplug` 存在。插件工程不需要 CloseChat 主仓库源码；需要宿主新增能力时，先在主仓库定义带权限、限额、拒绝路径与负例的协议，再从新版本 SDK 使用。

## 规范目录

```text
plugin-name/
  manifest.json            身份、权限、版本范围、命令与数据结构声明
  package.json             版本与脚本，版本必须与清单一致
  tsconfig.json            严格类型检查，包含 src 与界面脚本
  README.md                详情页内容，也是权限与边界的说明
  src/
    client.ts              客户端 activate，按声明导出 interact、selection、run、render 与 event
    server.ts              普通服务端 activate 和按需 command，保护程序使用 inspect 与 protect
  ui/                      可选的隔离界面；每个页面有自己的 HTML 入口与本地 CSS/TS/静态资源
  test/
    client.test.mjs        客户端贡献与边界
    server.test.mjs        服务端校验、命令与状态（有服务端时）
  sdk/                     导出工程中的 SDK 副本；主仓库内不重复放置
  dist/                    编译产物，不入库；导出工程忽略
```

只创建清单声明的入口。没有客户端程序就不要放 `src/client.ts`，只有 `client.surfaces` 的纯界面插件可以完全没有 `src/`；没有服务端就不要放 `src/server.ts`。不要为每张表、每个命令或每个测试拆出一个空壳目录。目录的判据是每个文件能解释自己的独立职责，而不是文件数量。导出命令会复制 `src/`、`ui/`、`test/` 与根目录配置，再补 SDK、工作区配置和 CI。

## 从可运行的工程开始

导出 `palette` 可以检查没有服务端程序的纯客户端入口。导出 `workbench` 可以修改命令、数据和表单。导出 `veil` 会保留 `src/client.ts`、`src/protocol.ts`、`src/client/bubble.ts`、`ui/settings/`、`src/client/selection.ts`、`src/server.ts`、`src/server/state.ts`、`src/server/rules.ts` 与 `src/server/adapter.ts`。这些模块通过相对导入进入各自的程序段，任何文件都没有隐式宿主权限。

以外部身份安装时改用自己的 ID，重新构建，不要直接编辑安装包。浏览器本机安装只接受纯客户端，带服务端的包交管理员审查。先读[文件装载与完整性](../plugin-loader/PACKAGE-RUNTIME.md)，再按[接口实作](VIEW-AND-PROTECTION.md)测试独立加载。

## 目录各自承担的责任

| 文件 | 修改时机 |
| --- | --- |
| `package.json` 和 `tsconfig.json` | 管理工程版本、脚本、开发依赖和类型约束。保持严格检查和无 DOM 类型环境 |
| `manifest.json` | 修改身份、适用端、权限、依赖、服务端命令、结构化数据、文案和版本条件 |
| `src/client.ts` 与 `src/server.ts` | 声明对应程序入口才应保留，允许相对导入工程内模块 |
| `ui/` | 只在声明 `client.surfaces` 时存在。入口 HTML 引用本地样式、脚本和图片；构建器内联后才能安装 |
| `README.md` | 直接进入详情，写明用途、启停后果、数据去向、平台限制和恢复方法 |
| `test/*.test.mjs` | 从作者入口运行可重复测试。插件有两个入口时至少各覆盖正常路径和拒绝路径 |
| `sdk/` | 提供接口类型和编译器。升级前核对支持的宿主 API 与入口行为 |
| `dist/` | 只保存可重建输出，安装器读取 `closechat.plugin.ccplug` 与 `sha256.json` |

## 从示例改成自己的插件

1. 分配自己的反向域名 ID。使用新的包名、名称、作者、说明和版本，避免使用内置或示例标识。工程版本和清单版本必须一致。
2. 只保留所需端。以字数助手为例，若仅保留本机工具，需要移除服务端入口、对应引擎范围、服务端对象、校验权限和测试中的服务端引用。工具页仍可独立接收用户输入。
3. 更新 README、入口和边界测试。先检查正常输入，再检查空串、极限长度、Unicode 和无法继续的路径。拒绝操作应返回约定类型。不要让插件直接读取用户环境或依赖上一次调用的内存。
4. 编译后用开发预览检查页面贡献，再通过本机安装器或管理端安装器试装。独立类型检查只覆盖源码类型，最终接纳还取决于宿主的完整清单解析、依赖和执行结果。

双端插件至少测试一条服务端命令：携带初始状态调用、返回新状态、越界输入被拒、未知命令被拒。命令可以返回新的状态文档，宿主会在事务内保存；客户端不需要也不会拿到其他账号的状态。声明 `storage.data.v1` 后，命令可以用 `host.tables` 读写自己在清单中声明的表：账号表自动按当前账号过滤，跨账号共享必须显式声明 `scope: "global"`；每次调用的入参、结果、行数与宿主调用次数都有上限，宿主调用参数必须可重复生成，时间从 `host.now` 取得。`host.log` 写入管理端可见的插件日志。字数助手的 `archive` 命令同时演示状态、声明表与日志，测试中则直接替换宿主实现验证请求形状。

简单设置页使用 `client.forms`，字段、`load` 与 `action` 命令写入清单，宿主按 Fluent 规范渲染并校验；保存的输入形状是 `{ "values": { ... } }`，表单必须由服务端命令承载。字数助手的 `record` 表单演示了读取、校验与保存全链路。

需要按状态、表单输入与多个步骤切换页面时使用 `client.view` 页面程序：`src/client.ts` 导出 `render`（只根据状态、表单与上下文生成声明式控件）和 `event`（处理 `init`、`action`、`reset`，可调用 `host.command` 与 `host.passkey`）。页面由宿主统一渲染，权限、上下文、六十秒清理与错误反馈都属于宿主；完整控件表与限制见[宿主接口](HOST-API.md)。

需要任意 HTML/CSS/JS 或 React 页面时声明 `client.surfaces`，把入口 HTML 放到 `ui/` 下。构建器把本地样式、脚本和图片打进安装包，宿主把文档放进不透明来源 iframe，通过 `window.closechat` 暴露命令、主题、站内导航、通知、本地偏好与高度消息。界面可以挂到设置子路由、主导航或个性化强调色位置；它不接触父页面 DOM、登录令牌或网络，不能把组件挂进宿主 React 树。完整安全模型、字段和构建规则见[隔离插件界面](../plugin-loader/UI-SURFACES.md)，桥方法见[宿主接口](HOST-API.md)。纯界面插件不需要客户端程序入口，调色板与不随仓库发布的 `ui-lab` 测试工程展示了设置页、导航、主题和静态资源。

声明了数据表的插件只有在管理员同步结构后才算可加载。聊天目录按插件给出 `storageReady` 与 `missingTables`；表缺失时浏览器不会激活该插件的任何页面、主题或菜单贡献，插件卡片写明缺失的表，服务端消息钩子、周期任务和命令也跳过它，直到管理员在插件详情完成结构同步，聊天进程通知客户端重新核对目录。

需要处理发送时机时声明 `server.hooks` 并导出 `beforeSend` 或 `afterSend`。前者能拒绝或改写写入前的正文，后者只做观察与日志；二者都只能通过宿主桥读取声明表与写日志，不能写数据表或接触连接。钩子属于服务端程序，必须由管理员审阅 `message.before_send.v1` / `message.after_send.v1` 后安装，客户端没有注册入口。

结构化表由管理端“同步插件结构”按声明计划创建，作者不能写 SQL，也不应在安装时执行迁移。数据表尚未同步时，命令返回 `plugin_storage_missing`，不会自动建表。

需要对外提供接口时声明 `server.routes`，路由由宿主挂到 `/api/v1/plugin/<标识>/<路径>` 并调用已声明的命令；需要周期执行时声明 `server.tasks`，任务没有账号上下文，应把结果写入 `scope: "global"` 的表；需要访问外部服务时声明 `server.network` 源站并通过 `host.network.fetch` 发起受限 HTTPS 请求。三项能力分别需要 `http.route.v1`（公开路由另需 `http.public.v1`）、`server.task.v1` 与 `network.fetch.v1`，都使用同一个隔离命令入口，输入形状与失败码见[宿主接口](HOST-API.md)。依赖其他插件时可以在 `requires` 或 `optional` 中写 `{ "id": "...", "version": "^1.0.0" }`，宿主按提供者版本判断兼容性；可选依赖不会自动安装。需要调用其他插件时，提供方在 `server.provides` 声明服务名、版本与命令，调用方在 `server.uses` 声明目标插件、服务版本范围并申请 `server.rpc.v1`，再通过 `host.rpc.call` 调用；调用在调用方事务内执行，最多嵌套 3 层。

## 独立仓库与内置身份

预装插件与外部插件使用同一份清单、同一个编译器与同一个安装校验。作者应在自己的仓库维护版本、README、测试与发布包；内置只表示主仓库按审查流程预装并在启动时可用，不改变插件接口。

**仓库边界：** 本仓库的 `plugins/` 只保存随宿主发布的内置插件工程（`plugins/builtin/`）、仓库内示例（`plugins/examples/`）和共享 SDK（`plugins/sdk/`）。第三方/社区插件作者在自己的独立仓库开发、测试与发布，**不需要也不应被要求向主仓库提交插件目录或发起 PR**；独立工程通过 `pnpm run plugin:export` 得到自带 `sdk/` 的可发布目录，构建 `.ccplug` 后由管理员安装或通过 GitHub 固定提交地址安装。只有维护者决定把独立插件纳入内置时，才会把它移植到 `plugins/builtin/`。

**SDK 共享范围：** `plugins/sdk/` 不只服务内置插件。内置工程用 `file:../../sdk`，独立工程复制或导出得到自己的 `sdk/` 后使用 `@closechat/plugin-sdk` 与 `@closechat/plugin-sdk/ui`；SDK 提供类型、编译器、隔离界面运行时和 React/Fluent 组件，宿主源码不作为插件依赖导入。

发布独立插件时推荐把导出的目录作为仓库根，保持 `manifest.json` 与 `package.json` 版本一致，用 GitHub 固定提交地址在管理端或聊天面板安装。预装工程独立发布时应先分配外部 ID，规划原账号与保护标记迁移，再从 `plugins/builtin/` 移出并停止预装构建；外部插件不能覆盖 `closechat.` 标识。

## 纳入预装

维护者将审阅后的单个工程放到 `plugins/builtin/<短名称>/`，改用仓库 SDK 相对路径，在根目录执行 `pnpm run plugins:build`，检查生成目录差异并执行 `pnpm run plugins:check`。常规入口无需新增宿主 import。移出预装前应设计用户偏好与持久化数据迁移，外部包不能覆盖已预装标识。需要新的宿主能力时，先定义扩展点和权限，再提交跨端实现及验证。

服务端大对象读写与跨插件提供方式见[插件对象桶](OBJECTS.md)。


## 发布、兼容和故障排查

独立工程执行 `node sdk/cli.mjs --sign-key /keys/author.pem --source https://github.com/author/project`。使用独立保管的 Ed25519 私钥。CLI 对规范化后的包内容、发布来源和公钥标识签名。签名构建不能与 watch 同用，私钥不得放入工程或归档。仓库地址是签名声明，不能替代管理员核实下载位置、提交和作者身份。

部署方在插件存储根的 `.local/plugins/trust.json` 固定来源和公钥。下列占位值须替换，聊天与管理进程需能读取同一份可信配置。

```json
{
  "pins": {
    "author.project": {
      "source": "https://github.com/author/project",
      "publicKey": "-----BEGIN PUBLIC KEY-----\n替换为作者的公钥\n-----END PUBLIC KEY-----"
    }
  },
  "revoked": []
}
```

先带外核实公钥。撤销时在 revoked 加入公钥 SPKI DER 的 SHA-256 小写十六进制值，保留 pin。核对当前版本和上一版，再刷新目录确认策略。未配置固定项的旧无签名包仍走人工审核。带签名而无可信固定项、固定后缺签、密钥或来源不符、已撤销均拒绝。浏览器本机安装不具备部署信任配置，签名包交管理端核验。当前没有自动轮换和后台升级。

发布前用一个不支持可选槽位的客户端和一个缺必需能力的客户端读[同一目录](../plugin-loader/PROTOCOL.md#能力协商与资源下载)。测试时在上一版启用后新增权限，拒绝时核对网络没有下载新版，再明确同意后运行。保存版本、归档和生成脚本，以便按[编译后调用栈](../plugin-loader/README.md#从异常定位插件代码)复现。升级前检查表、类型、主键、作用域、索引和桶配额。遇到 plugin_schema_review 时先停下审阅差异，当前没有自动改名、回填或降级数据转换。

---

[插件开发索引](../index.md#插件开发)　[清单与版本判断](MANIFEST.md)
