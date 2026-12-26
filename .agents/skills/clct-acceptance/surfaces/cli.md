# 命令行与发布包

验收对象是维护者准备交付的归档。先读[社区发布计划](../../../../docs/plans/COMMUNITY-RELEASE.md)和[当前打包实现](../../../../scripts/build/package.mjs)，区分计划中的命令和当前随附命令。

## 从归档核对交付内容

1. 从仓库根运行 `pnpm run package -- --platform windows --isolated`。需要其他目标时改用对应平台。隔离输出可以避免覆盖维护者已有制品。
2. 记录本次输出的完整文件名与 SHA-256。不要按目录里“最新文件”推测归档。把受信任的本次归档解压到新的临时目录，不覆盖已有实例。
3. 将解压后的部署根目录传给[制品检查脚本](../scripts/check-package.mjs)。它只对照源文件检查清单、许可和贴纸摘要，不执行包中程序。必须从构建该归档的同一份源码运行。

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath $archive
Expand-Archive -LiteralPath $archive -DestinationPath $freshDirectory
node .agents/skills/clct-acceptance/scripts/check-package.mjs $freshDirectory
```

`$archive` 指向本轮 Windows ZIP，`$freshDirectory` 为新的空目录。插件包的规范化摘要由项目打包程序检查。若验收目标涉及安装、升级、启动或依赖恢复，继续运行项目已有的[归档验收脚本](../../../../scripts/check-package.mjs)。

```powershell
node scripts/check-package.mjs $archive
```

该脚本在独立临时目录中解压本次受信任的归档，测试入口、配置生成、依赖准备与恢复。会执行包内程序，可能访问依赖源。它刻意不连接业务库。记录实际结果，不能据此宣称真实部署已经通过。

## 新装与升级分别验证

| 路径 | 初始条件 | 观察结果 |
| --- | --- | --- |
| 全新安装 | 干净目录、无开发依赖、隔离配置 | 发布命令可用，依赖按锁文件准备，聊天与管理入口分别响应 |
| 已有实例升级 | 旧版合成数据、插件和可恢复的配置副本 | 核对差异后启动，历史可读、配置保留、插件可以重新加载 |
| 失败恢复 | 在隔离副本上模拟缺少必需文件或不可写目录 | 明确失败，原数据不变。恢复旧制品和配套配置后再核对读取 |

`deps:ensure` 会准备依赖，`deps:check` 只检查。不要用开发仓库的 `node_modules` 验证干净安装。检查结构变化先看 `db:plan`，没有新增结构禁止执行 `db:sync`。不要把部署或写库并入只读检查。
