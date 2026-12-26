# 排版

沿用 [Fluent 2 字体层级](https://fluent2.microsoft.design/typography) 和[项目字体栈](../../../../../../packages/frontend/src/styles.css)。标题层次由 HTML 语义表达，视觉大小由所在组件决定。

| 内容 | 做法 |
| --- | --- |
| 页面标题 | 用 `PageHeader`。需要表达父子关系时传 `ancestors`，不在正文复写整条路径 |
| 设置组标题 | 由 `SettingsGroup` 生成。当前样式配对 `fontSizeBase400` 与 `lineHeightBase400`，字重 `fontWeightSemibold` |
| 名称与说明 | 名称起点对齐，说明换行时仍从文字列开始。别让第二行掉到图标下面 |
| 经常变化的数字 | 同列单位一致，使用 `fontVariantNumeric: 'tabular-nums'` 减少跳动。缺测、零和未知要能分辨 |
| 地址、文件名、标识符 | 允许文字列收缩和 `overflowWrap: 'anywhere'`。核对或复制时要能取得完整值 |

多项元数据用有间距的兄弟元素，成对信息用 `dl/dt/dd`，列数据用表格。不要把几个字段拼成一行再用空格凑对齐。

**检查**　用中英文混合名、完整 IPv6 和跨年的时间，放大文字后检查。若字形被裁，先查固定高度和行高。若按钮被挤出屏幕，先查文字所在 Grid 轨道的最小值。
