# Ugostiteljski POS - Infrastructure

Phase 0 infrastructure for the hospitality POS system. Container-based
deployment (Docker / container runtime) — **no Kubernetes**.

## Structure

```
infrastructure/
├── docker/         # Local dev stack + production Dockerfiles
│   ├── docker-compose.yml              # Postgres, Redis, Adminer, Redis Insight
│   ├── Dockerfile.cloud-api
│   ├── Dockerfile.site-gateway
│   └── .dockerignore
├── iac/
│   └── Terraform/  # Managed infrastructure (DB, Redis, storage, LB, secrets)
├── monitoring/     # Prometheus, Grafana, alerting
├── scripts/        # DB + health + backup operational scripts
└── .env.example    # Local environment template
```

## Quick start (local dev)

```bash
# 1. Prepare environment
cp .env.example .env

# 2. Start the local stack
docker compose -f docker/docker-compose.yml up -d

# 3. Optional tooling UIs
docker compose -f docker/docker-compose.yml --profile tools up -d

# 4. Monitoring stack (optional)
docker compose -f monitoring/docker-compose.monitoring.yml up -d
```

## Ports (default)

| Service         | Port |
| --------------- | ---- |
| PostgreSQL      | 5432 |
| Redis           | 6379 |
| Adminer         | 8080 |
| Redis Insight   | 5540 |
| Prometheus      | 9090 |
| Grafana         | 3002 |
| MinIO (if used) | 9000 |

## Operati

DB migrations, health checks, and backups are in `scripts/`. See the
section READMEs for Terraform and monitoring specifics.
