# 消息锁（closechat.veil）文档

消息锁是 CloseChat 的双端内置插件。它按查看者账号保护云聊消息：新消息可按规则自动上锁，已选消息可手动上锁；宿主在历史、同步、实时推送和摘要投影中把锁定消息替换为空正文与提供者标记，客户端插件生成提示和气泡。

这里的“锁”是**服务端投影层的查看者可见性控制**，不是端到端加密，也不是逐条消息独立密文信封。宿主仍持有云聊消息密钥，因此服务端可以解密云聊内容并重新封装给设备。

[整个会话的临时解锁与上锁消息列表](architecture/03-CONVERSATION-ACCESS.md) 说明计数、按需读取、授权边界和定位流程。

## 章节目录

| 章节 | 目录 | 内容 |
| --- | --- | --- |
| 架构与原理 | [architecture/](architecture/README.md) | 信任与密码学边界、保护标记、口令与恢复码、WebAuthn、收发投影流程、临时查看 |
| 契约与部署 | [protocol/](protocol/README.md) | 清单、权限、宿主服务、命令协议、宿主桥限制、数据表、安装升级与备份 |
| 界面与公用电脑 | [interface/](interface/README.md) | 隔离设置界面、React 页面行为、公用电脑模式、敏感状态清理 |
| 测试与演进 | [operations/](operations/README.md) | 测试命令与覆盖、已知限制、路线图、错误码与排查 |

## 快速检查

在独立工程目录执行：

```powershell
cd plugins/builtin/veil
pnpm install --ignore-scripts
pnpm run check
```

`check` 会执行类型检查、编译安装包并运行 `test/*.mjs`。安装包产物为 `dist/closechat.plugin.ccplug`，由宿主插件管理页面安装、审阅权限并在数据库子页同步声明表后启用。

## 当前状态摘要

已实现：独立口令、一次性恢复码、平台通行密钥（进入设置、临时查看与移除保护）、[四段聊天反馈与账号偏好](interface/01-SETTINGS-AND-SHARED-COMPUTER.md#聊天动画与账号设置)、规则匹配、历史消息扫描、手动上锁、临时查看、移除保护、公用电脑模式与隔离设置界面。

[延迟上锁](architecture/02-MESSAGE-LOCKING-AND-RECEIVE-FLOW.md#在场查看)仅适用于在场页面。尚未实现的能力包括逐条消息独立加密信封、合并记录正文临时查看、手机远程确认、可信设备列表。详细限制见[测试与演进](operations/01-TESTING-LIMITS-AND-ROADMAP.md)。
