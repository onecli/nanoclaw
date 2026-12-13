# Remove OneCLI gateway

Use NanoClaw's journal-derived skill removal first. Then end the agent sessions this install started: their ids are in `data/onecli/sessions.json`.

```bash
pnpm exec tsx .claude/skills/add-onecli/scripts/onecli.ts sessions end <session-id>
```

Run them before removing `ONECLI_URL`, `ONECLI_API_KEY` and `ONECLI_VAULT_ID` from `.env`. Then revoke the key setup made (`NanoClaw (<host>)`) in the OneCLI dashboard under Settings > API keys, and delete `data/onecli/`. If setup added a local OneCLI address to `NO_PROXY`, review that entry in `.env` and remove it only if no remaining service needs the bypass.

Do not remove the OneCLI application, its vaults, or its keys and apps unless the operator asks for that separately. Select another installed gateway before restarting NanoClaw.
