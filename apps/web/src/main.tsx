import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/theme.css';
import './styles/controls.css';
import './styles/overlay.css';
import './styles/page-frame.css';
import './styles/notification-dot.css';
import { App } from './App';
import { restoreUiFontSize } from './lib/uiFontSize';
import { AppProvider } from './state/app-store';

restoreUiFontSize();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppProvider>
      <App />
    </AppProvider>
  </StrictMode>,
);
