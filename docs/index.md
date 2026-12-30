# CloseChat（clct）文档索引

> 版本 0.1.0 · 当前阶段 S0 · [按任务查阅](README.md) · [机器索引](_meta/doc-index.json)
>
> 各篇标注写作时的项目基线。计划另列目标阶段，发行说明只标对应版本。

<!-- 由 pnpm run docs:index 生成，请不要手动编辑喵。 -->

[阅读指南](#阅读指南) · [架构](#架构) · [聊天](#聊天) · [设置](#设置) · [界面](#界面) · [媒体](#媒体) · [贴纸制作](#贴纸制作) · [运维](#运维) · [负载均衡](#负载均衡) · [参考](#参考) · [计划](#计划) · [发行说明](#发行说明) · [历史归档](#历史归档)

## 阅读指南

| 文档 | 状态 | 版本与阶段 | 内容 |
| --- | --- | --- | --- |
| [CloseChat 文档](README.md) | 现行 | 0.1.0 · S0 | 按部署、开发、创作和维护任务选择阅读路径。 |

## 架构

| 文档 | 状态 | 版本与阶段 | 内容 |
| --- | --- | --- | --- |
| [01 架构、部署与安全](architecture/01-ARCHITECTURE-DEPLOYMENT-SECURITY.md) | 现行 | 0.1.0 · S0 | 四个包的职责、设备密钥边界与管理进程隔离。 |
| [04 项目路线图与阶段闸门](architecture/04-ROADMAP-AND-STAGE-GATES.md) | 现行 | 0.1.0 · S0 | 按 S0 核对已有证据，按阶段查范围、依赖和退出判据。 |
| [后端接口](architecture/PROTOCOL.md) | 现行 | 0.1.0 · S0 | 查找聊天、设备、WebSocket 与管理进程的对外契约。 |
| [时间与时区](architecture/TIME-AND-TIME-ZONES.md) | 现行 | 0.1.0 · S0 | 判断绝对时间、部署时区与浏览器本地日期各在何处换算。 |
| [身份入口流程](architecture/identity-flows.md) | 现行 | 0.1.0 · S0 | 从注册、设备绑定到管理端初始化，按流程图追踪身份校验。 |

## 聊天

| 文档 | 状态 | 版本与阶段 | 内容 |
| --- | --- | --- | --- |
| [02 私聊契约与验收](chat/02-PRIVATE-CHAT-CONTRACT-AND-ACCEPTANCE.md) | 现行 | 0.1.0 · S0 | 从身份、页面状态和收发失败场景核对私聊验收条件。 |
| [浏览器多标签会话与连接](chat/BROWSER-MULTI-TAB-SESSION.md) | 现行 | 0.1.0 · S0 | 浏览器标签页如何共享认证、连接与重连责任。 |
| [重连补漏与未读定位](chat/DELIVERY-AND-UNREAD.md) | 现行 | 0.1.0 · S0 | 断线后补齐缺失消息，恢复未读位置并同步已读进度。 |
| [云聊全局搜索](chat/GLOBAL-SEARCH.md) | 现行 | 0.1.0 · S0 | 区分好友、用户名与云聊历史的搜索范围及可见性。 |
| [本地历史与目录缓存](chat/LOCAL-HISTORY.md) | 现行 | 0.1.0 · S0 | 追踪历史快照、会话目录、缓存失效和升级过程。 |
| [消息卡片、多选与转发](chat/MESSAGE-CARDS-AND-FORWARDING.md) | 现行 | 0.1.0 · S0 | 消息来源、逐条与合并转发、嵌套记录及删除后的可见性。 |
| [消息发件箱与上传队列](chat/MESSAGE-OUTBOX-AND-UPLOAD-QUEUE.md) | 现行 | 0.1.0 · S0 | 附件上传与消息提交如何分别排队、重试并恢复。 |
| [消息回应](chat/MESSAGE-REACTIONS.md) | 现行 | 0.1.0 · S0 | 回应的同步、气泡布局、动画素材和阅读位置验收。 |
| [消息时间线](chat/MESSAGE-TIMELINE.md) | 现行 | 0.1.0 · S0 | 对照会话序号、历史分页、定位和撤回的显示顺序。 |
| [消息与会话元数据的传输保密](chat/MESSAGE-TRANSPORT-SECRECY.md) | 现行 | 0.1.0 · S0 | 核对正文、摘要、引用和头像的设备封包与解包边界。 |
| [时间轴分段与相对时间标签](chat/TIME-LADDER-AND-TIMELINE-SEPARATORS.md) | 现行 | 0.1.0 · S0 | 日期分段与相对时间标签如何共用同一时间基准。 |

## 设置

| 文档 | 状态 | 版本与阶段 | 内容 |
| --- | --- | --- | --- |
| [Clct 服务通知与账号回执](settings/CLCT-NOTICES.md) | 现行 | 0.1.0 · S0 | 服务选项变化时，如何通知用户并同步账号回执。 |
| [登录设备与重连](settings/LOGIN-DEVICES.md) | 现行 | 0.1.0 · S0 | 查询登录设备、处理退出通知和重连后的状态恢复。 |
| [个人主页的活动日历](settings/PROFILE-ACTIVITY.md) | 现行 | 0.1.0 · S0 | 按访问身份核对主页活动范围、日期选择与跨月加载。 |
| [设置、个性化与关于页面](settings/SETTINGS-AND-PERSONALIZATION.md) | 现行 | 0.1.0 · S0 | 设置页面的范围、个性化选项和关于页面的验收依据。 |

## 界面

| 文档 | 状态 | 版本与阶段 | 内容 |
| --- | --- | --- | --- |
| [聊天列表渲染与输入响应](ui/CHAT-LIST-RENDERING.md) | 现行 | 0.1.0 · S0 | 聊天长列表如何测量、复用和恢复可见消息的位置。 |
| [桌面发送底栏与移动消息操作](ui/DESKTOP-COMPOSER-AND-MOBILE-MESSAGE-ACTIONS.md) | 现行 | 0.1.0 · S0 | 对照桌面发送栏和移动端消息菜单、键盘及可见区域。 |
| [用户反馈与错误展示](ui/FEEDBACK-AND-ERROR-DISPLAY.md) | 现行 | 0.1.0 · S0 | 选择提示、原位反馈或确认对话框，保留可恢复的操作。 |
| [消息多选与操作栏](ui/MESSAGE-SELECTION.md) | 现行 | 0.1.0 · S0 | 核对批量选择、工具栏和退出多选时的交互边界。 |

## 媒体

| 文档 | 状态 | 版本与阶段 | 内容 |
| --- | --- | --- | --- |
| [动态图片、预览与按需下载](media/ANIMATED-IMAGES.md) | 现行 | 0.1.0 · S0 | 多帧 GIF 的预览、原图下载与重复发送。 |
| [密文中转与浏览器解密](media/CIPHERTEXT-RELAY-AND-BROWSER-DECRYPTION.md) | 现行 | 0.1.0 · S0 | 核对未配置 S3 或直连失败时的同源回退路径。 |
| [附件去重、个人云空间与文件页](media/CLOUD-FILES.md) | 现行 | 0.1.0 · S0 | 了解附件去重、配额计算和个人文件页的操作范围。 |
| [加密媒体持久缓存](media/ENCRYPTED-MEDIA-CACHE.md) | 现行 | 0.1.0 · S0 | 本地媒体密文、并发读取、清理和缓存升级的边界。 |
| [内置媒体的加密回源](media/IMMUTABLE-ORIGINS.md) | 现行 | 0.1.0 · S0 | 内置资源如何按内容寻址、按需写桶并复用设备缓存。 |
| [媒体预览布局](media/MEDIA-PREVIEW-LAYOUT.md) | 现行 | 0.1.0 · S0 | 在图片加载前确定布局，处理极端宽高比与预览裁切。 |
| [媒体存储与配置](media/MEDIA-STORAGE-AND-CONFIGURATION.md) | 现行 | 0.1.0 · S0 | 选择存储后端，核对变体、配置变更和旧对象读取。 |
| [S3 密文直连下载](media/S3-CIPHERTEXT-DIRECT-DOWNLOAD.md) | 现行 | 0.1.0 · S0 | 私有桶的临时读取授权、密文交付和直连失败处理。 |
| [动画贴纸的构建、分发与消息](media/STICKER-PACKS.md) | 现行 | 0.1.0 · S0 | 从源包构建、安装到发送，追踪贴纸资源与播放生命周期。 |
| [表情库](media/STICKERS.md) | 现行 | 0.1.0 · S0 | 输入面板 GIF 页的收藏、配额与媒体生命周期。 |

## 贴纸制作

| 文档 | 状态 | 版本与阶段 | 内容 |
| --- | --- | --- | --- |
| [从第一张贴纸开始](stickers/AUTHORING.md) | 现行 | 0.1.0 · S0 | 创建贴纸工程，预览、构建并排查首个贴纸包。 |
| [贴纸源工程与分发格式](stickers/FORMAT.md) | 现行 | 0.1.0 · S0 | 了解清单、素材约束、包格式和兼容性检查。 |
| [回应环绕与中心动画](stickers/REACTIONS.md) | 现行 | 0.1.0 · S0 | 制作中心与环绕素材，核对回退行为和播放时序。 |

## 运维

| 文档 | 状态 | 版本与阶段 | 内容 |
| --- | --- | --- | --- |
| [03 PowerShell 与 CI](operations/03-POWERSHELL-AND-CI.md) | 现行 | 0.1.0 · S0 | 配置开发环境，选择本地检查、隔离集成与归档验证命令。 |
| [数据库结构与运维](operations/05-DATABASE-OPERATIONS.md) | 现行 | 0.1.0 · S0 | 按角色核对数据库结构、增量计划、阻断原因与恢复条件。 |
| [06 管理面板](operations/06-ADMIN-CONSOLE.md) | 现行 | 0.1.0 · S0 | 管理端初始化、权限、审计和故障恢复。 |
| [07 在 Ubuntu 部署 CloseChat](operations/07-UBUNTU-DEPLOYMENT.md) | 现行 | 0.1.0 · S0 | 使用 Linux 预编译归档完成首次安装、升级和恢复。 |
| [管理端界面对照与改进清单](operations/ADMIN-CONSOLE-IMPROVEMENTS.md) | 现行 | 0.1.0 · S0 | 按页面和任务复核管理端的布局、操作反馈与权限边界。 |
| [管理端的列表、筛选与任务切换](operations/ADMIN-LISTS.md) | 现行 | 0.1.0 · S0 | 核对管理端的筛选、列宽、分页、选人和任务切换。 |
| [配置真源与模板生成](operations/CONFIGURATION-SCHEMA.md) | 现行 | 0.1.0 · S0 | 从配置声明追踪环境变量模板与实际读取位置。 |
| [管理端配置、文件发布与媒体热更新](operations/CONSOLE-CONFIGURATION.md) | 现行 | 0.1.0 · S0 | 预览配置差异，判断何时热更新、何时需要重启。 |
| [本实例的活跃统计与运行监测](operations/DEPLOYMENT-ACTIVITY.md) | 现行 | 0.1.0 · S0 | 解读仪表盘、活跃趋势和缺测数据的统计口径。 |
| [CloseChat 发行流程](operations/RELEASING.md) | 现行 | 0.1.0 · S0 | 核对版本、代号、发行说明、归档校验与恢复流程。 |
| [Sentry 配置与故障诊断](operations/SENTRY.md) | 现行 | 0.1.0 · S0 | 排查遥测配置、数据发送范围和故障报告。 |

## 负载均衡

| 文档 | 状态 | 版本与阶段 | 内容 |
| --- | --- | --- | --- |
| [多个聊天节点共用业务库时，活跃统计怎么算](load-balancing/README.md) | 现行 | 0.1.0 · S0 | 处理多个 Redis 节点的统计去重、历史补算与故障恢复。 |

## 参考

| 文档 | 状态 | 版本与阶段 | 内容 |
| --- | --- | --- | --- |
| [CloseChat 隐私政策](PRIVACY.md) | 现行 | 见原文 | 更新于 2026 年 12 月 26 日 |
| [CloseChat 软件使用协议](TERMS.md) | 现行 | 见原文 | 更新于 2026 年 12 月 26 日 |
| [文档维护指南](reference/DOCUMENTATION.md) | 现行 | 0.1.0 · S0 | 选择文档位置，标明适用范围，生成和检查主仓索引。 |

## 计划

| 文档 | 状态 | 版本与阶段 | 内容 |
| --- | --- | --- | --- |
| [CloseChat 社区发布与验收](plans/COMMUNITY-RELEASE.md) | 计划 | 0.1.0 · S0 | 区分已有预编译归档和原生安装、容器部署的交付条件。 |
| [打包分发与命令行](plans/PACKAGING-AND-CLI.md) | 计划（目标 S1） | 0.1.0 · S0 | 规划全局命令与安装器，区分当前仓库命令和后续入口。 |
| [主设备绑定计划](plans/PRIMARY-DEVICE.md) | 计划 | 0.1.0 · S0 | 绑定、换绑与恢复所需的独立验证条件，当前尚未开放。 |

## 发行说明

| 文档 | 状态 | 版本与阶段 | 内容 |
| --- | --- | --- | --- |
| [CloseChat v0.1.0 (Soule)](changelogs/v0.1.0.md) | 记录 | 0.1.0 | 本版内容与升级说明 |

## 历史归档

<details>
<summary>查看历史原文及其后续文档</summary>

| 文档 | 状态 | 版本与阶段 | 内容 |
| --- | --- | --- | --- |
| [管理端界面对照与改进清单](archive/operations/ADMIN-CONSOLE-IMPROVEMENTS.md) | 已取代 | 0.1.0 · S0 | 初次评估、改进顺序和前一阶段的验收记录。 [后续文档](operations/ADMIN-CONSOLE-IMPROVEMENTS.md) |

</details>

[返回文档入口](README.md) · [插件开发](plugin-development/README.md) · [插件装载器](plugin-loader/README.md)
