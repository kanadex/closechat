# 响应式布局与断点

[Fluent 布局](https://fluent2.microsoft.design/layout)中的重排、缩放和渐进显示，分别适用于页面、媒体和次要命令。一次只改变受空间影响的部分。

| 空间由谁决定 | 项目中的例子 | 检查位置 |
| --- | --- | --- |
| 视口 | [布局偏好](../../../../../../packages/frontend/src/ui-preferences/layout.ts)的 `desktopLayout` 从 768px 起，控制使用该偏好的桌面分支 | 在 767 和 768 两侧进入和返回 |
| 页面外壳 | [AppShell](../../../../../../packages/frontend/src/ui.tsx) 的窄导航有自己的 720px 规则，设置正文在 600px 以内收紧边距 | 除手机外，也看中间宽度、折叠侧栏和页面放大 |
| 可调整分栏 | `usePaneResize` 和 `useLayoutPreference` | 拖到两端、键盘调整、重新进入。持久化宽度不能让当前窗口失去主操作 |
| 内容容器 | 设置组 `@container setting-group (max-width: 400px)` | 保持浏览器宽度不变，只收窄面板 |

断点只在相应宿主的布局范围内有效。不能依据设备名称选择布局。

## 可伸缩的文字列与固定操作区

把可变长度的列设为可收缩，保留两边的固定内容。下例适合左图、中间两行文字、右命令的列表项。

```tsx
const useStyles = makeStyles({
  row: {
    display: 'grid',
    gridTemplateColumns: 'auto minmax(0, 1fr) auto',
    alignItems: 'center',
    gap: tokens.spacingHorizontalS,
  },
  text: { minWidth: 0, overflowWrap: 'anywhere' },
});
```

若文字只剩一两个字宽，先允许右侧命令换到下一行。多个同类操作可以收进菜单。必要信息不随窗口变窄而消失。用键盘核对读取顺序，不能只在 CSS 中交换位置。

## 滚动区与可视区域

固定区和滚动区用 `auto minmax(0, 1fr)` 分轨。中间每个需要收缩的 Flex 子项都检查 `minHeight: 0`。只有实际滚动容器开启纵向滚动。虚拟键盘展开后，最后一项和确认按钮仍须完整可达。

设置侧栏与消息列表沿用同一拖动约定。1px 分隔线的上方是绝对定位的 9px 命中区。拖动区使用 `cursor: ew-resize` 和 `touch-action: none`，不额外占用布局宽度。外壳账户区与设置底部退出区共用 `accountBarHeight`，两侧边界应对齐。

虚拟键盘和输入面板交接时，区分布局视口缩小、视觉视口缩小及浏览器平移。可见矩形只计算一次。不得在已有调整上叠加键盘垫片或按设备比例猜高度。分别检查首次打开、反向中断、原生选图返回和硬件键盘。
