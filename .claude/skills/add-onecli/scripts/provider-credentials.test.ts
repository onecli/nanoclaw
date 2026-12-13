import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { apiFailure, fakeConnection, service } from './fake-onecli.js';
import {
  createOneCliCredentialConnection,
  createProviderCredentialConnection,
  encodeOneCliValue,
  findOneCliCredential,
  type OneCliCredential,
} from './provider-credentials.js';

const google: OneCliCredential = {
  name: 'Provider google',
  type: 'generic',
  hostPattern: 'generativelanguage.googleapis.com',
  injectionConfig: { headerName: 'x-goog-api-key', valueFormat: '{value}' },
};
const chatgpt: OneCliCredential = {
  name: 'Provider ChatGPT',
  type: 'openai',
  hostPattern: 'chatgpt.com',
  authMode: 'oauth',
};
const googleKey = (fields: Partial<ReturnType<typeof service>> = {}) =>
  service({ id: 'svc-google', name: google.name, hosts: [google.hostPattern], version: 4, ...fields });
const chatgptKey = () => service({ id: 'svc-chatgpt', name: chatgpt.name, kind: 'llm_key', app: 'openai', hosts: [] });

describe('findOneCliCredential', () => {
  it('finds the entry by name and checks its kind and host', () => {
    expect(findOneCliCredential([googleKey()], google)?.id).toBe('svc-google');
    expect(findOneCliCredential([chatgptKey()], chatgpt)?.id).toBe('svc-chatgpt');
    expect(findOneCliCredential([service({ id: 'other', name: 'Other' })], google)).toBeNull();
  });

  it('names the mismatched fields and never edits another kind of entry', () => {
    expect(() => findOneCliCredential([googleKey({ kind: 'app', hosts: ['evil.example'] })], google)).toThrow(
      'The Provider google vault entry has unexpected metadata in: kind, host. Check those fields in OneCLI.',
    );
    expect(() =>
      findOneCliCredential([service({ id: 'x', name: chatgpt.name, kind: 'llm_key', app: 'anthropic' })], chatgpt),
    ).toThrow(/metadata in: kind/);
  });

  it('refuses duplicate names', () => {
    expect(() => findOneCliCredential([googleKey(), googleKey({ id: 'svc-2' })], google)).toThrow(
      /Multiple Provider google/,
    );
  });
});

describe('createOneCliCredentialConnection', () => {
  it('replaces the value of the entry it found, guarded by its version', async () => {
    const fake = fakeConnection({ 'vault-1': [googleKey()] });
    const vault = createOneCliCredentialConnection(google, () => fake.connection);
    const id = await vault.find();
    expect(id).toBe('svc-google');
    expect(vault.reusable()).toBe(true);
    await vault.keep(id!);
    expect(await vault.save('AIza-fixture', id)).toBe('svc-google');
    expect(fake.services.setValue).toHaveBeenCalledExactlyOnceWith('svc-google', 'AIza-fixture', { ifMatch: 4 });
    expect(fake.services.create).not.toHaveBeenCalled();
  });

  it('creates an API key on its host, header and path', async () => {
    const fake = fakeConnection();
    const vault = createOneCliCredentialConnection({ ...google, pathPattern: '/v1beta/models' }, () => fake.connection);
    expect(await vault.find()).toBeNull();
    expect(await vault.save('AIza-fixture', null)).toBe('created-1');
    expect(fake.services.create).toHaveBeenCalledExactlyOnceWith('vault-1', {
      kind: 'api_key',
      name: google.name,
      hostPattern: google.hostPattern,
      pathPattern: '/v1beta/models',
      injectionConfig: google.injectionConfig,
      value: 'AIza-fixture',
    });
  });

  it('creates a ChatGPT sign-in as an OpenAI LLM key', async () => {
    const fake = fakeConnection();
    const vault = createOneCliCredentialConnection(chatgpt, () => fake.connection);
    await vault.find();
    await vault.save('{"tokens":{}}', null);
    expect(fake.services.create).toHaveBeenCalledExactlyOnceWith('vault-1', {
      kind: 'llm_key',
      provider: 'openai',
      name: chatgpt.name,
      value: '{"tokens":{}}',
    });
  });

  it('refuses an empty value and an entry that changed after the lookup', async () => {
    const fake = fakeConnection({ 'vault-1': [] });
    const vault = createOneCliCredentialConnection(google, () => fake.connection);
    expect(await vault.find()).toBeNull();
    await expect(vault.save('  ', null)).rejects.toThrow(/empty/);
    fake.vaults['vault-1'].push(googleKey());
    await expect(vault.save('AIza-fixture', null)).rejects.toThrow(/changed during setup/);
    await expect(vault.keep('svc-gone')).rejects.toThrow(/changed during setup/);
    expect(fake.services.create).not.toHaveBeenCalled();
  });

  it('never echoes an API answer or a transport error', async () => {
    const fake = fakeConnection({ 'vault-1': [googleKey()] });
    const vault = createOneCliCredentialConnection(google, () => fake.connection);
    await vault.find();
    fake.services.setValue.mockRejectedValueOnce(apiFailure(412, 'PRECONDITION_FAILED', 'AIza-fixture'));
    const save = vault.save('AIza-fixture', 'svc-google');
    await expect(save).rejects.toThrow(/Could not confirm the Provider google credential/);
    await expect(save).rejects.not.toThrow(/AIza-fixture/);
    fake.services.iterate.mockImplementationOnce(() => {
      throw new TypeError('fetch failed: secret-host');
    });
    await expect(vault.find()).rejects.toThrow(/^Could not confirm/);
  });

  describe('host move', () => {
    const moved = { ...google, hostPattern: 'gemini.example.test' };

    it('saves the key again on the new host, then deletes the old one', async () => {
      const fake = fakeConnection({ 'vault-1': [googleKey()] });
      const vault = createOneCliCredentialConnection(moved, () => fake.connection);
      const asked: string[][] = [];
      const id = await vault.find({ confirmHostChange: async (a, b) => (asked.push([a, b]), true) });
      expect(asked).toEqual([[google.hostPattern, 'gemini.example.test']]);
      expect(id).toBe('svc-google');
      expect(vault.reusable()).toBe(false);
      await expect(vault.keep(id!)).rejects.toThrow(/needs its value again/);
      expect(await vault.save('AIza-fixture', id)).toBe('created-1');
      expect(fake.services.create.mock.calls[0][1]).toMatchObject({
        name: 'Provider google (moving)',
        hostPattern: 'gemini.example.test',
      });
      expect(fake.services.delete).toHaveBeenCalledExactlyOnceWith('svc-google');
      expect(fake.services.update).toHaveBeenCalledExactlyOnceWith('created-1', { name: google.name });
      expect(fake.vaults['vault-1'].map((row) => [row.id, row.name, row.hosts[0]])).toEqual([
        ['created-1', google.name, 'gemini.example.test'],
      ]);
      expect(vault.reusable()).toBe(true);
    });

    it('changes nothing when the move is declined or no confirmation is offered', async () => {
      const fake = fakeConnection({ 'vault-1': [googleKey()] });
      const vault = createOneCliCredentialConnection(moved, () => fake.connection);
      await expect(vault.find({ confirmHostChange: async () => false })).rejects.toThrow(/host change cancelled/);
      await expect(vault.find()).rejects.toThrow(/metadata in: host/);
      expect(fake.services.delete).not.toHaveBeenCalled();
    });

    it('never moves a wildcard host', async () => {
      const fake = fakeConnection({ 'vault-1': [googleKey({ hosts: ['*.googleapis.com'] })] });
      const vault = createOneCliCredentialConnection(moved, () => fake.connection);
      await expect(vault.find({ confirmHostChange: async () => true })).rejects.toThrow(/metadata in: host/);
    });
  });
});

describe('createProviderCredentialConnection', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecli-provider-'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  const record = () =>
    JSON.parse(fs.readFileSync(path.join(root, 'data', 'onecli', 'provider-credentials.json'), 'utf8')).providers;
  const apiKeyTarget = {
    name: google.name,
    kind: 'api-key',
    host: google.hostPattern,
    proxyValue: 'nc-fixture-token',
    provider: 'opencode',
    injection: google.injectionConfig!,
  } as const;
  const oauthTarget = {
    name: chatgpt.name,
    kind: 'oauth',
    host: 'chatgpt.com',
    proxyValue: 'nc-fixture-token',
    provider: 'codex',
    oauth: { profile: 'chatgpt', clientId: 'public', tokenEndpoint: 'https://auth.example.test/oauth/token' },
  } as const;

  it('keeps native ids inside, and records the saved or kept id under the provider', async () => {
    const fake = fakeConnection({ 'vault-1': [googleKey()] });
    const connection = createProviderCredentialConnection(apiKeyTarget, root, () => fake.connection);
    expect(await connection.find()).toEqual({ reusable: true });
    await connection.keep();
    expect(record()).toEqual({ opencode: ['svc-google'] });
    await connection.save('AIza-fixture');
    expect(fake.services.setValue).toHaveBeenCalledWith('svc-google', 'AIza-fixture', { ifMatch: 4 });
  });

  it('creates when nothing is stored, and refuses keep() without an entry or a lookup', async () => {
    const fake = fakeConnection();
    const connection = createProviderCredentialConnection(apiKeyTarget, root, () => fake.connection);
    await expect(connection.save('AIza-fixture')).rejects.toThrow(/Look up the Provider google credential/);
    expect(await connection.find()).toBeNull();
    await expect(connection.keep()).rejects.toThrow(/No stored Provider google credential/);
    await connection.save('AIza-fixture');
    expect(record()).toEqual({ opencode: ['created-1'] });
  });

  it('records nothing for a target with no provider', async () => {
    const fake = fakeConnection();
    const { provider: _provider, ...target } = apiKeyTarget;
    const connection = createProviderCredentialConnection(target, root, () => fake.connection);
    await connection.find();
    await connection.save('AIza-fixture');
    expect(fs.existsSync(path.join(root, 'data'))).toBe(false);
  });

  it('stores the ChatGPT profile as OneCLI’s OpenAI login file', async () => {
    const fake = fakeConnection();
    const connection = createProviderCredentialConnection(oauthTarget, root, () => fake.connection);
    await connection.find();
    await connection.save({
      profile: 'chatgpt',
      accessToken: 'at-fixture',
      refreshToken: 'rt-fixture',
      accountId: 'acct-fixture',
    });
    const body = fake.services.create.mock.calls[0][1] as { kind: string; provider: string; value: string };
    expect(body).toMatchObject({ kind: 'llm_key', provider: 'openai' });
    expect(JSON.parse(body.value)).toMatchObject({
      tokens: { access_token: 'at-fixture', refresh_token: 'rt-fixture', account_id: 'acct-fixture' },
      OPENAI_API_KEY: null,
    });
    expect(record()).toEqual({ codex: ['created-1'] });
  });

  it('refuses any OAuth profile but ChatGPT, and a value of the wrong shape', () => {
    const other = { ...oauthTarget, oauth: { ...oauthTarget.oauth, profile: 'google' } };
    // @ts-expect-error: only the ChatGPT profile exists.
    expect(() => createProviderCredentialConnection(other, root, () => fakeConnection().connection)).toThrow(
      /only the ChatGPT subscription OAuth profile/,
    );
    expect(() => encodeOneCliValue(oauthTarget, 'plain')).toThrow(/chatgpt OAuth profile/);
    expect(() =>
      encodeOneCliValue(apiKeyTarget, { profile: 'chatgpt', accessToken: 'a', refreshToken: 'r', accountId: 'c' }),
    ).toThrow(/string value/);
    expect(encodeOneCliValue(apiKeyTarget, 'AIza-fixture')).toBe('AIza-fixture');
  });
});
