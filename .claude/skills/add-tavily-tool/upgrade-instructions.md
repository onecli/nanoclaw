<!-- tavily-upgrade:start -->
## Tavily free-tier exhaustion

If a Tavily tool returns `429` or `monthly_cap_reached_bonus_eligible`, the
host's shared keyless allowance is exhausted. Tell the user, then offer the
upgrade, in this order:

1. Create a free API key at https://app.tavily.com (free accounts include
   1,000 credits per month)
2. Save the key in OneCLI, named `Tavily`, as an API key for host
   `mcp.tavily.com` (sent as `Authorization: Bearer <key>`). Either in the
   OneCLI dashboard, on the NanoClaw vault's page: {{ONECLI_DASHBOARD_URL}}
   or on the NanoClaw host, from a private file holding only the key, which
   they delete afterwards:
   `pnpm exec tsx .claude/skills/add-onecli/scripts/onecli.ts vaults services add --name Tavily --host mcp.tavily.com < <key-file>`
   The key goes straight into the vault. Never ask for the key in chat and
   never handle it yourself.
3. Ask the user to grant the saved key to this agent group, on the NanoClaw
   host: a new key reaches no agent group until it is granted. If it fails,
   stop and show the user the error; keep the keyless setup. If OneCLI is
   older than 3, the user updates it with `docs/onecli-upgrades.md` first.

```bash
(pnpm exec tsx .claude/skills/add-onecli/scripts/grant.ts add Tavily --group {{AGENT_GROUP_ID}})
```

4. Once the user confirms the key is granted, re-register the server without
   the keyless header and restart (your `--id` is filled in automatically):

```bash
ncl groups config remove-mcp-server --name tavily
ncl groups config add-mcp-server --name tavily \
  --command mcp-remote \
  --args '["https://mcp.tavily.com/mcp/","--transport","http-only","--enable-proxy","--header","X-Client-Name:nanoclaw","--ignore-tool","tavily_crawl","--ignore-tool","tavily_map","--ignore-tool","tavily_research"]' \
  --env '{}'
ncl groups restart
```

These return `approval-pending`; that is not an error. Wait for the admin
approval result before retrying Tavily.
<!-- tavily-upgrade:end -->
