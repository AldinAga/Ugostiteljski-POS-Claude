# @pos/admin-web

Admin web aplikacija za Ugostiteljski POS sistem.

## Tehnologije

- Next.js 14+ (App Router)
- React 18+
- TypeScript
- Tailwind CSS
- Zustand (state management)
- TanStack Query (server state)

## Podešavanje pre prve prijave

Ova aplikacija se prijavljuje email adresom i lozinkom. Restoran se ne podešava: `cloud-api`
ga pronalazi na osnovu naloga, a ako ista prijava otvara više restorana, ekran traži da se
izabere jedan („Izaberite restoran"). Demo nalog ispisuje seed:

```bash
pnpm --filter @ugostiteljski-pos/cloud-api db:seed
```

Jedna stvar se ovde lako pogrešno dijagnostikuje, jer izgleda kao netačna lozinka:

- **Zaposleni bez lozinke.** Prijava ide kroz
  `EmployeeService.validateByPassword()`, koje vraća `null` kada je
  `employees.password_hash` prazan. Seed ga popunjava za sve demo zaposlene;
  nalog napravljen ručno, samo sa PIN-om, ovde neće moći da se prijavi — PIN
  je za pos-web i kds-web.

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
