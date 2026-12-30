# 设置与导航

新建子页，先从地址直接进入，再从设置主页逐层进入。两条路径应得到同一标题、选中项和正文。

1. 在 [route-path.ts](../../../../../../packages/frontend/src/route-path.ts) 核对 `SettingsSection` 和路径解析，具体路径优先于父路径。
2. 在 [SettingsPage](../../../../../../packages/frontend/src/pages/settings.tsx) 核对导航选中、正文分支和 `PageTransition` 的页面标识。管理入口另走 [AdminShell](../../../../../../packages/frontend/src/admin/admin-shell.tsx)。
3. 沿用 [消息设置](../../../../../../packages/frontend/src/pages/message-settings.tsx) 的页面骨架。

```tsx
<PageHeader title="消息" ancestors={[{ label: '设置', to: '/settings' }]} />
<SettingsBody data-message-settings>
  <SettingsGroup title="聊天记录" rows>
    <SettingRow to="/settings/messages/trash" icon={<DeleteRegular />}
      title="消息回收站" hint="按会话和日期查看、恢复已删除的消息" />
  </SettingsGroup>
</SettingsBody>
```

## 选择分组

先对照同一入口的历史版本。独立验证页应保留原有的身份图标、标题、居中窄表单和主次操作。分组用来表达一组并列设置，不给独立表单再套列表卡片。

| 需求 | 项目中的用例 | 结构 |
| --- | --- | --- |
| 并列的导航项、设置项 | 资料与账户下的“设备”“隐私” | `SettingsGroup rows` 配 `SettingRow`。内边距、分隔线和交互反馈由行提供 |
| 成组的编辑字段、说明和预览 | 账户资料、服务器公钥指纹 | 普通 `SettingsGroup`。由组提供内容边距，不嵌套同样的外框 |
| 可筛选或跨页的对象集合 | 登录设备、缓存内容、消息回收站 | 标题和工具栏沿用页面约定，主体复用对应的领域列表 |

参见[现有设置页](../../../../../../packages/frontend/src/pages/settings.tsx)。桌面正文水平居中并限制最大宽度，窄屏保留祖先导航。带标签的字段和按钮放在同一可换行的工具栏中，按底边对齐，控件高度一致。不要给单个按钮添加补偿边距。

## 设置行的交互范围

- **进入子页**　用 `to`，整行可点击。此分支只渲染图标、标题、说明和右箭头，不渲染 `children`。首尾圆角跟组走。行式组传 `rows`，别给整组再补一圈内边距。
- **长选项和说明**　参照[消息设置](../../../../../../packages/frontend/src/pages/message-settings.tsx)的 `SettingRow stack` 和 `ChoiceMenu`。插件界面对应 [SDK](../../../../../../plugins/sdk/ui.mjs) 的 `Row stack` 和 `Choice`。把说明放在该行的 `hint`，窄屏检查选择器换行、最长选项和选中标记。
- **修改开关**　右侧放有名称的 `Switch`。不要给父级再绑一次切换，避免冒泡后改两次。
- **预览和管理并存**　用 `onPreview` 和独立的右侧命令。标题、数量和封面属于同一预览区。不得把按钮放在链接内。长控件可用 `stack` 在窄组中换行。
- **桌面弹出，手机进入子页**　见[热门表情](../../../../../../packages/frontend/src/pages/sticker-settings.tsx)。桌面右侧放标准按钮，手机整行可进。复用同一列表和操作，分别验证点击外部和返回手势。

### 预览区与独立命令

[贴纸包列表](../../../../../../packages/frontend/src/pages/sticker-settings.tsx)将封面放在 `icon`，名称放在 `title`，数量放在 `hint`。整行使用稳定的包标识。更多菜单和预览按钮互为同级，不能相互嵌套。

```tsx
<SettingRow name={pack.id} title={pack.title} hint={countLabel}
  icon={cover} onPreview={() => select(pack)}>
  <AppMenu>
    <MenuTrigger disableButtonEnhancement>
      <Button appearance="subtle" icon={<MoreVerticalRegular />}
        aria-label={pack.title + '的更多操作'} />
    </MenuTrigger>
    <MenuPopover>
      <MenuList>
        <MenuItem onClick={() => archive(pack.id)}>归档</MenuItem>
      </MenuList>
    </MenuPopover>
  </AppMenu>
</SettingRow>
```

## 验收

按住行的左边缘，再按住右边缘。两个位置的反馈都应铺满可点区域。最后只点右侧更多按钮，预览不应同时打开。
