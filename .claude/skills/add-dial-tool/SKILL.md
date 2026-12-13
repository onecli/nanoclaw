---
name: add-dial-tool
description: Give chosen NanoClaw agents a real phone number as a container tool — the `dial` CLI baked into the agent image plus OneCLI credential injection for api.getdial.ai, granted only to the agents you pick, so they can send SMS, place AI voice calls, and receive verification codes from inside the sandbox. Independent of the Dial channel; idempotent; re-run to change which agents may use it. Use when the user wants agents to text, call, or run `dial …` from a chat, without wiring Dial as a messaging channel.
---

# Add Dial Tool

Installs Dial as a **container tool**: the `dial` CLI on the agent's `PATH`, the
`dial-cli` skill so the agent knows how to drive it, and a OneCLI service
granted only to the agents you choose, so their in-container calls are injected
keyless. Independent of the Dial **channel**
(`/add-dial`) — install this alone. Idempotent: re-run it to change which agents
may use Dial.

**This tool spends money and reaches real people.** An agent with Dial access can
text and call any number and buy more numbers, billed to the Dial account. The
CLI and the skill file land in every agent's container, but the **key** is
injected per agent group by OneCLI, so the operator chooses which groups get it.
The Dial service is granted to those groups only; every other group, and every
group created later, does not hold it, and the gateway answers its Dial requests
with the error code `not_in_session`.

Run this from the NanoClaw repo on the host (not from a chat with an agent — the
container can't install itself). The mechanical steps carry `nc:` directive
fences: an agent reads the prose and applies them, and a parser can apply them
deterministically from the same document. Every directive is idempotent, so the
whole skill is safe to re-run; anything a parser can't apply falls back to the
prose beside it.

## Pre-flight

OneCLI is required for credential injection: without it there is no way to hand
the key to a container without putting it in an env var. This skill saves the
Dial key in this install's OneCLI vault and grants it to the agent groups you
choose (`.claude/skills/add-onecli/scripts/grant.ts`). That needs OneCLI 3 set up
by `/add-onecli` (its API, managing key and vault in `.env`) and the onecli 3
CLI. Run the shared check before anything is written. It prints the OneCLI
version, and the Dial sign-up and credential steps below use it, so they cannot
run when this check fails:

```nc:run capture:onecli_gateway validate:^[0-9]+\.[0-9]+\.[0-9]+$ effect:fetch
sh .claude/skills/add-onecli/scripts/check-grants-gateway.sh /add-dial-tool
```

If it fails, show the user the message as it is and stop. Do not work around it
by granting the Dial key to every group: which groups hold the key is the only
thing that keeps the ones you did not choose away from Dial.

Calls this setup makes to Dial identify the install. The `dial` CLI prepends
`DIAL_USER_AGENT` to its own token, so the account's requests stay attributable
to this NanoClaw install in Dial's server-side logs. Resolve the token once
(`nanoclaw/<version>`; an unreadable `package.json` degrades to
`nanoclaw/unknown` rather than blocking the install):

```nc:run capture:dial_ua validate:^nanoclaw/\S+$ effect:fetch
node -p "'nanoclaw/'+(require('./package.json').version||'unknown')" 2>/dev/null || echo nanoclaw/unknown
```

Prefix every `dial` command below with `DIAL_USER_AGENT={{dial_ua}}`.

## Choose which agents may use Dial

List the agent groups (the NanoClaw service must be running — `ncl` talks to it
over its socket):

```nc:run capture:agent_groups effect:fetch
ncl groups list --json | jq -r 'if (.data|length)==0 then "no agent groups yet" else [.data[] | "\(.id) (\(.name))"] | join(", ") end'
```

Ask the operator which of them may use Dial. Say plainly what they are granting,
and ask even when there is a single agent:

```nc:operator
Agents on this install: {{agent_groups}}. Giving an agent Dial lets it text and call any number and buy numbers, billed to your Dial account. Agents you leave out do not get the Dial key (reversible by running /add-dial-tool again). Agents created after this run do not get Dial until you run /add-dial-tool again.
```
```nc:prompt dial_agents validate:^(all|none|ag-[A-Za-z0-9-]+(,ag-[A-Za-z0-9-]+)*)$ normalize:trim
Which agents may use Dial? Enter agent ids separated by commas with no spaces (the `ag-…` column), `all` for every agent that exists now, or `none` to install the tool with no agent holding the key for now.
```

`all` and `none` cannot be mixed with ids, and an empty answer is never
"everyone". A typo must not silently open or close anything, so every id named
must be a real agent group, and `all` is expanded to the groups that exist now,
so a group created while the skill runs is not included. The checked answer is
captured, and every step that
installs, signs in, or writes a credential below depends on the capture: a bad
answer stops them all, nothing is written:

```nc:run capture:dial_scope validate:^(all|none|ag-[A-Za-z0-9-]+(,ag-[A-Za-z0-9-]+)*)$ effect:fetch
A=$(printf '%s' '{{dial_agents}}' | tr -d ' '); G=$(ncl groups list --json --limit 100000) || { echo "could not list agent groups — is the NanoClaw host running?" >&2; exit 1; }; for w in $(printf '%s' "$A" | tr ',' ' '); do case "$w" in all|none) ;; *) printf '%s' "$G" | jq -e --arg id "$w" '.data[] | select(.id==$id)' >/dev/null || { echo "unknown agent group '$w' — see: ncl groups list" >&2; exit 1; }; esac; done; case ",$A," in *,all,*) A=$(printf '%s' "$G" | jq -r '[.data[].id] | join(",")'); [ -n "$A" ] || A=none;; esac; printf '%s\n' "$A"
```

## Install the Dial CLI on the host

The host needs the `dial` CLI to sign in: `dial auth login` / `dial auth
verify-otp` write the host auth file that the credential step below reads. Pinned
to the same version the agent image gets, so host and sandbox agree:

```nc:run effect:external
: "OneCLI gateway {{onecli_gateway}}, Dial agents {{dial_scope}}"; command -v dial >/dev/null || npm install -g @getdial/cli@0.37.0
```

## Sign in to Dial

Dial's CLI owns the account credential (an auth file it writes on sign-in).

### Check the host sign-in

Is this host already signed in?

```nc:run capture:signed_in=.auth.signedIn validate:^(true|false)$ effect:fetch
DIAL_USER_AGENT={{dial_ua}} dial doctor --json
```

### Read the account

If it **is**, read which account — that account's key is what the chosen agents
will use:

```nc:run capture:connected_email=.auth.email when:signed_in=true effect:fetch
DIAL_USER_AGENT={{dial_ua}} dial doctor --json
```
```nc:operator when:signed_in=true
This host is signed in to Dial as {{connected_email}}; the agents you chose will use that account. To give them a different account, run `dial auth login <email> --force` and `dial auth verify-otp --code <code>` on the host first, then run /add-dial-tool again. The Dial key in this vault is updated in place, so a different Dial account switches every agent that holds the Dial key to it.
```

### Send the code

If it is **not**, verify an email with a one-time code:

```nc:operator when:signed_in=false
The Dial key in this OneCLI vault is updated in place, so signing in to a different Dial account than the one already used here switches every agent that holds the Dial key to it.
```

Collect the email:

```nc:prompt owner_email validate:^[^@\s]+@[^@\s]+\.[^@\s]+$ when:signed_in=false
What's your email? Dial sends a one-time code to verify it. By continuing you create a Dial account and agree to Dial's Terms of Service (https://getdial.ai/terms) and Privacy Policy (https://getdial.ai/privacy).
```

Send the code (`--force` re-sends even if a prior code is pending):

```nc:run effect:external when:signed_in=false
: "OneCLI gateway {{onecli_gateway}}, Dial agents {{dial_scope}}"; DIAL_USER_AGENT={{dial_ua}} dial auth login {{owner_email}} --force
```

### Verify the code

Collect the code:

```nc:prompt otp validate:^\d{6}$ when:signed_in=false
Enter the 6-digit code from your email
```

Verify it. Do **not** pass `--agent nanoclaw` here: this skill owns the container
`dial-cli` skill, and `--agent` would drop a second, unmanaged copy next to it:

```nc:run effect:external when:signed_in=false
: "OneCLI gateway {{onecli_gateway}}, Dial agents {{dial_scope}}"; DIAL_USER_AGENT={{dial_ua}} dial auth verify-otp --code {{otp}}
```

## Put the CLI and its skill in the agent image

The agent's global Node CLIs install from `container/cli-tools.json`, not from
hand-edited Dockerfile layers. Add the pinned Dial CLI — idempotent on `name`, so
a re-run is a no-op. `@getdial/cli` has no native postinstall, so no `onlyBuilt`:

```nc:json-merge into:container/cli-tools.json key:name
{ "name": "@getdial/cli", "version": "0.37.0" }
```

The version (`0.37.0`) is the canonical pin — this document is the source of
truth; the host install above uses the same one.

Mount the sandbox-aware `dial-cli` skill so the agent knows the CLI runs keyless
in there and never asks for credentials. `container/skills/` is mounted read-only
into every agent container (at `/app/skills`) — which is why the key, not the
skill file, is what gets scoped per agent:

```nc:copy
container-skills/dial-cli/SKILL.md -> container/skills/dial-cli/SKILL.md
```

Rebuild the image so the CLI lands. On an install that fetches a published image
this adds Dial as a layer on top of it; on one that builds its own it rebuilds:

```nc:run effect:build
./container/build.sh
```

## Register the credential with OneCLI

Read the API key from the host auth file (the single source of truth, written
by `dial auth login` / `dial auth verify-otp`) and save it in this install's
OneCLI vault as an API key for `api.getdial.ai`, through
[scripts/dial-secret.ts](scripts/dial-secret.ts). It always writes the value:
an existing "Dial API" service may hold a previous account's key (re-onboarding,
switching accounts, or rotating the key). The existing service gets the new
value in place, so its id and its grants stay; a new one is granted to no group.
The key goes straight from the file to the OneCLI API, never on argv or stdout.
The step prints only the service id, which the grant step below uses, so the
grant cannot reach any other key:

```nc:run capture:dial_secret validate:^[A-Za-z0-9_-]{1,128}$ effect:external
: "OneCLI gateway {{onecli_gateway}}, Dial agents {{dial_scope}}"; pnpm exec tsx .claude/skills/add-dial-tool/scripts/dial-secret.ts
```

## Grant the key to the chosen agents

Each NanoClaw agent group has one long-lived OneCLI agent session, and a grant
kept for the group, so the group's next session starts with it too. The step
makes the chosen groups exactly the groups of this install that hold the Dial
service, in one change: it is granted to each chosen group and taken from every
other group, so no unchosen group keeps the key and no chosen group loses it for
a moment. A chosen group that has not spawned yet gets it with its first
session. Grants touch only this service, so each group's other services stay.
Sessions that are not this install's groups (another install's, or ones made in
the dashboard) are left alone. It runs even when an earlier step such as the
image build failed, so a replaced key is never left granted to nobody. The step
prints `allowed:` per chosen group:

```nc:run effect:external
A=$(printf '%s' '{{dial_scope}}' | tr -d ' '); S='{{dial_secret}}'; set --; if [ "$A" = none ]; then set -- --none; else for g in $(printf '%s' "$A" | tr ',' ' '); do set -- "$@" --group "$g"; done; fi; pnpm exec tsx .claude/skills/add-onecli/scripts/grant.ts set "$S" "$@" >/dev/null || { echo "could not grant the Dial service to exactly: $A" >&2; exit 1; }; [ "$A" = none ] && echo "withheld:every group" || for g in $(printf '%s' "$A" | tr ',' ' '); do echo "allowed:$g"; done
```

## Hand the tool to running agents

`container/skills/` is mounted read-only into every agent container, and each
group's `.claude-shared/skills/` holds symlinks into that mount that are synced
when the container spawns — so nothing is copied per session. A running agent
keeps its old image until it respawns, so restart every group; without a
`--message` each one comes back on its next message, on the new image, with the
CLI on `PATH` and the skill in place. This is a restart effect, so it does not
fire after an earlier step bounced — agents keep the image they have until the
gap above is fixed and the skill is re-applied:

```nc:run effect:restart
ncl groups list --json --limit 100000 | jq -r '.data[].id' | while read -r gid; do ncl groups restart --id "$gid" >/dev/null || { echo "could not restart $gid" >&2; exit 1; }; done
```

## Done

The chosen agents can now use Dial from inside their containers; the others do
not hold the key. Auth is injected by OneCLI. Check the error code before the
status: `not_in_session` means the agent's group does not hold the Dial service
(it was not chosen, or was created after the last run: run `/add-dial-tool` again
to change that), `no_service` means the vault has no Dial key, and
`permission_never` or a denied approval means the service's level in the vault
blocks the call. A `401` with none of these codes comes from Dial and means the
key is stale. Check which groups hold it with
`pnpm exec tsx .claude/skills/add-onecli/scripts/grant.ts list`. To have a person
approve each Dial call, set the level to `ask`:
`pnpm exec tsx .claude/skills/add-onecli/scripts/grant.ts level "Dial API" ask`.
Verify from a chat with a chosen agent: "run dial doctor" or "text +1… hi".

To uninstall: see [REMOVE.md](REMOVE.md). To wire Dial as a **messaging
channel** too, run `/add-dial`.

## Troubleshooting

**The OneCLI check stops.** OneCLI is not set up for this install, is older
than 3, or the onecli 3 CLI is missing. Run `/add-onecli` (and follow
`docs/onecli-upgrades.md` on an older OneCLI); do not grant the key by hand.

**`ncl` can't reach the host.** The agent list and the selection check talk to the
running NanoClaw service. Start it (`pnpm run dev`, or restart the service) and
re-run.

**`unknown agent group`.** An id in your answer is not in `ncl groups list`. Copy
the `ag-…` id exactly; names are not accepted.

**`no Dial API key in the host auth file`.** The sign-in did not complete. Run
`dial auth login <email> --force`, then `dial auth verify-otp --code <code>`, and
re-run.

**A chosen agent gets `401` or `not_in_session`.** Check the error code first.
`not_in_session` comes from the gateway, whatever the status: the agent group was
created after the last run, so it does not hold the key. `no_service` means the
vault has no Dial key. A `401` with none of these codes comes from Dial: the
vault key is stale (a different account's key, or a rotated one). Re-run this
skill: it rewrites the key with the one the host is signed in with and grants it
to the agents you choose.

**An agent you left out can still use Dial.** Its session holds the service from
outside this skill: a session that is not one of this install's groups (another
install on the same OneCLI, or one made in the dashboard) is never touched.
Remove the Dial service from that session on its page in the OneCLI dashboard.

**`dial: command not found` inside a container.** The image predates the manifest
entry. Run `./container/build.sh`, then `ncl groups restart --id <group-id>` so the
agent respawns on it.
