# 菜单与气泡弹窗

一组命令用 `AppMenu`。预览、搜索、组合选择用 [AppPopover](../../../../../../packages/frontend/src/surface-motion.tsx)。流程需要明确答复时，改用[对话框](dialogs.md)。

## 触发范围与锚点

扩大点击范围是为了方便操作。把宽达整行的矩形也交给浮层定位，用户就会看到气泡从两列文字之间展开。改变窗口宽度，展开位置还会跟着行中心移动。**整行可点击，绝不构成用整行定位的理由。**

当且仅当控件本身就是用户所见的局部操作入口时，才可直接以触发器为锚点，例如下文的“浏览”按钮。**严禁将整条列表项、通栏按钮或卡片作为局部浮层的定位目标或动效起点。** 若行尾已有箭头，应以箭头的实际边界为准。不得把点击坐标、行中心或按行宽推算出的偏移量当作箭头位置。

以[关于页的诊断信息](../../../../../../packages/frontend/src/diagnostics.tsx)为例。整行只提供一个可聚焦的按钮。点击图标、标题、留白、箭头，或按 Enter、空格，均应从同一个箭头展开。不要为箭头再套一个按钮，也不要把整行的点击范围缩到箭头大小。

```tsx
const trigger = useRef<HTMLButtonElement>(null);
const anchor = useRef<HTMLSpanElement>(null);

<AppPopover open={open} anchorRef={anchor} onOpenChange={(_, data) => setOpen(data.open)}
  positioning={{ position: 'above', align: 'end', offset: 8, autoSize: 'height' }}>
  <SettingRow title="查看诊断信息" popover={{ trigger, anchor }} />
  <PopoverSurface aria-label="诊断信息">{children}</PopoverSurface>
</AppPopover>
```

`trigger` 负责激活、展开状态和回焦。`anchor` 同时用于 Fluent 定位和进退场变换。只改对齐方向会让浮层仍从整行缩放，只改动画原点则会让浮层停在错误的位置。两者缺一不可。

验收时固定行尾，向左拉宽该行。若箭头未动、可用空间不变，浮层的展开位置也应不变。分别在行首和行尾激活，再用键盘复测。核对动画首帧、停靠位置、退场去向与关闭后的焦点。窄屏受视口约束时允许 Fluent 翻转或平移浮层，仍须保留同一锚点。

## 紧凑按钮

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
