# 颜色与状态

[Fluent 2 色彩](https://fluent2.microsoft.design/color)将颜色与用途关联。取值从 `@fluentui/react-components` 的 `tokens` 读取。

| 用途 | 主题令牌与组件约定 |
| --- | --- |
| 设置卡片 | `colorNeutralBackground2` 配 `colorNeutralStroke3`。悬停、按下分别取同层的 `Hover` 和 `Pressed` |
| 文字 | 名称用 `colorNeutralForeground1`，说明用次级前景色。可用说明不能套禁用样式 |
| 当前选择 | 用控件的选中状态，保留选中标志和语义。按下与选中分别处理 |
| 在线、离线、未知 | 用带文字的 `Badge`，可查[设备卡片](../../../../../../packages/frontend/src/login-device-list.tsx)。状态未知时不得显示为离线 |
| 危险操作 | 用删除或移除图标、明确的动作名和危险色。确认按钮沿用 `ConfirmDialog` 的危险样式 |

强调色可由插件提供。不要从当前截图吸取品牌色，也不要把成功和品牌色绑定。需要 Canvas 颜色时，从 [useFluentTheme](../../../../../../packages/frontend/src/theme.tsx) 读取实际主题值，主题改变后重画。CSS 中继续用令牌。

**核对**　浮层打开时切换明暗主题及强调色。观察触发器、浮层背景、输入框、选中项和焦点。若只有浮层不变，查它挂在哪个 Provider 下，再查局部样式。
