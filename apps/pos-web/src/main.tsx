import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { adoptFromFragment } from './utils/adopt';
import './styles/index.css';

// A till sent to the gateway's new address adopts itself first (utils/adopt.ts). The app is
// imported only afterwards because its stores read the device credential when they are created;
// importing it eagerly would build them against the empty storage of the new origin.
void adoptFromFragment().then(async () => {
  const { App } = await import('./App');
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>
  );
});
