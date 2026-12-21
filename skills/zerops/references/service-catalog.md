# Service catalog

Which service types exist, which version string to write where, and what each one hands you as
environment variables.

## Contents

- [Two different version strings](#two-different-version-strings)
- [Choosing a service](#choosing-a-service)
- [HA variants and profiles](#ha-variants-and-profiles)
- [Generated environment variables](#generated-environment-variables)
  - [PostgreSQL](#postgresql) · [MariaDB](#mariadb) · [Valkey](#valkey) · [KeyDB](#keydb-legacy)
  - [Object storage](#object-storage) · [Local storage](#local-storage) · [SeaweedFS](#seaweedfs)
  - [Search engines](#search-engines)
  - [Administering a database](#administering-a-database) · [Platform variables](#platform-variables)
- [Swarm — pools of containers you drive over HTTP](#swarm--pools-of-containers-you-drive-over-http)
- [Version tables](#version-tables)

## Two different version strings

- **`type:` in import YAML** — provisions the service. Includes the deployment variant:
  `postgresql:ha@18`, `seaweedfs:ha@3.85`, `alpine/php-nginx@8.4`.
- **`base:` in `zerops.yaml`** — selects the build/run toolchain: `alpine/nodejs@22`,
  `alpine/php@8.4` (build) vs `alpine/php-nginx@8.4` (run).

They overlap but are not the same list. Managed services have no `base:`; you never write a
`zerops.yaml` for a database.

`@latest` resolves to the newest stable version. Aliases on the same row of the tables below are
the same underlying version.

## Choosing a service

| Need | Use | Why |
|---|---|---|
| Relational database | **PostgreSQL** | Best-supported: HA, read replicas, pgBouncer, tuning profiles |
| MySQL compatibility | MariaDB | MaxScale routing, async replication |
| Analytics / OLAP | ClickHouse | Columnar, ReplicatedMergeTree |
| Cache / sessions | **Valkey** | Redis-compatible, active development. KeyDB is effectively deprecated |
| Messaging | **NATS** | Simple, fast; JetStream when durability is needed. No RabbitMQ — NATS has no AMQP, swap the client |
| Event streaming at scale | Kafka | SASL, 3-broker HA, unlimited retention, strong ordering |
| Full-text search | **Meilisearch** | Instant setup, typo-tolerant, frontend-safe keys. Single node only |
| Advanced / HA search | Elasticsearch | Multi-node, plugins, JVM tuning |
| Autocomplete with HA | Typesense | 3-node Raft, CORS built in |
| Vector / similarity | Qdrant | HTTP + gRPC, cluster replication, internal-only. For simple search over data already in PostgreSQL, its full-text search or `pgvector` needs no extra service |
| Uploads, media, backups — files that outlive a deploy | **Object storage** (S3-compatible) | Container disk is replaced on deploy. Not covered by Zerops backups |
| A real filesystem: SQLite, Prometheus, Gitea, certs shared between services | **Local storage** | Single-kernel POSIX — locking, mmap, inotify correct across containers. Not HA; pins every connected service to one machine |
| HA network filesystem shared between services | SeaweedFS | You mount it yourself (`weed mount`). Per-mount locks — **never a database on it** |
| Shared POSIX filesystem | ~~Shared storage~~ | **Deprecated** — every one was converted to SeaweedFS; see [SeaweedFS](#seaweedfs) |
| Static site | `static` | Build on `alpine/nodejs@latest`, run on `alpine/static` |
| Reverse proxy / custom webserver | `nginx` | |
| Pre-built container image | `docker` | Runs in a **VM**; no autoscaling, disk only grows; needs `--network=host`; pin an image tag — a new `:latest` is not pulled on later deploys |
| Plain Linux box | `alpine` / `ubuntu` | Full autoscaling, same as runtimes |
| Sandboxes for AI agents | Box Workspace (`ubuntu/zbox@1`) | One VM hosting Firecracker microVMs; managed via `zbox`, not `zerops.yaml`. See [`zbox.md`](zbox.md) |
| Pool of containers or VMs your code creates, leases, `exec`s into and removes (CI jobs, per-task workspaces) | Swarm (`swarm@1` / `swarm-vm@1`) | Synchronous HTTP API inside the project, no Zerops API round trip. **Not Docker Swarm.** See [Swarm](#swarm--pools-of-containers-you-drive-over-http) |

### Runtime base OS

Prefer **Alpine**. Switch to Ubuntu (26.04 LTS; 24.04 and 22.04 also available) only for glibc
needs: CGO-enabled Go, glibc-built Python C-extension wheels, or **Deno 2.9** (Alpine has only 2.7).
Needing a package is *not* a reason — both install packages (`sudo apk add` / `sudo apt-get install`).

**The OS is part of the base identifier — always write it**: `alpine/<tech>@<ver>` or
`ubuntu/<tech>@<ver>`, the same value in the import `type` and in both `build.base` and `run.base`.
A bare `<tech>@<ver>` is legacy and resolves differently per file: import → Ubuntu,
`zerops.yaml` → Alpine. And `run.base` **rewrites the service's OS on every deploy**.

Verified live: `type: bun@1.3.9` produced a service reporting
`serviceStackTypeVersionName: ubuntu/bun@1.3.9`, while the same string as `base:` resolved the build
to `alpine/bun@1.3.9` (visible as the appVersion's `base`). So anything comparing a declared `type`
against the live one must treat a declaration with no OS prefix as matching any prefix, or it reports
drift on a service it just created from that file.

## HA variants and profiles

Container count for managed services is fixed by the **type variant**, set at creation and
**immutable**:

| Variant | Containers | Use |
|---|---|---|
| `:single` | 1 | Development, non-critical. Unavailable for a few minutes during platform maintenance of its server |
| `:ha` | 3, on separate physical machines when capacity allows | Production, automatic failover. Stays available during maintenance, with a short failover |

Switching is a data migration, not an edit — see
[`operations.md`](operations.md#moving-a-managed-database-to-ha).

**Every HA-capable managed service has a variant.** It is the current spelling; the legacy
`type: X@ver` + `mode: HA` form is deprecated (still remapped, ignored by validation). Services
without an `:ha` variant have no HA.

| Service | HA mechanism |
|---|---|
| PostgreSQL, MariaDB, ClickHouse, Valkey, Qdrant | `:single` / `:ha` type variant |
| Elasticsearch, Typesense, Kafka, NATS | `:single` / `:ha` type variant (listed upstream since Dec 2026) |
| SeaweedFS | `:single` / `:ha` variant, but `:ha` is **2** containers (1:1 replication) |
| Meilisearch | `:single` only — no HA variant |
| object storage | single node only |
| Local storage | `local-storage:single@1` only — no HA mode yet |

The generated version tables below come from the docs site's `data.json`, which lists every
managed service in its full form (`mariadb:single@10.6`, `kafka:ha@3.9`). A bare variant-capable
type with no `mode` creates the **`:ha`** variant — always write `:single` / `:ha`.

### PostgreSQL `profile`

Sets both the autoscaling envelope and the PostgreSQL tuning preset.

| Workload | `:single` | `:ha` |
|---|---|---|
| dev / prototype — cheapest | `oltp-hobby` | — (no hobby tier) |
| staging / early-stage | `oltp-staging` *(single default)* | `oltp-staging` |
| business-critical transactional | `oltp-production` | `oltp-production` *(HA default)* |
| high-throughput OLTP | — | `oltp-enterprise` |
| analytics / warehouse | `olap-production` | `olap-production` |
| write-heavy ingestion | `writeheavy-production` | `writeheavy-production` |

Set `profile` explicitly. Omitting it on `:ha` applies `oltp-production` — dedicated CPU and high
minima, which over-provisions most projects. `profileOverrides` (individual params like `work_mem`,
`max_wal_size`, `autovacuum_*`) requires `profile: custom`; `verticalAutoscaling` tightens the
envelope on top of any profile without needing `custom`.

### Valkey `profile`

`hobby` / `staging` *(default)* / `production`. Use `hobby` for dev.

MariaDB and ClickHouse have no `profile` — size them with `verticalAutoscaling`.

## Generated environment variables

Zerops creates connection variables on each managed service. Reference them from another service
as `${<hostname>_<variable>}` — under the default `envIsolation: service` they are **not**
auto-injected. Examples below assume the service hostname `db` / `storage`.

### PostgreSQL

| Variable | Value |
|---|---|
| `hostname` | service hostname |
| `port` | `5432` — primary, read/write, **plaintext only** |
| `portReplicas` | `5433` — read-only replicas, HA only, plaintext only |
| `portTls` | `6432` — pgBouncer pooler, **TLS required** |
| `user` | `db` by default |
| `password` | generated |
| `dbName` | `db` by default |
| `superUser` / `superUserPassword` | the `postgres` superuser — needed for `CREATE EXTENSION` (`pg_stat_statements`, `vector`, `postgis`) |
| `connectionString` | `postgresql://${user}:${password}@${hostname}:5432` — see the note below |
| `connectionTlsString` | same, via `6432` |
| `connectionStringReplicas` | `…@${hostname}:5433` (HA only) |

- **`connectionString` does NOT include the database path** — verified live on `postgresql:single@18`
  it is exactly `postgresql://db:<password>@db:5432`, no trailing `/db`. So append `/${db_dbName}` yourself if your driver needs the database in the URL; appending when the
  value already had it would give `…/db/db`, but it does not. From a sibling service the database
  name is `${db_dbName}`, never a bare `${dbName}` (which would not resolve). If unsure on another
  version, read it: `zcli project env --service db | grep connectionString`.
- `5432`/`5433` do not support TLS — connect with `sslmode=disable`. Requesting TLS fails the
  handshake. Security comes from the private network / VPN tunnel.
- `6432` **requires** TLS (`sslmode=require` is enough; `verify-full` needs the Zerops CA). Prefer
  it for high connection churn (PHP-FPM, serverless). Transaction pooling means session-scoped
  features (session `SET`, cross-statement advisory locks, `LISTEN`/`NOTIFY`) misbehave — use
  `5432` for those. A role you create (or re-password) with SQL works on `6432` only after
  pgBouncer's role list refreshes — within ~10 s, or at once after a **Reload** of the service.
- Zerops uses the `postgresql://` scheme. If your library demands `postgres://`, create your own
  variable.
- A system user `zps` exists for maintenance — do not delete it or change its privileges.
- Changing the password in the database does **not** update the env var. Update both — or use
  **Access details → Rotate secrets**, which rotates the passwords of the roles named in `user` and
  `superUser` (and the internal `zps` role) and updates the variables. Roles you created keep
  their passwords. Open connections stay open (in HA one through `6432` can be closed); new logins
  fail until the variables hold the new values, and on `6432` in HA the old password keeps working
  a moment longer. `user` and `superUser` must name **two different existing roles**, otherwise the
  rotation fails or leaves `password` broken. Rotation also repairs a hand-edited `password` /
  `superUserPassword` variable, but only while the service is running and healthy. See
  [`env-variables.md`](env-variables.md#rotating-a-credential).
- **`max_connections` follows RAM and cannot be overridden**: 50 per GiB (20–500) for OLTP and
  WriteHeavy profiles, 25 per GiB (10–200) for OLAP, counted in memory steps (7 GB RAM still gets
  the 4 GiB limit of 200). 3 are reserved for superusers. pgBouncer
  (`6432`) accepts `20 × (max_connections − 4)` clients (≥ 100) but pools into at most
  `2 × vCPU + 1` server connections per user/database pair, and per database at most a third of
  `max_connections`; excess transactions queue. Out of
  connections → use `6432`, or raise minimum RAM to the next step.
- HA: limits are per node; `5433` balances across both replicas. The two proxies each run a
  pgBouncer with the full client limit into the same primary, and close connections on
  `5432`/`5433` idle for 60 minutes.

### MariaDB

| Variable | Value |
|---|---|
| `hostname`, `user`, `password`, `dbName` | as above |
| `port` | `3306` (fixed) |
| `connectionString` | `mysql://${user}:${password}@${hostname}:3306` — no database path |

`connectionString` auto-updates when `user`/`password` change.

### Valkey

| Variable | Value |
|---|---|
| `port` | `6379` plaintext |
| `portTls` | `6380` TLS |
| `password` | generated, sensitive |
| `connectionString` | `redis://default:<password>@<hostname>.zerops:6379` |
| `connectionTlsString` | `rediss://default:<password>@<hostname>.zerops:6380` |
| `portReplicas` / `portTlsReplicas` | `7000` / `7001` (HA, read-only) |
| `connectionStringReplicas` / `connectionTlsStringReplicas` | read-only URLs |

Username is always `default`. **Auth is mandatory** — a bare `redis://<hostname>:6379` fails with
`NOAUTH Authentication required`. There is no `user` variable. Replica reads lag slightly.

- **Always write the variant.** A bare `valkey@7.2` without `mode` creates the **HA** variant (3
  containers). Versions are `7.2`, `8.1` and `9.0`, in both variants, written exactly —
  `valkey@8` fails with `serviceStackTypeNotFound`.
- **HA failover** costs ~10–15 s of write unavailability, and replication is asynchronous, so it can
  lose the latest writes the old primary already acknowledged.
- **Idle connections are closed after 5 minutes.** `:single`: no command for 5 minutes
  (`timeout 300`); pub/sub subscribers and blocking reads (`BLPOP`, `XREAD BLOCK`) are exempt.
  `:ha`: HAProxy closes any connection with no data in either direction for 5 minutes, subscribers
  and blocking reads included; HA services created before that limit use 60 s until their next
  restart. Send an application-level `PING` well under the limit — TCP keep-alive does not count.
- **Not a job queue**: the default `maxmemory-policy` is `allkeys-lru`, so queued jobs can be
  evicted when memory fills. Use NATS/Kafka, or set `noeviction` and leave headroom.
- **Rotate secrets** (Access details) changes only the `default` user's `password`; connection
  strings follow. It needs a moment of extra RAM — make sure the service's maximum RAM is above
  current usage, or it can freeze for seconds (in HA, possibly fail over). Services created before
  June 2026 have no password and cannot be rotated.

### KeyDB (legacy)

`hostname`, `port` `6379`, `connectionString` `redis://<hostname>:6379`, password in the GUI.
No TLS; cannot be exposed publicly. Zerops dropped KeyDB from its docs and import type list in
November 2026, so it has no row in the version tables. Use Valkey for new projects.

### Object storage

| Variable | Value |
|---|---|
| `apiUrl` | full `https://…` S3 endpoint — use this for any SDK's `endpoint` option |
| `apiHost` | host only, no scheme |
| `accessKeyId` / `secretAccessKey` | S3 credentials |
| `bucketName` | `<prefix>-<hostname>`, immutable (e.g. `4gl2o-storage`) — the random prefix comes **first**; never compose it from the hostname, read `${storage_bucketName}` |
| `quotaGBytes` | bucket quota |
| `projectId`, `serviceId`, `hostname` | identifiers |

```yaml
run:
  envVariables:
    S3_ENDPOINT: ${storage_apiUrl}
    S3_ACCESS_KEY: ${storage_accessKeyId}
    S3_SECRET_KEY: ${storage_secretAccessKey}
    S3_BUCKET: ${storage_bucketName}
    S3_REGION: us-east-1
    AWS_USE_PATH_STYLE_ENDPOINT: "true"
```

- **Path-style addressing is mandatory**: `forcePathStyle` / `use_path_style_endpoint` /
  `addressing_style: path` / `pathStyleAccessEnabled`, depending on the SDK. Virtual-hosted style
  fails.
- Never `http://` — the gateway 301-redirects to HTTPS and most SDKs do not follow it. The symptom
  is `UnknownError` or connection refused on the first bucket call.
- `S3_REGION` is required by SDKs and ignored by the storage; `us-east-1` is fine.
- Public URL format: `{apiUrl}/{bucketName}/path/to/file`.

### Local storage

`type: local-storage:single@1`. A persistent volume local to **one physical machine**, mounted into
runtime containers through `run.volume` in `zerops.yaml` — not through env vars or import:

```yaml
run:
  volume:
    hostname: vol          # required; must be a Local Storage service in the project
    mountPath: /srv/data   # optional, default /mnt/<hostname>; /etc, /var, /var/www, /tmp rejected (subdirs allowed)
    readOnly: false        # optional
```

- **Every container of every connected service is scheduled onto the volume's machine.** That ties
  the runtime services themselves to one host: a hardware failure or platform maintenance of it takes
  them all down together for a few minutes, even a service with several containers, and horizontal
  scaling is capped by that host's free capacity. On failure or maintenance Zerops moves
  the volume (stop, move, start) and **recovery of the data is not guaranteed** — keep backups on.
- Real local kernel mount, no FUSE: `flock`/`fcntl` locks, mmap (SQLite WAL), inotify and atomic
  rename work across containers and services. Still single-writer for SQLite — write from one
  service, mount `readOnly: true` everywhere else.
- One volume per runtime service; many services may mount the same one. Runtime containers only —
  **not in build or prepare**, and not in `docker` services. Applied by a deploy: change or drop `volume` and deploy again.
- Capacity = the service's max disk in `verticalAutoscaling`. The service's own container has the
  volume at `/data` (SSH / web shell). A Local Storage service cannot be deleted while a runtime
  still mounts it.
- Daily backups are `.tar.gz` of the **live** volume, so database files can be caught mid-write.
  For SQLite, run a `run.crontab` job (`allContainers: false`) that writes
  `sqlite3 <db> ".backup /mnt/vol/backup.db"` and let the archive pick that copy up.

### SeaweedFS

`type: seaweedfs:single@3.85` / `seaweedfs:ha@3.85`. Zerops runs the cluster; **mounting is your
job**. Generated variables: `hostname`, `port` (`8888`).

| Endpoint | Address |
|---|---|
| Filer HTTP API + Filer UI | `http://<hostname>.zerops:8888` |
| Filer gRPC (used by `weed mount`) | `<hostname>.zerops:18888` |
| One container's filer (`n` = 1 or 2) | `node-stable-<n>.db.<hostname>.zerops:8888` |

No authentication; private network and VPN only, cannot be routed publicly.

```yaml
run:
  startCommands:
    - name: app
      command: npm start
    - name: storage                      # supervised: restarted if it exits
      initCommands:
        - sudo mkdir -p /mnt/storage
        - sudo chown zerops:zerops /mnt/storage
      command: sudo /opt/zerops/bin/weed-3-85 mount -filer=node-stable-1.db.storage.zerops:8888 -dir=/mnt/storage
```

- Shortcut: `zsc shared-storage mount <hostname>` mounts `/mnt/<hostname>` with RAM-lean tuning
  (~100–150 MB). A bare `weed mount` caches aggressively and can grow to hundreds of MB. When an
  `initCommand` needs the files, mount there with `sudo zsc shared-storage mount <hostname> --background`
  — but **nothing restarts a background mount** if it dies, and a lost mount does not fail the health
  check.
- **Per-mount locks and an append-only store: never SQLite, Prometheus or any file-based database**
  (corruption once two containers touch it). Small in-place modifications cause heavy write
  amplification.
- **Data capped at 60 GB** regardless of the disk setting. HTTP API uploads cap at 64 MB per file
  (mounts have no such limit). `df` inside a mount lies; read usage in the GUI.
- Not mounted during build or runtime prepare.
- In `:ha`, replacing the master container makes the cluster unavailable for ~30 s. `:single` is
  unavailable during platform maintenance of its server.

**Shared Storage is gone.** Every Shared Storage service was converted in place into SeaweedFS
(same hostname and data). `shared-storage:single` / `:ha` in an import still works and creates
SeaweedFS. The import `mount:` field and the GUI connections page are removed — `mount:` fails with
`yamlMountDeprecated`. Old mounts survive best-effort through the `zeropsSharedStorageMounts` env
(`|`-separated hostnames, mounted at `/mnt/<hostname>` on start, deprecation warning in the runtime
log). Migrate: add the mount start command above, delete that env, deploy. For anything that needs
real locking, move the data to Local Storage instead.

### Search engines

| Service | Keys |
|---|---|
| Meilisearch | `masterKey` (admin), `defaultSearchKey` (frontend-safe), `defaultAdminKey` (backend) |
| Typesense | `apiKey` (header `X-Typesense-Api-Key`) — generated, cannot be set to your own value, only rotated; data at `/var/lib/typesense` |
| Qdrant | `apiKey` (full), `readOnlyApiKey` (search only) |
| Elasticsearch | `user` / `password` over HTTP basic auth — `connectionString` has no credentials. `PLUGINS` (comma-separated) and `HEAP_PERCENT` (default 50) — set in the service's `vault` |

### Administering a database

Databases are **not SSH-able**. Reach them over the VPN with an ordinary client:

```sh
zcli vpn up <project-id>
PGPASSWORD=<password> psql -h db -U db -d db      # try db.zerops if the name does not resolve
mysql -h db -u db -p                              # MariaDB
redis-cli -h cache -p 6379 -a "$cache_password"   # Valkey
```

Environment variables are not available over the VPN — copy connection details from the service
detail page (**Peek access details**).

Desktop clients (pgAdmin, DBeaver, DataGrip, TablePlus) work the same way. Connect **without**
TLS on `5432`/`5433`; the tunnel already encrypts.

For a browser-based tool, deploy the Adminer recipe into the project and reach it over the VPN at
`http://adminer` (never `https`):

```yaml
services:
  - hostname: adminer
    type: alpine/php-apache@8.5
    maxContainers: 1
    buildFromGit: https://github.com/zeropsio/recipe-adminer
```

Leave `enableSubdomainAccess` off and remove it before production.

Export and import:

```sh
pg_dump db > dump.sql          &&  psql -d db < dump.sql
pg_dump -Fc db > dump.dump     &&  pg_restore -d db dump.dump
mysqldump -h db -u db -p db > dump.sql
```

### Platform variables

`hostname` and `PATH` exist on every service. `PATH` is hard-reserved — setting it returns
`userDataUseOfSystemKey`. Overridable platform variables include `envIsolation`, `sshIsolation`,
`zeropsSubdomainHost` and the CDN URLs.

Inside containers: `ZEROPS_StackName` (service name), `ZEROPS_appVersionId` (current app version —
a good `zsc execOnce` key), `ZEROPS_PROMETHEUS_PORT` (metrics port on managed services).

## Swarm — pools of containers you drive over HTTP

`swarm@1` (Ubuntu 26.04 containers) or `swarm-vm@1` (Docker VMs, for an own kernel or running
Docker). **Zerops Swarm is not Docker Swarm.** Type and hostname are fixed after creation. Compare
Box Workspace (`ubuntu/zbox@1`, [`zbox.md`](zbox.md)): Swarm containers are ordinary Zerops containers in
the project, sharing the host kernel unless you pick the VM type.

```yaml
services:
  - hostname: sandbox
    type: swarm@1
    startWithoutCode: true   # usable without a first deploy
    minContainers: 0         # kept by Zerops; API refuses removals below it
    maxContainers: 10        # API refuses creates above it; stopped containers count
```

`swarm-vm@1` takes fixed `verticalAutoscaling: {cpu, ram, disk}` (default 1 / 1 GB / 5 GB);
changing them restarts the VM.

- **No load-based horizontal scaling** — `minContainers`/`maxContainers` are limits for your API
  calls. An orchestrator container serves the API, a web UI and `/swagger` at
  `http://orch.<hostname>.zerops` (no public address). Create, start, stop, restore and fork are
  synchronous — give the HTTP client a timeout of minutes for a VM pool.
- **Auth**: `Authorization: Bearer ${<hostname>_API_TOKEN}` from services; **not needed from the
  VPN**. `ADMIN_TOKEN` (`X-Swarm-Admin-Token`) only to `force` a container away from its holder.
  An empty `API_TOKEN` opens the API to the whole private network. Pool containers never see either
  token. Token edits take effect on **reload** (leaves pool containers alone); restart restarts
  them all.
- **Leases**: `POST /container/acquire` → container + `lease`; pass `?lease=` to `exec` and
  `release`. Set `leaseTtlSeconds`, or a crashed consumer holds its container until an admin forces
  it. An expired lease returns the container to the pool **as is** (files, background processes)
  unless the next consumer acquires with `"clean": true`. Send `X-Swarm-Idempotency-Key` (16–255
  chars, secret) on acquire and fork to retry safely when a response is lost — the same key returns
  the same container and lease until the lease ends (release, removal, takeover, expiry); after that
  it reserves another container. `acquire` errors `containers-preparing`, `all-reserved` and
  `orchestrator-restarting` are retryable.
  `POST /container/run` picks or creates one, runs a command, cleans up.
- `exec` streams NDJSON (`stdout`/`stderr` base64, final `exit` with `exitCode`; a `reason` means
  something other than the command ended it). One command per container; closing the connection
  cancels it.
- **Dirty vs clean**: any command dirties a container; only a reset to the primary snapshot
  (`release?reset=true`, acquire with `"clean": true`, or empty-body restore) cleans it. Containers
  Zerops creates to fill `minContainers` have **no primary snapshot**: a reset fails with
  `no-primary-snapshot`, and once dirty they are skipped by a `clean` acquire — keep the minimum at 0
  and create warm containers with `POST /container` if you rely on resets.
- Snapshots: at most 5 per container; **restoring deletes every newer snapshot**.
- **Image**: deploy a `zerops.yaml` (`setup: <hostname>`) to it; `prepareCommands` build the image,
  `run.start` runs in every pool container if set. A deploy **never touches existing containers** —
  they keep the old image (`current: false`) until `POST /container/rollout`, which cannot run when
  `minContainers == maxContainers` (`pool-fixed-size`). `swarm-vm@1` accepts only VM bases
  (`alpine/docker@26.1`).
- Zerops restarts the orchestrator to update it: for up to 10 minutes non-`GET` calls (except
  `renew`) get `orchestrator-restarting` (retryable), running commands get ~1 minute and then end
  with that `reason`; leases survive. Retry refused connections too.
- SSH from the VPN works; from other services only via `sshIsolation: "vpn service@<name>"` on the
  Swarm service — and SSH ignores leases.
- Errors: HTTP 400, read `meta[].metadata.reason` and `retryable`.

## Version tables

Regenerate with `scripts/sync-docs.sh` at the repository root. Everything between the markers is
machine-written.

<!-- BEGIN GENERATED: versions -->
<!-- Generated by scripts/sync-docs.sh from zeropsio/docs@be48c6f059b9 on 2026-12-21. Do not edit by hand. -->

### `base:` for `zerops.yaml`

Values for `build.base` and `run.base`.

### Runtimes — build and run

| Service type | Versions (newest first, aliases share a row) |
|---|---|
| Bun | `alpine/bun@1.4` / `alpine/bun@1` / `alpine/bun@latest`<br>`ubuntu/bun@1.4` / `ubuntu/bun@1` / `ubuntu/bun@latest`<br>`alpine/bun@1.3`<br>`ubuntu/bun@1.3`<br>`alpine/bun@nightly`<br>`ubuntu/bun@nightly`<br>`alpine/bun@canary`<br>`ubuntu/bun@canary` |
| Deno | `ubuntu/deno@2.9` / `ubuntu/deno@2` / `ubuntu/deno@latest`<br>`alpine/deno@2.7` |
| .NET | `alpine/dotnet@10` / `alpine/dotnet@latest`<br>`ubuntu/dotnet@10` / `ubuntu/dotnet@latest`<br>`alpine/dotnet@9`<br>`ubuntu/dotnet@9`<br>`alpine/dotnet@8`<br>`ubuntu/dotnet@8` |
| Elixir | `alpine/elixir@1.16` / `alpine/elixir@1` / `alpine/elixir@latest`<br>`ubuntu/elixir@1.16` / `ubuntu/elixir@1` / `ubuntu/elixir@latest` |
| Gleam | `alpine/gleam@1.5` / `alpine/gleam@1` / `alpine/gleam@latest`<br>`ubuntu/gleam@1.5` / `ubuntu/gleam@1` / `ubuntu/gleam@latest` |
| Go | `alpine/go@1.22` / `alpine/go@1` / `alpine/golang@1` / `alpine/go@latest` / `alpine/golang@latest`<br>`ubuntu/go@1.22` / `ubuntu/go@1` / `ubuntu/golang@1` / `ubuntu/go@latest` / `ubuntu/golang@latest` |
| Java | `alpine/java@21` / `alpine/java@latest`<br>`ubuntu/java@21` / `ubuntu/java@latest`<br>`alpine/java@17`<br>`ubuntu/java@17` |
| Node.js | `alpine/nodejs@26` / `alpine/nodejs@latest`<br>`ubuntu/nodejs@26` / `ubuntu/nodejs@latest`<br>`alpine/nodejs@24`<br>`ubuntu/nodejs@24`<br>`alpine/nodejs@22`<br>`ubuntu/nodejs@22` |
| Python | `alpine/python@3.14` / `alpine/python@latest`<br>`ubuntu/python@3.14` / `ubuntu/python@latest`<br>`alpine/python@3.12`<br>`ubuntu/python@3.12`<br>`alpine/python@3.11`<br>`ubuntu/python@3.11` |
| Ruby | `alpine/ruby@4.0`<br>`ubuntu/ruby@4.0`<br>`alpine/ruby@3.4`<br>`ubuntu/ruby@3.4`<br>`alpine/ruby@3.3`<br>`ubuntu/ruby@3.3` |
| Rust | `alpine/rust@stable` / `alpine/rust@1` / `alpine/rust@latest`<br>`ubuntu/rust@stable` / `ubuntu/rust@1` / `ubuntu/rust@latest`<br>`alpine/rust@nightly`<br>`ubuntu/rust@nightly` |

### PHP, static and containers — build vs run differ

| Service type | Versions (newest first, aliases share a row) |
|---|---|
| PHP (build) | `alpine/php@8.5` / `alpine/php@latest`<br>`ubuntu/php@8.5` / `ubuntu/php@latest`<br>`alpine/php@8.4`<br>`ubuntu/php@8.4`<br>`alpine/php@8.3`<br>`ubuntu/php@8.3` |
| PHP + Apache (run) | `alpine/php-apache@8.5` / `alpine/php-apache@latest`<br>`ubuntu/php-apache@8.5` / `ubuntu/php-apache@latest`<br>`alpine/php-apache@8.4`<br>`ubuntu/php-apache@8.4`<br>`alpine/php-apache@8.3`<br>`ubuntu/php-apache@8.3` |
| PHP + nginx (run) | `alpine/php-nginx@8.5` / `alpine/php-nginx@latest`<br>`ubuntu/php-nginx@8.5` / `ubuntu/php-nginx@latest`<br>`alpine/php-nginx@8.4`<br>`ubuntu/php-nginx@8.4`<br>`alpine/php-nginx@8.3`<br>`ubuntu/php-nginx@8.3` |
| nginx (run) | `alpine/nginx@1.22` / `alpine/nginx@latest`<br>`ubuntu/nginx@1.22` / `ubuntu/nginx@latest` |
| static (run) | `alpine/static@1.0` / `alpine/static` / `alpine/static@latest` / `static`<br>`ubuntu/static@1.0` / `ubuntu/static` / `ubuntu/static@latest` |
| Docker (run) | `alpine/docker@26.1` / `alpine/docker@26` / `alpine/docker@latest` |
| Alpine | `alpine@3.24` / `alpine@latest`<br>`alpine@3.23`<br>`alpine@3.22`<br>`alpine@3.21` |
| Ubuntu | `ubuntu@26.04` / `ubuntu@latest`<br>`ubuntu@24.04`<br>`ubuntu@22.04` |

### `type:` for the import YAML

Managed services take a `:single` / `:ha` deployment variant where listed. The legacy `mode: NON_HA|HA` field is deprecated.

### Runtimes

| Service type | Versions (newest first, aliases share a row) |
|---|---|
| Bun | `alpine/bun@1.4` / `alpine/bun@1` / `alpine/bun@latest`<br>`ubuntu/bun@1.4` / `ubuntu/bun@1` / `ubuntu/bun@latest`<br>`alpine/bun@1.3`<br>`ubuntu/bun@1.3`<br>`alpine/bun@nightly`<br>`ubuntu/bun@nightly`<br>`alpine/bun@canary`<br>`ubuntu/bun@canary` |
| Deno | `ubuntu/deno@2.9` / `ubuntu/deno@2` / `ubuntu/deno@latest`<br>`alpine/deno@2.7` |
| .NET | `alpine/dotnet@10` / `alpine/dotnet@latest`<br>`ubuntu/dotnet@10` / `ubuntu/dotnet@latest`<br>`alpine/dotnet@9`<br>`ubuntu/dotnet@9`<br>`alpine/dotnet@8`<br>`ubuntu/dotnet@8` |
| Elixir | `alpine/elixir@1.16` / `alpine/elixir@1` / `alpine/elixir@latest`<br>`ubuntu/elixir@1.16` / `ubuntu/elixir@1` / `ubuntu/elixir@latest` |
| Gleam | `alpine/gleam@1.5` / `alpine/gleam@1` / `alpine/gleam@latest`<br>`ubuntu/gleam@1.5` / `ubuntu/gleam@1` / `ubuntu/gleam@latest` |
| Go | `alpine/go@1.22` / `alpine/golang@1.22` / `alpine/go@1` / `alpine/golang@1` / `alpine/go@latest` / `alpine/golang@latest`<br>`ubuntu/go@1.22` / `ubuntu/golang@1.22` / `ubuntu/go@1` / `ubuntu/golang@1` / `ubuntu/go@latest` / `ubuntu/golang@latest` |
| Java | `alpine/java@21` / `alpine/java@latest`<br>`ubuntu/java@21` / `ubuntu/java@latest`<br>`alpine/java@17`<br>`ubuntu/java@17` |
| Node.js | `alpine/nodejs@26` / `alpine/nodejs@latest`<br>`ubuntu/nodejs@26` / `ubuntu/nodejs@latest`<br>`alpine/nodejs@24`<br>`ubuntu/nodejs@24`<br>`alpine/nodejs@22`<br>`ubuntu/nodejs@22` |
| PHP + Apache | `alpine/php-apache@8.5+2.4` / `alpine/php-apache@8.5` / `alpine/php-apache@latest`<br>`ubuntu/php-apache@8.5+2.4` / `ubuntu/php-apache@8.5` / `ubuntu/php-apache@latest`<br>`alpine/php-apache@8.4+2.4` / `alpine/php-apache@8.4`<br>`ubuntu/php-apache@8.4+2.4` / `ubuntu/php-apache@8.4`<br>`alpine/php-apache@8.3+2.4` / `alpine/php-apache@8.3`<br>`ubuntu/php-apache@8.3+2.4` / `ubuntu/php-apache@8.3` |
| PHP + nginx | `alpine/php-nginx@8.5+1.28` / `alpine/php-nginx@8.5` / `alpine/php-nginx@latest`<br>`ubuntu/php-nginx@8.5+1.28` / `ubuntu/php-nginx@8.5` / `ubuntu/php-nginx@latest`<br>`alpine/php-nginx@8.4+1.22` / `alpine/php-nginx@8.4`<br>`ubuntu/php-nginx@8.4+1.22` / `ubuntu/php-nginx@8.4`<br>`alpine/php-nginx@8.3+1.22` / `alpine/php-nginx@8.3`<br>`ubuntu/php-nginx@8.3+1.22` / `ubuntu/php-nginx@8.3` |
| Python | `alpine/python@3.14` / `alpine/python@latest`<br>`ubuntu/python@3.14` / `ubuntu/python@latest`<br>`alpine/python@3.12`<br>`ubuntu/python@3.12`<br>`alpine/python@3.11`<br>`ubuntu/python@3.11` |
| Ruby | `alpine/ruby@4.0` / `alpine/ruby@latest`<br>`ubuntu/ruby@4.0` / `ubuntu/ruby@latest`<br>`alpine/ruby@3.4`<br>`ubuntu/ruby@3.4`<br>`alpine/ruby@3.3`<br>`ubuntu/ruby@3.3` |
| Rust | `alpine/rust@stable` / `alpine/rust@1` / `alpine/rust@latest`<br>`ubuntu/rust@stable` / `ubuntu/rust@1` / `ubuntu/rust@latest`<br>`alpine/rust@nightly`<br>`ubuntu/rust@nightly` |

### Static, containers and VMs

| Service type | Versions (newest first, aliases share a row) |
|---|---|
| nginx | `alpine/nginx@1.22` / `alpine/nginx@latest`<br>`ubuntu/nginx@1.22` / `ubuntu/nginx@latest` |
| static | `alpine/static@1.0` / `alpine/static` / `alpine/static@latest` / `static`<br>`ubuntu/static@1.0` / `ubuntu/static` / `ubuntu/static@latest` |
| Alpine | `alpine@3.24` / `alpine@latest`<br>`alpine@3.23`<br>`alpine@3.22`<br>`alpine@3.21` |
| Ubuntu | `ubuntu@26.04` / `ubuntu@latest`<br>`ubuntu@24.04`<br>`ubuntu@22.04` |
| Docker | `alpine/docker@26.1` / `alpine/docker@26` / `alpine/docker@latest` |
| Swarm | `swarm@1` / `swarm`<br>`swarm-vm@1` / `swarm-vm` |
| Box Workspace | `ubuntu/zbox@1` |
| ZCP workspace | `zcp@1` / `zcp@latest` |

### Databases

| Database | Versions (newest first, aliases share a row) |
|---|---|
| PostgreSQL | `postgresql:single@18` / `postgresql:ha@18`<br>`postgresql:single@17` / `postgresql:ha@17`<br>`postgresql:single@16` / `postgresql:ha@16`<br>`postgresql:single@14` / `postgresql:ha@14` |
| MariaDB | `mariadb:single@10.6` / `mariadb:ha@10.6` |
| ClickHouse | `clickhouse:single@25.3` / `clickhouse:ha@25.3` |
| Valkey | `valkey:single@9.0` / `valkey:ha@9.0`<br>`valkey:single@8.1` / `valkey:ha@8.1`<br>`valkey:single@7.2` / `valkey:ha@7.2` |
| Qdrant | `qdrant:single@1.12` / `qdrant:ha@1.12`<br>`qdrant:single@1.10` / `qdrant:ha@1.10` |

### Search engines

| Search engine | Versions (newest first, aliases share a row) |
|---|---|
| Elasticsearch | `elasticsearch:single@9.2` / `elasticsearch:ha@9.2`<br>`elasticsearch:single@8.16` / `elasticsearch:ha@8.16` |
| Meilisearch | `meilisearch:single@1.44`<br>`meilisearch:single@1.20`<br>`meilisearch:single@1.10` |
| Typesense | `typesense:single@30.2` / `typesense:ha@30.2`<br>`typesense:single@27.1` / `typesense:ha@27.1` |

### Message brokers

| Broker | Versions (newest first, aliases share a row) |
|---|---|
| Kafka | `kafka:single@3.9` / `kafka:ha@3.9` |
| NATS | `nats:single@2.12` / `nats:ha@2.12`<br>`nats:single@2.10` / `nats:ha@2.10` |

### Storage

| Storage | Versions (newest first, aliases share a row) |
|---|---|
| Object storage | `object-storage` |
| Local storage | `local-storage:single@1` |
| SeaweedFS | `seaweedfs:single@3.85` / `seaweedfs:ha@3.85` |

<!-- END GENERATED: versions -->
