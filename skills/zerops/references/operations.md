# Operations — scaling, storage, observability, production

## Contents

- [Project core](#project-core)
- [Autoscaling](#autoscaling)
- [Vertical autoscaling](#vertical-autoscaling)
  - [Changing scaling on a live service](#changing-scaling-on-a-live-service)
- [Horizontal scaling](#horizontal-scaling)
  - [Moving a managed database to HA](#moving-a-managed-database-to-ha)
- [Persistence](#persistence)
- [Object storage](#object-storage)
- [Local storage](#local-storage)
- [SeaweedFS and the shared-storage migration](#seaweedfs-and-the-shared-storage-migration)
- [Backups](#backups)
  - [Coverage](#coverage)
  - [Schedule, tags, retention](#schedule-tags-retention)
  - [Restoring](#restoring)
- [Logging](#logging)
- [Metrics and observability](#metrics-and-observability)
- [Platform maintenance](#platform-maintenance)
- [Production checklist](#production-checklist)
- [Billing and stopped projects](#billing-and-stopped-projects)

## Project core

Every project runs a core: logger, statistics, HTTP routing with automatic SSL, IP routing with
firewall.

| | Lightweight | Serious |
|---|---|---|
| Infrastructure | single container | multi-container, highly available balancers (services need their own HA) |
| Build time included | 15 hours | 150 hours |
| Backup space | 5 GB | 25 GB |
| Egress | 100 GB | 3 TB |
| Failover | limited | comprehensive |
| Platform maintenance of the core's server | **whole project unreachable from the internet**, services on other servers included; logs, web terminal and the private network between services are down too | stays reachable |
| SSL, certificates, balancer, IPv6 | yes | yes |

`corePackage: LIGHT` (default) or `SERIOUS` in the import YAML.

The upgrade LIGHT → SERIOUS is **one-way and partially destructive**: all project logs and
statistics are lost (forwarded ones are not), services are network-unavailable for ~35 s on
average, the unused rest of the Lightweight period is refunded as promo credit and the first month of
Serious ($10) is charged, and free resource allowances reset to the Serious limits. IP addresses are
unchanged. Choose deliberately at creation time.

## Autoscaling

| Service type | Vertical | Horizontal |
|---|---|---|
| Runtimes (Node.js, Go, PHP, Python, Java, …) | yes | yes, 1–10 containers |
| Linux containers (Alpine, Ubuntu) | yes | yes, 1–10 containers |
| Managed DB (PostgreSQL, MariaDB, ClickHouse) | yes | no — fixed by `:single` (1) / `:ha` (3) |
| Managed cache (Valkey, KeyDB) | yes | no — fixed by the variant |
| SeaweedFS | yes | no — `:single` (1) / `:ha` (**2**) |
| Local storage | yes | no — single container only, no HA variant |
| Object storage | no | no — fixed quota, changeable in the GUI |
| Docker | no (manual, restarts the VM) | manual only, restarts the VM |

Pick the axis by symptom: CPU/memory pressure → vertical; request volume on a stateless service →
horizontal; disk filling → vertical disk; latency-sensitive on SHARED CPU → switch to DEDICATED.

## Vertical autoscaling

### CPU modes

| Mode | Behavior | For |
|---|---|---|
| `SHARED` | physical core shared with up to 10 tenants; throughput varies 1/10–10/10 | dev, staging, low-traffic production |
| `DEDICATED` | exclusive full physical cores | production, CPU-bound work |

CPU mode can be changed **once per hour**. `startCpuCoreCount` (default 2) is what a container gets
at start — raise it for heavy initialization.

### Thresholds

- `minFreeCpuCores` — 0.0–1.0, default 0.1. DEDICATED only. Scale up when free capacity on a single
  core drops below this.
- `minFreeCpuPercent` — 0–100, default 0 (disabled). DEDICATED only. Total free capacity across all
  cores.
- `minFreeRamGB` — default 0.0625 (64 MB).
- `minFreeRamPercent` — default 0 (disabled).

SHARED CPU scales too, without thresholds: when a shared core is busy, Zerops adds CPU to the
containers using most of it, up to the service's maximum.

RAM uses **two independent thresholds and the one yielding more free memory wins**. With 12 GB
granted, `minFreeRamGB: 0.5` (500 MB) and `minFreeRamPercent: 5` (600 MB) → the 600 MB threshold
applies, and it grows automatically as RAM grows.

**Do not set `minFreeRamGB: 0` and `minFreeRamPercent: 0` together** — the API rejects it with
"Invalid custom autoscaling value".

### Limits and timing

| Resource | Min | Max |
|---|---|---|
| CPU cores | 1 | 8 |
| RAM | 0.125 GB | 48 GB |
| Disk | 1 GB | 250 GB |

PostgreSQL and MariaDB raise the RAM minimum to 0.25 GB. A runtime container *starts* with at least
0.25 GB (or the maximum, if lower) and scales down to the minimum afterwards.

These maxima are the paid tier. Before its first top-up (promo credit does not count) an
organization is on the free tier: 3 cores, 6 GB RAM, 100 GB disk, 3 containers per service, no
DEDICATED CPU, 2 projects, 20 services per project.

| | CPU | RAM | Disk |
|---|---|---|---|
| Collection interval | 10 s | 10 s | 10 s |
| Scale-up window | 20 s | 10 s | 10 s |
| Scale-down window | 60 s | 120 s | 300 s |
| Minimum step | 0.1 core | 0.125 GB | 0.5 GB |
| Maximum step | 40 | 32 GB | 128 GB |

RAM and disk scale up on a single measurement; CPU needs two consecutive ones (~20 s) to ignore
spikes. Scale-down is deliberately slow to prevent flapping. Growth is exponential — small steps
first, larger under sustained load.

**Disk only grows, never shrinks.** A high `minDisk` is permanent for that container's lifetime.

### Spike protection

Autoscaling reacts in 10–20 s. `npm install`, `go build` and `cargo build` spike faster than that.
Set `minRam` high enough to absorb the first spike rather than relying on autoscaling — thresholds
handle gradual growth, not sub-10-second spikes. Services running pre-built artifacts only need
`minRam` to cover the startup peak (JVM heap, SSR warm-up).

### Disabling autoscaling

Set min = max for the resource: `minRam: 2, maxRam: 2`. Not with a low RAM value: activating a new
version needs extra memory briefly, and a deploy then fails with `signal: killed` (runtime log:
`OOM Alert: … memory limit exceeded`). Keep the minimum low and raise the maximum.

### Presets

Fields for a `services:` entry in the import YAML:

```yaml
services:
  - hostname: app
    type: alpine/nodejs@22
    # Development — cheapest
    minContainers: 1
    maxContainers: 1
    verticalAutoscaling: { cpuMode: SHARED, minCpu: 1, maxCpu: 2, minRam: 0.25, maxRam: 1 }
```

Production, same shape: `minContainers: 2`, `maxContainers: 6`,
`verticalAutoscaling: { cpuMode: DEDICATED, minCpu: 2, maxCpu: 8, minRam: 2, maxRam: 8 }`.
Burst: `minContainers: 1`, `maxContainers: 10`,
`verticalAutoscaling: { cpuMode: SHARED, minCpu: 1, maxCpu: 8, minRam: 1, maxRam: 16 }`.

### Changing scaling on a live service

`verticalAutoscaling` and `minContainers`/`maxContainers` in the import YAML apply **at creation**.
Re-importing does not update a running service: `service-import` on an existing hostname is not an
update path, and `override: true` works only for runtime services, where it *replaces* the service
and forces a redeploy.

To change CPU mode, min/max CPU/RAM/disk, thresholds or container count on an existing service:
**GUI → service → Automatic scaling configuration**, `zops scale set`, or the REST API. Everything
except the `:single`/`:ha` variant can be changed there. PostgreSQL's `profile` can also be changed
at any time.

Calling `PUT /service-stack/{id}/autoscaling` directly has three traps, none of them in the spec:

- **The spec's key names are wrong.** It names the blocks `verticalAutoscalingNullable` and
  `horizontalAutoscalingNullable`. The server ignores those keys, treats the block as empty and
  **clears the service's own settings** back to the type's defaults, answering 200 all the same.
  Send `customAutoscaling.verticalAutoscaling` and `customAutoscaling.horizontalAutoscaling`, the
  keys the service reports.
- **The body replaces the whole custom block.** A key left out is not "keep it". Send every field:
  `cpuMode`, `startCpuCoreCount`, `swapEnabled`, `minFreeResource`, `minResource`, `maxResource`
  and, where the service has a container range, both container counts. Echo
  `autoscalingProfileId` and `autoscalingProfileOverrides` when the service carries them.
- **Take each untouched field from the right block.** `currentAutoscaling` fills inherited values
  in with the type's or profile's defaults, and sending one back pins it. Echo `cpuMode`,
  `startCpuCoreCount`, `swapEnabled` and `minFreeResource` from `customAutoscaling`, `null` where
  inherited (`minFreeResource` as an object of four `null`s). Send the min/max limits and
  container counts from `currentAutoscaling`, as the GUI does: they become the service's own and
  override a profile. A `null` limit inside `minResource` / `maxResource` has not been seen to work.

The write is queued: a 200 means accepted. Re-read the service and compare `currentAutoscaling`
before relying on the change. `zops scale set` does all of this, including the check.

Decide from evidence: **GUI → Service containers & Overview** shows CPU, RAM and disk over time,
container-count changes, and past scaling events.

`zsc scale` is a *temporary* override inside the configured min/max — it cannot exceed the
configured maximum and silently clamps, so it is not a way to apply a config change. See
[`cli.md`](cli.md#zsc-scale-cpuram-value-durationauto).

**PostgreSQL restarts on some scaling changes.** Zerops regenerates the config and applies it with a
reload; if the granted RAM crosses a memory step — `256 MiB`, `512 MiB`, `1 GiB`, `2 GiB`, `4 GiB`,
then multiples of `8 GiB` — it restarts instead (rolling in HA, a short outage in single). Keep
`minRam` and `maxRam` within one step to rule restarts out.

## Horizontal scaling

`minContainers` / `maxContainers`, 1–10, runtimes and Linux containers only. New containers are
added once vertical scaling reaches its maximum. Set min = max to disable.

**A service with one container is unavailable for a few minutes during platform maintenance of its
server**; with `minContainers: 2` or more it stays available.

**Your application must be stateless**: no file-based sessions, no local uploads, no in-memory
state that matters. Otherwise scaling silently breaks behavior.

Managed services scale by the `:single` / `:ha` type variant only, immutable after creation.
`:single` is unavailable during platform maintenance of its server; `:ha` stays available with a
short failover. HA containers are placed on different physical machines in nearly all cases. HA
recovery disconnects the failed container, creates a replacement on different hardware, syncs data
from healthy copies, and removes the failed one. PostgreSQL HA also exposes read replicas on 5433.

### Moving a managed database to HA

`:single` → `:ha` is a **new service**, not an edit, and hostnames are unique within a project — so
this is a data migration, not a toggle. Do not start by deleting anything. A major-version upgrade
of a managed service takes the same path — there is no in-place upgrade.

1. **Back up, then protect the tag in the GUI.** `zsc backup-create db` from any container creates
   it; tagging is not available headlessly, so add `protected` in **Backups List & Configuration**
   before continuing — an untagged manual backup is prunable.
2. **Create the new service** under a different hostname (`dbha`), with the `:ha` variant. Set
   `profile` explicitly — HA defaults to `oltp-production`, which over-provisions.
3. **Move the data** over the VPN: `pg_dump`/`pg_restore` from old to new, or restore the downloaded
   backup schema by schema.
4. **Repoint every `${db_*}` reference** in `zerops.yaml` to the new hostname, redeploy, and verify
   the app actually talks to the new database.
5. **Delete the old service last.** Its backups survive 7 days.

If the hostname must stay `db`, that is a second migration: rename by repeating the process back
onto a freshly created `db` after the old one is gone.

Docker services run in **VMs**: no autoscaling, resource or VM-count changes restart the VM, disk
can only grow. Always pin image tags — `:latest` is cached and will not re-pull.

## Persistence

**The container filesystem is replaced on every deploy.** Files survive reload, restart and
stop/start; they are lost on deploy and on container replacement (scale-up/down, failover).

| Data | Where |
|---|---|
| User uploads, media | Object storage |
| Sessions, cache | Valkey |
| Database dumps | Object storage |
| Temporary files | Container disk is fine |
| Build artifacts | `deployFiles`, not storage |
| SQLite, Prometheus, Gitea — anything needing locking, mmap, a real FS | Local storage (`run.volume`) |
| Files shared between containers and services over the network | SeaweedFS |

## Object storage

S3-compatible. One bucket per service, auto-named, immutable. Configuration and generated
variables in [`service-catalog.md`](service-catalog.md#object-storage). Key points:

- **Path-style addressing is mandatory** — `AWS_USE_PATH_STYLE_ENDPOINT: "true"` or the SDK's
  equivalent.
- Use `${storage_apiUrl}` (full `https://`) as the endpoint. Never `http://`.
- Region is required by SDKs — use `us-east-1`, not the service's `location` variable (`prg1`).
- Runs on infrastructure separate from the rest of the project; reachable from Zerops and from the
  internet.
- **Not covered by Zerops backups**, no copy elsewhere, and object versioning is off — a deleted or
  overwritten file cannot be restored. Copy buckets out yourself (`rclone` or another S3 tool).

## Local storage

`local-storage:single@1` — a persistent volume on one physical machine, mounted with `run.volume`
in `zerops.yaml` (catalog entry in [`service-catalog.md`](service-catalog.md)). Operational facts:

- **Not HA, and it pins its users.** Every container of every service that mounts the volume is
  placed on the volume's machine. A hardware failure or maintenance of that machine stops all of
  them together, even a service with several containers; recovery of the data is not guaranteed.
  Horizontal scaling is capped by that one machine.
- One volume per runtime service; several services can mount the same volume. Runtime containers
  only — not build, not prepare.
- The service's own maintenance container has the volume at `/data`, with web terminal, file
  browser and SSH like a runtime.
- **Backups are a `.tar.gz` of the live volume**, so a database file can be captured mid-write and
  not restore. For SQLite and other embedded databases, write a consistent copy onto the volume on a
  cron and let the backup pick it up:

  ```yaml
  run:
    crontab:
      - command: sqlite3 /mnt/vol/app.db ".backup /mnt/vol/backup/app.sqlite"
        timing: "30 * * * *"
        allContainers: false
  ```

  `sqlite3` is not in the base images — install it in `run.prepareCommands`.

## SeaweedFS and the shared-storage migration

**Shared storage is deprecated.** Every existing shared-storage service was converted in place to a
SeaweedFS service — same hostname, containers and data. `shared-storage:ha|single` still imports
and creates SeaweedFS; prefer `seaweedfs:ha@3.85` / `seaweedfs:single@3.85`. The import `mount:`
field is **rejected** (`yamlMountDeprecated`), the GUI connections page is gone, and the API
dropped the connect/disconnect endpoints.

Zerops no longer mounts SeaweedFS for you; the runtime mounts it itself (see
[`cli.md`](cli.md#zsc-shared-storage-mount-name--seaweedfs-mount-shortcut)). Old connections live on
as the runtime's `zeropsSharedStorageMounts` env var (`|`-separated hostnames, mounted at
`/mnt/<hostname>` on container start) — **best-effort, logs a deprecation warning, and will be
removed.** Migration, per runtime service:

1. Back up the storage.
2. Add a mount to `zerops.yaml` at the **same path**: a `startCommands` entry
   `sudo zsc shared-storage mount <storage>`, or `--background` in `initCommands` when init commands
   need the files.
3. Delete `zeropsSharedStorageMounts` (or drop the hostname from its list). **Applied live** — the
   managed mount disappears from running containers immediately, so do 3 and 4 back to back.
4. Deploy. Delete the variable **before** the deploy, otherwise both mounts target one directory.
5. Replace `mount:` in import files with the `startCommands` entry.

Rollback: put the hostname back in `zeropsSharedStorageMounts`, drop the start command, deploy.

To leave SeaweedFS for Local storage instead: stop all writers, import the `local-storage` service
plus a throwaway `ubuntu` service (`startWithoutCode: true`) that mounts both, `cp -a` / `rsync -aH`
across, remove the old mounts, set `run.volume` with `mountPath: /mnt/<old-hostname>` so the app is
unchanged, deploy, verify, then delete the migrator and the stopped SeaweedFS. A service that
mounted several storages must merge them into subdirectories of one volume.

SeaweedFS facts that bite:

- **Not for databases** — locks are per mount only and the store is append-only. SQLite, TSDBs →
  Local storage.
- **60 GB data cap** regardless of disk scaling. HA master failover makes it unavailable ~30 s.
- The filer at `http://<storage>.zerops:8888` is **unauthenticated**, project network and VPN only.
  HTTP uploads cap at 64 MB per file; mounted writes are chunked and unlimited.
- A mount started from `initCommands` (`--background`, or raw `weed fuse`) is **not restarted** if
  it dies; the `startCommands` form is.
- `df` inside the mount is misleading — use the GUI.

## Backups

**Backups run automatically every day between 00:00 and 01:00 UTC by default** — there is nothing
to switch on. Manage them at GUI → service → **Backups List & Configuration**.

### Coverage

| Covered | Not covered |
|---|---|
| PostgreSQL, MariaDB, Qdrant, NATS, Meilisearch, **Local Storage**, **SeaweedFS**, **Valkey** | Runtimes, **Object Storage**, **KeyDB** (legacy), **Elasticsearch** (dropped from the list upstream) |

**Valkey has no backup schedule by default** — the one exception to the daily default. Set a
schedule on the service or back it up manually if the data must outlive AOF persistence and
replication. The backup is an RDB snapshot (`valkey-cli --rdb`), gzipped as `.rdb.gz`.

**ClickHouse** is not on the automatic path — use the native `BACKUP ALL …` SQL command as
superuser, which produces a `.tar.gz`.
**Object storage** needs its own scheme: S3 lifecycle policies, or `zsc object-storage backup` on a
cron (see [`cli.md`](cli.md#zsc-object-storage)).

### Schedule, tags, retention

Schedules: none / daily (default) / weekly / monthly / custom CRON (`min hour dom mon dow`).
Every backup is a full backup; a large database backed up often belongs on `:ha`.

Tags drive retention:

- **Automatic**: `daily` on every automatic backup, `weekly` on the first of each week (Monday UTC),
  `monthly` on the first of each month.
- **User tags**: up to 24 chars, `[A-Za-z0-9:-_]`.
- **Protected tags**: named in the retention config; those backups are exempt from automatic
  deletion.

**Manual backups get no automatic time tag, so without a protected tag they can be pruned.** Always
tag a pre-migration backup.

Retention defaults: at least 7 daily + 4 weekly + 3 monthly, max 50 backups per service. Storage:
5 GB included on Lightweight, 25 GB on Serious, 1 TiB technical maximum per project; beyond the
included tier it is billed. A backup that would exceed the storage limit is simply not stored.

Backups of a **deleted** service are still reachable at project level during the grace period:
`GET /project/{id}/backup` lists them, `POST /project/{id}/backup/download-url/{serviceStackId}/{date}`
downloads one, `DELETE /project/{id}/backup/{serviceStackId}/{date}` removes it (via `zops api`).

Backups are encrypted end-to-end with a per-project X25519 key, stored in the project's datacenter
and decrypted only on download — so a downloaded backup restores into any service of the same type,
in another project too (e.g. seeding a preview environment). There is no built-in copy action.
After a service or project is deleted, backups survive a **7-day grace period** — then the key is
destroyed and the data is unrecoverable.

### Taking one before a risky change

**There is no `zcli backup` command** in v1.1.0, the current release. The headless path is from
inside any container in the project:

```sh
zsc backup-create db
```

It takes a service name and nothing else. `features/backup.mdx` shows
`zsc backup-create <svc> --tags pre-deploy,protected`, but the `zsc` reference lists no such flag —
do not rely on it. **Treat it as unable to set tags**, so a headless backup is untagged —
and per the retention rules above, an untagged manual backup gets no automatic time tag and can be
pruned. To take a genuinely protected pre-migration backup from outside, use
`zops backup create db --tag <protected-tag>` (or `zops backup tag` afterwards); otherwise tag it in
the GUI (**Backups List & Configuration**). `zops backup` also lists, deletes, configures retention
and issues download URLs — only restore has no API.

### Restoring

Zerops creates and stores backups; **restore is service-specific and manual**. Download the backup
from the GUI, then:

| Service | Format | Restore |
|---|---|---|
| PostgreSQL | `.zip` of per-schema `pg_dump -Fc` dumps | `pg_restore -d db <schema>.dump` per schema. Plain `psql` cannot read these — convert first with `pg_restore -f schema.sql <schema>.dump` if you need SQL |
| MariaDB | `.xb.gz` (`mariabackup`, xbstream + gzip) | mariabackup restore — **not** a `mysqldump` file |
| Local storage | `.tar.gz` of the live volume | `tar -xzf backup.tar.gz -C /data` in the storage's own container, or `-C <mountPath>` in a runtime that mounts it. A live DB file in it may be torn — restore the app-level copy |
| SeaweedFS | `.tar.gz` of the whole filesystem | `tar -xzf backup.tar.gz -C /mnt/<hostname>` from a runtime container that has it mounted. Not through the filer HTTP API, which caps uploads at 64 MB |
| Meilisearch | `.dump` | Meilisearch import |
| Qdrant | `.snapshot` | Qdrant snapshot restore |
| NATS | `.tar.gz` | extract |

Reach the database over the VPN to run these. **Test a restore periodically in a non-production
project** — an untested backup is a guess.

### When a backup fails

Check the service log around the scheduled time, verify the service is healthy and has resources,
check `status.zerops.io` for platform incidents and maintenance, then contact support with the
service name, the failure time and the logs. A scheduled backup whose time falls into platform
maintenance of its container is skipped and runs at the next scheduled time.

## Logging

Three log types: **build**, **runtime prepare**, and **runtime/database** (stdout/stderr).

Each project keeps its logs in its own **VictoriaLogs** instance (since May 2026; Vector ingests,
syslog-ng forwards). The GUI's project **Logs browser** embeds the VictoriaLogs UI, and the same
instance answers **LogsQL** over HTTP. The reference docs mention the UI; only the announcement
mentions the HTTP API.

Retention is fixed: up to 1 year or 1 GiB per project, oldest deleted first — forward logs to keep
more. Secret values of 4+ characters are replaced with `[REDACTED]` before storage (exact matches
only; an encoded secret stays visible). Timestamps are UTC. `zcli service log` returns at most
1000 lines. The balancer's HTTP access log (client IP, URL with query, referrer, user agent) cannot
be turned off or anonymized.

```sh
zops logs api --since 1h --severity ERROR
zops logs api --since 2d --until 1d --grep 'connection refused'
zops logs api --since 1d --query '* | stats by (appName) count() lines'
zops logs api --build                       # the newest build's log
zops logs api --follow
zcli service log -S <service-id> --follow --format JSON
```

**Raw LogsQL API.** `GET /project/{id}/log` (any project role, `READ_ONLY` included) returns
`urlUi` = `https://<proxy>/logs-ui/<accessToken>/login`. Drop `login` and append
`select/logsql/query`, `hits`, `stats_query`, `field_names` or `field_values` — the token in the
path is the only auth, and it expires after about an hour. `extra_stream_filters={stackId="<id>"}`
scopes a query to one service whatever the query text says. Ingest and admin paths are not
exposed. **Verified live**, October 2026:

| Field | Holds |
|---|---|
| `stackId` / `stackName` | Service id and hostname, as the API knows them. Build output sits under a temporary `build<host>v<n>` service |
| `serviceId`, `serviceName` | An internal id and the container role (`runtime`, `db`) — **not** the service id |
| `containerId`, `containerName`, `hostname` | The container |
| `appName` | Syslog tag: `zerops@zerops` for the process's stdout, `zbuilder@<appVersionId>` for build output |
| `facility`, `severity` | Numbers as strings: facility 16 = application, 17 = webserver access log, others are system daemons and cron |
| `_msg` | The message; absent when empty |

Stream fields are `stackId`, `serviceId`, `containerId` and `appName`. A whole-history `sort` can
fail with *requires more than 46MB of memory* — bound the time range.

Plain stdout/stderr is recorded at "info" level. **Emit syslog format if you need severity
filtering.**

Forwarding is available to Better Stack, Papertrail, and self-hosted ELK. Zerops forwards over
**UDP syslog** — a self-hosted Logstash must listen on UDP. In a custom `syslog-ng` config use the
source name `s_src` (not `s_sys`); system certificates live at `/etc/ssl/certs`.

Configured in the GUI, or headlessly with
`zops project logging --type syslog --config ./syslog.conf [--certificate ./ca.pem]`. The config
block is passed through verbatim, so its syntax is the collector's, not Zerops'. `--type ''`
stops forwarding.

## Metrics and observability

Built-in: **GUI → Service containers & Overview** for CPU/RAM/disk history, container count and
past scaling events. That is the first place to look for a resource question. Project statistics are
lost on a core upgrade; forwarded ones are not.

### Advanced Observability

A one-click GUI integration that deploys a self-hosted stack, either into the project (**local**) or
into a dedicated project (**global**):

- **ELK** — Elasticsearch as `elkstorage`, Kibana as `kibana`, plus `apmserver` for tracing and
  `logstash` for log collection.
- **Prometheus + Grafana** — `prometheus`, `grafana`, `grafanadb` (Postgres), `prometheusbackups`
  (S3, since Prometheus is single-instance filesystem-only). A `prometheuslight` forwarder service
  in a source project remote-writes into a central one.

Credentials for Kibana / Grafana are in the project's **Advanced Observability** section in the GUI.
Out-of-the-box dashboards cover service scaling and resources, PostgreSQL (with HAProxy metrics in
HA), MariaDB and Valkey.

### Exposing your own metrics

`ZEROPS_PROMETHEUS_PORT` is a variable **you set on your own service**, not a platform-provided
value:

1. Expose an HTTP `/metrics` endpoint on any port. Only the `/metrics` path is scraped and the path
   is not configurable.
2. Set `ZEROPS_PROMETHEUS_PORT` on the service — `9090`, or `9090,9091` for several ports.

Managed services expose their own exporters on this variable too (e.g. Valkey at `db:9121`).

To scrape something *outside* the project, point the Prometheus core at it explicitly:
`zops project prometheus --target metrics.example.com:9090 --label env=prod`, or
`--config-file <json>` for more than one target group.

Some PostgreSQL dashboards need `CREATE EXTENSION IF NOT EXISTS pg_stat_statements;` as superuser
followed by a service restart.

### Tracing

APM through the ELK stack: set `ELASTIC_APM_ACTIVE=true` (it defaults to `false` on Zerops),
`ELASTIC_APM_SERVICE_NAME`, `ELASTIC_APM_SERVER_URL` and `ELASTIC_APM_SECRET_TOKEN` from the GUI,
then restart the service. Traces appear in Kibana under *Applications → Traces*.

## Platform maintenance

Zerops restarts or moves containers for server maintenance (security updates are the most frequent
reason) on no fixed schedule — weekly in a region when many kernel security fixes land — at any time of day,
**unannounced**. A container is down 3–10 minutes.

- **Kept:** disk data, deployed version, env vars, hostname, IPs. **Lost:** memory, open
  connections, in-flight requests and jobs — the app must start cleanly and clients must retry.
- **While its server is in maintenance:** deploys, restarts, stops and env changes that need the
  container wait and then finish; autoscaling of its containers is paused; a scheduled backup
  falling into the downtime is skipped.
- **Unaffected:** object storage. A Zerops Box workspace is down (its sandboxes are parked first).
- **HA setup** (Serious Core, `:ha` on every managed service, `minContainers: 2+` on every runtime,
  no Local storage volume) stays available with a short failover: connections drop and DB writes can
  fail for a few seconds. Without HA, expect several minutes or more.
- **Server failure:** HA keeps serving the same way. A `:single` database whose server cannot be
  repaired loses everything written since its last backup.
- **Diagnosing a past outage:** the GUI shows a *Hardware maintenance* badge during it;
  `status.zerops.io` (UTC, RSS only) logs maintenance per region, never per service. No uptime
  guarantee; maintenance downtime gives no compensation claim. Contact support when an HA setup was
  down longer than a failover, a service did not come back, or no maintenance matches.

## Production checklist

**Databases**

| | Dev | Production |
|---|---|---|
| Variant | `postgresql:single@18` | `postgresql:ha@18` — [data migration, not a toggle](#moving-a-managed-database-to-ha) |
| Profile | `oltp-hobby` | `oltp-staging`, escalate only on clear load |
| Backups | optional | enabled |
| Reads | single primary | primary + replicas on 5433 |

**Application services**

- `minContainers: 2+` for throughput, crash tolerance and availability during platform
  maintenance. (Rolling deploys are already zero-downtime at any count unless `temporaryShutdown`
  is on — don't conflate the two.)
- `deploy.readinessCheck` **and** `run.healthCheck` configured. Point the health check at an
  endpoint that does not depend on other services — a DB-dependent one restarts every container
  when the DB is down. A failing container loses traffic after `disconnectTimeout` (1 min) and is
  restarted after `failureTimeout` (3 min).
- The app listens on all interfaces, not `localhost` — see
  [`networking.md`](networking.md#502-diagnostic-checklist).
- `cpuMode: DEDICATED` for steady performance.
- Structured logging, debug mode off.
- Separate projects for dev / staging / production.
- Serious Core — the project stays reachable during platform maintenance.

A setup that misses any of Serious Core, the `:ha` variant on every managed service, or
`minContainers: 2+` on every runtime is unavailable for a few minutes during platform maintenance.
So is every runtime that mounts a Local storage volume.

**Remove the dev scaffolding**

- Mailpit (`type: alpine@3.24` + `buildFromGit: …/recipe-mailpit`) → a real SMTP provider.
  Non-secret settings in `run.envVariables`, the key as a sensitive `vault` entry in the import
  YAML (`SMTP_PASSWORD: {value: …, sensitive: true}`).
- Adminer → delete it, or at minimum turn off `enableSubdomainAccess` and reach it over the VPN.

**Stateless design**

- Uploads in object storage, sessions in Valkey, no local state. SQLite or a single-node stateful
  app goes on a Local storage volume — and then it is not HA.

**Framework specifics**

| Stack | Settings |
|---|---|
| Laravel | `APP_ENV: production`, `APP_DEBUG: "false"`, `TRUSTED_PROXIES: 127.0.0.1,10.0.0.0/8`, Redis sessions, `config:cache` + `route:cache` + `view:cache` |
| Symfony | `APP_ENV: prod`, trusted proxies as above, Monolog `SyslogHandler` |
| Django | `DEBUG: "false"`, `ALLOWED_HOSTS: .zerops.app,your-domain.com`, `CSRF_TRUSTED_ORIGINS`, `collectstatic` |
| Node.js | `NODE_ENV: production`, `HOST: 0.0.0.0`, health endpoint |
| Spring | listens on all interfaces by default — never set `server.address: localhost`; Actuator health, `-Xmx` matching the container |
| Phoenix | `PHX_SERVER: "true"`, `SECRET_KEY_BASE` from the preprocessor, `PHX_HOST` set to the domain |

**Recurring mistakes**

1. HA is immutable — plan it before creating the service.
2. Container filesystem is replaced on deploy.
3. File-based sessions break the moment there is a second container.
4. Mailpit is not an SMTP provider.
5. Debug mode leaks secrets.
6. Without health checks the balancer cannot route around an unhealthy container.

## Billing and stopped projects

Zerops is prepaid. Resource usage is billed per minute and deducted hourly; the project core and a
dedicated IPv4 are **monthly subscriptions charged in advance**, renewing on the creation anniversary
(not the calendar month) even if that takes the balance below zero. Every refund is promo credit.

- **The core is charged while the project exists — stopped or not.** Only deleting the project ends
  it (unused rest refunded as promo credit). Creating a project is refused if the balance would not
  stay above zero after its first month.
- **Out of credit, Zerops may stop the project**: services stop and the **dedicated IPv4 is
  released**. A top-up does **not** restart it — run `zops project start` (or **Start project** /
  `PUT /project/{id}/start`), which needs a positive balance.
- **Starting does not bring the IPv4 back.** Activate it again; within the paid period it is reused
  free, but **the address may differ** — recheck the DNS A records of every custom domain.
- Releasing an IPv4 (`zops project ipv4 release`, GUI **Add-ons**) falls back to the shared
  IPv4 at once; the paid period stays with the organization for any project to reuse. One dedicated
  IPv4 per project; the fee is never refunded.
- A project left stopped for non-payment can be deleted with its data (Terms 10.2).
- Turn on automatic top-ups so production never hits the stop path.

**Project transfer** to another organization is not self-service — Zerops support performs it.
Email `support@zerops.io` with the project ID and the target organization ID; you must be an Owner
of both organizations.
The project moves with no downtime, restarts or address changes and stays in its location; its
subscriptions (core, dedicated IPv4) move with it, the current paid period included, unrefunded to
the old organization. Usage is billed to the new organization from the transfer onwards. After it:

- Owners and Admins of the new organization have access at once; Developers and Guests need a
  project role override. Members of the old organization lose access.
- **Integration tokens limited to this project, ZCP keys included, are deleted** — create new ones.
  Tokens with access to several projects keep working without this project.
- GitHub/GitLab integrations are disconnected (reconnect for automatic deploys), all VPN keys are
  released (`zcli vpn up` again), and the daily spending limit is cleared.
- Log forwarding to another project's ELK or metrics to the old organization's Prometheus may stop
  working. `ZEROPS_ClientId` inside running containers updates on the next restart.
