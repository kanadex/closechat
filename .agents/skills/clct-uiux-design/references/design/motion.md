# 动效

动效用于表达操作起点、内容层级和状态之间的连续性。相同交互在不同入口复用同一过渡实现。

| 场景 | 项目入口 | 生命周期 |
| --- | --- | --- |
| 菜单和局部预览 | [AppMenu、AppPopover](motion/flyouts.md) | Fluent 的定位和挂载周期 |
| 确认、表单和全屏预览 | [ConfirmDialog、AppDialog](motion/dialogs.md) | `onExited` |
| 导航和页面内容 | [PageTransition](motion/pages.md) | 当前访问记录对应的过渡 |
| 分类和详情展开 | [AppDisclosure、AppCollapse](../../../../../packages/frontend/src/surface-motion.tsx) | Fluent AccordionPanel 持有进退场 |
| 进出卡顿、闪空、回弹 | [定位问题](motion/diagnosis.md) | 在问题出现的阶段采样 |

**关闭时立即停止交互。退场结束前，不得手动清空、替换或卸载正在显示的内容。** 这个约定也适用于标题、图像、表单值、选中对象和滚动位置。

[AppThemeProvider](../../../../../packages/frontend/src/theme.tsx) 把减少动效偏好交给 `MotionBehaviourProvider`。自绘动效读 [prefersReducedMotion](../../../../../packages/frontend/src/motion.tsx)。跳过动画时也要完成清理、恢复焦点。正常模式和减少动效模式分别检查。

## 折叠区

使用 [Fluent Accordion](https://fluent2.microsoft.design/components/web/react/core/accordion/usage) 组合章节。独立详情通过 `AppDisclosure` 传入标题、内容和初始展开状态。多分组导航使用受控的 `Accordion`、`AccordionHeader` 和 `AppAccordionPanel`，统一使用[右侧折叠箭头](style/icons.md)。工具栏和进度行已有独立触发器时用 `AppCollapse`，保留触发器的 `aria-expanded`、`aria-controls`、面板标识及命名关系。

本项目依赖的 AccordionPanel 提供 Collapse 动效。让库处理高度、快速反向、退场卸载与系统减少动态效果偏好。不要在关闭时以条件渲染直接移除面板，不为每页分别维护计时器。面板内有横向表格时仅表格视口横滚。整个侧栏宽度变化继续使用外壳的列宽过渡，避免内容高度与外壳宽度相互驱动。

验收时用鼠标和键盘切换，观察开合两个方向。检查箭头位置、可访问状态、关闭后的焦点、重开后的内容以及相邻区块是否可独立操作。常规模式采样真实高度动效，减少动态效果模式验证无等待仍能完成切换。参考[管理端浏览器夹具](../../../../../scripts/check-browser-fixture.mjs)。

## 桌面侧栏宽度

聊天与管理侧栏共用[外壳样式](../../../../../packages/frontend/src/ui.tsx)。收放时保留同一组链接、图标、账户和切换按钮。由外壳过渡列宽，同时调整图标缩进和角标位置。图标、头像、顶栏和导航行保留尺寸。名称始终单行，空间不足时在文字容器裁切。收起先淡出文字，展开留出空间后再显现。隐藏的分组标题应退出焦点顺序，恢复宽度时沿用原来的分组选择。

分别从展开和收起状态进入，用连续点击在中途反向，再切换到窄屏抽屉。用浏览器夹具逐帧检查图标尺寸、行高、顶栏高度、文字行数和链接节点身份。允许图标随层级缩进平滑移动，不得压扁、跳行、遮住角标或产生横向滚动。减少动态效果时直接到达同一终态。
