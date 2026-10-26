import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { ErrorBoundary } from './components/ErrorBoundary';
import { adoptFromFragment } from './utils/adopt';
import { appBasePath } from './utils/gatewayMode';
import { adoptLegacyCredentialOnLoad } from './utils/legacyCredential';
import './index.css';

const root = document.getElementById('root');

if (!root) {
  throw new Error('Root element not found');
}

// Before anything reads the device credential: a credential an older bundle left under the keys
// it shared with the till is taken only if the gateway says it is a kitchen screen's
// (utils/legacyCredential.ts). Then a screen sent to the gateway's new address adopts itself
// (utils/adopt.ts). The app is imported only afterwards because its stores read the device
// credential when they are created; importing it eagerly would build them against storage that
// is about to change.
void adoptLegacyCredentialOnLoad()
  .then(() => adoptFromFragment())
  .then(async () => {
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
