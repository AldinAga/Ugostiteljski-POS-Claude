# ADR-0001: Modular Monolith Architecture

## Status

Accepted

## Date

2026-08-10

## Owners

- Technical Lead
- Backend Team

## Context

The Ugostiteljski POS system needs to serve multiple restaurants across Croatia with the following requirements:

- **Multi-tenancy**: Each restaurant is a separate tenant with isolated data
- **Offline-first**: Sites must operate without internet connectivity
- **Domain complexity**: Menu management, orders, kitchen display, payments, inventory, and reporting are distinct bounded contexts
- **Team size**: Small to medium development team (3-8 engineers initially)
- **Time to market**: Need to deliver MVP quickly while allowing future scaling

We considered three primary architectural patterns:

1. **Modular Monolith**: Single deployment unit with strict module boundaries
2. **Microservices**: Fully distributed services from day one
3. **Layered Monolith**: Traditional layered architecture without explicit domain boundaries

## Decision

We will adopt a **Modular Monolith architecture** for the Cloud API.

The system will be organized into domain modules with the following characteristics:

- Single deployable unit (NestJS application)
- Strict module boundaries using NestJS modules
- Clear interfaces between modules (public API surface)
- Independent domain models per module
- Shared infrastructure layer (database connection, logging, config)
- Event-driven communication between modules where appropriate

### Module Structure

```
src/
  modules/
    tenant/           # Multi-tenancy, subscriptions, billing
    site/             # Site registration, configuration, sync status
    menu/             # Categories, items, modifiers, pricing
    order/            # Orders, order items, order flow
    kitchen/          # KDS routing, preparation queues
    payment/          # Payment processing, transactions
    inventory/        # Stock tracking, waste, suppliers
    reporting/        # Analytics, reports, dashboards
    user/             # Staff accounts, roles, permissions
  shared/
    infrastructure/   # Database, messaging, external services
    domain/           # Shared domain primitives, events
```

### Module Boundary Rules

1. Modules communicate only through:
   - Public service interfaces (synchronous)
   - Domain events (asynchronous, via in-process event bus)
2. Direct database access across modules is forbidden
3. Each module owns its database schema (tables with module prefix)
4. Shared kernel contains only truly shared concepts (money, IDs, base entities)

## Alternatives Considered

### Microservices

**Pros:**

- Independent scaling per service
- Technology diversity possible
- Clear ownership boundaries
- Failure isolation

**Cons:**

- Operational complexity from day one
- Distributed system challenges (eventual consistency, network failures)
- Higher infrastructure costs
- Slower development velocity for small teams
- Overkill for current scale requirements

**Verdict**: Premature optimization. Can migrate later if needed.

### Layered Monolith

**Pros:**

- Simple to implement initially
- Familiar to most developers
- No architectural constraints

**Cons:**

- Tends toward spaghetti code over time
- No clear domain boundaries
- Difficult to test in isolation
- Hard to extract services later
- Team scaling leads to merge conflicts

**Verdict**: Too risky for long-term maintainability.

## Consequences

### Positive

- **Development velocity**: Single codebase, shared tooling, fast iteration
- **Transaction simplicity**: ACID transactions across modules when needed
- **Refactoring ease**: IDE support for cross-module refactoring
- **Clear boundaries**: Modules can be extracted to microservices if scale demands it
- **Testing**: Integration tests are straightforward, no service mocking required
- **Deployment**: Single deployment pipeline, simpler operations

### Negative

- **Single point of failure**: Entire API fails together (mitigated by cloud infrastructure)
- **Scaling limits**: Cannot scale individual modules independently
- **Deployment coupling**: All modules deploy together, coordination required
- **Potential for coupling**: Discipline required to maintain boundaries

### Mitigations

- Architecture fitness functions in CI to detect boundary violations
- Module-level unit tests enforced
- Code ownership per module (CODEOWNERS file)
- Regular architecture reviews

## Migration / Reversal Plan

### Extracting a Module to Microservice

If a module needs to scale independently or be developed by a separate team:

1. Define stable API contract (OpenAPI spec)
2. Create new service repository
3. Implement service with database migration
4. Deploy behind API gateway
5. Update module in monolith to be a facade that calls new service
6. Migrate data using CDC or batch migration
7. Remove facade, update clients to call service directly

**Cost estimate**: 2-4 weeks per module extraction

**Trigger conditions**:

- Module handles >10,000 requests/second
- Separate team owns the module
- Different scaling or availability requirements

### Rolling Back to Layered Monolith

Not recommended. Module boundaries provide long-term value.

## References

- [Modular Monolith primer](https://www.kamilgrzybek.com/blog/posts/modular-monolith-primer/)
- [NestJS Modules documentation](https://docs.nestjs.com/modules)
- "Building Microservices" by Sam Newman - Chapter on monolith-to-microservices
