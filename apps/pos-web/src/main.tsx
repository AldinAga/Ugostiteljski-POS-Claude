import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { adoptFromFragment } from './utils/adopt';
import { adoptLegacyCredentialOnLoad } from './utils/legacyCredential';
import './styles/index.css';

// Before anything reads the device credential: a credential an older bundle left under the keys
// it shared with the kitchen screen is taken only if the gateway says it is a till's
// (utils/legacyCredential.ts). Then a till sent to the gateway's new address adopts itself
// (utils/adopt.ts). The app is imported only afterwards because its stores read the device
// credential when they are created; importing it eagerly would build them against storage that
// is about to change.
void adoptLegacyCredentialOnLoad()
  .then(() => adoptFromFragment())
  .then(async () => {
    const { App } = await import('./App');
    createRoot(document.getElementById('root')!).render(
      <StrictMode>
        <App />
      </StrictMode>
    );
  });
