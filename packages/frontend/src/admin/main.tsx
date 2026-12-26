/*
 * Mounts the administration console on its own origin. It shares theme and layout
 * primitives with the chat client but never the chat stores, routes or socket.
 */
import React from 'react';
import { createRoot } from 'react-dom/client';
import { AppThemeProvider } from '../theme.tsx';
import { AdminApp } from './admin-app.tsx';
import { AppToastProvider } from '../feedback.tsx';
import '../styles.css';
import { ADMIN_EP } from '@closechat/shared/admin';
import { initializeTelemetry } from '../telemetry.ts';

initializeTelemetry('admin-web',ADMIN_EP.telemetry);

const container = document.getElementById('root');
if (!container) throw new Error('Root element missing');
createRoot(container).render(
  <React.StrictMode>
    <AppThemeProvider>
      <AppToastProvider><AdminApp /></AppToastProvider>
    </AppThemeProvider>
  </React.StrictMode>,
);
