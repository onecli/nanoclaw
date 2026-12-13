import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { apiFailure, fakeConnection, service, type FakeService } from './fake-onecli.js';

const child = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawnSync: child.spawn }));
const prompts = vi.hoisted(() => ({ select: vi.fn(), password: vi.fn(), success: vi.fn(), warn: vi.fn() }));
vi.mock('@clack/prompts', () => ({
  select: prompts.select,
  password: prompts.password,
  isCancel: () => false,
  log: { success: prompts.success, warn: prompts.warn },
}));
// The install's connection, without the SDK: each test hands in its own vault.
const vault = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('./onecli-api.js', async (original) => ({
  ...(await original<typeof import('./onecli-api.js')>()),
  onecliConnection: () => vault.current,
}));

import { run, saveSecret } from './auth.js';

let root: string;
const record = () =>
  JSON.parse(fs.readFileSync(path.join(root, 'data', 'onecli', 'provider-credentials.json'), 'utf8')).providers;
const useVault = (services: FakeService[] = []) => {
  const fake = fakeConnection({ 'vault-1': services });
  vault.current = fake.connection;
  return fake;
};
const argv = process.argv;
beforeEach(() => {
  // run() reads its provider from argv[2]: always Claude here.
  process.argv = [argv[0], argv[1], 'claude'];
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecli-auth-'));
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  vi.stubEnv('NANOCLAW_ANTHROPIC_BASE_URL', '');
  vi.stubEnv('NANOCLAW_ANTHROPIC_AUTH_TOKEN', '');
  vi.stubEnv('ANTHROPIC_BASE_URL', '');
});
afterEach(() => {
  process.argv = argv;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

it('saves a Claude key as an Anthropic LLM key and records it', async () => {
  const fake = useVault();
  expect(await saveSecret(fake.connection, 'sk-ant-api03-fixture')).toBe('created-1');
  expect(fake.services.create).toHaveBeenCalledExactlyOnceWith('vault-1', {
    kind: 'llm_key',
    provider: 'anthropic',
    name: 'Anthropic',
    value: 'sk-ant-api03-fixture',
  });
  expect(record()).toEqual({ claude: ['created-1'] });
});

it('saves a custom endpoint token as a bearer API key on its host', async () => {
  vi.stubEnv('NANOCLAW_ANTHROPIC_BASE_URL', 'https://llm.example.test');
  vi.stubEnv('NANOCLAW_ANTHROPIC_AUTH_TOKEN', 'fixture-token');
  const fake = useVault();
  await run();
  expect(fake.services.create).toHaveBeenCalledExactlyOnceWith('vault-1', {
    kind: 'api_key',
    name: 'Anthropic',
    hostPattern: 'llm.example.test',
    injectionConfig: { headerName: 'Authorization', valueFormat: 'Bearer {value}' },
    value: 'fixture-token',
  });
  expect(record()).toEqual({ claude: ['created-1'] });
  expect(fs.readFileSync(path.join(root, '.env'), 'utf8')).toBe('ANTHROPIC_BASE_URL=https://llm.example.test\n');
});

it('lets OneCLI name the key when another holds the name, and reports a refusal plainly', async () => {
  const fake = useVault();
  fake.services.create.mockRejectedValueOnce(apiFailure(409, 'CONFLICT'));
  await saveSecret(fake.connection, 'sk-ant-api03-fixture');
  expect(fake.services.create.mock.calls[1][1]).not.toHaveProperty('name');

  fake.services.create.mockRejectedValueOnce(apiFailure(422, 'VALIDATION', 'sk-ant-api03-fixture is invalid'));
  await expect(saveSecret(fake.connection, 'sk-ant-api03-fixture')).rejects.toThrow(/^Anthropic refused this key/);
  fake.services.create.mockRejectedValueOnce(new TypeError('fetch failed'));
  await expect(saveSecret(fake.connection, 'sk-ant-api03-fixture')).rejects.toThrow(/Check that OneCLI is running/);
  expect(record()).toEqual({ claude: ['created-1'] });
});

it('records the token a subscription sign-in captured, and removes its file', async () => {
  const fake = useVault();
  let file = '';
  child.spawn.mockImplementationOnce((_cmd: string, args: string[]) => {
    file = args[1];
    fs.writeFileSync(file, 'sk-ant-oat01-fixture\n');
    return { status: 0 };
  });
  prompts.select.mockResolvedValueOnce('subscription');
  await run();
  expect(fake.services.create.mock.calls[0][1]).toMatchObject({ value: 'sk-ant-oat01-fixture' });
  expect(record()).toEqual({ claude: ['created-1'] });
  expect(fs.existsSync(path.dirname(file))).toBe(false);
});

it('saves nothing when the subscription sign-in fails', async () => {
  const fake = useVault();
  child.spawn.mockReturnValueOnce({ status: 1 });
  prompts.select.mockResolvedValueOnce('subscription');
  await expect(run()).rejects.toThrow('Claude subscription sign-in failed');
  expect(fake.services.create).not.toHaveBeenCalled();
});

it('saves a pasted token', async () => {
  const fake = useVault();
  prompts.select.mockResolvedValueOnce('oauth');
  prompts.password.mockResolvedValueOnce('  sk-ant-oat01-fixture  ');
  await run();
  expect(fake.services.create.mock.calls[0][1]).toMatchObject({ value: 'sk-ant-oat01-fixture' });
});

it('moves a key from .env into OneCLI and takes it out of .env', async () => {
  const fake = useVault();
  fs.writeFileSync(path.join(root, '.env'), 'KEEP=1\nANTHROPIC_API_KEY=sk-ant-api03-fixture\n');
  await run();
  expect(fake.services.create.mock.calls[0][1]).toMatchObject({ value: 'sk-ant-api03-fixture' });
  expect(fs.readFileSync(path.join(root, '.env'), 'utf8')).toBe('KEEP=1\n');
  expect(prompts.select).not.toHaveBeenCalled();
});

it('refuses two Anthropic credentials in .env', async () => {
  useVault();
  fs.writeFileSync(
    path.join(root, '.env'),
    'ANTHROPIC_API_KEY=sk-ant-api03-fixture\nCLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-fixture\n',
  );
  await expect(run()).rejects.toThrow(/Multiple Anthropic credentials .*ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN/);
});

it('asks nothing when Claude groups already get a recorded key', async () => {
  const fake = useVault([service({ id: 'svc-claude', name: 'Claude', kind: 'llm_key', app: 'anthropic' })]);
  fs.mkdirSync(path.join(root, 'data', 'onecli'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'data', 'onecli', 'provider-credentials.json'),
    JSON.stringify({ providers: { claude: ['svc-claude'] }, matched: [] }),
  );
  await run();
  expect(prompts.select).not.toHaveBeenCalled();
  expect(fake.services.create).not.toHaveBeenCalled();
});

it('does not count another provider’s key or an unrecorded Anthropic key under another name', async () => {
  const fake = useVault([
    service({ id: 'svc-other', name: 'Team Anthropic', kind: 'llm_key', app: 'anthropic' }),
    service({ id: 'svc-codex', name: 'Codex', kind: 'llm_key', app: 'openai' }),
  ]);
  prompts.select.mockResolvedValueOnce('skip');
  await run();
  expect(prompts.select).toHaveBeenCalledOnce();
  expect(prompts.warn).toHaveBeenCalledWith(expect.stringMatching(/not connected/));
  expect(fake.services.create).not.toHaveBeenCalled();
});
