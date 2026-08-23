# Ugostiteljski POS Sistem

Monorepo za potpuni POS (Point of Sale) sistem namenjen ugostiteljskim objektima.

## Tehnologije

- **Runtime**: Node.js 20.x LTS
- **Jezik**: TypeScript 5.x
- **Package Manager**: pnpm 9.x
- **Build System**: Turborepo

## Struktura Projekta

```
/apps                   # Aplikacije
  /cloud-api           # Backend API server
  /cloud-worker        # Background job worker
  /site-gateway        # API Gateway za lokacije
  /admin-web           # Admin panel (web)
  /central-admin-web   # Centralna administracija
  /pos-web             # POS terminal (web)
  /kds-web             # Kitchen Display System
  /owner-mobile        # Mobile app za vlasnike

/packages              # Deljeni paketi
  /contracts           # API contracts (types, DTOs)
  /event-contracts     # Event definitions
  /entitlement-contracts # Licenses, subscriptions
  /module-registry     # Module discovery & loading
  /api-client          # Generated API clients
  /money               # Currency, pricing logic
  /time                # Date/time utilities
  /logging             # Structured logging
  /config              # Configuration management
  /testing             # Test utilities
  /ui-web              # Shared web UI components
  /ui-mobile           # Shared mobile UI components

/infrastructure        # Infrastruktura
  /docker              # Docker configurations
  /iac                 # Infrastructure as Code
  /monitoring          # Observability stack
  /scripts             # Utility scripts

/docs                  # Dokumentacija
  /adr                 # Architecture Decision Records
  /architecture        # System design docs
  /api                 # API documentation
  /events              # Event catalog
  /runbooks            # Operational runbooks
```

## Developer Bootstrap

### Preduslovi

1. **Node.js 20.x LTS**

   ```bash
   # Proveri verziju
   node --version  # treba biti v20.x.x
   ```

2. **pnpm 9.x**

   ```bash
   # Instaliraj pnpm
   npm install -g pnpm@9

   # Proveri verziju
   pnpm --version  # treba biti 9.x.x
   ```

3. **Git**
   ```bash
   git --version
   ```

### Instalacija

```bash
# 1. Kloniraj repozitorijum
git clone <repo-url> ugostiteljski-pos
cd ugostiteljski-pos

# 2. Instaliraj zavisnosti
pnpm install

# 3. Proveri da li sve radi
pnpm build

# 4. Pokreni razvojni mod
pnpm dev
```

### Korisne Komande

```bash
# Build svih paketa
pnpm build

# Type checking
pnpm typecheck

# Linting
pnpm lint

# Formatiranje koda
pnpm format

# Pokretanje testova
pnpm test

# Čišćenje build artefakata
pnpm clean
```

### Turborepo Cache

Turborepo kešira build rezultate. Za čišćenje keša:

```bash
# Obriši lokalni keš
pnpm turbo daemon clean

# Forsiraj ponovni build
pnpm build --force
```

## Razvoj

### Kreiranje Novog Paketa

```bash
# U /packages direktorijumu
mkdir my-new-package
cd my-new-package
pnpm init
```

Dodaj TypeScript konfiguraciju i package.json sa odgovarajućim zavisnostima.

### Dependency Management

```bash
# Dodaj dependency u specifičan paket
pnpm --filter @pos/package-name add dependency-name

# Dodaj dev dependency
pnpm --filter @pos/package-name add -D dependency-name

# Dodaj dependency u root (workspace)
pnpm add -w -D dependency-name
```

## Dokumentacija

- [Architecture Decision Records](./docs/adr/README.md)
- [API Documentation](./docs/api/README.md)
- [Event Catalog](./docs/events/README.md)
- [Runbooks](./docs/runbooks/README.md)

## License

Private - All rights reserved
