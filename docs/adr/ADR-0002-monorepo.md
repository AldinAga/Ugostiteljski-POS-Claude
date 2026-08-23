# ADR-0002: Monorepo with pnpm Workspaces and Turborepo

## Status

Accepted

## Date

2026-08-10

## Owners

- Technical Lead
- DevOps Team

## Context

The Ugostiteljski POS system consists of multiple related applications and packages:

- **Cloud API**: NestJS backend service
- **POS PWA**: React + Vite progressive web app
- **KDS PWA**: React + Vite kitchen display system
- **Owner Mobile App**: React Native + Expo
- **Site Gateway**: Node.js service for offline sites
- **Shared packages**: TypeScript types, utilities, UI components

We need a code organization strategy that balances:

- Code sharing between applications
- Independent versioning and deployment
- Developer experience (local development, CI/CD)
- Dependency management across packages

## Decision

We will use a **monorepo structure** managed with **pnpm workspaces** and **Turborepo**.

### Repository Structure

```
repo/
  apps/
    cloud-api/           # NestJS Cloud API
    pos-pwa/             # React + Vite POS PWA
    kds-pwa/             # React + Vite KDS PWA
    owner-app/           # React Native + Expo
    site-gateway/        # Node.js Site Gateway
  packages/
    types/               # Shared TypeScript types
    utils/               # Shared utilities
    ui-components/       # Shared React components
    database/            # Prisma schema and client
    eslint-config/       # Shared ESLint configuration
    typescript-config/   # Shared TypeScript configuration
  tools/
    scripts/             # Build and utility scripts
  turbo.json            # Turborepo configuration
  pnpm-workspace.yaml   # pnpm workspace configuration
  package.json          # Root package.json
```

### Tooling Choices

**pnpm workspaces**:

- Efficient dependency storage (content-addressable store)
- Strict dependency resolution (no phantom dependencies)
- Fast installations with hard links
- Native workspace support

**Turborepo**:

- Smart task orchestration with caching
- Parallel execution of independent tasks
- Remote caching for CI
- Incremental builds

### Key Configuration

**pnpm-workspace.yaml**:

```yaml
packages:
  - 'apps/*'
  - 'packages/*'
  - 'tools/*'
```

**turbo.json** (key tasks):

```json
{
  "pipeline": {
    "build": {
      "dependsOn": ["^build"],
      "outputs": ["dist/**", ".next/**", "!.next/cache/**"]
    },
    "lint": {
      "dependsOn": ["^lint"]
    },
    "test": {
      "dependsOn": ["build"],
      "outputs": ["coverage/**"]
    },
    "dev": {
      "cache": false,
      "persistent": true
    }
  }
}
```

## Alternatives Considered

### Polyrepo (Multiple Repositories)

**Pros:**

- Clear ownership boundaries
- Independent versioning
- Smaller clone size
- Separate CI/CD pipelines
- Access control per repository

**Cons:**

- Code sharing friction (npm packages, versioning)
- Coordinated changes across repos are difficult
- Duplication of tooling and configuration
- Synchronization of shared dependencies
- More CI/CD infrastructure overhead

**Verdict**: Overhead doesn't justify benefits for our team size and coupling level.

### Nx Monorepo

**Pros:**

- Powerful dependency graph visualization
- Affected projects detection
- Strong Angular ecosystem support
- Built-in generators and executors

**Cons:**

- Heavier learning curve
- More opinionated (generators, project structure)
- Larger installation size
- React Native support is secondary

**Verdict**: Turborepo is lighter and more flexible for our needs.

### Lerna

**Pros:**

- Mature monorepo tool
- Good npm publishing support
- Version management features

**Cons:**

- Slower than pnpm + Turborepo
- Npm/yarn based (less efficient)
- Lerna Nx integration adds complexity

**Verdict**: Lerna is now recommending Nx integration; pnpm + Turborepo is simpler and faster.

## Consequences

### Positive

- **Atomic commits**: Changes across packages in single PR
- **Shared tooling**: One ESLint, TypeScript, Prettier setup
- **Type safety**: Shared types package with full IDE support
- **Efficient CI**: Turborepo caches unchanged builds
- **Developer experience**: Single clone, single install, shared scripts
- **Code reuse**: UI components, utilities, types easily shared

### Negative

- **Clone size**: Full repository is larger (mitigated by sparse checkout if needed)
- **CI complexity**: Need proper task orchestration (Turborepo solves this)
- **Permission granularity**: All or nothing access (acceptable for our team size)
- **Tooling requirements**: Developers need pnpm installed

### Risks and Mitigations

| Risk                                   | Mitigation                                                     |
| -------------------------------------- | -------------------------------------------------------------- |
| Repository becomes too large           | Turborepo remote caching, pnpm efficiency                      |
| CI takes too long                      | Incremental builds, parallel execution, affected projects only |
| Circular dependencies between packages | Dependency analysis in CI, architecture fitness functions      |
| Slow local development                 | pnpm's hard links, Turborepo caching                           |

## Migration / Reversal Plan

### Splitting to Polyrepo

If monorepo becomes problematic:

1. Identify packages to extract
2. Create new repository
3. Set up independent CI/CD
4. Publish packages to npm registry (private or public)
5. Update consumers to use published versions
6. Remove from monorepo

**Trigger conditions**:

- Repository size >5GB
- Build times >30 minutes even with caching
- Separate team with different release cadence
- Security requirements for isolated access

### Moving to Nx

If Turborepo becomes insufficient:

1. Install Nx and nx-turbo-compat
2. Convert turbo.json to nx.json
3. Gradually adopt Nx generators

**Trigger conditions**:

- Need for affected projects detection (only run tests on changed code)
- Want dependency graph visualization
- Need for custom generators

## References

- [pnpm Workspaces](https://pnpm.io/workspaces)
- [Turborepo Documentation](https://turbo.build/repo/docs)
- [Monorepo tools comparison](https://monorepo.tools/)
- [Nrwl: Monorepo Tools](https://nx.dev/concepts/more-concepts/why-monorepos)
