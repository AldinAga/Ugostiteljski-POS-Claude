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

Ova aplikacija se prijavljuje email adresom i lozinkom, uz `tenantId` koji
`cloud-api` zahteva kao obavezan UUID. Oba podatka dolaze iz seed-a:

```bash
pnpm --filter @ugostiteljski-pos/cloud-api db:seed
```

Na kraju ispisa stoje demo kredencijali i tenant id. Prekopiraj tenant id u
`NEXT_PUBLIC_DEFAULT_TENANT_ID` u `.env` (šablon je u `.env.example`), pa se
prijavi ispisanim nalogom.

Dve stvari koje se ovde lako pogrešno dijagnostikuju, jer obe izgledaju kao
netačna lozinka:

- **Prazan `NEXT_PUBLIC_DEFAULT_TENANT_ID`.** Prazan string pada na
  `@IsUUID()` proveri u `LoginDto`, zahtev biva odbijen pre nego što se
  kredencijali uopšte pročitaju, a ekran javlja „Neispravan email ili lozinka".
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
