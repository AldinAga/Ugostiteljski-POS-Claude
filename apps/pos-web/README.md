# @pos/pos-web

POS terminal touchscreen web application (Phase 0 skeleton).

React + Vite + TypeScript PWA aplikacija za touchscreen POS uređaje.

## Tech Stack

- **React 18** + **TypeScript**
- **Vite 5** sa **vite-plugin-pwa** (manifest + service worker)
- **React Router 6** za routing
- **Zustand** za state management
- **Axios** za API komunikaciju

## Setup

```bash
# instaliraj workspace dependencies sa roota monorepa
pnpm install

# kopiraj env template
cp .env.example .env

# pokreni dev server
pnpm dev
```

Dev server radi na `http://localhost:3000`.

## Env Variables

Vidi `.env.example` za sve dostupne varijable. Svi prefix-irani sa `VITE_` su dostupni u browser kodu.

## Struktura

```
src/
  main.tsx             # entry point
  App.tsx              # root komponenta + routing
  routes/              # page komponente (Login, Dashboard, Orders...)
  components/          # dijeljene komponente (Layout, TouchButton, ErrorBoundary)
  hooks/               # custom hooks (useTheme, useTouch)
  stores/              # Zustand storeovi (auth, modules)
  api/                 # API client
  utils/               # util funkcije i config
  styles/              # CSS (theme varijable, touch optimizacija)
```

## Build

```bash
pnpm build
```

Output u `dist/`. PWA manifest i service worker se generiraju automatski.
