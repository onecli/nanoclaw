// Behavior tests for the Tavily paid-key upgrade the agent walks the user
// through (upgrade-instructions.md, written per group by Phase 5). On OneCLI 3
// a new key reaches no agent group until it is granted, so the user grants the
// saved key to their group before the keyless header is dropped. The grant
// block runs under `sh` against a stub `pnpm` that logs calls.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SKILL_DIR = path.resolve(__dirname, '../.claude/skills/add-tavily-tool');
const doc = fs.readFileSync(path.join(SKILL_DIR, 'upgrade-instructions.md'), 'utf8');
const skill = fs.readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8');
const blocks = [...doc.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]);
const GRANT = blocks.find((b) => b.includes('grant.ts add')) ?? '';

let root: string;
let calls: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tavily-upgrade-'));
  calls = path.join(root, 'calls.log');
  fs.writeFileSync(calls, '');
  fs.mkdirSync(path.join(root, 'bin'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function run(exit = 0, shell = 'sh') {
  fs.writeFileSync(path.join(root, 'bin', 'pnpm'), `#!/bin/sh\necho "pnpm $*" >> "$CALLS"\nexit ${exit}\n`, {
    mode: 0o755,
  });
  const r = spawnSync(
    shell,
    ['-c', `${GRANT.replaceAll('{{AGENT_GROUP_ID}}', 'ag-research')}\nrc=$?\necho still-here\nexit $rc`],
    { env: { ...process.env, PATH: `${path.join(root, 'bin')}:${process.env.PATH}`, CALLS: calls }, encoding: 'utf8' },
  );
  return { ...r, lines: fs.readFileSync(calls, 'utf8').trim().split('\n') };
}

describe('Tavily paid-key upgrade on OneCLI 3 grants', () => {
  it.each(['sh', 'bash', 'zsh'].filter((sh) => spawnSync(sh, ['-c', 'true']).status === 0))(
    'grants the saved Tavily key to this group only, under %s',
    (shell) => {
      const r = run(0, shell);
      expect(r.status).toBe(0);
      expect(r.lines).toEqual(['pnpm exec tsx .claude/skills/add-onecli/scripts/grant.ts add Tavily --group ag-research']);
    },
  );

  it('fails loudly when the grant fails, in a subshell that never closes the user shell', () => {
    const r = run(1);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('still-here');
    expect(GRANT.trim().startsWith('(')).toBe(true);
  });

  it('saves the key in the vault on mcp.tavily.com without ever passing it in argv or chat', () => {
    expect(doc).toContain('vaults services add --name Tavily --host mcp.tavily.com < <key-file>');
    expect(doc).toMatch(/Never ask for the key in chat/);
    expect(doc).not.toMatch(/onecli (secrets|agents)|attach-secret|--value/);
    expect(doc).toMatch(/docs\/onecli-upgrades\.md/);
  });

  it('comes after the key is saved and before the server is re-registered without the keyless header', () => {
    const save = doc.indexOf('vaults services add');
    const grant = doc.indexOf(GRANT);
    const reregister = doc.indexOf('ncl groups config remove-mcp-server --name tavily');
    expect(save).toBeGreaterThan(-1);
    expect(grant).toBeGreaterThan(save);
    expect(reregister).toBeGreaterThan(grant);
  });

  it('Phase 5 fills in each group id and the dashboard URL from .env, and the keyless section names the grant', () => {
    expect(skill).toMatch(/Substitute `\{\{ONECLI_DASHBOARD_URL\}\}` and `\{\{AGENT_GROUP_ID\}\}`/);
    expect(skill).toContain('ONECLI_CONSOLE_URL');
    expect(skill).not.toMatch(/docker inspect onecli|onecli secrets|attach-secret/);
    expect(skill.slice(skill.indexOf('## Keyless limit'))).toContain('grant');
  });
});
