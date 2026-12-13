// The OneCLI upgrade guide is handed to a coding agent verbatim. Pin only the
// facts every version of it must keep: what it is, which gateway it moves to,
// that it backs up OneCLI first, and that NanoClaw's setup runs again after.

import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const SKILL = path.resolve(__dirname, '../.claude/skills/add-onecli');
const guide = fs.readFileSync(path.join(SKILL, 'payload/docs/onecli-upgrades.md'), 'utf8');
const pins = JSON.parse(fs.readFileSync(path.join(SKILL, 'versions.json'), 'utf8')) as Record<string, string>;
const paragraphs = guide.split(/\n\s*\n/);

describe('OneCLI upgrade guide', () => {
  it('is the guide the add-onecli skill links to', () => {
    expect(guide.split('\n')[0]).toBe('# Upgrading the OneCLI gateway');
  });

  it('names the pinned gateway version from the skill versions.json', () => {
    expect(pins['onecli-gateway']).toMatch(/^3\.\d+\.\d+$/);
    expect(guide).toContain(pins['onecli-gateway']);
  });

  it('tells to back up ~/.onecli', () => {
    expect(paragraphs.some((p) => p.includes('~/.onecli') && /\bback(?:\s|-)?up\b/i.test(p))).toBe(true);
  });

  it("re-runs NanoClaw's OneCLI setup after the upgrade", () => {
    expect(guide).toContain('pnpm exec tsx .claude/skills/add-onecli/scripts/setup.ts');
  });
});
