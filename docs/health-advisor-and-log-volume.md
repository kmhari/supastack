# Health advisor and log volume control

Two Studio features served by the api. Both flags are in `STUDIO_FLAGS`
(`apps/api/src/routes/studio-flags.ts`).

## Log volume control

Studio: **Project Settings > General > Logs**. A user first turns on "Log volume controls" under
**Feature previews**; the flag `enableLogVolumeControls` only makes that preview available.

| Mode          | What is stored                                                                        |
| ------------- | ------------------------------------------------------------------------------------- |
| `all`         | Every log line. Default.                                                              |
| `errors_only` | Postgres lines at `ERROR`, `FATAL` or `PANIC`, and gateway responses with status 400+ |

Auth, REST, Realtime, Storage and Edge Function logs are not filtered in either mode.

How it works:

1. `PATCH /platform/projects/:ref/analytics/log-settings` with `{"debug_mode": "errors_only"}`
   stores the mode in `supabase_instances.log_debug_mode` (migration 0028) and answers at once.
   Needs `log_config.write` (developer and up); `GET` needs `log_config.read`.
2. The worker's `log-settings` lifecycle job rewrites
   `/var/supastack/instances/<ref>/volumes/logs/vector.yml` and restarts the project's `vector`
   container. The two added lines end in `# supastack:errors-only`.
3. A paused project gets the new file and picks it up on resume.

Limits:

- The restart takes a few seconds. Log lines written during it are not stored.
- The filter drops lines before they are stored. Switching back to `all` does not bring them back.
- With `errors_only` the gateway log holds failures only, so the four error-rate health checks
  answer "unavailable" and the API report charts undercount requests.
- If the job fails ("anchor not found"), the project's `vector.yml` was edited by hand. The
  stored mode and the file then disagree; fix the file and send the `PATCH` again with the other
  mode and back.

Check a project:

```sh
sudo grep -c 'supastack:errors-only' /var/supastack/instances/<ref>/volumes/logs/vector.yml
# 0 = all, 2 = errors_only
```

## Health advisor

Studio: **Advisors > Health** calls `POST /v2/projects/:ref/advisors/run` with the list of checks
it wants. Needs `advisors.run` (every organization role). Upstream's rules run on Supabase's own
servers and are not published, so the rules and thresholds below are ours
(`apps/api/src/services/health-advisor.ts`).

| Check                               | Reported when                                                          |
| ----------------------------------- | ---------------------------------------------------------------------- |
| `instance_db_down`                  | The `db` container is not running or is unhealthy                      |
| `instance_alert_firing`             | Any other project container is not running or is unhealthy             |
| `db_not_reachable`                  | The `db` container is up but a connection from the api fails           |
| `db_connection_limit_reached`       | Open connections are at 90% of `max_connections`, or Postgres refuses  |
| `log_data_api_error_rate_high`      | 10% or more of `/rest/v1` requests answered 5xx in the last 60 minutes |
| `log_auth_error_rate_high`          | Same for `/auth/v1`                                                    |
| `log_storage_error_rate_high`       | Same for `/storage/v1`                                                 |
| `log_edge_function_error_rate_high` | Same for `/functions/v1`                                               |

- An error rate needs at least 20 requests to that service in the window, and is computed from
  the newest 1000 gateway requests.
- Every other check name (the three Realtime checks, `db_connection_failing`,
  `instance_telemetry_lost` and the database lints) answers `advisor_check_unavailable`. Studio
  hides those, so a check that is not listed above never shows a finding.
- A project that is not running answers one `project_not_active` entry.
- A failed input (docker, Postgres or the logs query) turns its checks into
  `advisor_check_unavailable`. The route answers 200, 400, 401, 403 or 404, never 5xx.

The homepage health card (`healthAdvisorInHomepage`) and the issues inbox (`issuesInbox`) are off.
