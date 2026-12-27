---
name: clct-uiux-design
description: >-
  在 CloseChat 中新增或调整界面，且需要自行决定布局、控件组合、视觉样式或交互时使用。
  已有部分设计参考时，仅对尚未规定的部分应用此技能。
---

# CloseChat（clct）项目级 UI/UX 设计规范

CloseChat 的界面基于 Fluent 2，使用 React、TypeScript 和 Fluent UI React v9。用户提供的设计参考优先。

## 遵循 Fluent 2 规范

按当前任务选择参考资料。

- [设计原则](references/design/design-principles.md)涵盖颜色、层级、形状、材质、排版和图标。
- 调整页面或容器布局时，参阅[响应式布局与断点](references/design/layout/responsive-design.md)和[列表与滚动](references/design/layout/lists.md)。
- 设计状态变化、页面切换或浮层时，参阅[动效](references/design/motion.md)与[无障碍交互](references/design/accessibility.md)。

采用示例中的控件、属性或主题资源前，核对[项目当前引用的版本](../../../packages/frontend/package.json)。

## 复用现有组件

先找应用中最接近的页面或控件，沿用其 TSX 结构、样式和主题资源。例如，[消息设置页](../../../packages/frontend/src/pages/message-settings.tsx)用 `SettingsGroup` 组合相关设置，用 `SettingRow` 呈现单项设置。

已有界面只调整需求涉及的部分。改动专用列表前，对照现有实现和维护者给出的效果，确认头像、文字层级、行尾标志与可点击范围。**禁止用通用图标代替有明确身份的项目、作者或模型标志。** 详见[图标与命令](references/design/style/icons.md)。

优先使用项目或 Fluent UI 已有的[控件](references/design/controls.md)。单个控件无法满足需求时，先尝试组合已有控件。仅在组合仍无法表达所需行为时实现新控件。

- 管理端与聊天端共用导航、角标与设置页规范。待处理数量统一用 [NavigationBadge](../../../packages/frontend/src/ui.tsx)，沿用消息侧栏的品牌色、小号尺寸、折叠定位和 99+ 上限。导航中只提示数量或检查失败，具体风险在对应页面说明。核查展开侧栏、折叠侧栏、移动端入口和抽屉内的显示与清除。
- 折叠区的图标和动画遵循[折叠指示与导航](references/design/style/icons.md#折叠指示与导航)与[开合动效](references/design/motion.md#折叠区)。管理侧栏、业务库和插件数据库使用 Fluent 线形箭头，靠标题行右侧对齐。禁止使用原生实心三角或文本字符模拟方向。
- 设置页沿用[设置列表与导航](references/design/layout.md)的分组、按下反馈和返回行为。
- 同一份数据、一起保存的设置共用一次读取和页面级加载状态。收到结果再显示整组控件，读取失败才提供重试。热力图按日期、聊天记录和会话列表按页独立读取时，保留相应的局部加载反馈。
- 搜索结果中的查找入口沿用相邻分组的标题、分隔线、行宽和缩进。关键词过长时只在列表中省略。验收时点行尾空白处，再用键盘进入查找，核对完整关键词和返回位置。
- **页面滚动条必须贴合所属窗格的右边界。严禁用内容列的最大宽度限制页面滚动区。** 分栏、窄屏和局部滚动的判据见[列表与滚动](references/design/layout/lists.md)。
- 菜单、气泡弹窗和对话框分别使用 `AppMenu`、`AppPopover` 和 `AppDialog`。**禁止在退场动画结束前手动清空或卸载弹窗内容。**
- **严禁把整行列表、整张卡片或整条工具栏当作局部浮层的锚点。** 整行可以响应操作，浮层仍须从指示该操作的图标或按钮展开。参见[触发范围与锚点](references/design/motion/flyouts.md)。
- 聊天、媒体与插件界面复用[宿主提供的能力](references/design/host.md)。精简界面时保留已有功能和交互。
- **插件系统是 CloseChat 的核心能力，调整宿主界面时须保留插件的扩展入口、权限边界和交互反馈。**

## 少即是多

界面上仅应该包含用户真正关心的内容。遵循以下原则：

- 界面文案应该面向用户，不应出现用户无需关心的内部细节和实现注释。
- 当且仅当界面的操作方法和预期效果不能直接从界面内容看出时，才添加说明文本。如果说明内容仅作为补充，优先添加到 ToolTip 中。
- 除非用户明确要求，不要添加标语。
- 不要添加只有装饰作用的文字。

CloseChat 禁止使用 `·` 分隔界面信息。字段间的关系由布局和控件语义表达。有关 ToolTip 的用法，参见[文案、提示与表单](references/design/content.md)。
