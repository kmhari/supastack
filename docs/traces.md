# Traces and the telemetry store

Studio's **Logs** page (unified logs) and its **Trace** tab read from a ClickHouse
instance that runs in the control plane. Each project gets its own database there.

## What runs where

| Piece                       | Where                                      | What it does                                                                                                                                                                                  |
| --------------------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `clickhouse` service        | control plane (`infra/docker-compose.yml`) | Stores logs and spans. No host port. Reached by the api and worker on `internal`, and by every project's `vector` on the shared `supastack-telemetry` network (alias `supastack-clickhouse`). |
| Kong `opentelemetry` plugin | each project                               | Starts a trace per request, sends spans to `vector:4318`, returns the id in `x-trace-id`, and writes it as the last field of the access log.                                                  |
| GoTrue tracing env          | each project                               | Joins the gateway's trace and sends its spans to `vector:4318`.                                                                                                                               |
| `vector`                    | each project                               | Receives OTLP spans (`4317`/`4318`), shapes spans and every parsed log line into rows, and writes them to the project's database. Logflare still gets the same log lines as before.           |
| api                         | control plane                              | `GET\|POST /platform/projects/:ref/analytics/endpoints/logs.all.otel` runs Studio's ClickHouse SQL; `GET /v2/projects/:ref/analytics/traces/:trace_id` returns one trace.                     |
| api                         | control plane                              | `GET\|POST /v1/projects/:ref/analytics/endpoints/logs` runs the same SQL for Management API clients: the MCP `query_logs` tool and the CLI.                                                   |

## Per-project isolation

For project `<ref>` the worker creates, at provision time:

- database `p_<ref>` with tables `logs` (kept 7 days) and `spans` (kept 3 days);
- login `p_<ref>_w` — `INSERT` on that database only, used by the project's vector;
- login `p_<ref>_r` — `SELECT` on that database only, under the `supastack_reader`
  settings profile (`readonly = 2`, 15 s per query, 10 000 result rows, 500 MB).

The api runs every dashboard query as `p_<ref>_r`, so SQL typed in Studio cannot read
another project, write anything, or call out to other hosts. Both passwords are an
HMAC of `CLICKHOUSE_PASSWORD` and the ref; nothing extra is stored. Deleting a project
drops its database and both logins.

## Setup

- `install.sh` adds `CLICKHOUSE_PASSWORD` to `infra/.env` (re-run it on an existing
  host to get the value; it never overwrites one).
- `docker compose up -d` in `infra/` starts `clickhouse` and creates the
  `supastack-telemetry` network. A project's stack will not start without that network.
- This store is a project's only log store; the stack has no Logflare. If the store is
  down or `CLICKHOUSE_PASSWORD` is unset when a project is provisioned, provisioning
  fails with the reason in the project's error, and no stack is written.

## Using it

1. In Studio open **Feature previews** and turn on **Request traces**.
2. Open **Logs**, pick an API Gateway row, open the **Trace** tab.

Flags served to Studio: `enableTracesWaterfall: true`, `otelUnifiedLogs: true`,
`otelLegacyLogs: true`, `otelReports: true` (`apps/api/src/routes/studio-flags.ts`).
The last two point the per-service log pages, the Logs Explorer and the
Observability reports at this store instead of Logflare.

The api reads logs from this store only:

| Reader                                                    | What it reads                                               |
| --------------------------------------------------------- | ----------------------------------------------------------- |
| `…/analytics/endpoints/logs.all.otel`, `logs.all`, `logs` | The caller's ClickHouse SQL.                                |
| Health Advisor error-rate checks                          | Status and path of the last hour's `edge_logs` rows.        |
| Admin console, `project:<ref>:<service>`                  | The newest lines of one source.                             |
| `/v1/projects/:ref/analytics/endpoints/logs.all`          | Nothing: answers 410, as the Management API now does.       |
| Other `/platform/…/analytics/endpoints/<name>`            | Nothing: `service-health`, `usage.*` and the like are `[]`. |

## Gateway log fields

Studio's reports read these `log_attributes` of an `edge_logs` row:

| Field                             | From                                                                      |
| --------------------------------- | ------------------------------------------------------------------------- |
| `identifier`                      | The project ref, taken from the container name. Written on every source.  |
| `request.path`, `request.search`  | The request line, split at the first `?`.                                 |
| `request.headers.content_length`  | Kong `$http_content_length`. Absent when the request has no body.         |
| `response.headers.content_length` | Kong `$body_bytes_sent`.                                                  |
| `response.origin_time`            | Kong `$upstream_response_time` in ms. Absent when Kong answers by itself. |

The sizes and the origin time are extra fields at the end of Kong's access log
(`KONG_NGINX_HTTP_LOG_FORMAT`), parsed by `kong_logs` in `volumes/logs/vector.yml`.

## Limits

- **Projects created before this feature are not changed.** Their stack is a frozen
  copy of the old template: no spans, and their Logs page answers
  "Logs are not available for this project yet" (HTTP 503). They also keep their
  `analytics` (Logflare) container, which nothing reads any more.
- **Projects created before the gateway log fields are not changed either.** Their
  API, Storage and PostgREST reports stay empty, because those reports filter on
  `identifier`.
- The Edge Functions report reads a `function_edge_logs` source that no project writes.
- Only Kong and GoTrue send spans. PostgREST, Storage, Realtime and Edge Functions
  appear in a trace only as the gateway's own spans.
- Every request is traced (`KONG_TRACING_SAMPLING_RATE: "1.0"`) with all of Kong's
  instrumentations, about 12 spans per request.
- Rotating `CLICKHOUSE_PASSWORD` changes every derived password. Projects keep the
  old writer password in `volumes/logs/vector.yml`, so writes stop until they are
  re-provisioned.
- Store size is not capped beyond the two retention periods.

## Checks

```sh
# rows arriving for a project
docker compose -f infra/docker-compose.yml exec clickhouse sh -c \
  'clickhouse-client --password "$CLICKHOUSE_PASSWORD" -q "SELECT source, count() FROM p_<ref>.logs GROUP BY 1"'
# vector's view of the sinks
docker logs supastack-<ref>-vector-1 2>&1 | grep -i clickhouse
```
