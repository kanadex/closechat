# 字数助手

在插件列表打开字数助手的设置页，手动输入文字后选择运行。按 Unicode 码点计数，换行符统一为 LF。工具不会读取聊天记录。

## 服务器约束

启用服务端后，超过 500 个字符且未标记为转发的消息会被拒绝。此行为影响整台服务器。建议先在隔离测试实例安装。

工具页的“记录本次统计”按钮调用服务端命令 `remember`。宿主只把当前输入文字交给命令程序，并把返回的状态文档按账号保存在 `plugin_storage`；它不读取聊天记录、密钥或其他账号的数据。默认状态只保存在当前账号下，停用插件不会删除它，卸载后可以由管理员清理。

命令 `archive` 演示声明式数据表与宿主桥。插件声明 `records` 表为账号范围，宿主在结构同步后生成带归属列的 `plugin_example_workbench__records`。命令通过 `host.tables.insert` 写入一条记录，通过 `host.log` 写一条插件日志，并在 `state` 中推进编号；宿主在事务内重放这次数据调用，提交后才写入共享日志。数据表尚未同步时该命令返回固定错误，不会自动建表。

设置页还声明了 `record` 表单，由宿主渲染“要统计的文字”多行输入框和“保存记录”按钮。表单提交 `{ "values": { "text": 文字 } }` 到 `archive`，与工具页自由输入和消息菜单动作共用同一命令，不把控件布局写进插件代码。

消息菜单里的“记录字数”是同一命令的声明式快捷操作，不需要先打开工具页。插件只声明命令、标签和菜单槽位，聊天正文由宿主在内存中交给命令，不进入地址栏。

## 独立开发

解压后在包含 package.json 的目录执行命令。需要 Node.js 22.18 以上和 pnpm 10。SDK 随源码一起提供，无需安装聊天服务。

- `pnpm install` 安装工程内声明的工具。
- `pnpm run dev` 监听 TypeScript、清单和 README 变更，保留最近一次成功的构建结果。
- `pnpm run debug` 等待调试器连接测试入口。此命令直接运行本机源码，只应调试自己信任的工程。
- 修改清单标识和作者，同时更新 package.json 与 manifest.json 的版本。发布前检查权限和 README，勿将私密配置放入包内。

## 构建与分发

执行 `pnpm run check`，产物位于 `dist/closechat.plugin.ccplug`。仅开发客户端时移除 `src/server.ts`、清单中的 server 与 storage、engines.server、client.actions、ui.action.v1、server.command.v1、message.validate.v1 以及 storage 相关权限，并同步修改测试。
