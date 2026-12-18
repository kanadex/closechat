# 插件工程目录

这个目录放插件作者工程，不放宿主实现。每个子目录都可以单独安装依赖、类型检查、测试和生成安装包；宿主只读取独立的 JSON 安装包。完整协议见[插件装载器](../docs/plugin-loader/README.md)，作者手册见[插件开发](../docs/plugin-development/README.md)。

## 目录

| 路径 | 用途 |
| --- | --- |
| `sdk/` | 类型声明与编译器。不从宿主源码导入运行时模块 |
| `builtin/` | 随宿主发布的预装插件，当前有调色板与消息锁 |
| `examples/` | 可导出、可安装的示例工程，当前有字数助手 |

每个工程至少包含 `manifest.json`、`package.json`、`tsconfig.json`、`README.md` 与 `test/*.test.mjs`；有程序时放 `src/client.ts` 或 `src/server.ts`，有隔离界面时放 `ui/` 下的 HTML 入口及本地资源。产物是 `.ccplug` 插件包（存储模式 ZIP，内含清单、README、程序段与界面文件），带 `dist/sha256.json`。纯界面插件不需要程序入口。只保留真正用到的入口与依赖，不为凑目录新增空文件。清单字段、权限与版本规则见[清单与版本判断](../docs/plugin-development/MANIFEST.md)，界面构建与宿主桥见[隔离插件界面](../docs/plugin-loader/UI-SURFACES.md)。

## 常用命令

```powershell
pnpm run plugin:test                    # 直接运行各工程自带的测试
pnpm run plugins:build                 # 重新生成预装产物与宿主消费的清单
pnpm run plugins:check                 # 重算并检查生成物一致，再运行插件工程测试
pnpm run plugin:export workbench my-extension  # 导出独立工程到 .local/plugin-projects
```

`plugin:export` 会复制源码、README 与 SDK，把 SDK 依赖改为 `file:./sdk`，并写入独立工作区配置、`.npmrc`、`.gitignore` 与 `.github/workflows/ci.yml`。导出目录可以单独建库；之后按 `docs/plugin-development/README.md` 在干净目录执行 `pnpm install --ignore-scripts` 与 `pnpm run check`。

## 作者约束

- 工程 ID 使用自己的反向域名，不占用 `closechat.`。内置转为外部插件时应只换构建来源，不改清单结构。
- 客户端入口通过 `activate`、`run`、`view`、`selection`、声明式 `client.forms`、`client.surfaces` 与清单贡献界面；服务端入口通过 `activate`、`command`、`beforeSend`、`afterSend` 或保护协议的 `inspect`、`protect`。页面与程序只通过宿主的 JSON 桥获得已声明的能力，不要把会话令牌、数据库连接、任意网络请求或宿主对象塞进插件。
- 服务端发送钩子只能通过 `host.tables` 做只读查询与 `host.log` 写日志；拒绝或改写正文使用 `beforeSend`，观察使用 `afterSend`，不要借钩子绕过 `mutates` 审计写库。
- 服务端状态通过命令返回值交给宿主按账号保存；结构化数据只声明表、列、索引与 `storage.data`，在命令中通过 `host.tables` 读写，不写 SQL。`host.log` 只写固定说明，不写用户输入或口令。
- 预览与调试只运行自己信任的源码。`pnpm run dev` 只监听本工程，不上传、不连接聊天实例。
- 未声明或尚未实现的能力不要写进 README 当作可用；缺口写清楚触发条件与下一步。

## 预装与独立仓库

预装只是随宿主版本分发的安装来源，不是绕过权限或清单的快捷方式。`plugins:check` 会重新编译预装工程与示例，通过运行时读取器逐包复核版本和摘要。需要独立发版、独立维护者或独立 issue 跟踪时，用 `plugin:export` 得到完整工程，在独立仓库保留自己的 CI 与版本记录；新增宿主能力需在主仓库扩展协议、权限检查和负例。
