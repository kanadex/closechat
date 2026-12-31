/*
 * 用户反馈的统一出口：请求级失败进入 Fluent Toaster，需要用户做决定的失败进入对话框，
 * 字段错误留在 Field。错误码映射只在这里和 api.ts 维护，页面不直接显示服务端原文。
 */
import { createContext, useCallback, useContext, useId, useMemo, type ReactNode } from 'react';
import {
  Button, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle,
  Toast, ToastBody, ToastTitle, Toaster, useToastController, type ToastIntent,
} from '@fluentui/react-components';
import { AppDialog } from './surface-motion.tsx';
import { describeError } from './api.ts';

interface ToastValue {
  notify: (intent: ToastIntent, title: string, body?: string) => void;
  error: (title: string, error: unknown) => void;
  success: (title: string, body?: string) => void;
}

const ToastContext = createContext<ToastValue | null>(null);

export function AppToastProvider({ children }: { children: ReactNode }) {
  const rawId = useId();
  const toasterId = 'closechat-toast-' + rawId.replace(/[^a-zA-Z0-9_-]/g, '');
  const { dispatchToast } = useToastController(toasterId);
  const notify = useCallback<ToastValue['notify']>((intent, title, body) => {
    dispatchToast(
      <Toast><ToastTitle>{title}</ToastTitle>{body ? <ToastBody>{body}</ToastBody> : null}</Toast>,
      { intent, timeout: intent === 'error' ? 6000 : 3600 },
    );
  }, [dispatchToast]);
  const value = useMemo<ToastValue>(() => ({
    notify,
    error: (title, error) => notify('error', title, describeError(error)),
    success: (title, body) => notify('success', title, body),
  }), [notify]);
  return <ToastContext.Provider value={value}>{children}<Toaster toasterId={toasterId} position="top-end" /></ToastContext.Provider>;
}

export function useAppToast(): ToastValue {
  const value = useContext(ToastContext);
  if (!value) throw new Error('useAppToast 必须在 AppToastProvider 内使用');
  return value;
}

export function useCopyText() {
  const toast = useAppToast();
  return async (value:string,label:string) => {
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      // A LAN HTTP page may have no Clipboard API. Keep the caller's keyboard focus.
      const previous = document.activeElement;
      const area = document.createElement('textarea');
      area.value = value;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      try {
        area.select();
        if (!document.execCommand('copy')) throw new Error();
      } catch {
        toast.notify('error','复制失败','浏览器未授予剪贴板权限，请选中文本后手动复制。');
        return;
      } finally {
        area.remove();
        if (previous instanceof HTMLElement) previous.focus({preventScroll:true});
      }
    }
    toast.success('已复制'+label);
  };
}

export function BlockingErrorDialog({ open, title, message, actionLabel = '知道了', onClose, onAction }: {
  open: boolean; title: string; message: string; actionLabel?: string; onClose: () => void; onAction?: () => void;
}) {
  return <AppDialog open={open} onOpenChange={(_, data) => { if (!data.open) onClose(); }}>
    <DialogSurface>
      <DialogBody>
        <DialogTitle>{title}</DialogTitle>
        <DialogContent>{message}</DialogContent>
        <DialogActions><Button appearance="primary" onClick={onAction ?? onClose}>{actionLabel}</Button></DialogActions>
      </DialogBody>
    </DialogSurface>
  </AppDialog>;
}
