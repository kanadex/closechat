# 菜单与气泡弹窗

一组命令用 `AppMenu`。预览、搜索、组合选择用 [AppPopover](../../../../../../packages/frontend/src/surface-motion.tsx)。流程需要明确答复时，改用[对话框](dialogs.md)。

## 触发器与锚点

[热门表情](../../../../../../packages/frontend/src/pages/sticker-settings.tsx) 的桌面入口可缩成以下结构。

```tsx
<AppPopover open={open} onOpenChange={(_, data) => setOpen(data.open)}
  positioning={{ position: 'after', align: 'end', offset: 8, autoSize: 'height' }}>
  <PopoverTrigger disableButtonEnhancement>
    <Button appearance="secondary">浏览</Button>
  </PopoverTrigger>
  <PopoverSurface aria-label="热门表情">
    <PopularList popup />
  </PopoverSurface>
</AppPopover>
```

触发器直接接收 ref 和事件。使用 Fluent 按钮时传 `disableButtonEnhancement`。列表提供自己的滚动区域。菜单同理，组合 `MenuTrigger`、`MenuPopover` 和 `MenuList`，不要用若干行可点击文字模拟键盘菜单。

## 定位与变换的合成

定位由 Fluent 计算。项目封装捕获触发器矩形，根据真实落点计算起点。移动变换用 `composite: "add"` 叠加，以保留定位。不要给定位节点另写会覆盖它的 `transform`，也不要假定菜单永远向下展开。

当前进场位移用 240ms，透明度用 140ms。退场分别用 160ms 和 100ms。它们由 `popoverMotion` 统一声明。**透明度先结束，不能用它的结束事件清空列表。** 关闭只改 `open`，保留子树给控件完成退场。临时搜索值可放在随表面卸载的子组件中。

## 触摸与键盘

触发器处于 `aria-expanded="true"` 时保留展开反馈。在无悬停设备上，关闭后清除残留的悬停样式。不能通过全局清空按下样式处理。切换标签、再次打开和滚动取消后，检查前一个按钮是否仍处于高亮状态。

把按钮放在窗口四角再试。方向翻转后仍从按钮进入，外部点击和 Esc 能关闭，触摸滚动不误选。交互细节见 [Fluent Popover](https://fluent2.microsoft.design/components/web/react/core/popover/usage)。
