# `zops` — complete, agent-first CLI

`zops` ships with this plugin, in [`cli/`](../../../cli). It is generated from the Zerops OpenAPI
document, so **all 247 public API operations are reachable** — including everything
[`cli.md`](cli.md#what-zcli-cannot-do) lists as missing from `zcli`. 122 of them have a curated
command; the rest are one `zops api` call away.

**`zops --help` and `zops commands --json` are the source of truth for syntax.** This page is the
operating contract: when to reach for it, what its output guarantees are, and the things its help
text cannot tell you.

## Running it

There is nothing to install. Call the bundled wrapper, which runs the CLI from source with Bun:

```sh
"$CLAUDE_PLUGIN_ROOT/bin/zops" status
```

Every example below writes plain `zops` for readability. Use the wrapper path unless the user has
put a `zops` of their own on `PATH` — the wrapper ignores one on purpose, so that the commands
always match the documentation shipped beside them. If Bun is missing it says so and exits 1.

## When to use which tool

| Situation | Tool |
|---|---|
| Ship code (build + deploy) | `zops push` or `zcli push` — either works |
| Restart, reload, scale, env writes, routing, rollback, backups, deploy history | **`zops`** — `zcli` has no command |
| Git-push builds, CDN, tokens, project/service configuration | **`zops`** — `zcli` has no command |
| Anything else in the API | `zops api <operationId>` |
| Reach a service on the private network (database, cache) without root | `zops tunnel db:5432 -- <command>` |
| Put the whole machine on the private network | `zcli vpn up` (needs sudo) |
| Inside a running container | `zsc` |
| Zerops Box sandboxes, bases, templates, workspace policy | `zbox` — the workspace API is not in the Zerops API; `zops` handles only the `ubuntu/zbox@1` service itself ([`zbox.md`](zbox.md)) |
| Agent with MCP already wired up | `zcp` is fine for the operations it covers |

## Setup

```sh
cd cli && bun install && bun run build     # dist/zops, or run `bun src/index.ts`
export ZEROPS_TOKEN=...                    # or: zops auth login <token>
export ZEROPS_PROJECT=myapp                # names work everywhere ids do
```

`zops` also reads `projectId` / `serviceId` from an existing `.zcli.yaml`.

**Several organizations.** A token belongs to exactly one organization, so the user may have
named profiles, one per organization. Check before acting, and pass the profile explicitly
rather than relying on the selected one:

```sh
zops profile list                          # names and defaults; never prints a token
zops auth status --profile acme            # which organization and where the token came from
zops project list --profile acme           # or ZEROPS_PROFILE=acme for a whole session
zops auth login --profile acme --token-command 'security find-generic-password -s zerops-acme -w'
```

A profile holds a `token` or a `tokenCommand` (a shell command printing the token, run only when
needed), plus optional `project`/`service`/`region` defaults. Precedence: flag → environment →
repo `.zops.*` → profile (or the top-level config when none is selected). A typed `--profile`
counts as a flag, so it beats an exported `ZEROPS_TOKEN`; a profile from `ZEROPS_PROFILE` or
`profile use` does not, so with `--json` check `tokenSource` in `zops auth status`. `scale set`
takes the autoscaling profile as `--autoscaling-profile`, since `--profile` is the global one.

## Output contract

- **stdout is data; stderr is progress, warnings and errors** — including the JSON error
  envelope. `zops … --json | jq` is always safe.
- `--json` on every command; `--quiet`/`-q` for bare values, one per line.
- One error shape everywhere:
  `{"ok":false,"error":{"code","message","exitCode","retriable","hint"}}`
- Destructive commands require `--yes` when stdin is not a TTY, and all accept `--dry-run`.
  Nothing ever prompts an agent into hanging.

## Exit codes

`0` ok · `1` error · `2` usage · `3` auth · `4` not found · `5` conflict · `6` **transient, retry**
· `7` wait timed out (still running) · `8` remote operation failed.

The two that matter after a deploy: **8 means the build or deploy failed**, **7 means it is still
going**. Branch on these instead of grepping output.

## Async by default

Almost every mutation is asynchronous on the platform. `zops` **waits by default** so the exit code
reflects reality. `--no-wait` returns the process id; `zops process wait <id>` joins later;
`--timeout 20m` changes the deadline.

## Recipes

```sh
zops status                                  # orient: project, services, health, domains
zops apply -f zerops-import.yaml --dry-run   # what would change; then drop --dry-run
zops push api                                # streams build logs, exits 8 if the build fails
zops logs api --build                        # why the last build failed
zops logs api --since 1h --severity ERROR    # what went wrong recently
zops version rollback api --yes              # undo the last deploy
zops env set KEY value api --restart         # writes alone do NOT restart the service
zops scale set api --min-containers 2 --max-containers 5
zops catalog --search postgres               # valid type/version strings, no guessing
zops validate -S api                         # check zerops.yaml before spending a build
zops service create db --type postgresql:ha@18   # one service without an import YAML
zops route http get api.example.com          # DNS and certificate state for a domain
zops repo connect acme/api api --branch main # build on every push instead of `zops push`
zops notification list --type ERROR          # failures that happened after the process finished
zops tunnel db:5432 -- psql -h 127.0.0.1 -p {port} -U db -c 'select 1'   # private network, no sudo
```

### Tunnels: an agent's way into the private network

`zops tunnel <service>:<port>[:<local-port>]... [-- command]` registers a fresh WireGuard key
with the project, runs [wireproxy](https://github.com/windtf/wireproxy) in userspace and forwards
the named services to `127.0.0.1`. No sudo, no system routes or DNS, no conflict with `zcli vpn`.
The key is deleted when zops exits.

```sh
PGPASSWORD="$(zops env get password db -q)" \
  zops tunnel db:5432 -- psql -h 127.0.0.1 -p {port} -U "$(zops env get user db -q)" -c 'select count(*) from orders'
zops tunnel db:5432:15432 --ttl 30m --json   # hold open; prints the local address
```

- **Prefer the `-- command` form**: the tunnel lives exactly as long as the command, and zops
  exits with the command's status. `{port}` and `$ZOPS_TUNNEL_PORT` are the first local port.
- Exit 1 with `wireproxy not found` means it is not installed: ask the user to install it (release
  binary on GitHub) or pass `--wireproxy <path>`. Exit 3 on registration means the token is
  `READ_ONLY` in that project; a VPN key needs `BASIC_USER` or more.
- Give targets as plain hostnames; zops resolves them as `<hostname>.zerops`.
- The tunnel is network access only. Credentials come from `zops env get <key> <service>`
  (Postgres: `user`, `password`, `dbName`). Do not print them; pass them through the environment.
- Exit 7 means the project's network never answered through the tunnel (30s, or `--timeout` if
  shorter). A message that a port "is not held by wireproxy" means another local process
  listens there; pick another local port.
- A tunnel without a command ends after `--ttl` (default 1h); stop it earlier with SIGINT or
  SIGTERM (exit 130/143) and zops still deletes its key. Only a SIGKILLed zops leaves its key
  behind, until the next `zops tunnel` to the same project removes it.
- To stop a tunnel that runs a command, send SIGTERM. A SIGINT counts as Ctrl-C while zops is in
  the terminal's foreground, and Ctrl-C belongs to the command.

## `zops apply` — the closest thing to declarative infrastructure

Import is create-only: re-importing updates nothing, and `override: true` *replaces* a runtime
service and forces a redeploy. A versioned import file is therefore a bootstrap script, not a
declaration of state, and it drifts from the first GUI change onwards.

`zops apply -f <import.yaml>` reconciles the file against the live project:

| | |
|---|---|
| **creates** | services in the file that do not exist — one import call, so the platform still expands `<@generateRandomString(…)>` |
| **converges** | `minContainers`/`maxContainers`, `verticalAutoscaling`, `enableSubdomainAccess`, `objectStorageSize` |
| **creates** | declared secrets that are missing on an existing service: `vault` entries with `sensitive: true`, every `dotEnvSecrets` key, `envSecrets` |
| **reports** | everything else: a changed `type`, services nobody declared, a missing secret it cannot store as declared (`drift:secret`) |
| **does not look at** | plain variables of an existing service (`vault` without `sensitive`, `dotEnvVariables`, `envVariables`) and all of `project.vault` |

Deliberate limits, because the alternative is worse than drift:

- **Nothing is ever deleted.** An undeclared service is as likely to be deliberate as leftovers.
- **An existing secret is never overwritten**, so re-applying a file with generated secrets does not
  rotate a session secret or a database password out from under a running app. Change one with
  `zops env set … --restart`.
- **A generated secret is not added to an existing service.** The platform documents expansion of
  `<@generateRandomString(…)>` only for an import, not for the call that creates one variable, which
  would store the expression itself as the secret. Such a missing key is reported as `drift:secret`;
  set it with `zops env set KEY - <service> --sensitive`. The same goes for a value with `\`, `<`,
  `>` or `|` in a file with `#yamlPreprocessor=on`, an unquoted number, a `dotEnvSecrets` value with
  quotes, a comment or outer spaces, and a key declared twice with different values (in `vault`,
  `dotEnvSecrets` or `envSecrets`). A `dotEnvSecrets` block with a line that is not `KEY=value` is
  reported and not checked.
- **`zops apply` in zops 0.4.3 and older** read only `envSecrets`, stored `<@…>` as literal text and
  sent the sensitive flag under a name the API does not have, so the keys it added are plain
  variables by the API's default. Check `SENSITIVE` in `zops env list`.
- **A blocked action does not abandon the rest.** Some fields are only settable in a particular
  order — a subdomain needs a deployed HTTP port — so failures are collected and reported, and the
  command exits 8 with the rest applied. Re-run once the blocker clears.
- `--dry-run` prints the same plan without sending a mutating request. Start there.

## Gotchas worth knowing

- **`zops env set` does not restart the service.** Running containers keep the old value until
  recreated. Pass `--restart`, or follow with `zops service restart`. A *reload* is not enough —
  it does not re-read environment variables.
- **An update keeps a variable's sensitivity** (`zops env set`, `zops project env set`). Changing
  a secret's value needs no flag; `--no-sensitive` makes it readable. `zops env import` and
  `zops project env import` replace everything from a dotenv file, which has no way to mark a
  secret: check `SENSITIVE` afterwards. `zops env set` in zops 0.4.0 and older dropped the flag on updates
  and turned an updated secret into a plain variable: check `SENSITIVE` in `zops env list` for
  secrets changed that way. In those versions `zops project env list/set/unset` could not see
  existing project variables at all.
- **`zops scale set` changes only the values you pass, and checks that they took.** It reads the
  service, sends its complete scaling configuration with your flags merged in, then reads it back
  and exits 8 with the fields that differ if the service does not report what was sent.
  `--dry-run --json` prints the full body. A minimum above its maximum after the merge, and
  container counts on a managed service (fixed by `:single` / `:ha`), are refused before anything
  is sent; `zops apply` skips declared container counts for such a service. Every limit sent
  becomes the service's own and overrides an autoscaling profile, so `--autoscaling-profile`
  keeps the limits the service already owns and lists them. `zops scale set` and the `scale` step of `zops apply` in zops 0.4.1 and
  older sent the autoscaling block under the spec's key names, which the API ignores: every call
  reset the service's own settings to its type's defaults (one runtime came back at CPU 1–8,
  RAM 0.125–48 GB, containers 1–10) and the passed values did not take either.
  Check `zops scale get` for every service scaled that way and set the limits again. See
  [`operations.md`](operations.md#changing-scaling-on-a-live-service) for the API's traps.
- **`zops env list` fails with `serviceStackNotFound` before the first deploy**, and never shows
  `run.envVariables` at all — those are baked into the app version, not stored on the service. Use
  `zops env show` for what the process actually sees. See
  [`env-variables.md`](env-variables.md#reading-variables-back).
- **`zops push` reports that a deploy succeeded, not what it deployed.** A stale or wrong
  `zerops.yaml` builds, deploys and reports `ACTIVE` exactly like the right one; the only symptom is
  the app misbehaving. It now echoes the resolved `start` command for that reason — check it matches
  what you expect before believing a green deploy.
- **`zops logs` filters on the server over the whole retained history.** `--since`, `--until`,
  `--grep`, `--severity` and `--query '<LogsQL>'` all run in the project's VictoriaLogs; see
  [`operations.md`](operations.md#logging) for the fields. `--follow` accepts only the service,
  `--container`, `--type` and `--severity` filters, because the live stream supports no others.
- **Build logs belong to a throwaway builder service**, tagged `zbuilder@<appVersionId>`.
  `zops logs <svc> --build` handles the lookup.
- **Rollback is a redeploy of an archived version**, not a distinct endpoint. Nothing is rebuilt.
- **A project-scoped token cannot run `zops project list`** (exit 3). That is the token's shape, not
  a bug — address the project explicitly with `-P`.
- **Backups can be tagged at creation** through the API, so protected backups *are* possible
  headlessly. The `--tags`-less limitation belongs to `zsc backup-create`, not to the platform.
- **Restore is still GUI-only.** The API covers create, list, tag, retention and download URLs.
- **A project-scoped token cannot use the documented project listing**, but *can* use the
  undocumented `POST /project/search`, which applies per-project ACLs. `zops project list` falls
  back to it automatically — so it works where `zcli project list` returns 403.
- **Organization-scoped commands need an organization-scoped token.** `zops token list`,
  `zops token integration …`, `zops notification …` and `zops project tags` address the *client*, not a
  project, and exit 3 under a project-scoped token. That is the token's shape, not a bug.
- **`zops repo connect` needs an OAuth grant that only the GUI can obtain.** Without it the
  integration registers and then never fires; `zops repo status` reports
  `authorizationRequired: true`. Check with `zops repo list` before assuming a hook is live.
- **Routing edits are staged, then synced.** Every `zops route` command syncs for you, but a change
  made through `zops api` (or HTTP routing changed in the GUI) is not live until
  `zops route http sync` / `zops route port sync`; upstream says GUI IP-access changes apply on save.
  `zops route … revert` throws staged changes away.
- **Static CDN and storage CDN are different features.** `zops cdn purge` invalidates a routed
  domain on the balancer; `zops cdn storage purge` invalidates objects in a bucket. Neither
  affects the other.
- **`zops service debug` sends both phases every time.** There is no endpoint to read the current
  setting, so an omitted flag is written as `NONE` rather than left alone. A paused container is
  billed while it waits.
- **`zops project mode SERIOUS` is one-way.** The platform upgrades a LIGHT core to the HA one and
  does not downgrade it back.

## Undocumented search endpoints

17 Elasticsearch-backed `/search` endpoints exist that are not in the OpenAPI document; `zcli`
uses them internally. `zops` exposes them through `zops api --list --tag Search`, with a warning on
use, since nothing upstream promises they are stable.

Worth reaching for when you need **date-range filtering, sorting, or `totalHits` paging** — none
of which the documented list endpoints offer. Operators are type-dependent: `eq`/`ne` on strings,
`gt`/`gte`/`lt`/`lte` on dates, everything else rejected. `search` and `sort` are required even
when empty, and most resources need a `clientId` term.

## Extending it

```sh
cd cli
curl -o openapi.yml https://api.app-prg1.zerops.io/api/rest/public/swagger/openapi.yml
bun run generate && bun test
```

New operations become available through `zops api` immediately; only new *workflows* justify a
curated command.
