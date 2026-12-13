import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';

import type { Approval } from '@onecli-sh/sdk';

import type { GatewayApprovalRequest, GatewaySessionInput } from './gateway-provider-registry.js';
import type { SessionRecord } from './onecli-sessions.js';

// An in-memory OneCLI 3: one vault's services, its agent sessions, and its held calls.
const api = vi.hoisted(() => {
  type FakeSession = { id: string; token: string; name: string; vaultId: string; services: string[] };
  return {
    services: [] as Array<{ id: string; name: string; app: string | null; hosts: string[]; vaultId: string }>,
    sessions: new Map<string, FakeSession>(),
    /** Token -> error code the token's own calls answer with (e.g. session_over). */
    tokenErrors: new Map<string, { status: number; code: string }>(),
    clients: [] as Array<{ key?: string; url?: string }>,
    create: vi.fn(),
    get: vi.fn(),
    addService: vi.fn(),
    sandbox: vi.fn(),
    status: vi.fn(),
    list: vi.fn(),
    decide: vi.fn(),
    nextId: 0,
  };
});

vi.mock('@onecli-sh/sdk', () => {
  class OneCLIApiError extends Error {
    readonly statusCode: number;
    readonly code: string;
    readonly details: Array<{ issue?: string; field?: string }>;
    constructor(statusCode: number, code: string, details: Array<{ issue?: string; field?: string }> = []) {
      super(`OneCLI ${statusCode} ${code}`);
      this.statusCode = statusCode;
      this.code = code;
      this.details = details;
    }
  }
  class OneCLI {
    constructor(opts: { key?: string; url?: string }) {
      api.clients.push(opts);
    }
    services = {
      iterate: async function* (vault: string) {
        for (const service of api.services) if (service.vaultId === vault) yield service;
      },
    };
    agentSessions = {
      create: (input: unknown) => api.create(input),
      get: (id: string) => api.get(id),
      addService: (id: string, service: string) => api.addService(id, service),
    };
    approvals = {
      list: (query: unknown) => api.list(query),
      decide: (id: string, body: unknown) => api.decide(id, body),
    };
    static agentSession({ token }: { token: string }) {
      return { sandbox: () => api.sandbox(token), status: () => api.status(token) };
    }
  }
  return { OneCLI, OneCLIApiError };
});

const { DATA } = vi.hoisted(() => {
  // A host's own ONECLI_* must not leak into the adapter under test.
  for (const name of [
    'ONECLI_URL',
    'ONECLI_API_KEY',
    'ONECLI_VAULT_ID',
    'ONECLI_GATEWAY_CONTAINER',
    'ANTHROPIC_BASE_URL',
  ]) {
    delete process.env[name];
  }
  return { DATA: `/tmp/nanoclaw-onecli3-adapter-${process.pid}-${Date.now()}` };
});
vi.mock('../config.js', async (original) => ({
  ...(await original<typeof import('../config.js')>()),
  DATA_DIR: DATA,
}));
vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));
vi.mock('../env.js', () => ({
  readEnvFile: () => ({
    ONECLI_URL: 'http://onecli.test/',
    ONECLI_API_KEY: 'oc_key_owner',
    ONECLI_VAULT_ID: 'vault1',
    ANTHROPIC_BASE_URL: 'https://anthropic.example.com',
  }),
}));

const PEM = '-----BEGIN CERTIFICATE-----\nZml4dHVyZQ==\n-----END CERTIFICATE-----\n';
const sessionEnv = (token: string): Record<string, string> => ({
  HTTPS_PROXY: `http://x:${token}@127.0.0.1:10255`,
  HTTP_PROXY: `http://x:${token}@127.0.0.1:10255`,
  ONECLI_API_HOST: 'http://localhost:10256',
  ONECLI_AGENT_TOKEN: token,
  ONECLI_PROFILE: '/home/someone/.zshrc',
  NODE_EXTRA_CA_CERTS: '/tmp/onecli/gateway-ca.pem',
  SSL_CERT_FILE: '/tmp/onecli/ca-bundle.pem',
  NO_PROXY: 'localhost,127.0.0.1',
});

/** The mocked SDK's error, as the adapter's own `instanceof` sees it. */
async function apiError(status: number, code: string, details: Array<{ issue?: string }> = []): Promise<Error> {
  const { OneCLIApiError } = await import('@onecli-sh/sdk');
  const Ctor = OneCLIApiError as unknown as new (s: number, c: string, d: Array<{ issue?: string }>) => Error;
  return new Ctor(status, code, details);
}

type Adapter = typeof import('./onecli.js');
type Registry = typeof import('./gateway-provider-registry.js');
let adapter: Adapter;
let provider: NonNullable<ReturnType<Registry['getGatewayProviderRegistration']>>;
let log: (typeof import('../log.js'))['log'];
let fetchMock: MockInstance<typeof fetch>;
let fetchRoutes: Record<string, () => Response | Promise<Response>>;

const groupInput = (group: string, opts: Partial<GatewaySessionInput> = {}): GatewaySessionInput => ({
  key: { installSlug: 'install', agentGroupId: group, sessionId: `s-${group}` },
  runtimeIdentity: `install/${group}/s-${group}`,
  groupName: `Group ${group}`,
  provider: 'claude',
  containerName: 'fixture-agent',
  capabilities: {} as never,
  ...opts,
});

const recordFile = () => path.join(DATA, 'onecli', 'sessions.json');
const readRecord = (): SessionRecord => JSON.parse(fs.readFileSync(recordFile(), 'utf8'));
function writeRecord(record: SessionRecord): void {
  fs.mkdirSync(path.dirname(recordFile()), { recursive: true, mode: 0o700 });
  fs.writeFileSync(recordFile(), JSON.stringify(record), { mode: 0o600 });
}
function writeProviders(providers: Record<string, string[]>, matched: string[] = Object.keys(providers)): void {
  const file = path.join(DATA, 'onecli', 'provider-credentials.json');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ providers, matched }), { mode: 0o600 });
}
function addService(
  id: string,
  name: string,
  app: string | null = null,
  host = `${id}.example.com`,
  vaultId = 'vault1',
) {
  api.services.push({ id, name, app, hosts: [host], vaultId });
}
/** A session OneCLI already holds, as an earlier spawn left it. */
function liveSession(group: string, id: string, services: string[] = [], vaultId = 'vault1') {
  const token = `oc_agent_${id}`;
  api.sessions.set(id, { id, token, name: `Group ${group}`, vaultId, services });
  return { id, token, vaultId };
}

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  fs.rmSync(DATA, { recursive: true, force: true });
  api.services.length = 0;
  api.sessions.clear();
  api.tokenErrors.clear();
  api.clients.length = 0;
  api.nextId = 0;

  const tokenCheck = async (token: string) => {
    const err = api.tokenErrors.get(token);
    if (err) throw await apiError(err.status, err.code);
    if (![...api.sessions.values()].some((s) => s.token === token)) throw await apiError(401, 'unauthenticated');
  };
  api.sandbox.mockImplementation(async (token: string) => {
    await tokenCheck(token);
    return { env: sessionEnv(token) };
  });
  api.status.mockImplementation(tokenCheck);
  api.create.mockImplementation(async (input: { name: string; vaultId: string; services: string[] }) => {
    const id = `sess${++api.nextId}`;
    const token = `oc_agent_tok${api.nextId}`;
    api.sessions.set(id, { id, token, name: input.name, vaultId: input.vaultId, services: [...input.services] });
    return { id, token, env: sessionEnv(token) };
  });
  api.get.mockImplementation(async (id: string) => {
    const session = api.sessions.get(id);
    if (!session) throw await apiError(404, 'not_found');
    return { id, services: session.services.map((service) => ({ id: service })) };
  });
  api.addService.mockImplementation(async (id: string, service: string) => {
    api.sessions.get(id)!.services.push(service);
  });
  api.list.mockResolvedValue({ data: [], truncated: false });
  api.decide.mockResolvedValue({});

  fetchRoutes = {
    '/v1/gateway/ca': () => new Response(PEM),
    '/v1/health': () => Response.json({ status: 'ok' }),
    '/v1/credential-stubs/codex': () =>
      Response.json({ content: JSON.stringify({ OPENAI_API_KEY: 'onecli-managed' }) }),
    '/v1/secrets': () => Response.json([]),
  };
  fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    const route = fetchRoutes[new URL(String(url)).pathname];
    if (!route) throw new Error(`unexpected fetch ${String(url)}`);
    return route();
  });

  adapter = await import('./onecli.js');
  const registry: Registry = await import('./gateway-provider-registry.js');
  provider = registry.getGatewayProviderRegistration('onecli')!;
  log = (await import('../log.js')).log;
});

afterEach(() => {
  vi.useRealTimers();
  fetchMock.mockRestore();
  fs.rmSync(DATA, { recursive: true, force: true });
});

describe('container environment', () => {
  it.each([
    ['localhost', true],
    ['127.0.0.1', true],
    ['127.8.0.1', true],
    ['[::1]', true],
    ['172.17.0.1', true],
    ['172.31.255.1', true],
    ['host.docker.internal', true],
    ['172.32.0.1', false],
    ['10.0.0.5', false],
    ['onecli.example.com', false],
  ])('%s is an address of this host: %s', (host, local) => {
    expect(adapter.isHostLocalAddress(host)).toBe(local);
  });

  it('points host-local proxy and API addresses at the container alias and keeps the token in the proxy address', () => {
    const env = adapter.containerEnv(sessionEnv('oc_agent_abc'));
    expect(env.HTTPS_PROXY).toBe('http://x:oc_agent_abc@host.docker.internal:10255');
    expect(env.HTTP_PROXY).toBe('http://x:oc_agent_abc@host.docker.internal:10255');
    expect(env.ONECLI_API_HOST).toBe('http://host.docker.internal:10256');
    expect(env.ONECLI_AGENT_TOKEN).toBe('oc_agent_abc');
    // Not an address variable: left exactly as the session gave it.
    expect(env.NO_PROXY).toBe('localhost,127.0.0.1');
    expect(env.NODE_EXTRA_CA_CERTS).toBe('/tmp/onecli/gateway-ca.pem');
  });

  it('drops the host shell profile and leaves a remote gateway address alone', () => {
    const env = adapter.containerEnv({
      ...sessionEnv('oc_agent_abc'),
      HTTPS_PROXY: 'http://x:oc_agent_abc@gateway.example.com:10255',
      https_proxy: 'http://x:oc_agent_abc@172.17.0.1:10255',
    });
    expect(env).not.toHaveProperty('ONECLI_PROFILE');
    expect(env.HTTPS_PROXY).toBe('http://x:oc_agent_abc@gateway.example.com:10255');
    expect(env.https_proxy).toBe('http://x:oc_agent_abc@host.docker.internal:10255');
  });
});

describe('remote proxy address', () => {
  it('warns when a remote OneCLI hands agents an address on this host, and only then', () => {
    const env = (proxy: string) => ({ HTTPS_PROXY: `http://x:oc_agent_abc@${proxy}:10255` });
    const warning = adapter.remoteProxyWarning('http://onecli.example.com:10256', env('127.0.0.1'));
    expect(warning).toContain('ONECLI_AGENT_PROXY_ADDRESS=onecli.example.com:10255');
    expect(warning).not.toContain('oc_agent_abc');
    expect(adapter.remoteProxyWarning('http://onecli.example.com:10256', env('172.17.0.1'))).toBeDefined();
    expect(adapter.remoteProxyWarning('http://onecli.example.com:10256', env('onecli.example.com'))).toBeUndefined();
    expect(adapter.remoteProxyWarning('http://172.17.0.1:10256', env('172.17.0.1'))).toBeUndefined();
    expect(adapter.remoteProxyWarning('', env('127.0.0.1'))).toBeUndefined();
    expect(adapter.remoteProxyWarning('http://onecli.example.com:10256', {})).toBeUndefined();
  });
});

describe('session contribution', () => {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const stubContent = JSON.stringify({
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: `${encode({ alg: 'HS256' })}.${encode({
        'https://api.openai.com/auth': {
          chatgpt_plan_type: 'free',
          chatgpt_user_id: 'onecli-managed',
          chatgpt_account_id: 'onecli-managed',
        },
      })}.c2ln`,
      access_token: 'onecli-managed',
      refresh_token: 'onecli-managed',
      account_id: 'onecli-managed',
    },
  });
  const authClaims = (staged: { tokens: { id_token: string } }) =>
    JSON.parse(Buffer.from(staged.tokens.id_token.split('.')[1], 'base64url').toString())[
      'https://api.openai.com/auth'
    ];

  it('mounts the certificate alone at NODE_EXTRA_CA_CERTS and a bundle holding it at SSL_CERT_FILE, read-only, for the group', () => {
    const contribution = adapter.contributionFromSession(sessionEnv('oc_agent_abc'), PEM, 'g1', DATA);
    const ca = contribution.mounts!.find((m) => m.containerPath === '/tmp/onecli/gateway-ca.pem')!;
    const bundle = contribution.mounts!.find((m) => m.containerPath === '/tmp/onecli/ca-bundle.pem')!;
    expect(fs.readFileSync(ca.hostPath, 'utf8')).toBe(PEM);
    expect(fs.readFileSync(bundle.hostPath, 'utf8')).toContain(PEM.trim());
    for (const mount of [ca, bundle]) {
      expect(mount).toMatchObject({ class: 'allowlisted-extra', mode: 'ro', groupScope: 'g1' });
      expect(mount.hostPath.startsWith(path.join(DATA, 'onecli'))).toBe(true);
    }
    expect(contribution.mounts).toHaveLength(2);
    expect(contribution.env!.HTTPS_PROXY).toContain('host.docker.internal');
  });

  it('refuses a session environment that names no certificate files', () => {
    const env = sessionEnv('oc_agent_abc');
    delete env.SSL_CERT_FILE;
    expect(() => adapter.contributionFromSession(env, PEM, 'g1', DATA)).toThrow('names no certificate files');
  });

  it('mounts the Codex stand-in with the stored workspace id and without the made-up plan', () => {
    const contribution = adapter.contributionFromSession(sessionEnv('oc_agent_abc'), PEM, 'g1', DATA, {
      content: stubContent,
      accountId: 'ws-real-1',
    });
    const stub = contribution.mounts!.find((m) => m.containerPath === '/home/node/.codex/auth.json')!;
    const staged = JSON.parse(fs.readFileSync(stub.hostPath, 'utf8'));
    expect(staged.tokens.account_id).toBe('ws-real-1');
    expect(staged.tokens.access_token).toBe('onecli-managed');
    expect(authClaims(staged)).toEqual({ chatgpt_user_id: 'onecli-managed', chatgpt_account_id: 'ws-real-1' });
  });

  it('adds the Anthropic endpoint only when one is configured', () => {
    const contribution = { env: { A: '1' }, mounts: [] };
    expect(adapter.withProviderEnv(contribution, '')).toBe(contribution);
    expect(adapter.withProviderEnv(contribution, 'https://proxy.example.com').env).toEqual({
      A: '1',
      ANTHROPIC_BASE_URL: 'https://proxy.example.com',
      ANTHROPIC_AUTH_TOKEN: 'gateway-managed',
    });
  });

  describe('Codex groups', () => {
    beforeEach(() => {
      addService('openai1', 'Codex', 'openai', 'chatgpt.com');
      writeProviders({ codex: ['openai1'] });
      fetchRoutes['/v1/credential-stubs/codex'] = () => Response.json({ content: stubContent });
    });

    it('reads the stand-in and the stored login id from the vault the session uses', async () => {
      fetchRoutes['/v1/secrets'] = () =>
        Response.json([
          { type: 'anthropic', metadata: { authMode: 'oauth' } },
          { type: 'openai', metadata: { authMode: 'oauth', accountId: 'ws-real-1' } },
        ]);
      const controller = new AbortController();
      const lease = await provider.sessions.ensure(groupInput('g1', { provider: 'codex' }), controller.signal);
      controller.abort();
      for (const route of ['/v1/credential-stubs/codex', '/v1/secrets']) {
        expect(fetchMock).toHaveBeenCalledWith(`http://onecli.test${route}`, {
          headers: { Authorization: 'Bearer oc_key_owner', 'X-Workspace-Id': 'vault1' },
          signal: expect.any(AbortSignal),
        });
      }
      const stub = lease.contribution.mounts!.find((m) => m.containerPath === '/home/node/.codex/auth.json')!;
      expect(JSON.parse(fs.readFileSync(stub.hostPath, 'utf8')).tokens.account_id).toBe('ws-real-1');
    });

    it('stops the spawn when OneCLI cannot serve the stand-in or the metadata', async () => {
      fetchRoutes['/v1/secrets'] = () => new Response('', { status: 503 });
      await expect(
        provider.sessions.ensure(groupInput('g1', { provider: 'codex' }), new AbortController().signal),
      ).rejects.toThrow('OneCLI secret metadata unavailable: status 503');
      fetchRoutes['/v1/credential-stubs/codex'] = () => new Response('', { status: 502 });
      await expect(
        provider.sessions.ensure(groupInput('g1', { provider: 'codex' }), new AbortController().signal),
      ).rejects.toThrow('OneCLI Codex login stand-in unavailable: status 502');
    });

    it('keeps the placeholder and warns when the metadata is refused', async () => {
      fetchRoutes['/v1/secrets'] = () => new Response('', { status: 403 });
      const controller = new AbortController();
      const lease = await provider.sessions.ensure(groupInput('g1', { provider: 'codex' }), controller.signal);
      controller.abort();
      const stub = lease.contribution.mounts!.find((m) => m.containerPath === '/home/node/.codex/auth.json')!;
      expect(JSON.parse(fs.readFileSync(stub.hostPath, 'utf8')).tokens.account_id).toBe('onecli-managed');
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('metadata refused'), { status: 403 });
    });

    it('does not read secret metadata when the stand-in needs no account id', async () => {
      fetchRoutes['/v1/credential-stubs/codex'] = () =>
        Response.json({ content: '{"OPENAI_API_KEY":"onecli-managed"}' });
      const controller = new AbortController();
      await provider.sessions.ensure(groupInput('g1', { provider: 'codex' }), controller.signal);
      controller.abort();
      expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).not.toContain('/v1/secrets');
    });
  });

  it('mounts no Codex stand-in for other providers', async () => {
    const controller = new AbortController();
    const lease = await provider.sessions.ensure(groupInput('g1'), controller.signal);
    controller.abort();
    expect(lease.contribution.mounts!.map((m) => m.containerPath)).not.toContain('/home/node/.codex/auth.json');
    expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).not.toContain(
      '/v1/credential-stubs/codex',
    );
  });

  it('stops the spawn when the gateway certificate is unavailable or not a certificate', async () => {
    fetchRoutes['/v1/gateway/ca'] = () => new Response('', { status: 500 });
    await expect(provider.sessions.ensure(groupInput('g1'), new AbortController().signal)).rejects.toThrow(
      'OneCLI gateway certificate unavailable: status 500',
    );
    fetchRoutes['/v1/gateway/ca'] = () => new Response('<html>');
    await expect(provider.sessions.ensure(groupInput('g1'), new AbortController().signal)).rejects.toThrow(
      'not a PEM certificate',
    );
  });
});

describe('agent sessions', () => {
  beforeEach(() => {
    addService('anthropic1', 'Anthropic', 'anthropic', 'api.anthropic.com');
    addService('github1', 'GitHub', 'github', 'api.github.com');
    addService('tavily1', 'Tavily', null, 'api.tavily.com');
    writeProviders({ claude: ['anthropic1'] });
  });

  it('starts one long-lived session for a new group with its model key and its grants, and records the token privately', async () => {
    writeRecord({ version: 1, groups: { g1: { grants: ['tavily1'] } } });
    const controller = new AbortController();
    const lease = await provider.sessions.ensure(groupInput('g1'), controller.signal);
    controller.abort();

    expect(api.clients).toEqual([{ key: 'oc_key_owner', url: 'http://onecli.test' }]);
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.create).toHaveBeenCalledWith({
      vaultId: 'vault1',
      services: ['anthropic1', 'tavily1'],
      noExpiry: true,
      runtime: 'docker',
      kind: 'claude',
      name: 'Group g1',
    });
    expect(readRecord().groups.g1).toEqual({
      grants: ['tavily1'],
      session: { id: 'sess1', token: 'oc_agent_tok1', vaultId: 'vault1' },
    });
    expect(fs.statSync(recordFile()).mode & 0o777).toBe(0o600);
    expect(lease.contribution.env).toMatchObject({
      HTTPS_PROXY: 'http://x:oc_agent_tok1@host.docker.internal:10255',
      ANTHROPIC_BASE_URL: 'https://anthropic.example.com',
      ANTHROPIC_AUTH_TOKEN: 'gateway-managed',
    });
    expect(lease.contribution.env).not.toHaveProperty('ONECLI_PROFILE');
    expect(JSON.stringify(lease.contribution)).not.toContain('oc_key_owner');
    expect(lease.contribution.networkAccess).toEqual({
      endpoint: 'host.docker.internal',
      target: { kind: 'runtime', identity: 'onecli-gateway' },
    });
  });

  it('reuses the recorded session on later spawns without starting another', async () => {
    const session = liveSession('g1', 'sessA', ['anthropic1']);
    writeRecord({ version: 1, groups: { g1: { grants: [], session } } });
    const controller = new AbortController();
    const lease = await provider.sessions.ensure(groupInput('g1'), controller.signal);
    controller.abort();
    expect(api.create).not.toHaveBeenCalled();
    expect(api.sandbox).toHaveBeenCalledWith('oc_agent_sessA');
    expect(api.addService).not.toHaveBeenCalled();
    expect(lease.contribution.env!.HTTPS_PROXY).toContain('oc_agent_sessA');
  });

  it('starts the group on the vault its entry names', async () => {
    addService('anthropic2', 'Anthropic', 'anthropic', 'api.anthropic.com', 'vault2');
    writeProviders({ claude: ['anthropic2'] });
    writeRecord({ version: 1, groups: { g1: { vaultId: 'vault2', grants: [] } } });
    const controller = new AbortController();
    await provider.sessions.ensure(groupInput('g1'), controller.signal);
    controller.abort();
    expect(api.create).toHaveBeenCalledWith(expect.objectContaining({ vaultId: 'vault2', services: ['anthropic2'] }));
  });

  it('gives a session the group id beside its name when a live session already has the name', async () => {
    api.create.mockRejectedValueOnce(await apiError(409, 'conflict', [{ issue: 'name_taken' }]));
    const controller = new AbortController();
    await provider.sessions.ensure(groupInput('g1', { groupName: 'x'.repeat(80) }), controller.signal);
    controller.abort();
    expect(api.create).toHaveBeenCalledTimes(2);
    expect(api.create.mock.calls[0][0].name).toBe('x'.repeat(64));
    const second = api.create.mock.calls[1][0].name as string;
    expect(second).toBe(`${'x'.repeat(64 - ' (g1)'.length)} (g1)`);
    expect(second).toHaveLength(64);
  });

  it('does not retry another conflict', async () => {
    api.create.mockRejectedValueOnce(await apiError(409, 'conflict', [{ issue: 'something_else' }]));
    await expect(provider.sessions.ensure(groupInput('g1'), new AbortController().signal)).rejects.toThrow('409');
    expect(api.create).toHaveBeenCalledTimes(1);
  });

  it('uses the group id as the name when the group has none', async () => {
    const controller = new AbortController();
    await provider.sessions.ensure(groupInput('g1', { groupName: '' }), controller.signal);
    controller.abort();
    expect(api.create.mock.calls[0][0].name).toBe('g1');
  });

  it.each([
    [410, 'session_over'],
    [401, 'unauthenticated'],
    [404, 'not_found'],
  ])(
    'replaces a session whose token answers %s %s with a new one holding the model key and the grants',
    async (status, code) => {
      const old = liveSession('g1', 'sessOld', ['anthropic1', 'github1']);
      api.tokenErrors.set(old.token, { status, code });
      writeRecord({ version: 1, groups: { g1: { grants: ['github1'], session: old } } });
      const controller = new AbortController();
      const lease = await provider.sessions.ensure(groupInput('g1'), controller.signal);
      controller.abort();
      expect(api.create).toHaveBeenCalledWith(expect.objectContaining({ services: ['anthropic1', 'github1'] }));
      expect(readRecord().groups.g1.session).toEqual({ id: 'sess1', token: 'oc_agent_tok1', vaultId: 'vault1' });
      expect(readRecord().groups.g1.grants).toEqual(['github1']);
      expect(lease.contribution.env!.HTTPS_PROXY).toContain('oc_agent_tok1');
    },
  );

  it('fails the spawn for a paused session and never starts another', async () => {
    const old = liveSession('g1', 'sessP');
    api.tokenErrors.set(old.token, { status: 403, code: 'session_paused' });
    writeRecord({ version: 1, groups: { g1: { grants: [], session: old } } });
    await expect(provider.sessions.ensure(groupInput('g1'), new AbortController().signal)).rejects.toThrow(
      /paused this agent group's session \(sessP\)/,
    );
    expect(api.create).not.toHaveBeenCalled();
    expect(readRecord().groups.g1.session).toEqual(old);
  });

  it('rethrows an unreachable or failing API without replacing the session', async () => {
    const old = liveSession('g1', 'sessE');
    api.tokenErrors.set(old.token, { status: 500, code: 'internal' });
    writeRecord({ version: 1, groups: { g1: { grants: [], session: old } } });
    await expect(provider.sessions.ensure(groupInput('g1'), new AbortController().signal)).rejects.toThrow('500');
    expect(api.create).not.toHaveBeenCalled();
  });

  it('never starts a session for a surviving container', async () => {
    const adopt = groupInput('g1', { disposition: 'adopt', provider: undefined });
    await expect(provider.sessions.ensure(adopt, new AbortController().signal)).rejects.toThrow(
      'no recorded OneCLI session to adopt',
    );
    const old = liveSession('g1', 'sessO');
    api.tokenErrors.set(old.token, { status: 410, code: 'session_over' });
    writeRecord({ version: 1, groups: { g1: { grants: [], session: old } } });
    await expect(provider.sessions.ensure(adopt, new AbortController().signal)).rejects.toThrow(
      'is over; the surviving container cannot use a new one',
    );
    expect(api.create).not.toHaveBeenCalled();
  });

  it('adopts a live recorded session without touching its services', async () => {
    const session = liveSession('g1', 'sessL');
    writeRecord({ version: 1, groups: { g1: { grants: [], session } } });
    const controller = new AbortController();
    await provider.sessions.ensure(groupInput('g1', { disposition: 'adopt', provider: undefined }), controller.signal);
    controller.abort();
    expect(api.create).not.toHaveBeenCalled();
    expect(api.get).not.toHaveBeenCalled();
    expect(api.addService).not.toHaveBeenCalled();
  });

  it('starts without granted services that left the vault, and says so', async () => {
    writeRecord({ version: 1, groups: { g1: { grants: ['gone1', 'github1'] } } });
    const controller = new AbortController();
    await provider.sessions.ensure(groupInput('g1'), controller.signal);
    controller.abort();
    expect(api.create).toHaveBeenCalledWith(expect.objectContaining({ services: ['anthropic1', 'github1'] }));
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('no longer in its OneCLI vault'), {
      agentGroupId: 'g1',
      missing: 1,
    });
  });

  it('never gives a new group a key or app it was not granted', async () => {
    const controller = new AbortController();
    await provider.sessions.ensure(groupInput('g1'), controller.signal);
    controller.abort();
    expect(api.create.mock.calls[0][0].services).toEqual(['anthropic1']);
  });

  it('adds the recorded model key a live session lacks (provider switch, interrupted setup), and nothing else', async () => {
    addService('openai1', 'Codex', 'openai', 'chatgpt.com');
    writeProviders({ claude: ['anthropic1'], codex: ['openai1'] });
    const session = liveSession('g1', 'sessS', ['anthropic1', 'github1']);
    writeRecord({ version: 1, groups: { g1: { grants: ['github1'], session } } });
    const controller = new AbortController();
    await provider.sessions.ensure(groupInput('g1', { provider: 'codex' }), controller.signal);
    controller.abort();
    expect(api.addService).toHaveBeenCalledTimes(1);
    expect(api.addService).toHaveBeenCalledWith('sessS', 'openai1');
    expect(api.sessions.get('sessS')!.services).toEqual(['anthropic1', 'github1', 'openai1']);
  });

  it('fails the spawn, naming the provider, when the model key cannot be added', async () => {
    const session = liveSession('g1', 'sessF', []);
    writeRecord({ version: 1, groups: { g1: { grants: [], session } } });
    api.addService.mockRejectedValueOnce(new Error('boom'));
    await expect(provider.sessions.ensure(groupInput('g1'), new AbortController().signal)).rejects.toThrow(
      'could not give the claude model credential to agent group g1 (boom); the next spawn retries',
    );
  });

  it('concurrent spawns for one group share one session start and one credential check', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const create = api.create.getMockImplementation()!;
    api.create.mockImplementationOnce(async (input) => {
      await gate;
      return create(input);
    });
    const controllers = [new AbortController(), new AbortController(), new AbortController()];
    const spawns = controllers.map((c) => provider.sessions.ensure(groupInput('g1'), c.signal));
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    const leases = await Promise.all(spawns);
    controllers.forEach((c) => c.abort());
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(new Set(leases.map((l) => l.contribution.env!.HTTPS_PROXY)).size).toBe(1);
  });

  it('a failed start fails every concurrent spawn for the group, and the next spawn tries again', async () => {
    api.create.mockRejectedValueOnce(new Error('vault gone'));
    const spawns = [1, 2].map(() => provider.sessions.ensure(groupInput('g1'), new AbortController().signal));
    for (const spawn of spawns) await expect(spawn).rejects.toThrow('vault gone');
    const controller = new AbortController();
    await provider.sessions.ensure(groupInput('g1'), controller.signal);
    controller.abort();
    expect(api.create).toHaveBeenCalledTimes(2);
  });

  it('uses a session another spawn recorded while this one waited for the lock', async () => {
    const old = liveSession('g1', 'sessOld');
    api.tokenErrors.set(old.token, { status: 410, code: 'session_over' });
    writeRecord({ version: 1, groups: { g1: { grants: [], session: old } } });
    // The other spawn's session lands in the record after this one read it, before it takes the lock.
    const fresh = liveSession('g1', 'sessNew', ['anthropic1']);
    api.sandbox.mockImplementationOnce(async () => {
      writeRecord({ version: 1, groups: { g1: { grants: [], session: fresh } } });
      throw await apiError(410, 'session_over');
    });
    const controller = new AbortController();
    const lease = await provider.sessions.ensure(groupInput('g1'), controller.signal);
    controller.abort();
    expect(api.create).not.toHaveBeenCalled();
    expect(lease.contribution.env!.HTTPS_PROXY).toContain('oc_agent_sessNew');
  });

  it('refuses to start a second session when the record cannot be read', async () => {
    fs.mkdirSync(path.dirname(recordFile()), { recursive: true });
    fs.writeFileSync(recordFile(), '{"version":2}');
    await expect(provider.sessions.ensure(groupInput('g1'), new AbortController().signal)).rejects.toThrow(
      'must map agent group ids',
    );
    expect(api.create).not.toHaveBeenCalled();
  });
});

describe('model credentials', () => {
  it('adopts the key NanoClaw saved by name once, for an install with no record, then records it', async () => {
    addService('anthropic1', 'Anthropic', 'anthropic', 'api.anthropic.com');
    addService('other', 'Personal key', 'anthropic', 'api.anthropic.com');
    const ids = await adapter.providerServiceIds(
      new (await import('@onecli-sh/sdk')).OneCLI({}),
      'vault1',
      'claude',
      'g1',
      DATA,
    );
    expect(ids).toEqual(['anthropic1']);
    expect(JSON.parse(fs.readFileSync(path.join(DATA, 'onecli', 'provider-credentials.json'), 'utf8'))).toEqual({
      providers: { claude: ['anthropic1'] },
      matched: ['claude'],
    });
  });

  it('returns only recorded ids still in the vault, and names the login when an unrecorded model key exists', async () => {
    addService('stray', 'Old Claude key', 'anthropic', 'api.anthropic.com');
    writeProviders({ claude: ['deleted1'] });
    const client = new (await import('@onecli-sh/sdk')).OneCLI({});
    expect(await adapter.providerServiceIds(client, 'vault1', 'claude', 'g1', DATA)).toEqual([]);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('--step gateway-auth claude'), {
      agentGroupId: 'g1',
      provider: 'claude',
      unrecorded: ['Old Claude key'],
    });
  });

  it('warns without failing when the provider has no key at all (keyless endpoints)', async () => {
    const client = new (await import('@onecli-sh/sdk')).OneCLI({});
    expect(await adapter.providerServiceIds(client, 'vault1', 'ollama', 'g1', DATA)).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('No model credential recorded'), {
      agentGroupId: 'g1',
      provider: 'ollama',
    });
  });

  it('uses a name match for this spawn only while the record lock is held, naming the lock', async () => {
    addService('anthropic1', 'Anthropic', 'anthropic', 'api.anthropic.com');
    fs.mkdirSync(path.join(DATA, 'onecli'), { recursive: true });
    const lock = path.join(DATA, 'onecli', 'provider-credentials.json.lock');
    fs.writeFileSync(lock, 'elsewhere 1');
    const client = new (await import('@onecli-sh/sdk')).OneCLI({});
    expect(await adapter.providerServiceIds(client, 'vault1', 'claude', 'g1', DATA)).toEqual(['anthropic1']);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('for this spawn only'), {
      agentGroupId: 'g1',
      provider: 'claude',
      lock,
    });
    expect(fs.existsSync(path.join(DATA, 'onecli', 'provider-credentials.json'))).toBe(false);
  });

  it('maps services to the record shape: app as type, generic for a plain key, first host', async () => {
    addService('k1', 'Tavily', null, 'api.tavily.com');
    addService('a1', 'GitHub', 'github', 'api.github.com');
    addService('x1', 'Elsewhere', null, 'x.com', 'vault2');
    const client = new (await import('@onecli-sh/sdk')).OneCLI({});
    expect(await adapter.vaultServices(client, 'vault1')).toEqual([
      { id: 'k1', name: 'Tavily', type: 'generic', hostPattern: 'api.tavily.com' },
      { id: 'a1', name: 'GitHub', type: 'github', hostPattern: 'api.github.com' },
    ]);
  });
});

describe('health', () => {
  async function twoLeases() {
    addService('anthropic1', 'Anthropic', 'anthropic', 'api.anthropic.com');
    writeProviders({ claude: ['anthropic1'] });
    const controllers = [new AbortController(), new AbortController()];
    const leases = [
      await provider.sessions.ensure(groupInput('g1'), controllers[0].signal),
      await provider.sessions.ensure(groupInput('g2'), controllers[1].signal),
    ];
    const reports = [vi.fn(), vi.fn()];
    leases.forEach((lease, i) => lease.onUnavailable?.(reports[i]));
    return { controllers, reports };
  }

  it('marks every lease unavailable when the API stops answering, and stops probing', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { controllers, reports } = await twoLeases();
    expect(vi.getTimerCount()).toBe(1);
    fetchRoutes['/v1/health'] = () => {
      throw new Error('offline');
    };
    await vi.advanceTimersByTimeAsync(5_000);
    for (const report of reports) expect(report).toHaveBeenCalledWith('OneCLI gateway unavailable');
    expect(vi.getTimerCount()).toBe(0);
    controllers.forEach((c) => c.abort());
  });

  it('stops only the leases whose session ended or was paused', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { controllers, reports } = await twoLeases();
    api.tokenErrors.set('oc_agent_tok1', { status: 410, code: 'session_over' });
    api.tokenErrors.set('oc_agent_tok2', { status: 503, code: 'unavailable' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reports[0]).toHaveBeenCalledWith('OneCLI agent session ended');
    expect(reports[1]).not.toHaveBeenCalled();
    api.tokenErrors.set('oc_agent_tok2', { status: 403, code: 'session_paused' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reports[1]).toHaveBeenCalledWith('OneCLI agent session paused');
    // Each lease hears it once.
    expect(reports[0]).toHaveBeenCalledTimes(1);
    controllers.forEach((c) => c.abort());
    expect(vi.getTimerCount()).toBe(0);
  });

  it('tells a late listener the lease is already unavailable', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const controller = new AbortController();
    const lease = await provider.sessions.ensure(groupInput('g1'), controller.signal);
    api.tokenErrors.set('oc_agent_tok1', { status: 410, code: 'session_over' });
    await vi.advanceTimersByTimeAsync(5_000);
    const late = vi.fn();
    lease.onUnavailable?.(late);
    expect(late).toHaveBeenCalledWith('OneCLI agent session ended');
    controller.abort();
  });
});

describe('approvals', () => {
  const approval = (id: string, sessionId: string | null, overrides: Partial<Approval> = {}): Approval => ({
    id,
    app: null,
    createdAt: '2026-12-13T10:00:00.000Z',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    request: { action: null, details: [], host: 'api.example.com:443', method: 'POST', path: '/v1/send?x=1' },
    serviceId: null,
    sessionId,
    sessionName: 'Group g1',
    status: 'pending',
    tool: null,
    vaultId: 'vault1',
    ...overrides,
  });
  const scope = { ownsAgentGroup: vi.fn(async (id: string) => id === 'g1') };

  beforeEach(() => {
    scope.ownsAgentGroup.mockImplementation(async (id: string) => id === 'g1');
    writeRecord({
      version: 1,
      groups: {
        g1: { grants: [], session: { id: 'sess1', token: 'oc_agent_1', vaultId: 'vault1' } },
        g2: { grants: [], session: { id: 'sess2', token: 'oc_agent_2', vaultId: 'vault2' } },
      },
    });
  });

  it('requires the installation scope', async () => {
    await expect(provider.approvals.subscribe(vi.fn(), new AbortController().signal)).rejects.toThrow(
      'requires installation ownership scope',
    );
  });

  it('rejects when the first poll fails, so core reconnects', async () => {
    api.list.mockRejectedValueOnce(await apiError(403, 'forbidden'));
    await expect(provider.approvals.subscribe(vi.fn(), new AbortController().signal, undefined, scope)).rejects.toThrow(
      '403',
    );
  });

  it('polls each vault its sessions use, answers only its own owned sessions, once each', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    api.list.mockImplementation(async ({ vault }: { vault: string }) => ({
      data:
        vault === 'vault1'
          ? [approval('a1', 'sess1'), approval('foreign', 'sessX'), approval('person', null)]
          : [approval('a2', 'sess2', { vaultId: 'vault2' })],
      truncated: false,
    }));
    const decide = vi.fn(async (_request: GatewayApprovalRequest) => 'approve' as const);
    const controller = new AbortController();
    const subscription = provider.approvals.subscribe(decide, controller.signal, undefined, scope);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(api.list).toHaveBeenCalledWith({ vault: 'vault1' });
    expect(api.list).toHaveBeenCalledWith({ vault: 'vault2' });
    expect(api.list).toHaveBeenCalledTimes(4);
    // g2's session is in the record but core says the group is not this install's.
    expect(scope.ownsAgentGroup).toHaveBeenCalledWith('g2');
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide.mock.calls[0][0]).toMatchObject({
      id: 'a1',
      agentGroupId: 'g1',
      destination: { host: 'api.example.com' },
    });
    expect(api.decide).toHaveBeenCalledTimes(1);
    expect(api.decide).toHaveBeenCalledWith('a1', { vault: 'vault1', decision: 'approve' });
    controller.abort();
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(subscription).resolves.toBeUndefined();
  });

  /** Rejections nobody awaited while `run` ran (the adapter's fire-and-forget `answer`). */
  async function unhandledDuring(run: () => Promise<void>): Promise<unknown[]> {
    const seen: unknown[] = [];
    const onRejection = (reason: unknown) => seen.push(reason);
    process.on('unhandledRejection', onRejection);
    try {
      await run();
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', onRejection);
    }
    return seen;
  }

  it('decides nothing when ownership cannot be read', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    scope.ownsAgentGroup.mockRejectedValue(new Error('db down'));
    api.list.mockResolvedValue({ data: [approval('a1', 'sess1')], truncated: false });
    const decide = vi.fn(async () => 'approve' as const);
    const controller = new AbortController();
    await unhandledDuring(async () => {
      const subscription = provider.approvals.subscribe(decide, controller.signal, undefined, scope);
      await vi.advanceTimersByTimeAsync(0);
      expect(decide).not.toHaveBeenCalled();
      expect(api.decide).not.toHaveBeenCalled();
      controller.abort();
      await vi.advanceTimersByTimeAsync(2_000);
      await subscription;
    });
  });

  it('a rejected ownership read leaks no unhandled rejection and asks again on the next poll', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    scope.ownsAgentGroup.mockRejectedValueOnce(new Error('db down'));
    api.list.mockImplementation(async ({ vault }: { vault: string }) => ({
      data: vault === 'vault1' ? [approval('a1', 'sess1')] : [],
      truncated: false,
    }));
    const decide = vi.fn(async () => 'approve' as const);
    const controller = new AbortController();
    const leaked = await unhandledDuring(async () => {
      const subscription = provider.approvals.subscribe(decide, controller.signal, undefined, scope);
      await vi.advanceTimersByTimeAsync(0);
      expect(decide).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(decide).toHaveBeenCalledTimes(1);
      controller.abort();
      await vi.advanceTimersByTimeAsync(2_000);
      await subscription;
    });
    expect(leaked).toEqual([]);
  });

  it('denies when the card fails, leaves an unavailable card unanswered, and ignores a call answered elsewhere', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    api.list.mockResolvedValue({
      data: [approval('fails', 'sess1'), approval('unavailable', 'sess1'), approval('gone', 'sess1')],
      truncated: false,
    });
    api.decide.mockImplementation(async (id: string) => {
      if (id === 'gone') throw await apiError(409, 'conflict');
      return {};
    });
    const decide = vi.fn(async (request: GatewayApprovalRequest) => {
      if (request.id === 'fails') throw new Error('card broke');
      return request.id === 'unavailable' ? ('unavailable' as const) : ('deny' as const);
    });
    const controller = new AbortController();
    const subscription = provider.approvals.subscribe(decide, controller.signal, undefined, scope);
    await vi.advanceTimersByTimeAsync(0);
    expect(api.decide.mock.calls).toEqual([
      ['fails', { vault: 'vault1', decision: 'deny' }],
      ['gone', { vault: 'vault1', decision: 'deny' }],
    ]);
    expect(log.error).toHaveBeenCalledWith('OneCLI approval translation failed closed', expect.anything());
    expect(log.error).not.toHaveBeenCalledWith('OneCLI approval decision failed', expect.anything());
    controller.abort();
    await vi.advanceTimersByTimeAsync(2_000);
    await subscription;
  });

  it('keeps polling after a later poll fails', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    api.list
      .mockResolvedValueOnce({ data: [], truncated: false })
      .mockResolvedValueOnce({ data: [], truncated: false })
      .mockRejectedValueOnce(new Error('blip'));
    const controller = new AbortController();
    const subscription = provider.approvals.subscribe(vi.fn(), controller.signal, undefined, scope);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(log.warn).toHaveBeenCalledWith('OneCLI held-call poll failed; retrying', expect.anything());
    expect(api.list.mock.calls.length).toBeGreaterThanOrEqual(4);
    controller.abort();
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(subscription).resolves.toBeUndefined();
  });

  it('translates a held call into a card: host without :443, path without its query, escaped text', () => {
    const request = adapter.toGatewayApprovalRequest(
      approval('a1', 'sess1', {
        sessionName: 'evil`*name*`',
        request: {
          action: 'Send an email',
          details: [
            { label: 'To', text: 'a@example.com' },
            { label: 'Body', text: 'line1\n<script>' },
          ],
          host: 'gmail.googleapis.com:443',
          method: 'POST',
          path: '/send?token=x',
        },
      }),
      'g1',
    );
    expect(request).toMatchObject({
      id: 'a1',
      trigger: 'policy',
      destination: { host: 'gmail.googleapis.com', method: 'POST' },
      agentGroupId: 'g1',
      createdAt: '2026-12-13T10:00:00.000Z',
      title: 'OneCLI approval',
      audit: { method: 'POST', host: 'gmail.googleapis.com', path: '/send?token=x' },
    });
    expect(request.summary).toMatchObject({
      agent: 'evil`*name*`',
      action: 'Send an email',
      details: [
        { label: 'To', value: 'a@example.com' },
        { label: 'Body', value: 'line1\n<script>' },
      ],
    });
    expect(request.question).toContain('*Agent:* `evil__name__`');
    expect(request.question).toContain('*Body:*\n```\nline1\n_script_\n```');
    expect(request.question).not.toContain('<script>');
  });

  it('shows the method and path in the card when the call has no details, and falls back to the group id', () => {
    const request = adapter.toGatewayApprovalRequest(
      approval('a1', 'sess1', { sessionName: null, expiresAt: null }),
      'g1',
    );
    expect(request.question).toBe('*Agent:* `g1`\n`POST api.example.com/v1/send`');
    expect(request).not.toHaveProperty('expiresAt');
  });
});

const compatibilityFixtures = JSON.parse(fs.readFileSync('gateway-compat/onecli-summary/fixtures.json', 'utf8')) as {
  name: string;
  request: { host: string; method: string; path: string };
  summary: { action: string; details: { label: string; value: string }[] };
}[];

it.each(compatibilityFixtures)('keeps OneCLI held-call content on the card: $name', (fixture) => {
  const request = adapter.toGatewayApprovalRequest(
    {
      id: 'native-fixture',
      app: null,
      createdAt: null,
      expiresAt: null,
      request: {
        ...fixture.request,
        action: fixture.summary.action,
        details: fixture.summary.details.map(({ label, value }) => ({ label, text: value })),
      },
      serviceId: null,
      sessionId: 'sess1',
      sessionName: 'Nano',
      status: 'pending',
      tool: null,
      vaultId: 'vault1',
    },
    'g1',
  );
  expect(request.summary).toEqual({
    agent: 'Nano',
    action: fixture.summary.action,
    details: fixture.summary.details,
    resource: `${fixture.request.method} ${fixture.request.host}${fixture.request.path.split(/[?#]/, 1)[0]}`,
    reason: 'The gateway policy requires human approval for this request.',
  });
});

describe('connections', () => {
  it('hands off to the dashboard only when its address is configured', async () => {
    const result = await provider.connections!.connect({ agentGroupId: 'g1', host: 'api.github.com' });
    expect(result).toMatchObject({ status: 'unsupported' });
    process.env.ONECLI_CONSOLE_URL = 'http://dashboard.test';
    try {
      expect(await provider.connections!.connect({ agentGroupId: 'g1', host: 'api.github.com' })).toMatchObject({
        status: 'action_required',
        action: 'operator_console',
        connect_url: 'http://dashboard.test',
      });
    } finally {
      delete process.env.ONECLI_CONSOLE_URL;
    }
  });

  it('registers the agent skill and the legacy approval action', () => {
    expect(provider.agentSkills).toEqual(['onecli-gateway']);
    expect(provider.approvals.legacyActions).toEqual(['onecli_credential']);
  });
});
