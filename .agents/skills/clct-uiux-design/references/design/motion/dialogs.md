# 对话框

仅需向用户说明操作后果并请求确认时，使用 [ConfirmDialog](../../../../../../packages/frontend/src/ui.tsx)。需要用户填写表单或预览内容时，组合 [AppDialog](../../../../../../packages/frontend/src/surface-motion.tsx) 和 [Fluent Dialog](https://fluent2.microsoft.design/components/web/react/core/dialog/usage)。

插件交互与操作授权共用 [InteractionDialog](../../../../../../packages/frontend/src/plugins/interaction-dialog.tsx)。由调用方提供标题、后果和允许使用的验证方式。分别核对已登记、可添加和受限三种情况。打开设置时先取消原操作，返回时不得自动提交。

## 交互状态与展示内容的生命周期

关闭请求终止本次交互，退场完成后才能释放本次展示所需的内容。两个状态分别由 `target` 与 `useDialogContent` 返回的 `content` 表达。

| 阶段 | 可操作的对象 | 展示内容及释放条件 |
| --- | --- | --- |
| 打开 A | 当前目标 A，提交中禁用 | A 的标题、正文和动作 |
| 关闭 A | 无。取消本次订阅，忽略已失效的请求结果 | 保留最后可见的 A，表面不可交互 |
| 退场结束 | 无 | `onExited` 释放本次展示数据 |
| A 退场中打开 B | 仅 B | B 的初始内容。A 的结束回调不得释放 B 的展示数据 |

`useDialogContent` 接收稳定的展示对象。新建对象应在选中时或通过 `useMemo` 构造，不要在每次渲染中传入新字面量。口令、动态码和一次性密钥不得放进快照、路由或日志。

```tsx
const { content, onExited } = useDialogContent(target);
return (
  <AppDialog open={target !== null} onExited={onExited}
    onOpenChange={(_, data) => { if (!data.open && target && !busy) close(); }}>
    <DialogSurface ref={(node: HTMLDivElement | null) => {
      if (node) node.inert = !target;
    }}>
      <DialogBody>
        <DialogTitle>{content?.title}</DialogTitle>
        <DialogContent>{content?.description}</DialogContent>
        <DialogActions>
          <Button disabled={busy} onClick={close}>取消</Button>
          <Button appearance="primary" disabled={!target || busy}
            onClick={() => { if (target && !busy) save(target.id); }}>保存</Button>
        </DialogActions>
      </DialogBody>
    </DialogSurface>
  </AppDialog>
);
```

校验反馈与输入状态由表单维护。切换对象时按稳定的请求标识隔离，迟到的成功、失败和清理只处理原请求。

`AppDialog` 从触发位置缩放并淡入淡出。保留现有 `installSurfaceOrigin` 和 `dialogMotion`。不得用 `open && <AppDialog>`、关闭时改 key 或靠 250ms 定时器模拟完成。图片预览需同时保留对象 URL 和播放器，见 [ImageViewer](../../../../../../packages/frontend/src/pages/chat-images.tsx)。
