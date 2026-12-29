# CloseChat 文档

部署者可以从[安装与升级](operations/07-UBUNTU-DEPLOYMENT.md)开始，按需查阅[数据库布局](operations/05-DATABASE-OPERATIONS.md)、[媒体存储](media/MEDIA-STORAGE-AND-CONFIGURATION.md)与[管理端恢复](operations/06-ADMIN-CONSOLE.md)。这些操作适用于各自管理的实例。

参与开发请先了解[架构与信任边界](architecture/01-ARCHITECTURE-DEPLOYMENT-SECURITY.md)和[源码运行与检查](operations/03-POWERSHELL-AND-CI.md)。扩展功能从[插件开发](plugin-development/README.md)进入，宿主实现与验证记录见[插件装载器](plugin-loader/README.md)。计划页中的命令需等对应版本发布后使用。

| 领域 | 文档 |
| --- | --- |
| 架构 | [后端接口](architecture/PROTOCOL.md)、[架构、部署与安全](architecture/01-ARCHITECTURE-DEPLOYMENT-SECURITY.md)、[身份入口流程](architecture/IDENTITY-FLOWS.md)、[时间与时区](architecture/TIME-AND-TIME-ZONES.md)、[路线图与阶段闸门](architecture/04-ROADMAP-AND-STAGE-GATES.md) |
| 聊天 | [云聊全局搜索](chat/GLOBAL-SEARCH.md)、[私聊契约与阶段验收](chat/02-PRIVATE-CHAT-CONTRACT-AND-ACCEPTANCE.md)、[消息时间线](chat/MESSAGE-TIMELINE.md)、[消息回应](chat/MESSAGE-REACTIONS.md)、[重连补漏与未读定位](chat/DELIVERY-AND-UNREAD.md)、[本地历史与目录缓存](chat/LOCAL-HISTORY.md)、[消息卡片、多选与转发](chat/MESSAGE-CARDS-AND-FORWARDING.md)、[时间轴分段与相对时间标签](chat/TIME-LADDER-AND-TIMELINE-SEPARATORS.md)、[发件箱与上传队列](chat/MESSAGE-OUTBOX-AND-UPLOAD-QUEUE.md)、[浏览器多标签会话与连接](chat/BROWSER-MULTI-TAB-SESSION.md)、[传输保密](chat/MESSAGE-TRANSPORT-SECRECY.md) |
| 插件装载器 | [架构与运行边界](plugin-loader/README.md)、[包文件与运行原理](plugin-loader/PACKAGE-RUNTIME.md)、[隔离界面、路由与宿主桥](plugin-loader/UI-SURFACES.md)、[管理接口与策略](plugin-loader/PROTOCOL.md)、[消息锁与保护数据](plugin-loader/PROTECTION.md)、[阶段推进与验收](plugin-loader/plan/README.md) |
| 插件开发 | [独立工程](plugin-development/README.md)、[动态视图与保护实作](plugin-development/VIEW-AND-PROTECTION.md)、[清单和兼容性](plugin-development/MANIFEST.md)、[宿主接口](plugin-development/HOST-API.md)、[入口与调试](plugin-development/DEBUGGING.md)、[发版与验收](plugin-development/RELEASE.md) |
| 设置 | [设置、个性化与关于页面](settings/SETTINGS-AND-PERSONALIZATION.md)、[登录设备与重连](settings/LOGIN-DEVICES.md) |
| 账号与服务变更 | [Clct 通知、隐私选项与回执](settings/CLCT-NOTICES.md)、[联系人、双向申请与搜索](chat/GLOBAL-SEARCH.md)、[主页活动日历与会话权限](settings/PROFILE-ACTIVITY.md) |
| 负载均衡 | [多 Redis 共享业务库、活动持久化与主页热力图](load-balancing/README.md) |
| 界面 | [消息多选与操作栏](ui/MESSAGE-SELECTION.md)、[用户反馈与错误展示](ui/FEEDBACK-AND-ERROR-DISPLAY.md)、[聊天列表渲染与输入响应](ui/CHAT-LIST-RENDERING.md)、[桌面发送底栏与移动消息操作](ui/DESKTOP-COMPOSER-AND-MOBILE-MESSAGE-ACTIONS.md) |
| 媒体 | [动态图片与按需下载](media/ANIMATED-IMAGES.md)、[附件去重、配额与文件页](media/CLOUD-FILES.md)、[加密媒体持久缓存](media/ENCRYPTED-MEDIA-CACHE.md)、[媒体存储与配置](media/MEDIA-STORAGE-AND-CONFIGURATION.md)、[内置媒体的加密回源](media/IMMUTABLE-ORIGINS.md)、[媒体预览布局](media/MEDIA-PREVIEW-LAYOUT.md)、[S3 密文直连下载](media/S3-CIPHERTEXT-DIRECT-DOWNLOAD.md)、[密文中转与浏览器解密](media/CIPHERTEXT-RELAY-AND-BROWSER-DECRYPTION.md)、[表情库](media/STICKERS.md)、[动画贴纸的构建、分发与消息](media/STICKER-PACKS.md) |
| 计划 | [社区发布与验收](plans/COMMUNITY-RELEASE.md)、 [主设备绑定](plans/PRIMARY-DEVICE.md)、[打包分发与命令行](plans/PACKAGING-AND-CLI.md)（S1，未实现） |
| 运维 | [配置真源与模板生成](operations/CONFIGURATION-SCHEMA.md)、[PowerShell 与 CI](operations/03-POWERSHELL-AND-CI.md)、[数据库结构](operations/05-DATABASE-OPERATIONS.md)、[管理面板](operations/06-ADMIN-CONSOLE.md)、[管理列表](operations/ADMIN-LISTS.md)、[本实例统计](operations/DEPLOYMENT-ACTIVITY.md)、[配置发布与热更新](operations/CONSOLE-CONFIGURATION.md)、[管理端界面改进清单](operations/ADMIN-CONSOLE-IMPROVEMENTS.md)、[Ubuntu 部署](operations/07-UBUNTU-DEPLOYMENT.md) |

实际运行与人工验证记录见 [当前交接](../STATUS.md)。
