import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { ErrorBoundary } from './components/ErrorBoundary';
import { adoptFromFragment } from './utils/adopt';
import { appBasePath } from './utils/gatewayMode';
import './index.css';

const root = document.getElementById('root');

if (!root) {
  throw new Error('Root element not found');
}

// A screen sent to the gateway's new address adopts itself first (utils/adopt.ts). The app is
// imported only afterwards because its stores read the device credential when they are created;
// importing it eagerly would build them against the empty storage of the new origin.
void adoptFromFragment().then(async () => {
  const { App } = await import('./App');
  createRoot(root).render(
    <StrictMode>
      <ErrorBoundary>
        <BrowserRouter basename={appBasePath()}>
          <App />
        </BrowserRouter>
      </ErrorBoundary>
    </StrictMode>
  );
});
