# ADR-0004: SQLite WAL for Site Gateway

## Status

Accepted

## Date

2026-08-10

## Owners

- Technical Lead
- Edge/IoT Team

## Context

The Site Gateway runs on-site at each restaurant location and must:

- **Operate offline**: Function without internet connectivity for extended periods
- **Handle real-time POS operations**: Low-latency order processing
- **Sync with cloud**: Queue changes for later synchronization
- **Run on minimal hardware**: Raspberry Pi, mini PC, or existing restaurant hardware
- **Support multiple terminals**: Multiple POS devices connect to single gateway
- **Provide data durability**: Never lose order data even on power failure

Requirements:

- **Sub-50ms query latency**: Orders must be processed in real-time
- **Zero configuration**: Database should "just work" on installation
- **Small footprint**: Minimal disk space and memory usage
- **Reliable**: ACID compliance, crash recovery
- **Concurrent access**: Multiple POS terminals writing simultaneously

## Decision

We will use **SQLite in WAL (Write-Ahead Logging) mode** as the database for Site Gateway.

### Configuration

```typescript
// Database configuration
const dbConfig = {
  filename: '/data/gateway.db',
  mode: sqlite.OPEN_READWRITE | sqlite.OPEN_CREATE,
  pragma: {
    journal_mode: 'WAL', // Write-Ahead Logging
    synchronous: 'NORMAL', // Balance safety and performance
    busy_timeout: 5000, // Wait 5s on locks
    foreign_keys: 'ON', // Enforce referential integrity
    cache_size: -64000, // 64MB cache
    temp_store: 'MEMORY', // Temp tables in memory
    mmap_size: 268435456, // 256MB memory-mapped I/O
  },
};
```

### WAL Mode Benefits

- **Concurrent readers**: Multiple POS terminals can read while one writes
- **Better crash recovery**: WAL file provides durability
- **No blocking reads**: Readers don't block writers and vice versa
- **Performance**: Better write throughput than default journal mode

### ORM / Query Layer

**Prisma with SQLite** or **better-sqlite3** with custom query layer.

For performance-critical operations, consider direct `better-sqlite3`:

```typescript
import Database from 'better-sqlite3';

const db = new Database('/data/gateway.db');
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');

// Prepared statements for hot paths
const insertOrder = db.prepare(`
  INSERT INTO orders (id, table_id, status, total, created_at)
  VALUES (?, ?, ?, ?, ?)
`);

// Transaction for order + items
const createOrder = db.transaction((order, items) => {
  insertOrder.run(order.id, order.tableId, order.status, order.total, order.createdAt);
  for (const item of items) {
    insertOrderItem.run(item.orderId, item.menuItemId, item.quantity, item.price);
  }
});
```

### Schema Design

```sql
-- Sync tracking
CREATE TABLE sync_queue (
  id TEXT PRIMARY KEY,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  operation TEXT NOT NULL, -- 'INSERT', 'UPDATE', 'DELETE'
  payload TEXT NOT NULL,   -- JSON
  created_at TEXT NOT NULL,
  synced_at TEXT,
  sync_error TEXT
);

CREATE INDEX idx_sync_queue_pending ON sync_queue(created_at)
  WHERE synced_at IS NULL;

-- Core tables
CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  local_id INTEGER,           -- Auto-increment for offline reference
  table_id TEXT,
  status TEXT NOT NULL,
  total REAL NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  synced_at TEXT,
  sync_version INTEGER DEFAULT 1
);

CREATE TABLE menu_items (
  id TEXT PRIMARY KEY,
  cloud_id TEXT,              -- Reference to cloud ID
  name TEXT NOT NULL,
  price REAL NOT NULL,
  category TEXT,
  variants TEXT,              -- JSON
  sync_version INTEGER,
  updated_at TEXT NOT NULL
);
```

### Sync Architecture

```
[POS Terminal]     [KDS]     [Site Gateway (SQLite)]
     |               |               |
     +---write------>+---write------>+
                                     |
                                     v
                              [sync_queue table]
                                     |
                                     v (when online)
                              [Cloud API]
```

## Alternatives Considered

### PostgreSQL on Site

**Pros:**

- Same database as cloud
- More features
- Team familiarity

**Cons:**

- Heavyweight for edge devices
- Requires PostgreSQL installation and configuration
- Higher memory and disk requirements
- Overkill for single-site data volume

**Verdict**: Too heavy for edge deployment.

### LevelDB / RocksDB

**Pros:**

- Extremely fast key-value operations
- Embedded, zero configuration
- Good for write-heavy workloads

**Cons:**

- No SQL queries
- No joins, relations, or complex queries
- Manual indexing and query implementation
- Harder to debug and inspect

**Verdict**: Need relational queries for POS operations.

### PouchDB / CouchDB

**Pros:**

- Built-in sync with CouchDB
- Conflict resolution
- Offline-first design

**Cons:**

- Less performant for real-time queries
- Different query paradigm (MapReduce views)
- Larger footprint
- Less familiar to team

**Verdict**: Sync complexity better handled in application layer.

### File-based JSON storage

**Pros:**

- Simple to implement
- Human-readable
- No database dependencies

**Cons:**

- No ACID guarantees
- No concurrent access
- Performance degrades with size
- No indexing

**Verdict**: Not suitable for production use.

## Consequences

### Positive

- **Zero configuration**: SQLite is embedded, no server setup
- **Small footprint**: <1MB binary, minimal memory usage
- **Excellent performance**: WAL mode provides concurrent access
- **ACID compliance**: Full transaction support
- **Crash recovery**: WAL provides durability
- **Portability**: Single file for database, easy backup
- **Tooling**: Many GUI tools (DB Browser for SQLite, sqlite3 CLI)
- **SQL support**: Full SQL for complex queries

### Negative

- **Single writer**: Only one write at a time (mitigated by fast writes and WAL)
- **No network access**: Must be on same machine as application
- **Limited scalability**: Not designed for massive datasets (acceptable for single site)
- **No user management**: No built-in access control
- **Type system**: Less strict typing than PostgreSQL

### Mitigations

| Concern                  | Mitigation                                     |
| ------------------------ | ---------------------------------------------- |
| Single writer bottleneck | WAL mode, fast writes (<1ms typical)           |
| Power failure            | WAL mode + NORMAL synchronous, UPS recommended |
| Disk corruption          | Regular backups, cloud sync                    |
| Large datasets           | Archive old orders, vacuum database            |

### Hardware Recommendations

| Component | Minimum        | Recommended            |
| --------- | -------------- | ---------------------- |
| CPU       | ARM Cortex-A53 | ARM Cortex-A72 or x86  |
| RAM       | 512MB          | 2GB+                   |
| Storage   | 8GB SSD        | 32GB+ SSD              |
| Power     | Basic          | UPS for clean shutdown |

## Migration / Reversal Plan

### Upgrading Database Schema

SQLite supports limited schema changes. For complex migrations:

1. **Simple migrations**: `ALTER TABLE ADD COLUMN`, `CREATE INDEX`
2. **Complex migrations**:
   - Create new table
   - Copy data
   - Drop old table
   - Rename new table

Use a migration tool (Prisma Migrate or custom) with version tracking.

### Migrating to PostgreSQL

If Site Gateway needs PostgreSQL:

1. Export SQLite data to SQL dump
2. Transform SQLite-specific syntax to PostgreSQL
3. Import to PostgreSQL
4. Adjust application connection string

**Trigger conditions**:

- Need for PostgreSQL-specific features
- Site hardware upgraded significantly
- Unified database stack requirement

### Backup Strategy

```bash
# Online backup (SQLite backup API)
sqlite3 gateway.db ".backup 'gateway-backup.db'"

# File copy with WAL (ensure no writes during copy)
# Or use sqlite3 .dump for SQL export
```

## References

- [SQLite WAL Mode](https://www.sqlite.org/wal.html)
- [SQLite Performance Optimization](https://www.sqlite.org/optoverview.html)
- [better-sqlite3 Documentation](https://github.com/WiseLibs/better-sqlite3)
- [SQLite vs Other Databases](https://www.sqlite.org/whentouse.html)
- [Prisma SQLite](https://www.prisma.io/docs/concepts/database-connectors/sqlite)
