# 控件选择与组合

优先采用[共用控件](../../../../../packages/frontend/src/ui.tsx)和[浮层封装](../../../../../packages/frontend/src/surface-motion.tsx)。组合控件前，核对[当前依赖版本](../../../../../packages/frontend/package.json)支持的属性及 [Fluent React](https://fluent2.microsoft.design/components/web/react/) 的交互约定。

| 操作意图 | 组件 | 交互要求 |
| --- | --- | --- |
| 导航至其他页面 | `Link`、`SettingRow to` | 键盘进入、地址直达、返回位置 |
| 打开详情浮层 | `AppPopover` 与 `SettingRow popover` | 整行接收点击和键盘操作，[行尾箭头](motion/flyouts.md)同时决定浮层位置与动效起点。关闭后焦点回到该行 |
| 打开外部资源 | `SettingRow href` 或正文中的链接 | 行只有一个目标时可整行跳转。需复制地址或保留多项署名时用独立链接，禁止嵌套可交互控件 |
| 切换同一范围中的视图 | `TabList`、`Tab` | 当前项可见，方向键可切换，面板有名称 |
| 切换立即生效的二值设置 | `Switch` | 区分尚未读取和关闭，失败后恢复可确认的值 |
| 从有限选项中单选 | `ChoiceMenu` | 标签与业务值分开，长名称可辨，保留选中标志 |
| 对同一对象执行命令 | `AppMenu` | 每条命令属于当前对象，禁用项不能执行 |
| 查看局部预览或就地选择 | `AppPopover` | [定位、关闭与回焦](motion/flyouts.md) |
| 执行需要确认的操作 | `ConfirmDialog` | 对象、后果、取消和忙态 |
| 在当前上下文内填写表单 | `AppDialog` 和 `Field` | [表单反馈](content.md)和[退场保留](motion/dialogs.md) |
| 浏览大量记录 | [领域列表或 AdminDataTable](layout/lists.md) | 读写权限和空结果 |

主操作用 `primary`，次操作用 `secondary`。用动作命名，例如“恢复贴纸包”。独立文字按钮要有明确的按钮外观。图标按钮见[图标与命令](style/icons.md)。

## 加载、空状态与操作反馈

首次进入且没有内容时，可用 `PageSpinner` 或 `LoadingState`。列表刷新保留上一次可用数据，注明旧数据的条件。已知尺寸的媒体按原位骨架过渡，不把提示段落挤进每张缩略图。

空列表用 `EmptyState`。筛选无结果时保留清空条件的入口。加载失败用 `ErrorState` 给出恢复动作。写入成功后核对权威状态，避免 Toast 已提示成功，列表却还停在旧值。
