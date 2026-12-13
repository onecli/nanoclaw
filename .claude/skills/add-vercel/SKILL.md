---
name: add-vercel
description: Add Vercel deployment capability to NanoClaw agents. Installs the Vercel CLI in agent containers and grants the Vercel app connected in OneCLI to the agent groups you choose. Use when the user wants agents to deploy web applications to Vercel.
---

# Add Vercel

This skill gives NanoClaw agents the ability to deploy web applications to Vercel. It installs the Vercel CLI in agent containers and gives the groups you choose the Vercel app connected in OneCLI, which injects the credential.

**Principle:** Do the work — don't tell the user to do it. Only ask for their input when it genuinely requires manual action (connecting Vercel in the OneCLI dashboard).

## Phase 1: Pre-flight

### Check if already applied

Check if the container skill exists:

```bash
test -d container/skills/vercel-cli && echo "INSTALLED" || echo "NOT_INSTALLED"
```

If `INSTALLED`, skip to Phase 3 (Configure Credentials).

### Check prerequisites

OneCLI 3 must be set up for this install (`/add-onecli`); Phase 3 checks it before anything is written.

## Phase 2: Install Container Skill

Copy the bundled container skill into the container skills directory:

```bash
rsync -a .claude/skills/add-vercel/container-skills/ container/skills/
```

Verify:

```bash
head -5 container/skills/vercel-cli/SKILL.md
```

## Phase 3: Configure Credentials

### Check OneCLI first

Vercel reaches only the agent groups it is granted to. Check that OneCLI 3 is set up for this install, with its vault and the onecli 3 CLI, before connecting or granting anything. It reads only:

```bash
sh .claude/skills/add-onecli/scripts/check-grants-gateway.sh /add-vercel
```

If it fails, show the user the message as it is and stop: do not connect Vercel or grant it to agents by hand.

### Check if Vercel is already connected

Vercel is an app in OneCLI 3: it is connected on the vault's page in the dashboard, not saved as a key. List the vault's Vercel services:

```bash
pnpm exec tsx .claude/skills/add-onecli/scripts/onecli.ts vaults services list | jq -r '(if type == "array" then . else .data end)[] | select(.app == "vercel" or ((.hosts // []) | index("api.vercel.com"))) | "\(.id)  \(.name)  \(.kind)"'
```

If one is listed, skip to [Grant Vercel to the groups that use it](#grant-vercel-to-the-groups-that-use-it): a re-run still asks which groups get it.

### Connect Vercel

Tell the user:

> Open the OneCLI dashboard (`ONECLI_CONSOLE_URL` in `.env`), go to the NanoClaw vault, and connect Vercel. Sign in with the Vercel account the agents should deploy with. Tell me when it shows as connected.

Never ask for a Vercel token in the chat, and never put one in `.env`, a command's arguments, or the container environment. When the user confirms, run the list command above again and check that Vercel shows up.

### Grant Vercel to the groups that use it

A NanoClaw agent group's OneCLI session holds only its model key and the services granted to it. List the agent groups and ask the user which ones should be able to deploy to Vercel:

```bash
ncl groups list --json --limit 100000 | jq -r '.data[] | "\(.id)  \(.name)"'
```

Grant the Vercel service (its id from the list above, or its name when the vault has one) to each chosen group. A group that has not run yet gets it with its first session; other groups, and groups created later, do not get it:

```bash
pnpm exec tsx .claude/skills/add-onecli/scripts/grant.ts add <vercel-service-id> --group <agent-group-id> --group <agent-group-id>
```

To take Vercel away from a group: `pnpm exec tsx .claude/skills/add-onecli/scripts/grant.ts remove <vercel-service-id> --group <agent-group-id>`. `grant.ts list` shows which groups hold it.

### Choose what agents may do

What agents may do with Vercel is set on the service, for every group that holds it, and each of the app's tools has its own level: `allow`, `ask` (the gateway holds each call, and NanoClaw sends an approval card to the group's chat) or `never`. Show the user the current levels:

```bash
pnpm exec tsx .claude/skills/add-onecli/scripts/grant.ts level <vercel-service-id>
```

Deploying publishes to the internet. Offer `ask` for the tools that deploy or change projects and domains, and set what the user picks, for example:

```bash
pnpm exec tsx .claude/skills/add-onecli/scripts/grant.ts level <vercel-service-id> allow --tool <tool>=ask
```

## Phase 4: Ensure Vercel CLI in Container Image

The Vercel CLI is not in the agent image by default — this skill is what adds
it. It goes in `container/cli-tools.json` as a json-merge rather than a
Dockerfile edit, which is what keeps the change deterministic and removable.

```bash
grep -q '"vercel"' container/cli-tools.json && echo "PRESENT" || echo "MISSING"
```

If `MISSING`, append the entry, keeping an exact pinned version — the manifest
rejects ranges, so the supply-chain policy still applies:

```json
{ "name": "vercel", "version": "52.2.1" }
```

Then apply it:

```bash
./container/build.sh
```

On an install that builds its own image, that rebuilds it. On one that fetches a
published image, the same command adds Vercel as a single layer on top of the
image already there, so the publisher's patched components underneath are kept —
you are adding a tool, not replacing the runtime. The command says what that does
and does not cover.

If `PRESENT`, the CLI is already in the manifest — skip the rebuild.

## Phase 4b: Copy and Run the Dependency Guard

The Vercel CLI is a globally-installed binary — not importable or typed — so a structural test guards the install. Copy it into the host test tree and run it:

```bash
cp .claude/skills/add-vercel/vercel-manifest.test.ts src/vercel-manifest.test.ts
pnpm exec vitest run src/vercel-manifest.test.ts
```

The test asserts both halves of the install: a pinned `vercel` entry in `container/cli-tools.json`, and the container skill at `container/skills/vercel-cli/`. Either alone is a broken install — a manifest entry with no skill leaves the agent a binary nobody told it about, and a skill with no entry tells it to run a command that is not there.

## Phase 5: Sync Skills to Running Agent Groups

Container skills are copied once at group creation and not auto-synced. After installing or updating a container skill, sync it to all existing agent groups:

```bash
for session_dir in data/v2-sessions/ag-*; do
  if [ -d "$session_dir/.claude-shared/skills" ]; then
    rsync -a container/skills/ "$session_dir/.claude-shared/skills/"
    echo "Synced skills to: $session_dir"
  fi
done
```

## Phase 6: Restart Running Containers

Stop all running agent containers so they pick up the new skills on next wake:

```bash
docker ps --filter label=nanoclaw-session -q | xargs -r docker stop
```

## Done

The agent can now deploy web applications to Vercel. Key commands:

- `vercel deploy --yes --prod --token placeholder` — deploy to production
- `vercel ls --token placeholder` — list deployments
- `vercel whoami --token placeholder` — check auth

For the full command reference, the agent has the `vercel-cli` container skill loaded automatically.
