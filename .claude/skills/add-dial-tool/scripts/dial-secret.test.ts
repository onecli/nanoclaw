import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { OneCLIConnection } from '../../add-onecli/scripts/onecli-api.js';
import { dialAuthFile, storeDialKey } from './dial-secret.js';

let root: string;
let auth: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'dial-secret-'));
  auth = path.join(root, 'auth.v1.json');
  fs.writeFileSync(auth, JSON.stringify({ apiKey: 'sk_dial_fixture' }));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const existing = (over: Record<string, unknown> = {}) => ({
  id: 'svc-dial',
  vault_id: 'vault-1',
  name: 'Dial API',
  kind: 'api_key',
  app: null,
  hosts: ['api.getdial.ai'],
  version: 3,
  ...over,
});

function fakeVault(rows: unknown[]) {
  const services = {
    iterate: vi.fn(async function* (vaultId: string) {
      expect(vaultId).toBe('vault-1');
      yield* rows;
    }),
    create: vi.fn(async () => ({ id: 'svc-new' })),
    setValue: vi.fn(async () => ({})),
    delete: vi.fn(async () => undefined),
    update: vi.fn(async () => ({})),
  };
  const connect = vi.fn(
    () => ({ client: { services }, url: 'http://onecli.test:10256', vaultId: 'vault-1' }) as unknown as OneCLIConnection,
  );
  return { services, connect };
}

describe('add-dial-tool: storing the Dial key', () => {
  it('gives an existing Dial service the new value in place, so its id and every grant stay', async () => {
    const { services, connect } = fakeVault([existing()]);
    await expect(storeDialKey(auth, connect)).resolves.toBe('svc-dial');
    expect(services.setValue).toHaveBeenCalledWith('svc-dial', 'sk_dial_fixture', { ifMatch: 3 });
    expect(services.create).not.toHaveBeenCalled();
    expect(services.delete).not.toHaveBeenCalled();
  });

  it('creates an API key with bearer injection on api.getdial.ai when there is none', async () => {
    const { services, connect } = fakeVault([]);
    await expect(storeDialKey(auth, connect)).resolves.toBe('svc-new');
    expect(services.create).toHaveBeenCalledWith('vault-1', {
      kind: 'api_key',
      name: 'Dial API',
      hostPattern: 'api.getdial.ai',
      injectionConfig: { headerName: 'Authorization', valueFormat: 'Bearer {value}' },
      value: 'sk_dial_fixture',
    });
  });

  it.each([
    ['no auth file', () => fs.rmSync(auth)],
    ['an empty key', () => fs.writeFileSync(auth, JSON.stringify({ apiKey: ' ' }))],
    ['an unreadable file', () => fs.writeFileSync(auth, 'not json sk_dial_fixture')],
  ])('stops with %s, before connecting and without echoing the file', async (_name, prepare) => {
    prepare();
    const { connect } = fakeVault([]);
    const err = await storeDialKey(auth, connect).catch((e: Error) => e);
    expect(String(err)).toContain('no Dial API key in the host auth file');
    expect(String(err)).not.toContain('sk_dial_fixture');
    expect(connect).not.toHaveBeenCalled();
  });

  it('refuses duplicate or differently scoped Dial services instead of guessing', async () => {
    await expect(storeDialKey(auth, fakeVault([existing(), existing({ id: 'svc-2' })]).connect)).rejects.toThrow(
      'Multiple Dial API credentials',
    );
    const other = fakeVault([existing({ hosts: ['evil.example'] })]);
    await expect(storeDialKey(auth, other.connect)).rejects.toThrow('unexpected metadata in: host');
    expect(other.services.setValue).not.toHaveBeenCalled();
    await expect(storeDialKey(auth, fakeVault([existing({ kind: 'app', app: 'github' })]).connect)).rejects.toThrow(
      'unexpected metadata in: kind',
    );
  });

  it('never echoes an API answer, which can quote the value sent', async () => {
    const { services, connect } = fakeVault([]);
    services.create.mockRejectedValueOnce(
      Object.assign(new Error('bad value sk_dial_fixture'), { statusCode: 400, code: 'invalid' }),
    );
    const err = await storeDialKey(auth, connect).catch((e: Error) => e);
    expect(String(err)).toContain('Could not confirm the Dial API credential in OneCLI');
    expect(String(err)).not.toContain('sk_dial_fixture');
  });

  it('reads the auth file where the dial CLI writes it', () => {
    expect(dialAuthFile({ XDG_DATA_HOME: '/x' })).toBe('/x/dial/auth.v1.json');
    expect(dialAuthFile({})).toBe(path.join(os.homedir(), '.local', 'share', 'dial', 'auth.v1.json'));
  });
});
