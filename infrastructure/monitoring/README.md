# Ugostiteljski POS - Monitoring

Observability stack for the POS system. Runs as plain containers — no
Kubernetes.

## Components

- **Prometheus** — metrics scraping + alert rule evaluation
- **Grafana** — dashboards + alerting UI
- **cAdvisor** — container resource metrics
- **Node Exporter** — host (CPU, mem, disk) metrics
- **Redis Exporter** — Redis metrics
- **Postgres Exporter** — PostgreSQL metrics

## Quick start

```bash
# Make sure the shared network exists (docker-compose.yml creates it).
docker network create ugpos-network 2>/dev/null || true

# Start the monitoring stack
docker compose -f monitoring/docker-compose.monitoring.yml up -d
```

UIs (default ports):

| Service     | URL                          |
| ----------- | ---------------------------- |
| Prometheus  | http://localhost:9090        |
| Grafana     | http://localhost:3002         |

Default Grafana login: `admin / admin` (override with `GRAFANA_ADMIN_PASSWORD`).

## Layout

```
monitoring/
├── docker-compose.monitoring.yml   # Full stack
├── prometheus/
│   ├── prometheus.yml              # Scrape config
│   └── alerts.yml                  # Alert rules (basics)
└── grafana/
    └── provisioning/
        ├── datasources/datasource.yml
        └── dashboards/
            ├── provider.yml
            └── pos-overview.json
```

## Alert rules (summary)

The `alerts.yml` file covers the basics for Phase 0:
- `ServiceDown` (1m, critical)
- `HighRequestLatency` (p95 > 1s, 5m)
- `HighErrorRate` (5xx > 5%, 5m)
- `HighCPUUsage` (> 85%, 10m)
- `DiskSpaceLow` (> 85%, 5m)
- `PostgresConnectionsExhausted`
- `RedisMemoryHigh`
- `HealthCheckFailing` (custom `ugpos_health_status` metric)

Add Alertmanager here when ready to route alerts (Slack, email, PagerDuty).
