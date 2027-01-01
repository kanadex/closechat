<!--
status: active
version: 0.1.0
stage: S1
summary: "按部署、开发、创作和维护任务选择阅读路径。"
-->

# CloseChat 文档

> **现行**（版本 `0.1.0`，阶段 S1）
>
> CloseChat（clct）已进入 S1，正在验收首次部署、身份与设备，以及面向社区的发行流程。[全部主仓文档](index.md)按主题收录现行契约、规划和历史记录。判断一项能力能否在手中的实例使用，先核对归档版本的[发行说明](index.md#发行说明)，再读对应专题的前提与限制。[路线图](architecture/04-ROADMAP-AND-STAGE-GATES.md)给出各阶段的退出条件。
>
> 部署前要分清源码工作区和预编译归档。归档不包含全部开发脚本，源码中出现的命令也可能仍在规划。扩展聊天入口时，[插件开发](plugin-development/README.md)说明如何声明能力，[装载器](plugin-loader/README.md)说明宿主如何授予权限。文中的提交号可点击查看差异，也可以用 `git show` 在本地复核。

第一次部署请跟随[安装与升级](operations/07-UBUNTU-DEPLOYMENT.md)中的终端提示和管理面板图解，完成初始化后服务会自动启动。已有实例可以在[环境配置](operations/CONSOLE-CONFIGURATION.md)测试、发布和撤销改动。按需查阅[数据库布局](operations/05-DATABASE-OPERATIONS.md)、[媒体存储](media/MEDIA-STORAGE-AND-CONFIGURATION.md)与[管理端恢复](operations/06-ADMIN-CONSOLE.md)。这些操作适用于各自管理的实例。

参与开发请先了解[架构与信任边界](architecture/01-ARCHITECTURE-DEPLOYMENT-SECURITY.md)和[源码运行与检查](operations/03-POWERSHELL-AND-CI.md)。扩展功能从[插件开发](plugin-development/README.md)进入，宿主实现与验证记录见[插件装载器](plugin-loader/README.md)。计划页中的命令需等对应版本发布后使用。

从[本地试装](operations/CLI.md#本地试装)验证下载和初始化。安装后查阅[运维命令行](operations/CLI.md)，可按实例选择调试入口、查询命令和恢复路径。打包设计与后续范围见[打包分发与命令行](plans/PACKAGING-AND-CLI.md)。[S1 发布清单](operations/RELEASING.md#s1-发布清单)说明各平台验收依据和草稿核验步骤。

索引中的「0.1.0，S0」表示这篇文档上次按 0.1.0 的实现复核时，项目处于 S0。标为「现行」的专题仍可查阅。具体功能从哪个版本开始变化，见相应段落和[发行说明](index.md#发行说明)。维护时只更新重新核对过的专题，详见[文档维护指南](reference/DOCUMENTATION.md)。

## 按任务查阅

### 部署与运行

- **运维**　[部署、配置与恢复](index.md#运维)包括管理面板、日志诊断和发行流程。
- **负载均衡**　[多个节点共用业务库](load-balancing/README.md)时，核对活动统计和去重规则。
- **版本与历史**　[发行说明](index.md#发行说明)按版本查阅。[历史归档](index.md#历史归档)保留早期判断和现行入口。

### 理解产品与接口

- **架构**　[架构与接口](index.md#架构)涵盖[身份入口](architecture/identity-flows.md)、协议、时间和运行边界。
- **聊天**　从[私聊契约](chat/02-PRIVATE-CHAT-CONTRACT-AND-ACCEPTANCE.md)了解收发与补偿，再查[消息相关专题](index.md#聊天)。
- **设置**　[账户、设备与个性化](index.md#设置)涵盖登录设备、外观和个人主页。
- **账号与服务变更**　[Clct 通知、隐私选项与回执](settings/CLCT-NOTICES.md)、[联系人、双向申请与搜索](chat/GLOBAL-SEARCH.md)、[主页活动日历与会话权限](settings/PROFILE-ACTIVITY.md)
- **界面**　[列表、输入与反馈](index.md#界面)按桌面和移动端的操作场景组织。

### 媒体与创作

- **媒体**　从[存储与配置](media/MEDIA-STORAGE-AND-CONFIGURATION.md)进入[上传、回源、下载与缓存](index.md#媒体)。
- **贴纸制作**　从[第一张贴纸](stickers/AUTHORING.md)开始，查阅[格式与动画](index.md#贴纸制作)。

### 开发扩展

- **插件开发**　[独立工程](plugin-development/README.md)、[动态视图与保护实作](plugin-development/VIEW-AND-PROTECTION.md)、[清单和兼容性](plugin-development/MANIFEST.md)、[宿主接口](plugin-development/HOST-API.md)、[聊天交互与授权](plugin-development/CHAT-INTERACTIONS.md)、[插件对象桶](plugin-development/OBJECTS.md)、[入口与调试](plugin-development/DEBUGGING.md)、[发版与验收](plugin-development/RELEASE.md)
- **插件装载器**　[架构与运行边界](plugin-loader/README.md)、[包文件与运行原理](plugin-loader/PACKAGE-RUNTIME.md)、[隔离界面、路由与宿主桥](plugin-loader/UI-SURFACES.md)、[管理接口与策略](plugin-loader/PROTOCOL.md)、[消息锁与保护数据](plugin-loader/PROTECTION.md)、[阶段推进与验收](plugin-loader/plan/README.md)

### 后续计划与使用条款

- **计划**　[容器部署、主设备和多用户安装](index.md#计划)分别列出前提与验收条件。
- **参考**　[隐私政策和软件使用协议](index.md#参考)随程序归档分发。

## 维护文档

[文档维护指南](reference/DOCUMENTATION.md)说明标识、归档和自动索引的规则。实际运行与人工验证记录见 [当前交接](../STATUS.md)。

---

[主仓文档索引](index.md)　[机器索引](_meta/doc-index.json)
