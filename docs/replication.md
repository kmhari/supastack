# Replication pipelines

Studio's **Database > Pipelines** copies tables from a project's Postgres into an external
warehouse and keeps them in sync. Each pipeline is one
[supabase/etl](https://github.com/supabase/etl) replicator container (License: Apache-2.0),
started by the worker next to the project's own containers.

Destinations: **ClickHouse** (tried end to end) and **BigQuery** (same code path, not tried
against a real BigQuery). Snowflake and DuckLake are off in `STUDIO_FLAGS`
(`apps/api/src/routes/studio-flags.ts`) until their settings are mapped and tried.

## How it fits together

| Part                                                                      | Where                                                                                  |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Routes Studio calls (`/platform/replication/*`)                           | `apps/api/src/routes/platform-replication.ts`                                          |
| Sources, destinations, pipelines (`replication_*` tables, migration 0027) | control-plane database; destination secrets are envelope-encrypted with the master key |
| Tables, publications, replication state                                   | read from the project's Postgres as `supabase_admin` (`replication-source.ts`)         |
| Start / stop / delete / rollback                                          | worker job `supastack.replication` (`apps/worker/src/jobs/replication.ts`)             |
| The container                                                             | compose project `supastack-<ref>-etl-<pipeline>`, container `supastack-<ref>-etl-<id>` |
| Its files                                                                 | `/var/supastack/instances/<ref>/replication/<pipeline>/`                               |

The replicator joins the project's network and reaches Postgres as `db:5432`. Its image is pinned
by commit sha in `packages/shared/src/replication.ts` (`ETL_REPLICATOR_IMAGE`) and is pulled the
first time a pipeline starts on a host.

In the project's Postgres the replicator creates schema `etl` (its state tables, helper functions
and one event trigger) and replication slots named `supabase_etl_apply_<pipeline>` and
`supabase_etl_table_sync_<pipeline>_<table oid>`. Deleting a pipeline drops its slots and state
rows; the `etl` schema stays.

## Limits to know

- **Replication slots.** A project's Postgres has `max_replication_slots = 5` and Realtime holds
  one. A pipeline uses one slot plus one per table-sync worker (default 4), so Studio warns when
  they do not fit: set "max table sync workers" to 3 or less for the first pipeline, lower for
  more pipelines.
- **The destination must be reachable from the project's containers**, not from the api. The api
  only checks the shape of a destination; a wrong host or password shows as the pipeline's
  `failed` status and in the container log.
- **A slot holds WAL while its pipeline is stopped** (up to `max_slot_wal_keep_size`, 4 GB). Delete
  a pipeline that will not run again.
- **Deleting a pipeline keeps the copied data in the destination.** A new pipeline pointed at the
  same destination database then shows the table as `error` (`DestinationTableAlreadyExists`):
  use an unused database, or drop the old tables there and use **Restart replication**.
- **Pausing a project** stops Postgres but not the replicators: they restart until the project
  resumes and show `failed` meanwhile.
- **Existing projects need nothing new**: no template change, no restart.

## Looking at a pipeline

```sh
REF=<project ref>
docker ps -a --filter "name=supastack-$REF-etl-"          # one container per pipeline
docker logs --tail 50 supastack-$REF-etl-<pipeline>       # the replicator's own log

# slots and per-table state, in the project's Postgres
docker exec supastack-$REF-db-1 psql -U supabase_admin -d postgres -c \
  "select slot_name, active, wal_status from pg_replication_slots" -c \
  "select pipeline_id_v2, table_id::regclass, state from etl.replication_state where is_current"
```

A pipeline whose status is `failed` with `startup_failed` never got a container: the reason is
in `replication_pipelines.last_error` and in the worker log (`docker compose logs worker`).

## A table is stuck in error

Studio's table row has **Restart replication** (rollback). It stops the replicator, puts the
table back to `queued`, and starts it again, which copies the table from scratch.

## Removing everything by hand

Only if a delete from Studio did not finish (the worker was down):

```sh
cd /var/supastack/instances/$REF/replication/<pipeline>
docker compose -p supastack-$REF-etl-<pipeline> -f docker-compose.yml down
docker exec supastack-$REF-db-1 psql -U supabase_admin -d postgres -c \
  "select pg_drop_replication_slot(slot_name) from pg_replication_slots
    where slot_name like 'supabase_etl_%<pipeline>%' and not active"
rm -rf /var/supastack/instances/$REF/replication/<pipeline>
```

`docker-compose.yml` in that directory holds the destination secret and the database password
as environment values (mode 600), like the project's own `.env`.
