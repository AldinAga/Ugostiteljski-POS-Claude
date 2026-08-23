# ADR-0003: PostgreSQL as Cloud Database

## Status

Accepted

## Date

2026-08-10

## Owners

- Technical Lead
- Backend Team
- DevOps Team

## Context

The Cloud API needs a primary database to store:

- **Multi-tenant data**: Restaurants, sites, users, subscriptions
- **Transactional data**: Orders, payments, inventory movements
- **Menu data**: Categories, items, modifiers, pricing rules
- **Configuration data**: Site settings, integrations, permissions

Requirements:

- **ACID compliance**: Orders and payments require strong consistency
- **JSON support**: Flexible storage for menu item variants, modifier rules
- **Full-text search**: Menu item search, order filtering
- **Scalability**: Support 10,000+ sites with growth potential
- **Managed service**: Reduce operational overhead
- **Cost efficiency**: Start small, scale as needed
- **Croatian market**: Data residency and compliance considerations

## Decision

We will use **PostgreSQL** as the primary database for the Cloud API.

### Database Service

**Production**: Managed PostgreSQL on cloud provider (Supabase, Neon, or AWS RDS)
**Development**: Local PostgreSQL via Docker

### Technology Choices

**Version**: PostgreSQL 15+ (current LTS)

**ORM**: Prisma

**Connection pooling**: PgBouncer or built-in pooler (provider-dependent)

### Schema Design Principles

1. **Multi-tenancy**: `tenant_id` column on all tenant-scoped tables
2. **Soft deletes**: `deleted_at` column for audit trail
3. **Optimistic locking**: `version` column for concurrent updates
4. **Timestamps**: `created_at`, `updated_at` on all tables
5. **Module boundaries**: Table prefixes per module (`menu_`, `order_`, `tenant_`)

### Key PostgreSQL Features We Will Use

| Feature            | Use Case                                                |
| ------------------ | ------------------------------------------------------- |
| JSONB              | Menu item variants, modifier rules, integration configs |
| Arrays             | Tag lists, permission arrays                            |
| Full-text search   | Menu search, order filtering                            |
| Partial indexes    | Active records per tenant                               |
| Row-level security | Optional: Tenant isolation at DB level                  |
| LISTEN/NOTIFY      | Real-time notifications (optional)                      |
| Generated columns  | Computed fields                                         |
| Table inheritance  | Optional: Shared columns across entity types            |

### Multi-Tenancy Strategy

**Shared database, shared schema** with `tenant_id` discriminator:

```sql
CREATE TABLE menu_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  name TEXT NOT NULL,
  price DECIMAL(10,2) NOT NULL,
  variants JSONB DEFAULT '[]',
  -- ...
  INDEX idx_menu_items_tenant (tenant_id)
);
```

**Row-level security (optional enhancement)**:

```sql
ALTER TABLE menu_items ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON menu_items
  USING (tenant_id = current_setting('app.current_tenant')::uuid);
```

## Alternatives Considered

### MySQL / MariaDB

**Pros:**

- Widely used, large ecosystem
- Good read performance
- Lower memory footprint

**Cons:**

- Weaker JSON support (JSON without indexing)
- Less advanced features (no arrays, weaker full-text)
- More manual work for complex queries
- Gap locks and locking quirks

**Verdict**: PostgreSQL's feature set aligns better with our needs.

### MongoDB (Document Database)

**Pros:**

- Flexible schema for menu data
- Good for hierarchical data (menus with categories and items)
- Horizontal scaling built-in
- JSON-native

**Cons:**

- No ACID transactions across documents (limited multi-document transactions)
- Weaker relational integrity
- Reporting and analytics more complex
- Team less experienced with MongoDB

**Verdict**: Relational model fits our transactional requirements better.

### Separate Databases per Tenant

**Pros:**

- Perfect tenant isolation
- Can scale per-tenant
- Easy backup/restore per tenant
- Data residency compliance per tenant

**Cons:**

- Operational complexity (1000s of databases)
- Schema migrations across all databases
- Connection pool management
- Higher costs

**Verdict**: Overkill for MVP, consider for enterprise tier later.

## Consequences

### Positive

- **ACID transactions**: Critical for orders and payments
- **Rich feature set**: JSONB, arrays, full-text, CTEs, window functions
- **Mature ecosystem**: Excellent tooling, ORMs, monitoring
- **Team expertise**: Team familiar with PostgreSQL
- **Managed services**: Many providers (Supabase, Neon, AWS RDS, Railway)
- **Performance**: Excellent query optimizer, indexing options
- **Extensibility**: Extensions like PostGIS (location features), pg_stat_statements

### Negative

- **Write scaling**: Single primary writer (mitigated by read replicas)
- **Schema migrations**: Require careful planning for large tables
- **Connection limits**: Need connection pooling for many concurrent connections

### Operational Considerations

| Concern             | Mitigation                              |
| ------------------- | --------------------------------------- |
| Connection limits   | PgBouncer or managed pooler             |
| Backup and recovery | Managed service with PITR               |
| High availability   | Managed service with automatic failover |
| Monitoring          | pg_stat_statements, provider dashboards |
| Cost scaling        | Start with smallest tier, monitor usage |

## Migration / Reversal Plan

### Migrating to a Different Database

If we need to switch databases:

**To another PostgreSQL provider**:

1. Use `pg_dump` / `pg_restore`
2. Or logical replication for minimal downtime

**To MySQL**:

1. Export schema and data
2. Convert PostgreSQL-specific features (JSONB to JSON, arrays to separate tables)
3. Adjust Prisma schema
4. Test extensively

**To a document database**:

1. Redesign data model for document structure
2. Implement new data access layer
3. Dual-write period for migration
4. Backfill data

**Trigger conditions**:

- Cost becomes prohibitive
- Performance issues at scale (10M+ records per table)
- Need for horizontal write scaling

### Scaling Path

1. **Current**: Single PostgreSQL instance
2. **10x scale**: Read replicas for reporting and search
3. **100x scale**: Citus extension for horizontal sharding (tenant-based)
4. **1000x scale**: Extract high-volume tables to separate services with own databases

## References

- [PostgreSQL Documentation](https://www.postgresql.org/docs/)
- [Prisma with PostgreSQL](https://www.prisma.io/docs/concepts/database-connectors/postgresql)
- [Multi-tenant architecture patterns](https://docs.microsoft.com/en-us/azure/architecture/guide/multitenant/considerations)
- [PostgreSQL JSONB](https://www.postgresql.org/docs/current/datatype-json.html)
