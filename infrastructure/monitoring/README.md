# Ugostiteljski POS - Monitoring

Observability stack for the POS system. Runs as plain containers — no
Kubernetes.

## Components

- **Prometheus** — metrics scraping + alert rule evaluation
- **Alertmanager** — alert routing, grouping, inhibition
  (**placeholder receivers — nothing reaches a human yet**, see below)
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

| Service      | URL                   |
| ------------ | --------------------- |
| Prometheus   | http://localhost:9090 |
| Alertmanager | http://localhost:9093 |
| Grafana      | http://localhost:3002 |

The app stack (`infrastructure/docker/docker-compose.yml`) must be running for
the `cloud-api`, `site-gateway`, `postgres` and `redis` scrape targets to
resolve — they are reached by compose service name over the shared
`ugpos-network` bridge, which that file creates.

Default Grafana login: `admin / admin` (override with `GRAFANA_ADMIN_PASSWORD`).

## Layout

```
monitoring/
├── docker-compose.monitoring.yml   # Full stack
├── prometheus/
│   ├── prometheus.yml              # Scrape config + alerting -> alertmanager
│   └── alerts.yml                  # Alert rules (basics)
├── alertmanager/
│   └── alertmanager.yml            # Routing + PLACEHOLDER receivers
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

## Alert delivery — NOT wired to a human

Alertmanager is now deployed and Prometheus pushes to it (`alerting:` block in
`prometheus/prometheus.yml`), so routing, grouping and inhibition are real and
reviewable. **Delivery is not.** Every receiver in
`alertmanager/alertmanager.yml` is a placeholder webhook pointing at a dead
local port, because this repository has no Slack workspace, SMTP relay or
PagerDuty account attached.

That is a deliberate choice over a `null` receiver: a failed delivery shows up
in `alertmanager_notifications_failed_total` and in the Alertmanager log,
whereas `null` would discard pages silently.

Before this counts as production alerting:

1. Replace the `webhook_configs` in `critical-placeholder` and
   `warning-placeholder` with a real destination.
2. Supply the credential via env var or Docker secret — never commit it.
3. Fire one alert end to end and confirm a human receives it.

Note the ordering that was applied when this was set up: the scrape targets in
`prometheus/prometheus.yml` were corrected **first**. `cloud-api` was scraping
`/metrics` (the real route is `/api/v1/metrics`) and `site-gateway` was scraped
on port 3000 (it listens on 3100), so both targets were permanently down and
`ServiceDown` would have paged continuously about the monitoring
misconfiguration rather than about the services. Fix scraping before enabling
delivery.
