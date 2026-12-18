# 调色板

打开设置中的个性化，在强调色一栏选择色板。海洋蓝使用 Fluent 默认主题。其他色板按当前明暗模式生成色阶，选择后立即生效。色块界面由插件自己的 HTML、CSS 与脚本提供，在宿主隔离框架内运行；`src/client.ts` 负责配色与 16 级色阶，宿主只消费校验后的主题结果。

## 界面协议

`ui/accent/index.html` 通过构建器把本地样式的脚本内联进安装包。页面使用 `window.closechat.theme` 读取当前强调色与可用项，选择时调用 `theme.setAccent`；宿主只接受带本插件标识的色板项。主题变化通过 `onChange` 推送，高度通过 `resize` 通知宿主。页面没有网络访问、父页面 DOM 或存储凭据，CSP 在运行时由宿主注入。

## 本地偏好

选择保存在此浏览器的 closechat.accent。停用后立即恢复默认色，不删除原来的选择。再次启用时恢复。浅色、深色与跟随系统由宿主独立管理。

## 权限

只贡献本机色板，不读取会话、账号、密钥或附件。浏览器禁止存储时，选择仅在当前页面有效。


## 独立开发

入口为 `src/client.ts`，导出 activate。调色板根据清单生成 16 级品牌色阶，80 级保持原色。界面入口为 `ui/accent/index.html`，支持键盘操作并适配窄屏。导出后在工程内执行以下命令。

- `pnpm install` 安装本地 SDK 和编译器。
- `pnpm run check` 进行类型检查、打包与色阶测试。
- `pnpm run dev` 监听改动，产物为 dist/closechat.plugin.ccplug。
- `pnpm run debug` 通过 Node Inspector 在自己的测试中设置断点。

开发独立分支时请先用自己的反向域名标识修改清单。内置标识受保护，外部包不能覆盖内置插件。
