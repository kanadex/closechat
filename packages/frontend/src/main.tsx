/*
 * Mounts the chat application. The theme provider owns light, dark and system modes;
 * the document title and route progress follow whichever page is active.
 */
import React from 'react';
import { createRoot } from 'react-dom/client';
import { AppThemeProvider } from './theme.tsx';
import { AppToastProvider } from './feedback.tsx';
import { App } from './app.tsx';
import './styles.css';
import { EP } from '@closechat/shared/endpoints';
import { initializeTelemetry } from './telemetry.ts';

initializeTelemetry('chat-web',EP.telemetry);

const container = document.getElementById('root');
if (!container) throw new Error('Root element missing');
createRoot(container).render(
  <React.StrictMode>
    <AppThemeProvider>
      <AppToastProvider><App /></AppToastProvider>
    </AppThemeProvider>
  </React.StrictMode>,
);
