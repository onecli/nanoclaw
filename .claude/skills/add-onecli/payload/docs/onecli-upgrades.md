# Upgrading the OneCLI gateway

NanoClaw talks to OneCLI (the credential vault and the egress gateway agents call through) with `@onecli-sh/sdk`. OneCLI is a separate component with its own releases, so NanoClaw pins the versions it supports in the OneCLI skill's [`.claude/skills/add-onecli/versions.json`](../.claude/skills/add-onecli/versions.json) (not the `versions.json` at the project root): `onecli-gateway` is the OneCLI server, today **3.3.1**, `onecli-cli` the `onecli` command, `onecli-sdk` the SDK. When an update moves the `onecli-gateway` pin, OneCLI must be upgraded, and this guide is how. It is written to be handed to a coding agent verbatim: detect, upgrade, verify, roll back.

Setup never upgrades a running OneCLI. It reuses a OneCLI 3 it finds as it is, and stops with `gateway_upgrade_required` on OneCLI 1.x or 2.x. Release notes that move the pin carry a `[BREAKING]` line, which stops `/update-nanoclaw` until this guide has been followed.

## 1. Detect

From the NanoClaw folder:

```bash
env_get() { grep -E "^[[:space:]]*$1[[:space:]]*=" "${2:-.env}" 2>/dev/null | cut -d= -f2- | tr -d " \t\r\"'" | grep -v '^$' | tail -1; }
grep -q "onecli" src/gateway-providers/installed.ts && echo "OneCLI registered" || echo "OneCLI not registered"
GWP=$(env_get NANOCLAW_GATEWAY_PROVIDER | tr 'A-Z' 'a-z'); echo "provider: ${GWP:-unset}"
echo "ONECLI_URL: $(env_get ONECLI_URL)  ONECLI_VAULT_ID: $(env_get ONECLI_VAULT_ID)"
cat .claude/skills/add-onecli/versions.json
docker ps -a --format '{{.Names}} {{.Image}} {{.Status}}' | grep -i onecli
echo "saved OneCLI version: $(env_get ONECLI_VERSION ~/.onecli/.env)"
```

This guide applies only when OneCLI is registered and the provider is unset or `onecli`. Otherwise (for example `iron-proxy`) **stop: it does not apply**, even if a leftover `ONECLI_URL` is still in `.env`.

Read the containers:

- One container named `onecli` from `ghcr.io/onecli/onecli:<version>`: this host runs **OneCLI 1.x or 2.x**. Follow [section 2](#2-upgrading-from-onecli-1x-or-2x).
- `onecli-api`, `onecli-gateway` and `onecli-web` from `ghcr.io/onecli/onecli-api:<version>` and its siblings: **OneCLI 3**. When that version is older than the pin, follow [section 3](#3-upgrading-within-onecli-3). When it is the pin, nothing needs upgrading.
- No OneCLI container on this host while `ONECLI_URL` names another host: a **remote OneCLI**. Run the OneCLI commands of the section that applies on that host (NanoClaw cannot reach it over SSH), then read [Remote gateway](#remote-gateway).

A OneCLI 3 API names its version (`curl -s "$(env_get ONECLI_URL)/v1/health"` once `ONECLI_URL` names the 3.x API, port 10256 by default). `.env` with `ONECLI_URL` but no `ONECLI_VAULT_ID` means NanoClaw still has its 1.x settings.

## 2. Upgrading from OneCLI 1.x or 2.x

OneCLI 3 replaces agents, secrets and grants with vaults, services and agent sessions. The first OneCLI 3 moves the data: each secret and app connection becomes a service with the same id, each old agent becomes an ended agent session, and each workspace becomes a vault. The move does not keep which agent held which key, and it sets a key that only some agents held to **Ask** (a person approves each call). So NanoClaw saves each agent group's grants first, and its setup gives every group the same services afterwards.

Start from **OneCLI 1.45.0**, the previous pin. On an older 1.x, first follow [the 1.45 guide](https://github.com/nanocoai/nanoclaw/blob/eab515915d922f7d9ae3d9d70af8bb6cdfa45e18/.claude/skills/add-onecli/payload/docs/onecli-upgrades.md) to 1.45.0. On a OneCLI shared by several NanoClaw installs, every one of them does steps 1 to 3 before anyone does step 4.

### Step 1. Stop NanoClaw

A running NanoClaw keeps starting agents with 1.x tokens while OneCLI moves, and keeps the host's socket the new version needs:

```bash
source setup/lib/install-slug.sh
# macOS
launchctl bootout gui/$(id -u)/$(launchd_label)
# Linux
systemctl --user stop $(systemd_unit)
```

Check that it stopped: `pgrep -fl "^[^ ]*node[^ ]* $(pwd)/dist/index.js"` prints nothing. If you run NanoClaw another way (`pnpm run dev`, a terminal), stop that process.

### Step 2. Save each group's grants

While OneCLI 1.x still runs:

```bash
pnpm exec tsx .claude/skills/add-onecli/scripts/legacy-grants.ts
```

It reads each agent's grants from the 1.x API and writes `data/onecli/legacy-grants.json` (ids and names only, never a key). It prints each 1.x agent, named after its agent group, and how many keys and apps it holds. If it fails, do not go on: without this file, setup cannot tell which group held which key, and gives groups that shared a vault only their model key. Setup also takes this copy whenever it stops with `gateway_upgrade_required` (its `LEGACY_GRANTS` line says where).

### Step 3. Back up

Back up `~/.onecli`, its database, its data volume and NanoClaw's own settings. A newer OneCLI changes the database, and only these files take you back:

```bash
(umask 077 && T=$(date +%Y%m%d-%H%M%S) && B=~/onecli-backup-$T && mkdir "$B" && cp -a ~/.onecli "$B/dot-onecli" \
  && (cd ~/.onecli && docker compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB"') > "$B/db.sql" \
  && grep -q 'PostgreSQL database dump complete' "$B/db.sql" \
  && docker run --rm -e OWNER="$(id -u):$(id -g)" -v onecli_app-data:/d -v "$B":/b alpine sh -c 'tar czf /b/app-data.tgz -C /d . && chown "$OWNER" /b/app-data.tgz && chmod 600 /b/app-data.tgz' \
  && tar czf "$B/nanoclaw.tgz" .env data/onecli \
  && ls -l "$B" || { echo "Backup failed: do not upgrade" >&2; exit 1; })
```

Run it from the NanoClaw folder. It prints the backup folder's files only when every part is complete: the `~/.onecli` folder (its compose file and `.env`, which holds the keys that encrypt stored secrets), the database dump, the `app-data` volume (the gateway's certificate authority and, on 1.x, the secret encryption key) and NanoClaw's `.env` and `data/onecli`. Only you can read it. `postgres` is the database service and `onecli_app-data` the data volume of the stock install; use yours if they differ (`docker volume ls | grep onecli`).

If you use `/add-dial-tool`: Dial spends money and reaches real people. The groups that held the Dial key on 1.x get it back after the upgrade, and OneCLI asks a person before each Dial call until you set its level. If you would rather no agent can use Dial until you choose again, delete the Dial key in OneCLI after the upgrade and re-run `/add-dial-tool`. On a OneCLI shared with another install, that takes Dial from its groups too until it re-runs `/add-dial-tool`.

### Step 4. Install OneCLI 3

OneCLI 3.3.1 cannot move a 1.x database by itself: its database migration stops with `services_agent_sessions: ... this database was never moved to the 3.0 vault model` and leaves no OneCLI running. Go through OneCLI 3.1.0, which can, then to the pin. Run these on the OneCLI host, one at a time, and read each result before the next.

The installer takes its version from the `sh` side of the pipe. `ONECLI_VERSION=3.1.0 curl … | sh` gives the version to `curl` instead, and installs the newest release.

1. Install 3.1.0:

   ```bash
   curl --proto '=https' -fsSL https://onecli.sh/install | ONECLI_VERSION=3.1.0 sh
   ```

   It replaces the 1.x container, keeps the database and data volumes, and runs 3.1.0's migrations. It may end with `container onecli-gateway is unhealthy` (exit 1): the 3.x gateway cannot read the certificate key 1.x wrote, and item 3 below fixes that. Continue when `docker ps` shows `onecli-api` healthy. If the migrations container failed (`docker logs onecli-migrations`), stop and [roll back](#rolling-back).

2. Preview the move, then make it:

   ```bash
   docker exec onecli-api node apps/api-server/dist/vault-move.mjs
   docker exec onecli-api node apps/api-server/dist/vault-move.mjs --apply
   ```

   The first command only prints the plan: for each workspace, the vault it becomes, how many agents and permissions it has, and how many permissions it sets to Ask. If it refuses a workspace, it prints why with ids only and changes nothing: stop, [roll back](#rolling-back), and open an issue with that output. The second command writes the plan. A warning that the gateway cache flush did not reach the gateway is expected while the gateway is down.

3. Give the gateway its certificate files, and restart it:

   ```bash
   docker run --rm -v onecli_app-data:/d alpine chown -R 100:101 /d/gateway
   docker restart onecli-gateway
   ```

   `docker ps` must show `onecli-gateway` healthy within a minute.

4. Install the pin:

   ```bash
   curl --proto '=https' -fsSL https://onecli.sh/install | ONECLI_VERSION=<onecli-gateway pin from .claude/skills/add-onecli/versions.json> sh
   ```

   It must end with `OneCLI is running!` and exit 0.

5. Save the pin in `~/.onecli/.env`. Docker Compose reads it on every later command there, and the installer does not save it: a 1.x install still has `ONECLI_VERSION=1.45.0` there, which the 3.x compose file cannot pull. This keeps the file's other settings and its permissions, and stops without touching the file when the value is not a version:

   ```bash
   cd ~/.onecli && (umask 077 && P=<onecli-gateway pin from .claude/skills/add-onecli/versions.json> && { printf '%s\n' "$P" | grep -Eqx '[0-9]+\.[0-9]+\.[0-9]+' || { echo "Not saved: '$P' is not a version like 3.3.1" >&2; exit 1; }; } && touch .env && { grep -v '^[[:space:]]*ONECLI_VERSION[[:space:]]*=' .env; echo "ONECLI_VERSION=$P"; } > .env.new && cat .env.new > .env && rm .env.new)
   ```

   Then `cd ~/.onecli && env -u ONECLI_VERSION docker compose config --images` must list `ghcr.io/onecli/onecli-api:<pin>` and its siblings, never `latest`.

### Step 5. Run NanoClaw's setup again

On the NanoClaw host, from the NanoClaw folder, once the update has installed the pinned SDK (if setup stops with `sdk_missing`, run the `pnpm add` its hint names):

```bash
pnpm exec tsx .claude/skills/add-onecli/scripts/setup.ts
```

It finds the upgraded OneCLI and prints a status block. On an upgraded install it:

- creates the OneCLI owner when there is none (a 1.x install has no people), saves that sign-in in `data/onecli/console-login.json` and makes NanoClaw's key. If it stops with `onecli_owner_exists`, OneCLI already has an owner: follow its hint.
- picks the vault the move made from this install's workspace (`VAULT`) and saves `ONECLI_URL` (now the API, port 10256), `ONECLI_VAULT_ID`, `ONECLI_API_KEY` and `ONECLI_CONSOLE_URL` in `.env`.
- gives each agent group what its 1.x agent held, from `legacy-grants.json` (`UPGRADED_GROUPS`, `LEGACY_GRANTS: used`). `LEGACY_GRANTS: none` means it had no saved copy: groups that shared a vault get only their model key.
- sets the model keys NanoClaw recorded back to Allow (`MODEL_KEYS_SET_TO_ALLOW`), so agents answer without an approval card on every model call. A key you set to Never stays Never.
- lists the services no group holds (`UNGRANTED_SERVICES`) and the services whose every call waits for a person (`ASK_SERVICES`). Give a service to the groups that should use it with `pnpm exec tsx .claude/skills/add-onecli/scripts/grant.ts set <service> --group <agent-group-id>` (`grant.ts list` shows the groups and what each holds), and let agents use one freely with `grant.ts level <service> allow`.
- replaces a 1.x `ONECLI_VERSION` left in `~/.onecli/.env` with the running version.

### Step 6. Start NanoClaw and check

```bash
source setup/lib/install-slug.sh
# macOS
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/$(launchd_label).plist
# Linux
systemctl --user start $(systemd_unit)
```

Then follow [Verify](#4-verify).

### Rolling back

This takes OneCLI and NanoClaw back to the backup from step 3. Anything changed in OneCLI since then is lost. Stop NanoClaw first (step 1). Then, on the OneCLI host, with `B` set to the backup folder and `OLD` to the version you upgraded from (the one Detect found, for example `1.45.0`):

```bash
(umask 077 && B=<backup folder from step 3> && OLD=<the OneCLI version you upgraded from> \
  && [ -s "$B/db.sql" ] && [ -s "$B/app-data.tgz" ] && [ -d "$B/dot-onecli" ] \
  && printf '%s\n' "$OLD" | grep -Eqx '[0-9]+\.[0-9]+\.[0-9]+' \
  || { echo "Not a complete backup, or not a version: nothing changed" >&2; exit 1; }
 set -e
 cd ~/.onecli && docker compose down
 rm -rf ~/.onecli && cp -a "$B/dot-onecli" ~/.onecli && cd ~/.onecli
 { grep -v '^[[:space:]]*ONECLI_VERSION[[:space:]]*=' .env; echo "ONECLI_VERSION=$OLD"; } > .env.new && cat .env.new > .env && rm .env.new
 docker run --rm -v onecli_app-data:/d -v "$B":/b alpine sh -c 'find /d -mindepth 1 -delete && tar xzf /b/app-data.tgz -C /d'
 env -u ONECLI_VERSION docker compose up -d postgres
 for i in $(seq 60); do docker compose exec -T postgres sh -c 'pg_isready -q -U "$POSTGRES_USER"' && break; sleep 1; done
 docker compose exec -T postgres sh -c 'dropdb -U "$POSTGRES_USER" "$POSTGRES_DB" && createdb -U "$POSTGRES_USER" "$POSTGRES_DB"'
 docker compose exec -T postgres sh -c 'psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" "$POSTGRES_DB"' < "$B/db.sql"
 env -u ONECLI_VERSION docker compose up -d
 docker ps --format '{{.Names}} {{.Image}}' | grep onecli)
```

It checks the backup before it changes anything, and stops at the first failing command. `docker compose down` without `-v` keeps the volumes. The restored compose file is the one `OLD` ran with, so the last commands start OneCLI `OLD`: the list it prints must show `ghcr.io/onecli/onecli:<OLD>` for 1.x, or `onecli-api`, `onecli-gateway` and `onecli-web` on `<OLD>` for 3.x. Then, in the NanoClaw folder, return to the previous NanoClaw release, put back its OneCLI settings exactly as they were with `rm -rf data/onecli && tar xzf <backup folder>/nanoclaw.tgz`, and start NanoClaw.

## 3. Upgrading within OneCLI 3

Back up first, as in [step 3](#step-3-back-up) of section 2 (on OneCLI 3 the same command works). Then install the new pin, save it, and run setup:

```bash
curl --proto '=https' -fsSL https://onecli.sh/install | ONECLI_VERSION=<onecli-gateway pin from .claude/skills/add-onecli/versions.json> sh
```

The installer keeps `~/.onecli/.env` and the volumes, downloads its current compose file (the same file whatever version you pin) with that version's images, and runs the database migrations before the API starts. It must end with `OneCLI is running!`. Save the pin in `~/.onecli/.env` as in step 4, item 5 of section 2, then run `pnpm exec tsx .claude/skills/add-onecli/scripts/setup.ts` and restart NanoClaw.

To roll back, follow [Rolling back](#rolling-back) with `OLD` set to the 3.x version you upgraded from. Pinning the old version alone is not enough: a newer OneCLI can change the database and its compose file, and only the backup undoes that.

## 4. Verify

```bash
env_get() { grep -E "^[[:space:]]*$1[[:space:]]*=" "${2:-.env}" 2>/dev/null | cut -d= -f2- | tr -d " \t\r\"'" | grep -v '^$' | tail -1; }
curl -s "$(env_get ONECLI_URL)/v1/health"     # its "version" must be the pin
pnpm exec tsx .claude/skills/add-onecli/scripts/grant.ts list
```

`grant.ts list` shows each agent group, the services it holds, and its agent session once it has started. Then confirm that an agent answers. A real reply is the check that the gateway injects keys: the model call works only when the gateway attaches the group's key and the vendor accepts it. Use an agent whose model needs a key held in OneCLI (Claude, Codex, Cursor, or OpenCode with a hosted backend):

```bash
pnpm run chat "Reply with the single word ok"
```

It must print the agent's reply (exit 0). Exit 2 means it could not reach the NanoClaw host: start the service and run it again. No reply (exit 3) or the failure notice (exit 4) means the upgrade is not done. If the reply hangs, an approval card may be waiting: setup's `ASK_SERVICES` line names the services that ask. Check the NanoClaw log, then the gateway's (`docker logs onecli-gateway`). If no agent is wired to the terminal channel, send one message to any agent from your chat app and wait for a real answer.

Agent containers reach the gateway on the Docker bridge, so a gateway bound only to `127.0.0.1` starts clean while every agent call fails. On Linux the installer binds the bridge address (`ONECLI_BIND_HOST` in `~/.onecli/.env`, for example `172.17.0.1`).

## The CLI binary (`onecli-cli` pin)

Setup installs the `onecli` command at the `onecli-cli` pin from its GitHub release, checked against the release checksums, and never "latest". When an update moves that pin, run setup again, or replace the binary by hand:

```bash
onecli version                                              # what is installed
V=<onecli-cli pin from .claude/skills/add-onecli/versions.json>
OS=$(uname -s | tr '[:upper:]' '[:lower:]')                 # darwin | linux
ARCH=$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/')   # amd64 | arm64
curl --proto '=https' -fsSL -o /tmp/onecli.tgz \
  "https://github.com/onecli/onecli-cli/releases/download/v${V}/onecli_${V}_${OS}_${ARCH}.tar.gz"
tar -xzf /tmp/onecli.tgz -C /tmp
install -m 0755 /tmp/onecli "$(command -v onecli || echo ~/.local/bin/onecli)"
onecli version                                              # must match the onecli-cli pin
```

The CLI keeps nothing of its own: everything lives in OneCLI, so swapping the binary either way loses nothing. NanoClaw's scripts run it through `pnpm exec tsx .claude/skills/add-onecli/scripts/onecli.ts`, which signs it in with NanoClaw's key and names this install's vault.

## Certificate and credential-stub files

Each agent session's environment names the gateway's certificate and, for Codex, a ChatGPT login stand-in whose tokens are placeholders. The provider stages those files under `data/onecli/` and mounts each one read-only. The folder stays private to the host user (mode `0700`) and stubs use mode `0600`. Files are named by kind and content, so a new certificate gets a new path while running agents keep theirs. Do not remove these files while agent containers run. An unexpected file type, owner, permissions or content stops the spawn instead of replacing existing data.

## Remote gateway

OneCLI on another host must hand agents its own address. The installer sets `ONECLI_AGENT_PROXY_ADDRESS` in that host's `~/.onecli/.env` from the address it binds, which can be a loopback or Docker bridge address that agents on the NanoClaw host read as their own machine: every model call then hangs. NanoClaw's log warns when that happens and names the line to set. On the OneCLI host, save it with the OneCLI host's name or IP as agents reach it and its gateway port (10255, or your `ONECLI_GATEWAY_PORT`), keeping the file's other settings, then recreate the containers:

```bash
cd ~/.onecli && (umask 077 && L='ONECLI_AGENT_PROXY_ADDRESS=<onecli-host>:<gateway port>' && touch .env && { grep -v '^[[:space:]]*ONECLI_AGENT_PROXY_ADDRESS[[:space:]]*=' .env; echo "$L"; } > .env.new && cat .env.new > .env && rm .env.new)
cd ~/.onecli && env -u ONECLI_VERSION -u ONECLI_AGENT_PROXY_ADDRESS docker compose up -d
```

Check that `ONECLI_VERSION` in that file is the pin first, so the containers come back on it. The next agent session NanoClaw starts gets the new address.
