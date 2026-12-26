# 聊天与插件

## 消息在不同入口的一致性

从[发送队列](../../../../../packages/frontend/src/outbox.ts)、[消息列表](../../../../../packages/frontend/src/pages/message-list.tsx)和[展示逻辑](../../../../../packages/frontend/src/pages/message-presentation.ts)追踪至实时确认、历史重载、引用与搜索。对比同一条消息在这些入口的顺序、尺寸和可复制文本。

设备封包沿用[统一投影](../../../../../packages/shared/src/projection.ts)和[前端解包](../../../../../packages/frontend/src/secure-projection.ts)。消息锁、引用快照和摘要也要检查。不能为了让界面先显示而退回明文。

## 媒体

- [ImageFrame 与 ImageViewer](../../../../../packages/frontend/src/pages/chat-images.tsx) 处理列表、占位和查看。沿用[媒体调度器](../../../../../packages/frontend/src/media-scheduler.ts)和现有访问校验。对于需要访问票据的图片，先取得并校验票据，再按资源身份和变体读[加密缓存](../../../../../packages/frontend/src/media-cache.ts)。命中有效副本时不重复请求对象存储。多处显示同一资源时检查请求合并、离屏和最后一个订阅释放。
- 热缓存验收要查对象请求数。冷缓存验收看首帧和布局。账号切换后旧请求不能写入新账号的内容。
- 贴纸按包与资源标识区分。文本占位用于复制和降级，不能依据表情字符推断资源身份。混排检查文本、图片、GIF 和贴纸的相对顺序，单发和多张并排分别检查。

## 插件

[插件中心](../../../../../packages/frontend/src/plugins/center.tsx) 管理入口和状态，[PluginSurface](../../../../../packages/frontend/src/plugins/surface.tsx) 承载插件界面。检查贡献点、权限、主题和销毁流程。已有宿主能力由宿主提供。业务留在插件侧，不把某个内置插件的名字或判断写进外壳。

打开插件界面后切换主题、切走页面、撤销授权、停用插件。分别核对焦点、资源释放、旧回调和返回路径。涉及实际加载或跨版本升级时，按[验收技能](../../../clct-acceptance/SKILL.md)选择真实夹具。
