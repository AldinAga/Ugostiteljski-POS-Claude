# @pos/admin-web

Admin web aplikacija za Ugostiteljski POS sistem.

## Tehnologije

- Next.js 14+ (App Router)
- React 18+
- TypeScript
- Tailwind CSS
- Zustand (state management)
- TanStack Query (server state)

## Razvoj

```bash
# Pokreni development server
pnpm dev

# Build
pnpm build

# Type check
pnpm type-check

# Lint
pnpm lint

# Test
pnpm test
```

## Struktura

```
app/
  (auth)/        - Autentifikacija (login, etc.)
  (dashboard)/   - Glavni dashboard sa svim stranicama
  layout.tsx     - Root layout
  page.tsx       - Redirect na dashboard

components/      - React komponente
  DashboardSidebar.tsx
  DashboardHeader.tsx

hooks/           - Custom React hooks
lib/             - Utility funkcije
stores/          - Zustand stores
api/             - API client
types/           - TypeScript tipovi
```

## Environment varijable

Pogledaj `.env.example` za listu potrebnih varijabli.

## Status

Ovo je skeleton implementacija. Prava business logika će biti dodana u kasnijim fazama.
