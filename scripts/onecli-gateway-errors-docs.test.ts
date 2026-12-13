// The OneCLI 3 gateway answers a call it cannot inject a key into with a
// code: `not_in_session` (the vault has the service, the agent group's session
// does not hold it), `no_service` (nothing in the vault for that host), and
// others for levels, approvals and sessions. Docs that explain auth errors must
// key on these codes, never on the status, and never on the OneCLI 1.x codes.
// Replaces onecli-access-restricted-docs.test.ts, which pinned the 1.x codes.

import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const DOCS = [
  '.claude/skills/debug/SKILL.md',
  '.claude/skills/add-dial-tool/SKILL.md',
  '.claude/skills/add-dial-tool/container-skills/dial-cli/SKILL.md',
  '.claude/skills/add-onecli/payload/container/skills/onecli-gateway/SKILL.md',
];

describe.each(DOCS)('%s', (file) => {
  const doc = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');

  it('names the OneCLI 3 codes and none of the 1.x ones', () => {
    expect(doc).toContain('not_in_session');
    expect(doc).toContain('no_service');
    expect(doc).not.toMatch(/access_restricted|credential_not_found|app_not_connected|onecli (agents|secrets) /);
  });

  it('never ties a code to one status', () => {
    expect(doc).not.toMatch(/40[013]`?\s+`?(no_service|not_in_session)/);
  });

  it('reads a 401 as a stale or wrong key only when it carries none of those codes', () => {
    const sentences = doc.split(/\n\s*\n/).flatMap((p) => p.split(/(?<=[.!?])\s+/));
    const staleAdvice = sentences.filter((s) => /\b401\b/.test(s) && /\b(stale|wrong|expired|stopped working)\b/.test(s));
    expect(staleAdvice.length).toBeGreaterThan(0);
    for (const s of staleAdvice) expect(s).toMatch(/401`?\s+with\s+none\s+of\s+these\s+codes/);
  });
});

describe('vercel-cli container skill', () => {
  const doc = fs.readFileSync(
    path.resolve(__dirname, '../.claude/skills/add-vercel/container-skills/vercel-cli/SKILL.md'),
    'utf8',
  );
  it('sends the user to the link in the error and never asks for a token', () => {
    expect(doc).toMatch(/`no_service`[\s\S]*`not_in_session`[\s\S]*bare URL/);
    expect(doc).toContain('Never ask for a Vercel token');
    expect(doc).not.toMatch(/onecli secrets/);
  });
});
