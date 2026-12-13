import { normalizeGatewayApprovalSummary } from '../gateway-approval-summary.js';
/**
 * OneCLI 3 gateway adapter. Each agent group holds one long-lived OneCLI
 * agent session: a token for chosen services of one vault. Its containers get
 * the session's proxy settings and the gateway's certificate, never a key.
 * Held calls ("ask") come back as NanoClaw approval cards.
 */
import { OneCLI, OneCLIApiError, type Approval } from '@onecli-sh/sdk';

import { DATA_DIR } from '../config.js';
import { combinedCaBundle, stageOnecliFile } from './onecli-files.js';
import { storedAccountId, stubNeedsAccountId, withAccountId, withoutPlanClaim } from './onecli-chatgpt-stub.js';
import {
  adoptSavedProviderCredentials,
  hasSavedProviderNames,
  providerCredentialFile,
  type ProviderCredentialRecord,
  readProviderCredentials,
  RecordLockedError,
  unrecordedModelKeys,
  updateProviderCredentials,
} from './onecli-provider-credentials.js';
import {
  groupEntry,
  groupForSession,
  type GroupSession,
  readSessionRecord,
  updateSessionRecord,
} from './onecli-sessions.js';
import { readEnvFile } from '../env.js';
import { log } from '../log.js';

import {
  registerGatewayProvider,
  type GatewayApprovalRequest,
  type GatewayApprovalScope,
  type GatewayContribution,
  type GatewaySessionInput,
  type GatewaySessionLease,
} from './gateway-provider-registry.js';

const env = readEnvFile([
  'ONECLI_URL',
  'ONECLI_API_KEY',
  'ONECLI_VAULT_ID',
  'ONECLI_GATEWAY_CONTAINER',
  'ANTHROPIC_BASE_URL',
  'ONECLI_CONSOLE_URL',
]);
const setting = (name: keyof typeof env) => process.env[name] || env[name];
const onecliUrl = (setting('ONECLI_URL') || '').replace(/\/+$/, '');
const onecliApiKey = setting('ONECLI_API_KEY');
const vaultId = setting('ONECLI_VAULT_ID');
const gatewayContainer = setting('ONECLI_GATEWAY_CONTAINER') || 'onecli-gateway';
const anthropicBaseUrl = setting('ANTHROPIC_BASE_URL');
const healthUrl = `${onecliUrl || 'http://127.0.0.1:10256'}/v1/health`;
/** Where the agent container's user lives; Codex reads its login from here. */
const CONTAINER_HOME = '/home/node';
const APPROVAL_POLL_MS = 2_000;

const liveLeases = new Set<Lease>();
let healthTimer: NodeJS.Timeout | null = null;
let probing = false;
let ownerClient: OneCLI | undefined;

/** The host's own client: manages sessions and answers held calls. Never reaches a container. */
function owner(): OneCLI {
  if (!onecliUrl || !onecliApiKey) {
    throw new Error('OneCLI is not configured: ONECLI_URL and ONECLI_API_KEY must be set (run /add-onecli setup)');
  }
  ownerClient ??= new OneCLI({ key: onecliApiKey, url: onecliUrl });
  return ownerClient;
}

type OneCLIContribution = Omit<GatewayContribution, 'networkAccess'>;
type GatewayMount = NonNullable<GatewayContribution['mounts']>[number];

/** Session variables holding an address of this host, which a container reaches by the gateway alias. */
const ADDRESS_VARS = ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'ONECLI_API_HOST'];
/** The shell profile the CLI would write to; a container has none of its own to keep. */
const HOST_ONLY_VARS = ['ONECLI_PROFILE'];

/** Loopback and the Docker bridge ranges: an address on this host, which a container reaches by the gateway alias. */
export function isHostLocalAddress(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '');
  return (
    bare === 'localhost' ||
    bare === '::1' ||
    /^127\./.test(bare) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(bare) ||
    bare === 'host.docker.internal'
  );
}

/**
 * The session's environment, as a container on this host can use it: the
 * proxy and API addresses name this host by the alias the driver maps (the
 * same `host.docker.internal` the egress network gives the gateway
 * container). The token stays: it is already in the proxy address, and the
 * agent's own `onecli` commands read it.
 */
export function containerEnv(sessionEnv: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(sessionEnv)) {
    if (HOST_ONLY_VARS.includes(name)) continue;
    if (!ADDRESS_VARS.includes(name)) {
      out[name] = value;
      continue;
    }
    const url = new URL(value);
    if (isHostLocalAddress(url.hostname)) url.hostname = 'host.docker.internal';
    out[name] = url.toString().replace(/\/$/, '');
  }
  return out;
}

let caCache: { pem: string; at: number } | undefined;

/**
 * A OneCLI on another host that hands agents a proxy address on this host
 * (loopback, the Docker bridge): every agent call would go to this host and
 * hang. Says what to set on the gateway host, or nothing when the addresses agree.
 */
export function remoteProxyWarning(apiUrl: string, sessionEnv: Record<string, string>): string | undefined {
  const proxy = sessionEnv.HTTPS_PROXY ?? sessionEnv.https_proxy;
  if (!apiUrl || !proxy) return undefined;
  let apiHost: string;
  let proxyHost: string;
  try {
    apiHost = new URL(apiUrl).hostname;
    proxyHost = new URL(proxy).hostname;
  } catch {
    return undefined;
  }
  if (isHostLocalAddress(apiHost) || !isHostLocalAddress(proxyHost)) return undefined;
  return (
    `OneCLI at ${apiHost} hands agents the proxy address ${proxyHost}, which agents read as this host. ` +
    `On the OneCLI host, set ONECLI_AGENT_PROXY_ADDRESS=${apiHost}:10255 (its gateway port) in ~/.onecli/.env and run ` +
    '`docker compose up -d` there (see docs/onecli-upgrades.md, Remote gateway).'
  );
}
let remoteProxyWarned = false;

/** The gateway's certificate, read from the API (no key needed). An unreachable API stops the spawn. */
async function gatewayCa(fetchImpl: typeof fetch = fetch): Promise<string> {
  if (caCache && Date.now() - caCache.at < 60_000) return caCache.pem;
  const response = await fetchImpl(`${onecliUrl}/v1/gateway/ca`, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`OneCLI gateway certificate unavailable: status ${response.status}`);
  const pem = await response.text();
  if (!pem.includes('-----BEGIN CERTIFICATE-----'))
    throw new Error('OneCLI gateway certificate is not a PEM certificate');
  caCache = { pem, at: Date.now() };
  return pem;
}

/**
 * Mount the gateway certificate where the session's environment points: the
 * certificate alone for settings that add to a trust store
 * (`NODE_EXTRA_CA_CERTS`), the host's roots plus it for settings that replace
 * one (`SSL_CERT_FILE` and its siblings). Files are content-addressed, so a
 * new certificate publishes new paths and live mounts keep theirs.
 */
export function contributionFromSession(
  sessionEnv: Record<string, string>,
  caCertificate: string,
  groupScope: string,
  dataDir = DATA_DIR,
  stub?: { content: string; accountId?: string },
): OneCLIContribution {
  const env = containerEnv(sessionEnv);
  const mounts: GatewayMount[] = [];
  const mount = (kind: 'ca' | 'combined' | 'stub', content: string, containerPath: string) => {
    mounts.push({
      class: 'allowlisted-extra',
      hostPath: stageOnecliFile(dataDir, kind, content),
      containerPath,
      mode: 'ro',
      groupScope,
    });
  };
  const caPath = env.NODE_EXTRA_CA_CERTS;
  const bundlePath = env.SSL_CERT_FILE;
  if (!caPath || !bundlePath) throw new Error('OneCLI session environment names no certificate files');
  mount('ca', caCertificate, caPath);
  // A host with no readable trust store still gets a working proxy: the
  // gateway's certificate alone covers every call that goes through it.
  mount('combined', combinedCaBundle(caCertificate) ?? caCertificate, bundlePath);
  if (stub) {
    const content = withoutPlanClaim(stub.content);
    mount(
      'stub',
      stub.accountId ? withAccountId(content, stub.accountId) : content,
      `${CONTAINER_HOME}/.codex/auth.json`,
    );
  }
  return { env, mounts };
}

export function withProviderEnv(contribution: OneCLIContribution, baseUrl = anthropicBaseUrl): OneCLIContribution {
  if (!baseUrl) return contribution;
  return {
    ...contribution,
    env: { ...contribution.env, ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: 'gateway-managed' },
  };
}

/** `/v1` calls take the vault as the workspace they act in. */
function v1Headers(vault: string): Record<string, string> {
  return { Authorization: `Bearer ${onecliApiKey ?? ''}`, 'X-Workspace-Id': vault };
}

/**
 * The Codex login stand-in for a Codex group, with the stored login's
 * workspace id when OneCLI knows exactly one. An unreachable API stops the
 * spawn, as a failed certificate fetch does.
 */
async function codexStub(
  vault: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ content: string; accountId?: string }> {
  const response = await fetchImpl(`${onecliUrl}/v1/credential-stubs/codex`, {
    headers: v1Headers(vault),
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`OneCLI Codex login stand-in unavailable: status ${response.status}`);
  const { content } = (await response.json()) as { content?: unknown };
  if (typeof content !== 'string') throw new Error('OneCLI Codex login stand-in has no content');
  if (!stubNeedsAccountId(content)) return { content };
  const secrets = await fetchImpl(`${onecliUrl}/v1/secrets`, {
    headers: v1Headers(vault),
    signal: AbortSignal.timeout(5_000),
  });
  if (secrets.status >= 500) throw new Error(`OneCLI secret metadata unavailable: status ${secrets.status}`);
  if (!secrets.ok) {
    log.warn('OneCLI secret metadata refused; login stand-in keeps its placeholder account id', {
      status: secrets.status,
    });
    return { content };
  }
  const { accountId, logins } = storedAccountId(await secrets.json());
  if (!accountId) {
    log.warn('OneCLI login stand-in keeps its placeholder account id', {
      storedLogins: logins,
      hint: 'keep one ChatGPT login in the NanoClaw vault, then sign in again',
    });
  }
  return { content, accountId };
}

function stopHealthMonitor(): void {
  if (healthTimer) clearInterval(healthTimer);
  healthTimer = null;
}

function markUnavailable(leases: Iterable<Lease>, reason: string): void {
  for (const lease of leases) {
    if (lease.unavailable) continue;
    lease.unavailable = reason;
    lease.notify?.(reason);
  }
}

/**
 * Every 5 seconds while a lease lives: the API answers, and each lease's
 * session still works. A session someone ended (or that was paused) stops its
 * containers; the group's next spawn starts a new one, or says why it cannot.
 */
async function probeHealth(): Promise<void> {
  if (probing || liveLeases.size === 0) return;
  probing = true;
  try {
    try {
      const response = await fetch(healthUrl, { signal: AbortSignal.timeout(5_000) });
      if (!response.ok) throw new Error(`status ${response.status}`);
    } catch (err) {
      const reason = 'OneCLI gateway unavailable';
      log.error(reason, { err });
      stopHealthMonitor();
      markUnavailable(liveLeases, reason);
      return;
    }
    const byToken = new Map<string, Lease[]>();
    for (const lease of liveLeases) {
      if (!lease.unavailable) byToken.set(lease.token, [...(byToken.get(lease.token) ?? []), lease]);
    }
    for (const [token, leases] of byToken) {
      try {
        await OneCLI.agentSession({ token, url: onecliUrl, maxRetries: 0, timeout: 5_000 }).status();
      } catch (err) {
        const paused = err instanceof OneCLIApiError && err.code === 'session_paused';
        if (!paused && !sessionOver(err)) continue;
        const reason = `OneCLI agent session ${paused ? 'paused' : 'ended'}`;
        log.warn(reason, { sessionId: leases[0].sessionId });
        markUnavailable(leases, reason);
      }
    }
  } finally {
    probing = false;
  }
}

type Lease = { token: string; sessionId: string; unavailable?: string; notify?: (reason: string) => void };

function monitorLease(signal: AbortSignal, session: GroupSession): Pick<GatewaySessionLease, 'onUnavailable'> {
  const lease: Lease = { token: session.token, sessionId: session.id };
  liveLeases.add(lease);
  if (!healthTimer) {
    healthTimer = setInterval(() => void probeHealth(), 5_000);
    healthTimer.unref();
  }
  const close = () => {
    liveLeases.delete(lease);
    if (liveLeases.size === 0) stopHealthMonitor();
  };
  if (signal.aborted) close();
  else signal.addEventListener('abort', close, { once: true });
  return {
    onUnavailable(report) {
      lease.notify = report;
      if (lease.unavailable) report(lease.unavailable);
    },
  };
}

/**
 * Services of one vault in the shape the provider record matches: `type` is
 * the LLM provider or app (`anthropic`, `openai`), else `generic` as 1.x
 * named a plain key. Never a value.
 */
export async function vaultServices(client: Pick<OneCLI, 'services'>, vault: string) {
  const services: Array<{ id: string; name: string; type: string; hostPattern?: string }> = [];
  for await (const service of client.services.iterate(vault)) {
    services.push({
      id: service.id,
      name: service.name,
      type: service.app ?? 'generic',
      hostPattern: service.hosts[0],
    });
  }
  return services;
}

/**
 * The model credentials this install recorded for `provider`, as ids of the
 * session's vault. Adopts NanoClaw's saved names once, like 1.45 did.
 */
export async function providerServiceIds(
  client: OneCLI,
  vault: string,
  provider: string,
  groupId: string,
  dataDir = DATA_DIR,
): Promise<string[]> {
  let record = readProviderCredentials(dataDir);
  const services = await vaultServices(client, vault);
  const live = new Set(services.map((service) => service.id));
  if (!record.matched.includes(provider) && hasSavedProviderNames(provider)) {
    const adopt = (r: ProviderCredentialRecord) => adoptSavedProviderCredentials(r, provider, services);
    try {
      record = await updateProviderCredentials(dataDir, adopt, { lockTimeoutMs: 1_000 });
    } catch (err) {
      if (!(err instanceof RecordLockedError)) throw err;
      // Never stall or fail a spawn on the record: use the match now, record it on a later spawn.
      log.warn('OneCLI could not record the matched model credential; using it for this spawn only', {
        agentGroupId: groupId,
        provider,
        lock: `${providerCredentialFile(dataDir)}.lock`,
      });
      record = readProviderCredentials(dataDir);
      adopt(record);
    }
  }
  const ids = (record.providers[provider] ?? []).filter((id) => live.has(id));
  if (ids.length === 0) {
    const unrecorded = unrecordedModelKeys(record, provider, services);
    const message = unrecorded.length
      ? `OneCLI holds a ${provider} model key NanoClaw never recorded, so this group gets no key: ` +
        `run \`pnpm exec tsx setup/index.ts --step gateway-auth ${provider}\` to sign in and record one`
      : 'No model credential recorded for this provider is in the NanoClaw vault; the group gets none until its login is run again';
    log[unrecorded.length ? 'error' : 'warn'](message, {
      agentGroupId: groupId,
      provider,
      ...(unrecorded.length ? { unrecorded: unrecorded.map((s) => s.name) } : {}),
    });
  }
  return ids;
}

/**
 * Whether the token's own call says the session is gone (start a new one):
 * over, or unknown (its vault was deleted). Paused and unreachable are not.
 */
function sessionOver(err: unknown): boolean {
  return (
    err instanceof OneCLIApiError &&
    (err.code === 'session_over' || err.code === 'unauthenticated' || err.statusCode === 404)
  );
}

function nameTaken(err: unknown): boolean {
  return err instanceof OneCLIApiError && err.statusCode === 409 && err.details[0]?.issue === 'name_taken';
}

/**
 * Start the group's session. Two live sessions on one vault cannot share a
 * name: a second group with the same name, or a session whose record was
 * lost, gets the group id after its name instead.
 */
async function startSession(client: OneCLI, input: GatewaySessionInput, vault: string, services: string[]) {
  const groupId = input.key.agentGroupId;
  const base = {
    vaultId: vault,
    services,
    noExpiry: true as const,
    runtime: 'docker',
    ...(input.provider ? { kind: input.provider.toLowerCase() } : {}),
  };
  const name = (input.groupName || groupId).slice(0, 64);
  try {
    return await client.agentSessions.create({ ...base, name });
  } catch (err) {
    if (!nameTaken(err)) throw err;
    const suffix = ` (${groupId})`;
    log.warn('A live OneCLI session on the vault already has the group name; using the group id beside it', {
      agentGroupId: groupId,
    });
    return client.agentSessions.create({ ...base, name: `${name.slice(0, 64 - suffix.length)}${suffix}` });
  }
}

type ReadySession = { session: GroupSession; env: Record<string, string> };

/** The services a new session for the group starts with: its model key and its grants, as the vault holds them now. */
async function startingServices(client: OneCLI, vault: string, input: GatewaySessionInput, grants: string[]) {
  const model = input.provider ? await providerServiceIds(client, vault, input.provider, input.key.agentGroupId) : [];
  const live = new Set((await vaultServices(client, vault)).map((service) => service.id));
  const kept = grants.filter((id) => live.has(id));
  if (kept.length < grants.length) {
    log.warn(
      'Some services granted to the group are no longer in its OneCLI vault; the new session starts without them',
      {
        agentGroupId: input.key.agentGroupId,
        missing: grants.length - kept.length,
      },
    );
  }
  return [...new Set([...model, ...kept])];
}

/**
 * The group's live session and its environment. A record whose session is
 * over is replaced by a new session with the group's grants; a paused one
 * fails the spawn, since its token works again by itself once its starter can
 * use the vault.
 */
async function groupSession(input: GatewaySessionInput): Promise<ReadySession> {
  const groupId = input.key.agentGroupId;
  const recorded = readSessionRecord(DATA_DIR).groups[groupId]?.session;
  if (recorded) {
    try {
      const sandbox = await OneCLI.agentSession({ token: recorded.token, url: onecliUrl }).sandbox();
      return { session: recorded, env: sandbox.env };
    } catch (err) {
      if (err instanceof OneCLIApiError && err.code === 'session_paused') {
        throw new Error(
          `OneCLI paused this agent group's session (${recorded.id}): whoever started it can no longer use its vault`,
          { cause: err },
        );
      }
      if (!sessionOver(err)) throw err;
      if (input.disposition === 'adopt') {
        throw new Error(
          `OneCLI agent session ${recorded.id} is over; the surviving container cannot use a new one, so it restarts`,
          { cause: err },
        );
      }
      log.warn('OneCLI agent session is over; starting a new one for the group', {
        agentGroupId: groupId,
        sessionId: recorded.id,
      });
    }
  }
  // A surviving container carries its session's token: never start another under it.
  if (input.disposition === 'adopt') {
    throw new Error(`Agent group ${groupId} has no recorded OneCLI session to adopt; the container restarts`);
  }
  const client = owner();
  return updateSessionRecord(DATA_DIR, async (record): Promise<ReadySession> => {
    const entry = groupEntry(record, groupId);
    // Another spawn may have started it while this one waited for the lock.
    if (entry.session && entry.session.id !== recorded?.id) {
      const sandbox = await OneCLI.agentSession({ token: entry.session.token, url: onecliUrl }).sandbox();
      return { session: entry.session, env: sandbox.env };
    }
    const vault = entry.vaultId ?? vaultId;
    if (!vault) throw new Error('OneCLI is not configured: ONECLI_VAULT_ID must be set (run /add-onecli setup)');
    const services = await startingServices(client, vault, input, entry.grants);
    const created = await startSession(client, input, vault, services);
    entry.session = { id: created.id, token: created.token, vaultId: vault };
    log.info('OneCLI agent session started for the group', {
      agentGroupId: groupId,
      sessionId: created.id,
      services: services.length,
    });
    return { session: entry.session, env: created.env };
  });
}

/**
 * Add the recorded model credentials for `provider` that the session lacks.
 * Only adds, so a later spawn repairs an interrupted setup or a provider
 * switch; every other service stays what a skill or a person gave the session.
 */
export async function attachProviderCredentials(
  client: OneCLI,
  session: GroupSession,
  provider: string,
  groupId: string,
  dataDir = DATA_DIR,
): Promise<string[]> {
  const ids = await providerServiceIds(client, session.vaultId, provider, groupId, dataDir);
  if (ids.length === 0) return [];
  const current = await client.agentSessions.get(session.id);
  const held = new Set(current.services.map((service) => service.id));
  const missing = ids.filter((id) => !held.has(id));
  for (const id of missing) await client.agentSessions.addService(session.id, id);
  return missing;
}

// One in-flight setup per agent group in this host process: concurrent spawns
// share one session lookup and one credential check.
const groupSetup = new Map<string, Promise<ReadySession>>();

function ensureGroupReady(input: GatewaySessionInput): Promise<ReadySession> {
  const key = `${input.key.agentGroupId}\0${input.provider ?? ''}`;
  const inFlight = groupSetup.get(key);
  if (inFlight) return inFlight;
  const setup = (async () => {
    const ready = await groupSession(input);
    if (input.provider) {
      try {
        const attached = await attachProviderCredentials(
          owner(),
          ready.session,
          input.provider,
          input.key.agentGroupId,
        );
        if (attached.length) {
          log.info('OneCLI model credential added to the group session', {
            agentGroupId: input.key.agentGroupId,
            provider: input.provider,
            services: attached.length,
          });
        }
      } catch (err) {
        throw new Error(
          `OneCLI: could not give the ${input.provider} model credential to agent group ${input.key.agentGroupId} ` +
            `(${(err as Error).message}); the next spawn retries`,
          { cause: err },
        );
      }
    }
    return ready;
  })();
  groupSetup.set(key, setup);
  const clear = () => {
    if (groupSetup.get(key) === setup) groupSetup.delete(key);
  };
  setup.then(clear, clear);
  return setup;
}

async function ensureSession(input: GatewaySessionInput, signal: AbortSignal): Promise<GatewaySessionLease> {
  const { session, env: sessionEnv } = await ensureGroupReady(input);
  const warning = remoteProxyWarning(onecliUrl, sessionEnv);
  if (warning && !remoteProxyWarned) {
    remoteProxyWarned = true;
    log.warn(warning);
  }
  const ca = await gatewayCa();
  const stub = input.provider === 'codex' ? await codexStub(session.vaultId) : undefined;
  log.info('OneCLI gateway applied', { agentGroupId: input.key.agentGroupId, sessionId: input.key.sessionId });
  return {
    ...monitorLease(signal, session),
    contribution: {
      ...withProviderEnv(contributionFromSession(sessionEnv, ca, input.key.agentGroupId, DATA_DIR, stub)),
      networkAccess: {
        endpoint: 'host.docker.internal',
        target: { kind: 'runtime', identity: gatewayContainer },
      },
    },
  };
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });

/**
 * Poll the vaults this install's sessions use for held calls and answer each
 * one through NanoClaw's card. A call another install's session (or a
 * person's) made is never answered here: the person answers it in OneCLI.
 */
async function subscribeApprovals(
  decide: (request: GatewayApprovalRequest) => Promise<'approve' | 'deny' | 'unavailable'>,
  signal: AbortSignal,
  _resolved?: (requestId: string) => Promise<void>,
  scope?: GatewayApprovalScope,
): Promise<void> {
  if (!scope) throw new Error('OneCLI approval subscription requires installation ownership scope');
  const client = owner();
  const seen = new Map<string, number>();
  const vaults = () => {
    const ids = new Set<string>(vaultId ? [vaultId] : []);
    for (const entry of Object.values(readSessionRecord(DATA_DIR).groups)) {
      if (entry.vaultId) ids.add(entry.vaultId);
      if (entry.session) ids.add(entry.session.vaultId);
    }
    return [...ids];
  };
  const answer = async (approval: Approval, groupId: string) => {
    // A rejected ownership read is not permission to decide: forget the call
    // so the next poll asks again.
    let owned: boolean;
    try {
      owned = await scope.ownsAgentGroup(groupId);
    } catch (err) {
      log.warn('OneCLI held call: agent group ownership read failed; retrying', { requestId: approval.id, err });
      seen.delete(approval.id);
      return;
    }
    if (!owned) return;
    let decision: 'approve' | 'deny' | 'unavailable';
    try {
      decision = await decide(toGatewayApprovalRequest(approval, groupId));
    } catch (err) {
      log.error('OneCLI approval translation failed closed', { requestId: approval.id, err });
      decision = 'deny';
    }
    if (decision === 'unavailable' || signal.aborted) return;
    try {
      await client.approvals.decide(approval.id, { vault: approval.vaultId, decision });
    } catch (err) {
      // Answered in the dashboard, or it ran out while the card waited.
      if (err instanceof OneCLIApiError && [404, 409].includes(err.statusCode)) return;
      log.error('OneCLI approval decision failed', { requestId: approval.id, err });
    }
  };
  // The first read runs before the loop so a wrong key or a missing approve
  // permission rejects the subscription and core reconnects.
  let first = true;
  while (!signal.aborted) {
    try {
      for (const vault of vaults()) {
        const { data } = await client.approvals.list({ vault });
        const record = readSessionRecord(DATA_DIR);
        for (const approval of data) {
          if (seen.has(approval.id)) continue;
          const groupId = groupForSession(record, approval.sessionId);
          if (!groupId) continue;
          seen.set(approval.id, Date.parse(approval.expiresAt ?? '') || Date.now() + 10 * 60_000);
          void answer(approval, groupId);
        }
      }
    } catch (err) {
      if (first) throw err;
      log.warn('OneCLI held-call poll failed; retrying', { err });
    }
    first = false;
    const now = Date.now();
    for (const [id, expires] of seen) if (expires < now - 60_000) seen.delete(id);
    await sleep(APPROVAL_POLL_MS, signal);
  }
}

function hostOnly(host: string): string {
  return host.replace(/:443$/, '');
}

export function toGatewayApprovalRequest(approval: Approval, groupId: string): GatewayApprovalRequest {
  const { method, path, action, details } = approval.request;
  const host = hostOnly(approval.request.host);
  const agent = approval.sessionName ?? groupId;
  return {
    id: approval.id,
    trigger: 'policy',
    destination: { host, method },
    agentGroupId: groupId,
    createdAt: approval.createdAt ?? new Date().toISOString(),
    ...(approval.expiresAt ? { expiresAt: approval.expiresAt } : {}),
    summary: normalizeGatewayApprovalSummary(
      { agent, method, host, path },
      { action: action ?? undefined, details: details.map(({ label, text }) => ({ label, value: text })) },
    ),
    title: 'OneCLI approval',
    question: buildQuestion(approval, agent, host),
    audit: { method, host, path },
  };
}

function safeApprovalText(value: string): string {
  return value.replace(/[<>&`*_~[\]()]/g, '_').replace(/[\0\r]/g, '');
}

function buildQuestion(approval: Approval, agentName: string, host: string): string {
  const { method, path, action, details } = approval.request;
  const lines = [`*Agent:* \`${safeApprovalText(agentName)}\``];
  if (details.length) {
    if (action) lines.push(`*Action:* \`${safeApprovalText(action)}\``);
    let budget = 2_200;
    for (const { label, text } of details) {
      if (budget <= 0) break;
      const raw = safeApprovalText(text);
      const shown = raw.slice(0, Math.min(900, budget));
      const safeLabel = safeApprovalText(label);
      lines.push(shown.includes('\n') ? `*${safeLabel}:*\n\`\`\`\n${shown}\n\`\`\`` : `*${safeLabel}:* \`${shown}\``);
      budget -= shown.length + label.length + 8;
    }
  } else {
    lines.push(`\`${safeApprovalText(`${method} ${host}${path.split(/[?#]/, 1)[0]}`)}\``);
  }
  return lines.join('\n').slice(0, 2_600);
}

registerGatewayProvider({
  kind: 'onecli',
  connections: {
    async connect() {
      const consoleUrl = setting('ONECLI_CONSOLE_URL');
      return consoleUrl
        ? {
            status: 'action_required' as const,
            action: 'operator_console' as const,
            connect_url: consoleUrl,
            message:
              "Connect the account in the OneCLI dashboard, add it to this agent group's session (its page under the NanoClaw vault's sessions), then retry the original request. A connect_url or manage_url returned by the gateway can be used directly.",
          }
        : {
            status: 'unsupported' as const,
            message:
              'Use the connect_url or manage_url returned by OneCLI, or ask the operator to set ONECLI_CONSOLE_URL for a dashboard handoff. Do not guess a dashboard URL from an API URL.',
          };
    },
  },
  agentSkills: ['onecli-gateway'],
  sessions: { ensure: ensureSession },
  approvals: { legacyActions: ['onecli_credential'], subscribe: subscribeApprovals },
});
