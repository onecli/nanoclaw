---
name: add-onecli
description: Install or refresh OneCLI as NanoClaw's gateway provider. Use when setup selects OneCLI, an existing OneCLI-backed install is migrated to the gateway seam or to OneCLI 3, or its runtime, approval bridge, setup, and agent guidance must be restored from the in-tree package.
---

# Add OneCLI gateway

This skill owns the full OneCLI integration. NanoClaw core supplies the generic gateway seam and existing skill engine.

## Install the provider payload

Copy the package's native adapter, tests, and agent guidance into their normal NanoClaw paths. NanoClaw core owns the approval workflow.

```nc:copy
payload/src/gateway-providers/onecli-files.ts -> src/gateway-providers/onecli-files.ts
payload/src/gateway-providers/onecli-files.test.ts -> src/gateway-providers/onecli-files.test.ts
payload/src/gateway-providers/onecli-chatgpt-stub.ts -> src/gateway-providers/onecli-chatgpt-stub.ts
payload/src/gateway-providers/onecli-chatgpt-stub.test.ts -> src/gateway-providers/onecli-chatgpt-stub.test.ts
payload/src/gateway-providers/onecli.ts -> src/gateway-providers/onecli.ts
payload/src/gateway-providers/onecli-provider-credentials.ts -> src/gateway-providers/onecli-provider-credentials.ts
payload/src/gateway-providers/onecli-provider-credentials.test.ts -> src/gateway-providers/onecli-provider-credentials.test.ts
payload/src/gateway-providers/onecli-sessions.ts -> src/gateway-providers/onecli-sessions.ts
payload/src/gateway-providers/onecli-sessions.test.ts -> src/gateway-providers/onecli-sessions.test.ts
payload/src/gateway-providers/onecli.test.ts -> src/gateway-providers/onecli.test.ts
payload/src/gateway-providers/onecli-install.test.ts -> src/gateway-providers/onecli-install.test.ts
payload/container/skills/onecli-gateway/SKILL.md -> container/skills/onecli-gateway/SKILL.md
payload/container/skills/onecli-gateway/instructions.md -> container/skills/onecli-gateway/instructions.md
payload/docs/onecli-upgrades.md -> docs/onecli-upgrades.md
```

## Register once

The provider file makes the only product registration call. It translates OneCLI agent sessions and held calls into the generic contract.

```nc:append to:src/gateway-providers/installed.ts
import './onecli.js';
```

## Install the pinned SDK

```nc:dep manager:pnpm
@onecli-sh/sdk@4.6.0
```

## Configure the gateway

This integration supports OneCLI 3: the version pinned in `.claude/skills/add-onecli/versions.json` (`onecli-gateway`, today 3.3.1; not the `versions.json` at the project root) and later 3.x releases. The CLI (`onecli-cli`) and SDK (`onecli-sdk`) have their own pins.

```nc:run effect:external
pnpm exec tsx .claude/skills/add-onecli/scripts/setup.ts
```

Setup:

- **Finds OneCLI.** A OneCLI 3 already running on this host is reused as it is: never reinstalled or rebound. With none, it runs the OneCLI installer at the pin and saves the pin as `ONECLI_VERSION` in `~/.onecli/.env`, which the installer leaves out. A host still on OneCLI 1.x or 2.x stops the step with `gateway_upgrade_required`: follow [Upgrading the OneCLI gateway](payload/docs/onecli-upgrades.md), then run setup again. With `NANOCLAW_ONECLI_API_HOST` set, it uses that OneCLI API instead, with the key in `NANOCLAW_ONECLI_API_TOKEN`.
- **Gets a managing key.** On a OneCLI with nobody in it, setup makes the dashboard's owner account (`admin@nanoclaw.local`, or `NANOCLAW_ONECLI_OWNER_EMAIL`, with a random password) and a key with Manage and Approve and no expiry. The sign-in is kept in `data/onecli/console-login.json` (0600): show the user `CONSOLE_LOGIN_HINT`. On a OneCLI that already has an owner, setup stops with `onecli_owner_exists`: the user makes a key with Manage and Approve in the dashboard, and setup runs again with `NANOCLAW_ONECLI_API_TOKEN=<key>`.
- **Picks the vault.** The one `.env` names (`ONECLI_VAULT_ID`), else the vault named `NanoClaw`, else (after an upgrade from 1.x) the vault OneCLI moved this install's model keys into, else a new `NanoClaw` vault.
- **After an upgrade from 1.x,** gives each agent group what its 1.x agent held, from `data/onecli/legacy-grants.json`. Setup saves that copy whenever it stops with `gateway_upgrade_required` (`LEGACY_GRANTS`), and `scripts/legacy-grants.ts` saves it on demand while 1.x still runs. Without it, a group gets only its model key, unless OneCLI moved its old agent into a vault of its own. Setup then sets the recorded model keys back to Allow (OneCLI's move sets a key only some agents held to Ask), and prints the services no group holds (`UNGRANTED_SERVICES`) and the ones that still ask (`ASK_SERVICES`) with the `grant.ts` command for each. It also replaces a 1.x `ONECLI_VERSION` left in `~/.onecli/.env`.
- **Writes `.env`** (owner-only): `ONECLI_URL` (the API, port 10256), `ONECLI_CONSOLE_URL` (the dashboard), `ONECLI_API_KEY`, `ONECLI_VAULT_ID`, and the API host in `NO_PROXY` when it is local.
- **Installs the onecli CLI** at its pin when the host has none, or one older than 3. A user's own `onecli login` and config are never read or changed: NanoClaw runs the CLI through `scripts/onecli.ts`, with its own key for that one command.

## Agent sessions, grants and approvals

Each agent group gets one long-lived OneCLI agent session (no end date) on the install's vault, named after the group. Its token is kept in `data/onecli/sessions.json` (0600) and reaches only that group's containers, inside the proxy address. The managing key never reaches a container. A session someone ends in the dashboard is replaced on the group's next spawn.

A new session starts with the group's model key and its grants:

- **Model keys.** NanoClaw records the id of each model credential its provider setup saves (setup's Claude key, `/add-codex`, `/add-opencode`, `/add-cursor`) in `data/onecli/provider-credentials.json`, by provider. On every spawn the group's session gets the recorded credentials for the provider it runs, if it does not hold them yet. For an install that saved credentials before ids were recorded, the first spawn per provider also adopts, once, the keys NanoClaw's setup saves, by name (`Anthropic`, `Codex`, `OpenCode …`, `Cursor`).
- **Grants.** Every other key and every app is opt-in: the skill that adds it gives it to the groups you choose, and new groups do not get it. A grant is kept in `data/onecli/sessions.json`, so a group's next session starts with it again.

```bash
pnpm exec tsx .claude/skills/add-onecli/scripts/grant.ts list
pnpm exec tsx .claude/skills/add-onecli/scripts/grant.ts add <service-id-or-name> --group <agent-group-id>
pnpm exec tsx .claude/skills/add-onecli/scripts/grant.ts remove <service-id-or-name> --group <agent-group-id>
pnpm exec tsx .claude/skills/add-onecli/scripts/grant.ts set <service-id-or-name> --group <id> --group <id>   # exactly these groups
```

`list` maps agent groups to their sessions and grants, and lists the vault's services. `--group` repeats, and `--all-groups` names every group. `set` gives the service to exactly the groups named (or `--all-groups`, or `--none`) and takes it from the rest, so a group that keeps it never goes without. The gateway applies a change from the session's next call. Adding or removing a service on the session's page in the dashboard works too, until that session ends.

**Allow, Ask, Never.** What agents may do with a service is set on the service, in the vault, for every session that has it: `allow`, `ask` (the gateway holds each call, and NanoClaw sends the approval card to the group's chat) or `never`. An app's tools each have their own level. A key NanoClaw saves starts at `allow`.

```bash
pnpm exec tsx .claude/skills/add-onecli/scripts/grant.ts level <service>                  # read, with the app's tools
pnpm exec tsx .claude/skills/add-onecli/scripts/grant.ts level <service> ask
pnpm exec tsx .claude/skills/add-onecli/scripts/grant.ts level <service> allow --tool <tool>=ask
```

The dashboard sets the same levels on the service's page. NanoClaw answers held calls from its own groups' sessions only; a held call of any other session is answered in the dashboard.

**Keys.** Save a key with the CLI wrapper, which reads the value from standard input and names the install's vault. Never put a key in `.env`, in a command's arguments, or in the container environment.

```bash
pnpm exec tsx .claude/skills/add-onecli/scripts/onecli.ts vaults services add --name <Name> --host <api.example.com> [--header <Header-Name>] < key-file
pnpm exec tsx .claude/skills/add-onecli/scripts/onecli.ts vaults services list
pnpm exec tsx .claude/skills/add-onecli/scripts/onecli.ts vaults services delete <service-id>
```

A key is sent as `Authorization: Bearer <key>` unless `--header`, `--param` or `--path-template` says otherwise. Apps (Gmail, GitHub, ...) are connected on the vault's page in the dashboard.

- Only a selected OneCLI adapter uses `ONECLI_URL`, `ONECLI_API_KEY` and `ONECLI_VAULT_ID`.
- OneCLI 3 cannot move a key to another host in place: a provider login that moves one saves it again on the new host and deletes the old one.
- The OneCLI 3 gateway refuses to proxy to private, loopback and link-local addresses unless they are listed in `GATEWAY_ALLOW_PRIVATE_DESTINATIONS` in `~/.onecli/.env`.

## Validate

```nc:run effect:build
pnpm run build
```

```nc:run effect:test
pnpm exec vitest run src/gateway-providers/onecli-files.test.ts src/gateway-providers/onecli-chatgpt-stub.test.ts src/gateway-providers/onecli-install.test.ts src/gateway-providers/onecli-provider-credentials.test.ts src/gateway-providers/onecli-sessions.test.ts src/gateway-providers/onecli.test.ts src/gateway-providers/gateway-provider-registry.test.ts src/gateway-approval-coordinator.test.ts
```

The setup consumer writes `NANOCLAW_GATEWAY_PROVIDER=onecli` only after every directive above succeeds. Claude authentication is then completed through `scripts/auth.ts`; credentials never enter an agent container.

During an atomic NanoClaw upgrade, `scripts/detect.ts` identifies an older implicit OneCLI installation so the generic updater can preserve that choice before the service restarts.
