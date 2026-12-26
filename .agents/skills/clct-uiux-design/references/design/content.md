# 界面文案与辅助说明

先判断省略一段文字是否会改变用户的决定，或使用户无法完成操作。若会，保留在作出决定的位置。若仅在需要了解更多信息时才有价值，优先使用 ToolTip。控件本身已经表达的信息不再重复说明。

## 信息的归属

| 内容 | 位置 | 示例 |
| --- | --- | --- |
| 输入项名称 | `Field` 标签 | 验证器动态码 |
| 必须预先了解的条件 | 字段下方的 `hint` | 尚未绑定验证器时请留空 |
| 影响操作决定的后果 | 对话框正文或确认操作之前 | 邀请码只显示一次 |
| 无文字控件的名称 | `Tooltip relationship="label"` | 显示口令 |
| 已有名称的补充说明 | `Tooltip relationship="description"` | 导出范围包括所选日期内的全部页 |
| 可在当前字段修正的错误 | `validationMessage` | 两次输入的口令不一致 |
| 不影响后续操作的请求结果 | `useAppToast` | 保存失败及相应的恢复办法 |
| 必须作出选择才能继续的异常 | `BlockingErrorDialog` | 重新登录或返回 |

## ToolTip

CloseChat 使用 [Fluent UI 的 Tooltip](https://fluent2.microsoft.design/components/web/react/core/tooltip/usage)。提供名称与补充描述是两种不同用途。下面的按钮已有可访问名称“导出 CSV”，因此提示只解释导出范围。

```tsx
<Tooltip relationship="description" content="包含所选日期范围内的全部页">
  <Button appearance="secondary" onClick={exportDays}>导出 CSV</Button>
</Tooltip>
```

实际用例见[用户活跃](../../../../../packages/frontend/src/admin/activity.tsx)。只有图标的控件可参阅 [CredentialInput](../../../../../packages/frontend/src/ui.tsx)。提示应能由指针悬停和键盘聚焦触发。触屏用户无须触发提示也应能够完成操作。禁用原因若是恢复操作所必需的信息，应直接展示在控件附近。需要链接、按钮或可复制内容时，改用[气泡弹窗](motion/flyouts.md)。

## 登录、注册与首次引导

[认证页面](../../../../../packages/frontend/src/pages/auth.tsx)沿用 `AuthLayout` 的 400px 单列布局、主题切换入口和次级操作区。用 `Field` 与真实输入控件关联标签、必填状态和错误。输入限制以共享契约为准。用户名的取值范围、可修改次数和可见范围是不同的约定，仅在与当前选择相关的位置说明。

首次登记验证器须保留添加账号、取得密钥和校验动态码的完整步骤。手动配置参数可以按需展开。操作员必须核对的时区、配置项、版本和审计标识属于有效信息。不要在普通登录页解释密钥协商、传输格式或实现过程。

## 反馈

[反馈组件](../../../../../packages/frontend/src/feedback.tsx)提供统一的请求结果与阻断式错误提示。同一次失败只在最有利于恢复的位置解释一次。字段验证失败时保留其他输入。请求失败时先查已有错误映射，避免将原始异常、服务端堆栈或重复的通用说明展示给用户。
