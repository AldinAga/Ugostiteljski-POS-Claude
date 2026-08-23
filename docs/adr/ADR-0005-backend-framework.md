# ADR-0005: NestJS for Cloud API

## Status

Accepted

## Date

2026-08-10

## Owners

- Technical Lead
- Backend Team

## Context

The Cloud API serves as the central backend for the Ugostiteljski POS system, handling:

- **Multi-tenant management**: Restaurant registration, subscriptions, user management
- **Data synchronization**: Receiving updates from Site Gateways, broadcasting changes
- **Menu management**: Creating and updating menus across sites
- **Reporting and analytics**: Aggregating data from all sites
- **Integration hub**: Connecting to payment providers, accounting systems, delivery platforms

Requirements:

- **Modular architecture**: Support domain modules with clear boundaries
- **TypeScript native**: End-to-end type safety from database to API
- **Dependency injection**: Testable, maintainable code structure
- **Async operations**: Handle sync queues, webhooks, background jobs
- **Real-time capabilities**: WebSocket support for live updates
- **API documentation**: OpenAPI spec generation
- **Team familiarity**: Productive development from day one

## Decision

We will use **NestJS** as the backend framework for the Cloud API.

### Version

**NestJS 10+** with **Node.js 20 LTS**

### Core Technologies

| Component     | Choice                              | Rationale                              |
| ------------- | ----------------------------------- | -------------------------------------- |
| Framework     | NestJS                              | Modular architecture, TypeScript-first |
| HTTP          | Express (default)                   | Mature ecosystem, middleware support   |
| Validation    | class-validator + class-transformer | Decorator-based validation             |
| ORM           | Prisma                              | Type-safe database access              |
| Queue         | BullMQ (Redis-backed)               | Job queues for sync, webhooks          |
| WebSockets    | @nestjs/platform-socket.io          | Real-time updates                      |
| Testing       | Jest + @nestjs/testing              | Built-in testing utilities             |
| Documentation | @nestjs/swagger                     | OpenAPI generation                     |

### Project Structure

```
apps/cloud-api/
  src/
    main.ts
    app.module.ts
    modules/
      tenant/
        tenant.module.ts
        tenant.controller.ts
        tenant.service.ts
        dto/
        entities/
        events/
      site/
      menu/
      order/
      sync/
      reporting/
      user/
    shared/
      common/
        decorators/
        filters/
        guards/
        interceptors/
        pipes/
      database/
        prisma.service.ts
      events/
        event-bus.service.ts
      queue/
        queue.module.ts
    config/
      configuration.ts
  test/
    unit/
    e2e/
  prisma/
    schema.prisma
```

### Key NestJS Features We Will Use

**Modules** for domain boundaries:

```typescript
@Module({
  imports: [PrismaModule],
  controllers: [MenuController],
  providers: [MenuService, MenuRepository],
  exports: [MenuService],
})
export class MenuModule {}
```

**Guards** for authentication and authorization:

```typescript
@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {}

@Injectable()
export class RolesGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const requiredRoles = this.reflector.get<Role[]>('roles', context.getHandler());
    const user = context.switchToHttp().getRequest().user;
    return requiredRoles.some((role) => user.roles.includes(role));
  }
}
```

**Interceptors** for cross-cutting concerns:

```typescript
@Injectable()
export class LoggingInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const now = Date.now();
    return next.handle().pipe(tap(() => console.log(`After... ${Date.now() - now}ms`)));
  }
}
```

**Event emitters** for decoupled communication:

```typescript
@Injectable()
export class OrderService {
  constructor(private eventEmitter: EventEmitter2) {}

  async createOrder(dto: CreateOrderDto) {
    const order = await this.repository.create(dto);
    this.eventEmitter.emit('order.created', new OrderCreatedEvent(order));
    return order;
  }
}
```

**BullMQ integration** for background jobs:

```typescript
@Module({
  imports: [
    BullModule.registerQueue({
      name: 'sync',
      processors: [SyncProcessor],
    }),
  ],
})
export class SyncModule {}
```

## Alternatives Considered

### Express (Standalone)

**Pros:**

- Minimal overhead
- Maximum flexibility
- Largest ecosystem

**Cons:**

- No built-in structure (DI, modules)
- Manual organization required
- More boilerplate for testing
- No standard patterns

**Verdict**: Too unstructured for a complex domain application.

### Fastify

**Pros:**

- Better performance than Express
- Built-in validation (JSON Schema)
- Lower overhead

**Cons:**

- Smaller ecosystem than Express
- Less familiar to team
- NestJS supports Fastify as alternative platform

**Verdict**: Can switch to Fastify within NestJS if performance becomes critical.

### Hono

**Pros:**

- Extremely fast
- Lightweight
- Edge-runtime friendly

**Cons:**

- Newer framework, smaller ecosystem
- Less structure than NestJS
- TypeScript but not decorator-based

**Verdict**: Consider for edge functions, but not for main API.

### NestJS with Fastify

**Pros:**

- Better performance
- All NestJS benefits

**Cons:**

- Some Express middleware incompatible
- Slightly smaller ecosystem

**Verdict**: Can migrate later if needed. Start with Express for ecosystem.

### AdonisJS

**Pros:**

- TypeScript-first
- Full-featured (ORM, auth, validation)
- MVC structure

**Cons:**

- Less popular than NestJS
- Smaller community
- Different paradigm (MVC vs modules)

**Verdict**: Good framework, but NestJS has better fit with our modular architecture.

## Consequences

### Positive

- **Modular architecture**: NestJS modules align with our domain boundaries
- **Dependency injection**: Testable, maintainable code
- **TypeScript native**: Full type safety, excellent IDE support
- **Built-in features**: Validation, guards, interceptors, pipes
- **Swagger integration**: Auto-generated OpenAPI documentation
- **Testing utilities**: Easy unit and e2e testing
- **Large ecosystem**: Many official packages (@nestjs/queue, @nestjs/websockets, etc.)
- **Active community**: Regular updates, many resources

### Negative

- **Learning curve**: Decorators, DI, NestJS patterns
- **Boilerplate**: More files than minimal Express
- **Performance overhead**: Slightly slower than bare Express (acceptable for our use case)
- **Opinionated**: Must follow NestJS patterns

### Performance Characteristics

| Metric        | NestJS (Express) | Bare Express | Difference  |
| ------------- | ---------------- | ------------ | ----------- |
| Requests/sec  | ~30,000          | ~40,000      | ~25% slower |
| Latency (p99) | ~3ms             | ~2ms         | ~1ms        |
| Memory (idle) | ~80MB            | ~40MB        | ~40MB more  |

**Verdict**: Performance difference is acceptable for our scale.

## Migration / Reversal Plan

### Switching to Fastify within NestJS

If Express performance becomes a bottleneck:

1. Install `@nestjs/platform-fastify`
2. Update `main.ts`:

```typescript
const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter());
```

3. Test and adjust middleware (some Express middleware incompatible)

**Trigger conditions**:

- API latency requirements not met
- Need for HTTP/2 or better performance

### Extracting Modules to Microservices

If a module needs to become a separate service:

1. Create new NestJS application for the module
2. Replace local service calls with HTTP/gRPC
3. Use NestJS microservices transport for inter-service communication
4. Migrate module database schema
5. Deploy independently

**Trigger conditions**:

- Module has different scaling requirements
- Separate team ownership
- Need for independent deployment

### Migrating Away from NestJS

Unlikely, but possible path:

1. Extract business logic from NestJS services (should be framework-agnostic)
2. Create new Express/Fastify/Hono application
3. Port routes and business logic
4. Replace DI with manual wiring or different DI library

**Trigger conditions**:

- Severe performance issues
- Framework abandonment
- Fundamental architecture change

## References

- [NestJS Documentation](https://docs.nestjs.com/)
- [NestJS Modules](https://docs.nestjs.com/modules)
- [NestJS with Prisma](https://docs.nestjs.com/recipes/prisma)
- [BullMQ with NestJS](https://docs.nestjs.com/techniques/queues)
- [NestJS vs Other Frameworks](https://docs.nestjs.com/first-steps)
