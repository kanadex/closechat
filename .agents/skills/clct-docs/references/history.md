# 追溯一项行为何时改变

## 先确定要证明的事实

日期对升级、兼容、验收或阅读旧判断有帮助时才写。讨论提出、文档入库、代码实现、测试补齐、版本发布和资料归档可能发生在不同日期。

- 文档首次可见只能证明当时已经记录。原稿有明确写作日期时保留，和归档日期分开。
- 实现日期要有改变可观察行为的代码。查到拆分、改名、补测试或搬运文档时，继续向前查。功能跨多个提交时，标明每一步能做什么以及仍缺哪一步。
- 发布结论另核实标签、制品或发行说明。测试存在不能证明当时跑过，更不能从脚本或夹具推定线上结果。
- 代码事实用提交者日期 `%cs` 和可唯一定位的短提交号。跨时区、合并、移植时同时看 `%aI` 与 `%cI`，需要说明合入分支的时间时单独查合并点。手头只有浅历史、无来源补丁或尚未提交的改动时，写可证实的范围，省略无从确认的日期。

## 沿文档和实现分别查

以下命令从源码根目录只读运行。一次只给 `--follow` 传一个文件。分拆后 Git 未必能自动跟踪旧位置，再按原章节或关键标识搜索。

```powershell
git rev-parse --is-shallow-repository
git log --follow --format="%h %cs %s" -- docs/operations/ADMIN-CONSOLE-IMPROVEMENTS.md
git log -S"初次对照" --format="%h %cs %s" -- docs
git log -G"protectedSelection|authorizeOperation" --format="%h %cs %s" -- packages
git show --format="%h %aI %cI %s" --stat 06e7dfb
git show 06e7dfb -- packages/frontend/src/pages/message-list.tsx packages/api-server/src/mysql-store.ts
git grep -n "authorizeOperation" -- packages/api-server/src
```

`-S` 找字符串出现次数发生变化的提交，`-G` 查补丁中匹配模式的增删行。旧路径、实现函数与测试要能解释同一行为。必要时用 `git show <提交>^:<旧路径>` 对照父版本。最终回到工作区核对后来是否改回、收紧权限或更换入口。

## 如何把证据写成读者需要的备注

**同一天提出和实现了不同的事。** [主设备绑定计划](../../../../docs/plans/PRIMARY-DEVICE.md)中，`fac8c96` 同时引入设备管理和计划草案。把可用的退出会话与仍待实施的审批权放在标题下，避免读者把“当前设备”理解成主设备。

**只改变某个操作。** [多选转发](../../../../docs/chat/MESSAGE-CARDS-AND-FORWARDING.md#多选交互)中，`06e7dfb` 改变了验证时机。把旧按钮禁用条件、选择目标后的操作授权及取消结果放在多选小节。没有必要把整篇转发协议的日期改为这一天。

**原文与现行判据分离。** [旧清单](../../../../docs/archive/operations/ADMIN-CONSOLE-IMPROVEMENTS.md)在 `140be89` 已有内容，`6731841` 将前七节移至归档。保留当时的结论与未完成项，另链现行第八节。即使两个版本同为 S0，仍要交代何时发生何种变化。

交付前从正文短提交号反查日期及差异。不要在公开文档粘贴整段日志、提交者信息、内部路径或调试数字。历史查证属于编辑工作，不把遍历仓库历史加进索引生成或 CI。
