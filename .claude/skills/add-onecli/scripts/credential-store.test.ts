import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { createCredentialStore } from './credential-store.js';
import { apiFailure, fakeConnection, service } from './fake-onecli.js';

let root: string;
const record = () =>
  JSON.parse(fs.readFileSync(path.join(root, 'data', 'onecli', 'provider-credentials.json'), 'utf8')).providers;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecli-store-'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it('saves a Codex key as an OpenAI LLM key and records its id', async () => {
  const fake = fakeConnection();
  await createCredentialStore(root, () => fake.connection).save('codex', { kind: 'api-key', value: 'sk-fixture' });
  expect(fake.services.create).toHaveBeenCalledExactlyOnceWith('vault-1', {
    kind: 'llm_key',
    provider: 'openai',
    name: 'Codex',
    value: 'sk-fixture',
  });
  expect(record()).toEqual({ codex: ['created-1'] });
});

it('saves a ChatGPT sign-in as its login file', async () => {
  const fake = fakeConnection();
  const file = path.join(root, 'auth.json');
  fs.writeFileSync(file, '{"tokens":{"access_token":"fixture"}}');
  await createCredentialStore(root, () => fake.connection).save('codex', { kind: 'oauth', file });
  expect(fake.services.create.mock.calls[0][1]).toMatchObject({ value: '{"tokens":{"access_token":"fixture"}}' });
});

it('lets OneCLI name the key when another holds the name', async () => {
  const fake = fakeConnection();
  fake.services.create.mockRejectedValueOnce(apiFailure(409, 'CONFLICT'));
  await createCredentialStore(root, () => fake.connection).save('codex', { kind: 'api-key', value: 'sk-fixture' });
  expect(fake.services.create.mock.calls[1][1]).not.toHaveProperty('name');
  expect(record()).toEqual({ codex: ['created-1'] });
});

it.each([
  [422, /OpenAI refused this key/],
  [500, /Cannot save Codex credentials/],
])('reports a %i without the answer and records nothing', async (status, message) => {
  const fake = fakeConnection();
  fake.services.create.mockRejectedValueOnce(apiFailure(status, 'X', 'quoted sk-fixture'));
  const save = createCredentialStore(root, () => fake.connection).save('codex', {
    kind: 'api-key',
    value: 'sk-fixture',
  });
  await expect(save).rejects.toThrow(message);
  await expect(save).rejects.not.toThrow(/sk-fixture/);
  expect(fs.existsSync(path.join(root, 'data', 'onecli', 'provider-credentials.json'))).toBe(false);
});

it('counts only credentials Codex groups will be granted', async () => {
  // OpenCode's key is not Codex's: Codex setup must still sign in.
  const fake = fakeConnection({
    'vault-1': [service({ id: 'svc-oc', name: 'OpenCode openai', kind: 'llm_key', app: 'openai' })],
  });
  const store = createCredentialStore(root, () => fake.connection);
  expect(await store.has('codex')).toBe(false);
  // A key saved under the Codex name before ids were recorded is adopted once.
  fake.vaults['vault-1'].push(service({ id: 'svc-codex', name: 'Codex', kind: 'llm_key', app: 'openai' }));
  expect(await store.has('codex')).toBe(true);
  expect(record()).toEqual({ codex: ['svc-codex'] });
});

it('fails plainly when the vault cannot be read, and supports only Codex', async () => {
  const store = createCredentialStore(root, () => {
    throw new Error('OneCLI is not set up for this install');
  });
  await expect(store.has('codex')).rejects.toThrow(/Cannot read the NanoClaw vault/);
  await expect(store.has('claude')).rejects.toThrow(/does not support claude/);
  await expect(store.save('claude', { kind: 'api-key', value: 'x' })).rejects.toThrow(/does not support claude/);
});

it('never picks between same-named keys, and a recorded id that left the vault is not replaced', async () => {
  const codex = (id: string) => service({ id, name: 'Codex', kind: 'llm_key', app: 'openai' });
  const fake = fakeConnection({ 'vault-1': [codex('c1'), codex('c2')] });
  const store = createCredentialStore(root, () => fake.connection);
  expect(await store.has('codex')).toBe(false);
  expect(fs.existsSync(path.join(root, 'data', 'onecli', 'provider-credentials.json'))).toBe(false);

  const file = path.join(root, 'data', 'onecli', 'provider-credentials.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ providers: { codex: ['c-gone'] }, matched: ['codex'] }));
  fake.vaults['vault-1'] = [codex('c-other')];
  expect(await store.has('codex')).toBe(false);
  expect(record()).toEqual({ codex: ['c-gone'] });
});
