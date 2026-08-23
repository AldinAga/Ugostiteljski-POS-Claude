# ADR-0006: React + Vite PWA for POS/KDS

## Status

Accepted

## Date

2026-08-10

## Owners

- Technical Lead
- Frontend Team

## Context

The POS (Point of Sale) and KDS (Kitchen Display System) are the primary user-facing applications in the Ugostiteljski POS system. They are used by:

- **Waiters**: Taking orders, modifying orders, processing payments
- **Kitchen staff**: Viewing orders, marking items as prepared
- **Managers**: Overseeing operations, handling exceptions

Requirements:

- **Offline-first**: Must work without internet, sync when connected
- **Touch-optimized**: Designed for tablets and touch screens
- **Real-time updates**: Order changes reflect immediately on KDS
- **Fast and responsive**: Sub-100ms UI response time
- **Cross-platform**: Works on Windows, macOS, Linux tablets, and iPads
- **Installable**: Can be installed on devices without app stores
- **Hardware integration**: Receipt printers, cash drawers, payment terminals

## Decision

We will use **React** with **Vite** as a **Progressive Web App (PWA)** for both POS and KDS applications.

### Technology Stack

| Component        | Choice                         | Version |
| ---------------- | ------------------------------ | ------- |
| Framework        | React                          | 18+     |
| Build tool       | Vite                           | 5+      |
| Language         | TypeScript                     | 5+      |
| State management | Zustand                        | 4+      |
| Routing          | React Router                   | 6+      |
| UI Components    | Custom + Headless UI           | -       |
| Styling          | Tailwind CSS                   | 3+      |
| PWA              | Vite PWA plugin                | -       |
| i18n             | react-i18next                  | 14+     |
| Testing          | Vitest + React Testing Library | -       |
| E2E Testing      | Playwright                     | -       |

### Project Structure

```
apps/pos-pwa/
  src/
    main.tsx
    App.tsx
    pages/
      Tables.tsx
      Order.tsx
      Payment.tsx
      Settings.tsx
    components/
      layout/
      orders/
      menu/
      payment/
    stores/
      useOrderStore.ts
      useTableStore.ts
    hooks/
    services/
      api.ts
      sync.ts
      offline.ts
    utils/
    i18n/
  public/
    manifest.json
    icons/
  vite.config.ts
  tailwind.config.js

apps/kds-pwa/
  src/
    main.tsx
    App.tsx
    pages/
      Kitchen.tsx
      Orders.tsx
    components/
    stores/
    hooks/
  vite.config.ts
```

### PWA Configuration

**vite.config.ts**:

```typescript
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['favicon.ico', 'robots.txt', 'icons/*.png'],
      manifest: {
        name: 'Ugostiteljski POS',
        short_name: 'POS',
        description: 'Point of Sale for restaurants',
        theme_color: '#1e40af',
        background_color: '#ffffff',
        display: 'standalone',
        orientation: 'any',
        icons: [
          {
            src: 'icons/icon-192.png',
            sizes: '192x192',
            type: 'image/png',
          },
          {
            src: 'icons/icon-512.png',
            sizes: '512x512',
            type: 'image/png',
          },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,ico,png,svg}'],
        runtimeCaching: [
          {
            urlPattern: /^https:\/\/api\./,
            handler: 'NetworkFirst',
            options: {
              cacheName: 'api-cache',
              expiration: {
                maxEntries: 100,
                maxAgeSeconds: 60 * 60 * 24, // 1 day
              },
              networkTimeoutSeconds: 10,
            },
          },
        ],
      },
    }),
  ],
});
```

### Offline-First Architecture

**Service Worker Strategy**:

1. **App shell**: Cached immediately, always available
2. **API requests**: NetworkFirst with offline fallback
3. **Order mutations**: Queue in IndexedDB, sync when online
4. **Menu data**: Background sync on connectivity change

**Data Flow**:

```
User Action → Local Store (Zustand) → IndexedDB Queue → Sync Service
                                         ↓
                                   When Online
                                         ↓
                                   Cloud API
                                         ↓
                                   Update Local
```

### State Management with Zustand

```typescript
import { create } from 'zustand';
import { persist } from 'zustand/middleware';

interface OrderState {
  orders: Order[];
  currentOrder: Order | null;
  addItem: (item: MenuItem, quantity: number) => void;
  removeItem: (itemId: string) => void;
  submitOrder: () => Promise<void>;
}

export const useOrderStore = create<OrderState>()(
  persist(
    (set, get) => ({
      orders: [],
      currentOrder: null,

      addItem: (item, quantity) => {
        const { currentOrder } = get();
        if (!currentOrder) {
          set({
            currentOrder: {
              id: crypto.randomUUID(),
              items: [{ ...item, quantity }],
              status: 'draft',
              createdAt: new Date().toISOString(),
            },
          });
          return;
        }

        set({
          currentOrder: {
            ...currentOrder,
            items: [...currentOrder.items, { ...item, quantity }],
          },
        });
      },

      removeItem: (itemId) => {
        const { currentOrder } = get();
        if (!currentOrder) return;

        set({
          currentOrder: {
            ...currentOrder,
            items: currentOrder.items.filter((i) => i.id !== itemId),
          },
        });
      },

      submitOrder: async () => {
        const { currentOrder } = get();
        if (!currentOrder) return;

        // Queue for offline sync
        await queueOrder(currentOrder);
        set({ currentOrder: null });
      },
    }),
    {
      name: 'pos-orders',
      partialize: (state) => ({ orders: state.orders }),
    }
  )
);
```

## Alternatives Considered

### React Native

**Pros:**

- Native performance
- Better hardware access
- App store distribution

**Cons:**

- Not cross-platform (needs iOS + Android + web separately)
- No web PWA capability
- Harder to iterate quickly
- Additional complexity for web-only use cases

**Verdict**: Good for owner mobile app (ADR-0007), but web apps need PWA.

### Vue.js

**Pros:**

- Simpler for small teams
- Good TypeScript support
- Smaller bundle size

**Cons:**

- Less familiar to frontend team
- Smaller ecosystem than React
- Fewer job market options for hiring

**Verdict**: React is team preference and has stronger ecosystem.

### Svelte / SvelteKit

**Pros:**

- Smaller bundles, faster runtime
- Simpler syntax
- Good for performance-critical apps

**Cons:**

- Smaller ecosystem
- Less mature tooling
- Fewer learning resources
- Smaller talent pool

**Verdict**: Not enough ecosystem support for our needs.

### Next.js

**Pros:**

- Full-stack capabilities
- SSR/SSG support
- Large ecosystem

**Cons:**

- Overkill for SPA with PWA
- SSR not needed for offline-first
- Larger bundle size
- More opinionated structure

**Verdict**: Vite is lighter and better suited for SPA/PWA.

### Electron

**Pros:**

- Desktop app distribution
- Full Node.js capabilities
- Hardware access

**Cons:**

- Large bundle size (>100MB)
- Not web-based
- No PWA capabilities
- Higher resource usage

**Verdict**: Good for desktop-only apps, not for our multi-platform needs.

## Consequences

### Positive

- **PWA capabilities**: Installable, offline-first, push notifications
- **Cross-platform**: Single codebase runs everywhere
- **Fast development**: Vite HMR, hot module replacement
- **Small bundles**: Code splitting, tree shaking
- **Offline support**: Service workers, IndexedDB, background sync
- **Real-time**: WebSocket connections for KDS updates
- **Touch-optimized**: Large touch targets, gesture support
- **Testing**: Vitest + Playwright for comprehensive testing

### Negative

- **No native features**: Push notifications less powerful than native
- **Browser limitations**: No full hardware access
- **App store presence**: Not in native app stores (acceptable for POS/KDS)
- **PWA adoption**: Limited on iOS (improving with iOS 16.4+)

### Performance Targets

| Metric                 | Target             |
| ---------------------- | ------------------ |
| First Contentful Paint | <1.5s              |
| Time to Interactive    | <3s                |
| Lighthouse Score       | >90                |
| Bundle size (gzipped)  | <200KB             |
| Offline operation      | Full functionality |

## Migration / Reversal Plan

### Migrating to Native Apps

If PWA limitations become blocking:

1. Use Capacitor to wrap PWA as native app
2. Add native plugins as needed
3. Deploy to iOS App Store / Google Play

**Trigger conditions**:

- Need for advanced push notifications
- Require native hardware features (Bluetooth, NFC)
- Customer demand for app store presence

### Moving to Next.js

If SSR becomes necessary:

1. Migrate from Vite to Next.js
2. Configure service worker for offline
3. Use Next.js PWA plugin

**Trigger conditions**:

- Need for server-side rendering (SEO)
- Full-stack requirements
- More complex routing needs

### Switching to Vue.js

If team changes preference:

1. Rewrite components to Vue
2. Migrate state management (Pinia)
3. Maintain PWA configuration

**Trigger conditions**:

- Team expertise shifts
- Better library availability

## References

- [Vite Documentation](https://vitejs.dev/)
- [Vite PWA Plugin](https://vite-pwa-org.netlify.app/)
- [PWA Guide](https://web.dev/progressive-web-apps/)
- [Zustand State Management](https://zustand-demo.pmnd.rs/)
- [React 18](https://react.dev/)
- [MDN PWA](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps)
