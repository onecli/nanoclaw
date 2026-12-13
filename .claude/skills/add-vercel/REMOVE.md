# Remove Vercel

Every step is idempotent — safe to re-run. Steps delete the files and config the apply created.

## 1. Remove the container skill

Delete the copied container skill and its per-group session copies:

```bash
rm -rf container/skills/vercel-cli
for session_dir in data/v2-sessions/ag-*; do
  rm -rf "$session_dir/.claude-shared/skills/vercel-cli"
done
```

## 2. Remove the dependency guard test

```bash
rm -f src/vercel-manifest.test.ts
```

## 3. Take Vercel from the agent groups

Take the Vercel service from every agent group of this install (`grant.ts list` shows its id):

```bash
pnpm exec tsx .claude/skills/add-onecli/scripts/grant.ts remove <vercel-service-id> --all-groups
```

The Vercel connection stays in the OneCLI vault, where other sessions may use it. To disconnect Vercel altogether, delete it on the vault's page in the OneCLI dashboard.

## 4. The Vercel CLI in the container image

Remove the `vercel` entry from `container/cli-tools.json` — this skill added it, and it is
not part of the base image. Then `./container/build.sh` so the image matches the manifest.

## 5. Restart running containers

So sessions stop loading the removed `vercel-cli` skill on next wake:

```bash
docker ps --filter label=nanoclaw-session -q | xargs -r docker stop
```
