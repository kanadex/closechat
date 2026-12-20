# 内置插件工程目录

这里只放**随本仓库发布的内置插件工程**、示例工程和共享 SDK。第三方或社区插件作者在自己的独立仓库开发和发布，；他们把独立工程构建成 `.ccplug` 插件包后，由管理员安装或在聊天端本机安装。

每个插件工程（内置或独立仓库）都可以单独安装依赖、类型检查、测试和生成安装包。宿主只读取独立的 `.ccplug` 插件包；完整协议见[插件装载器](../docs/plugin-loader/README.md)，作者手册见[插件开发](../docs/plugin-development/README.md)。

## 目录

| 路径 | 用途 |
| --- | --- |
| `sdk/` | 内置插件和独立插件共用的作者 SDK：类型声明、编译器、隔离界面运行时与 Fluent 风格组件封装。不从宿主源码导入运行时模块，导出插件时会复制到工程自己的 `sdk/` |
| `builtin/` | 仅随 CloseChat 主仓库发布的预装内置插件，当前有调色板与消息锁 |
| `examples/` | 仓库内的可导出示例工程参考，当前有字数助手；不是第三方插件的提交入口 |

## 第三方插件与内置插件

| 事项 | 本仓库 `plugins/` | 第三方独立插件工程 |
| --- | --- | --- |
| 源码位置 | `plugins/builtin/<名称>/` 或 `plugins/examples/<名称>/` | 作者自己的独立仓库，目录结构相同 |
| 发布方式 | 维护者随宿主版本构建预装包到 `plugins/dist/store/<ID>/<版本>/closechat.plugin.ccplug` | 作者用 `closechat-plugin` 构建 `dist/closechat.plugin.ccplug`，通过管理端安装、GitHub 固定提交地址或聊天端本机安装 |
| 是否向主仓库提 PR | 只有维护者合入内置工程时才改这里 | 不需要；第三方插件不依赖主仓库 PR 才能发布 |
| SDK 来源 | 主仓库 `plugins/sdk/`，以 `file:../../sdk` 作为开发依赖 | 用 `pnpm run plugin:export` 导出到 `.local/plugin-projects/` 后，工程内自带 `sdk/`；也可直接复制 `plugins/sdk/`，依赖写成 `file:./sdk` |

**禁止**把第三方或社区插件目录提交到本仓库的 `plugins/`，也**禁止**要求外部插件作者为了使用插件系统向主仓库发起 PR。维护者决定是否把某个独立插件纳入 `plugins/builtin/` 属于另一条维护流程，不是外部插件可安装或可发布的前提。

## 服务端插件代码在哪里

| 代码 | 位置 | 说明 |
| --- | --- | --- |
| 内置服务端插件程序 | `plugins/builtin/<插件>/src/server.ts` 与 `src/server/` | 插件工程自己的保护、命令、规则和状态机；构建到 `.ccplug` 的 `server.js`，由宿主隔离运行时加载 |
| 内置客户端插件程序 | `plugins/builtin/<插件>/src/client.ts`、`src/client/` 与 `ui/` | 客户端入口、选择器和隔离界面文档 |
| 服务端插件装载器 | `packages/plugin-loader/` | 通用清单解析、隔离执行与宿主桥；不包含具体插件业务 |
| 聊天进程服务端集成 | `packages/api-server/src/plugins/` | 事务、保护服务、存储、投影与宿主服务适配；不写插件规则算法 |
| 已安装的服务端插件包 | 部署根 `.local/plugins/store/<插件 ID>/<版本>/closechat.plugin.ccplug`；预装包在 `plugins/dist/store/` | 管理端安装、聊天进程读取，包目录必须与数据库注册表一致 |

独立插件工程里的服务端入口同样放在工程自己的 `src/server.ts` 和 `src/server/`，只是源码位于作者仓库，不位于本目录。

## 工程结构

每个工程至少包含 `manifest.json`、`package.json`、`tsconfig.json`、`README.md` 与 `test/*.test.mjs`；有程序时放 `src/client.ts` 或 `src/server.ts`，有隔离界面时放 `ui/` 下的 HTML 入口及本地资源。产物是 `.ccplug` 插件包（存储模式 ZIP，内含清单、README、程序段与界面文件），带 `dist/sha256.json`。纯界面插件不需要程序入口。只保留真正用到的入口与依赖，不为凑目录新增空文件。清单字段、权限与版本规则见[清单与版本判断](../docs/plugin-development/MANIFEST.md)，界面构建与宿主桥见[隔离插件界面](../docs/plugin-loader/UI-SURFACES.md)。

## 常用命令

```powershell
pnpm run plugin:test                    # 直接运行各工程自带的测试
pnpm run plugins:build                 # 重新生成预装产物与宿主消费的清单
pnpm run plugins:check                 # 重算并检查生成物一致，再运行插件工程测试
pnpm run plugin:export workbench my-extension  # 导出独立工程到 .local/plugin-projects
```

`plugin:export` 会复制源码、README 与当前 SDK，把 SDK 依赖改为 `file:./sdk`，并写入独立工作区配置、`.npmrc`、`.gitignore` 与 `.github/workflows/ci.yml`。导出目录可以直接建立独立仓库；之后按 `docs/plugin-development/README.md` 在干净目录执行 `pnpm install --ignore-scripts` 与 `pnpm run check`。第三方作者无需把导出目录或源码提交回本仓库。

## 作者约束

- 工程 ID 使用自己的反向域名，不占用 `closechat.`。内置转为外部插件时应只换构建来源，不改清单结构。
- 客户端入口通过 `activate`、`run`、`view`、`selection`、声明式 `client.forms`、`client.surfaces` 与清单贡献界面；服务端入口通过 `activate`、`command`、`beforeSend`、`afterSend` 或保护协议的 `inspect`、`protect`。页面与程序只通过宿主的 JSON 桥获得已声明的能力，不要把会话令牌、数据库连接、任意网络请求或宿主对象塞进插件。
- 服务端发送钩子只能通过 `host.tables` 做只读查询与 `host.log` 写日志；拒绝或改写正文使用 `beforeSend`，观察使用 `afterSend`，不要借钩子绕过 `mutates` 审计写库。
- 服务端状态通过命令返回值交给宿主按账号保存；结构化数据只声明表、列、索引与 `storage.data`，在命令中通过 `host.tables` 读写，不写 SQL。`host.log` 只写固定说明，不写用户输入或口令。
- 预览与调试只运行自己信任的源码。`pnpm run dev` 只监听本工程，不上传、不连接聊天实例。
- 未声明或尚未实现的能力不要写进 README 当作可用；缺口写清楚触发条件与下一步。

## 预装与独立仓库

预装只是随宿主版本分发的安装来源，不是绕过权限或清单的快捷方式，也不代表社区插件必须进入主仓库。`plugins:check` 会重新编译预装工程与示例，通过运行时读取器逐包复核版本和摘要。第三方插件从 `plugin:export` 模板或自己维护的同构工程起步，在独立仓库保留源码、测试、CI 与版本记录，构建 `.ccplug` 后由管理员安装；只有宿主通用能力需要先在主仓库扩展协议、权限检查和负例。
