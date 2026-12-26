# 动效

动效用于表达操作起点、内容层级和状态之间的连续性。相同交互在不同入口复用同一过渡实现。

| 场景 | 项目入口 | 生命周期 |
| --- | --- | --- |
| 菜单和局部预览 | [AppMenu、AppPopover](motion/flyouts.md) | Fluent 的定位和挂载周期 |
| 确认、表单和全屏预览 | [ConfirmDialog、AppDialog](motion/dialogs.md) | `onExited` |
| 导航和页面内容 | [PageTransition](motion/pages.md) | 当前访问记录对应的过渡 |
| 进出卡顿、闪空、回弹 | [定位问题](motion/diagnosis.md) | 在问题出现的阶段采样 |

**关闭时立即停止交互。退场结束前，不得手动清空、替换或卸载正在显示的内容。** 这个约定也适用于标题、图像、表单值、选中对象和滚动位置。

[AppThemeProvider](../../../../../packages/frontend/src/theme.tsx) 把减少动效偏好交给 `MotionBehaviourProvider`。自绘动效读 [prefersReducedMotion](../../../../../packages/frontend/src/motion.tsx)。跳过动画时也要完成清理、恢复焦点。正常模式和减少动效模式分别检查。
