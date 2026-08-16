# Grafana dashboards

Dashboard JSON files live here (or in `grafana/dashboards/`) and are
auto-loaded by the provider defined in `provider.yml`.

- `pos-overview.json` — top-level POS overview (requests, latency, errors,
  resources, DB/Redis health).

Each dashboard template uses the Prometheus datasource. Drop additional
dashboard JSONs into this folder and Grafana will provision them.
