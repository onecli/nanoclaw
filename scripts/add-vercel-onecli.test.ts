// Behavior tests for /add-vercel on OneCLI 3. Vercel is an app: the user
// connects it on the vault's page in the dashboard, and the skill grants it to
// the agent groups chosen (grant.ts) and sets its levels. The list block is run
// under `sh` against a stub `pnpm` standing in for the add-onecli wrapper.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SKILL_DIR = path.resolve(__dirname, '../.claude/skills/add-vercel');
const SKILL = fs.readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8');
const REMOVE = fs.readFileSync(path.join(SKILL_DIR, 'REMOVE.md'), 'utf8');
const AGENT = fs.readFileSync(path.join(SKILL_DIR, 'container-skills/vercel-cli/SKILL.md'), 'utf8');

/** The first ```bash block after `heading` in `doc`. */
const blockAfter = (doc: string, heading: string) =>
  doc.slice(doc.indexOf(heading)).match(/```bash\n([\s\S]*?)```/)![1];
const LIST = blockAfter(SKILL, '### Check if Vercel is already connected');

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'add-vercel-'));
  fs.mkdirSync(path.join(root, 'bin'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function list(services: unknown) {
  fs.writeFileSync(
    path.join(root, 'bin', 'pnpm'),
    `#!/bin/sh\necho "pnpm $*" > "$ROOT/argv"\necho '${JSON.stringify(services)}'\n`,
    { mode: 0o755 },
  );
  const r = spawnSync('sh', ['-c', LIST], {
    env: { ...process.env, PATH: `${path.join(root, 'bin')}:${process.env.PATH}`, ROOT: root },
    encoding: 'utf8',
  });
  return { ...r, argv: fs.readFileSync(path.join(root, 'argv'), 'utf8').trim() };
}

describe('/add-vercel on OneCLI 3', () => {
  it('lists the vault services through the install wrapper and finds Vercel by app or host', () => {
    const services = [
      { id: 'svc-anthropic', name: 'Anthropic', kind: 'llm_key', app: 'anthropic', hosts: ['api.anthropic.com'] },
      { id: 'svc-vercel', name: 'Vercel', kind: 'app', app: 'vercel', hosts: ['api.vercel.com'] },
      { id: 'svc-old', name: 'Old token', kind: 'api_key', app: null, hosts: ['api.vercel.com'] },
      { id: 'svc-notes', name: 'Vercel notes', kind: 'api_key', app: null, hosts: ['notes.example.com'] },
    ];
    for (const answer of [services, { data: services }]) {
      const r = list(answer);
      expect(r.status).toBe(0);
      expect(r.argv).toBe('pnpm exec tsx .claude/skills/add-onecli/scripts/onecli.ts vaults services list');
      expect(r.stdout.trim().split('\n')).toEqual(['svc-vercel  Vercel  app', 'svc-old  Old token  api_key']);
    }
  });

  it('connects Vercel in the dashboard and never asks for or saves a token', () => {
    const connect = SKILL.slice(SKILL.indexOf('### Connect Vercel'), SKILL.indexOf('### Grant Vercel'));
    expect(connect).toContain('ONECLI_CONSOLE_URL');
    expect(connect).toMatch(/Never ask for a Vercel token/);
    expect(SKILL).not.toMatch(/vercel\.com\/account\/tokens|onecli secrets|onecli agents|attach-secret|mktemp/);
  });

  it('grants Vercel only to the chosen groups, and a re-run still asks which groups get it', () => {
    expect(SKILL).toContain('grant.ts add <vercel-service-id> --group <agent-group-id>');
    expect(SKILL).not.toContain('--all-groups');
    expect(SKILL).toMatch(/If one is listed, skip to \[Grant Vercel[^\]]*\][^\n]*a re-run still asks which groups/);
  });

  it('offers ask for the tools that deploy, through grant.ts level', () => {
    const levels = SKILL.slice(SKILL.indexOf('### Choose what agents may do'), SKILL.indexOf('## Phase 4'));
    expect(levels).toContain('grant.ts level <vercel-service-id>');
    expect(levels).toMatch(/--tool <tool>=ask/);
  });

  it('removal takes Vercel from every group of this install and leaves the connection to the dashboard', () => {
    const block = blockAfter(REMOVE, '## 3.');
    expect(block.trim()).toBe(
      'pnpm exec tsx .claude/skills/add-onecli/scripts/grant.ts remove <vercel-service-id> --all-groups',
    );
    expect(REMOVE).not.toMatch(/onecli secrets|onecli agents|detach-secret/);
  });

  it('the agent skill keys auth errors on the OneCLI 3 codes', () => {
    expect(AGENT).toMatch(/`no_service`[\s\S]*`not_in_session`/);
    expect(AGENT).toContain('service_needs_reconnect');
    expect(AGENT).not.toMatch(/onecli secrets|access_restricted/);
  });
});
