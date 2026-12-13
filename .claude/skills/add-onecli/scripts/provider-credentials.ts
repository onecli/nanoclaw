import path from 'node:path';

import { recordProviderCredentials } from '../payload/src/gateway-providers/onecli-provider-credentials.js';
import type {
  GatewayCredentialConnection,
  GatewayCredentialTarget,
  GatewayOAuthCredential,
} from '../../../../setup/gateways/credential-store.js';
import { apiError, onecliConnection, type OneCLIConnection } from './onecli-api.js';

export interface KeyInjection {
  headerName: string;
  valueFormat: string;
}

/** What a provider's credential must look like in the vault. */
export interface OneCliCredential {
  name: string;
  /** `openai`: OneCLI's ChatGPT sign-in (an LLM key it refreshes); `generic`: an API key on one host. */
  type: 'openai' | 'generic';
  hostPattern: string;
  /** Exact path the key is limited to; absent means the whole host. */
  pathPattern?: string;
  injectionConfig?: KeyInjection;
  authMode?: 'oauth';
}

export interface OneCliCredentialConnection {
  find(options?: { confirmHostChange: (previous: string, next: string) => Promise<boolean> }): Promise<string | null>;
  /** Whether the entry `find()` saw can be kept as it is (false: it must be replaced with a value). */
  reusable(): boolean;
  save(value: string, existingId: string | null): Promise<string>;
  keep(existingId: string): Promise<void>;
}

/** A service as the vault lists it: never a value. */
interface ServiceView {
  id: string;
  name: string;
  kind: 'app' | 'api_key' | 'llm_key';
  app: string | null;
  hosts: string[];
  version: number;
}

function exactHost(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.includes('*')) return false;
  try {
    const url = new URL(`https://${value}`);
    return url.hostname === value && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash;
  } catch {
    return false;
  }
}

function namedService(services: ServiceView[], name: string): ServiceView | undefined {
  const matches = services.filter((service) => service.name === name);
  if (matches.length > 1) {
    throw new Error(`Multiple ${name} credentials exist. Resolve duplicates in OneCLI before continuing.`);
  }
  return matches[0];
}

/**
 * Read metadata only. Never edit an app, a key of another kind, or one on
 * another host. OneCLI 3 does not list a key's path or header, so those are
 * not compared: a key saved by this setup carries the ones it was given.
 */
export function findOneCliCredential(services: ServiceView[], descriptor: OneCliCredential): ServiceView | null {
  const service = namedService(services, descriptor.name);
  if (!service) return null;
  const oauth = descriptor.type === 'openai';
  const mismatches = [
    oauth ? (service.kind !== 'llm_key' || service.app !== 'openai' ? 'kind' : undefined) : undefined,
    !oauth ? (service.kind !== 'api_key' ? 'kind' : undefined) : undefined,
    !oauth && service.hosts[0] !== descriptor.hostPattern ? 'host' : undefined,
  ].filter((field) => field !== undefined);
  if (mismatches.length) {
    throw new Error(
      `The ${descriptor.name} vault entry has unexpected metadata in: ${mismatches.join(', ')}. Check those fields in OneCLI.`,
    );
  }
  return service;
}

/** Use this install's vault, independently of the global OneCLI CLI sign-in. */
export function createOneCliCredentialConnection(
  descriptor: OneCliCredential,
  connect: () => OneCLIConnection = () => onecliConnection(),
): OneCliCredentialConnection {
  let connection: OneCLIConnection | undefined;
  const vault = () => (connection ??= connect());
  const guard = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (err) {
      // An answer can quote what was sent. Never echo it, and never a transport error.
      if (apiError(err) || err instanceof TypeError) {
        throw new Error(
          `Could not confirm the ${descriptor.name} credential in OneCLI. Check that OneCLI is running and the key in .env manages the vault, then retry.`,
        );
      }
      throw err;
    }
  };
  const list = () =>
    guard(async () => {
      const { client, vaultId } = vault();
      const services: ServiceView[] = [];
      for await (const service of client.services.iterate(vaultId)) services.push(service);
      return services;
    });
  // A host move cannot be made in place in OneCLI 3: the key is saved again
  // on the new host and the old one deleted. Revalidated on the final read so
  // an edit during prompts cannot be adopted.
  let expected = descriptor;
  let moveFrom: string | null = null;
  const find: OneCliCredentialConnection['find'] = async (options) => {
    const services = await list();
    const service = namedService(services, descriptor.name);
    if (
      options &&
      expected === descriptor &&
      descriptor.type === 'generic' &&
      descriptor.injectionConfig &&
      !descriptor.authMode &&
      service &&
      service.hosts[0] !== descriptor.hostPattern &&
      exactHost(service.hosts[0]) &&
      exactHost(descriptor.hostPattern)
    ) {
      const previous = { ...descriptor, hostPattern: service.hosts[0] };
      findOneCliCredential(services, previous);
      if (!(await options.confirmHostChange(previous.hostPattern, descriptor.hostPattern))) {
        throw new Error(
          `The ${descriptor.name} credential host change cancelled. Existing credential and defaults are unchanged.`,
        );
      }
      expected = previous;
      moveFrom = service.id;
    }
    return findOneCliCredential(services, expected)?.id ?? null;
  };
  const current = async (existingId: string | null, services?: ServiceView[]): Promise<ServiceView | null> => {
    const found = findOneCliCredential(services ?? (await list()), expected);
    if ((found?.id ?? null) !== existingId) {
      throw new Error(`The ${descriptor.name} vault entry changed during setup. Check OneCLI and retry.`);
    }
    return found;
  };
  const create = (value: string, name = descriptor.name) =>
    guard(async () => {
      const { client, vaultId } = vault();
      const created =
        descriptor.type === 'openai'
          ? await client.services.create(vaultId, { kind: 'llm_key', provider: 'openai', name, value })
          : await client.services.create(vaultId, {
              kind: 'api_key',
              name,
              hostPattern: descriptor.hostPattern,
              ...(descriptor.pathPattern ? { pathPattern: descriptor.pathPattern } : {}),
              injectionConfig: descriptor.injectionConfig ?? {
                headerName: 'Authorization',
                valueFormat: 'Bearer {value}',
              },
              value,
            });
      return created.id;
    });
  return {
    find,
    reusable: () => moveFrom === null,
    async keep(existingId) {
      if (moveFrom) throw new Error(`Moving ${descriptor.name} to ${descriptor.hostPattern} needs its value again.`);
      await current(existingId);
    },
    async save(value, existingId) {
      if (!value.trim()) throw new Error(`Cannot save an empty ${descriptor.name} credential.`);
      // One read for both checks, so they see the same vault.
      const services = await list();
      const found = await current(existingId, services);
      // A move that failed half way left its copy: it is this setup's, and in the way.
      const leftover = namedService(services, `${descriptor.name} (moving)`);
      if (leftover) await guard(() => vault().client.services.delete(leftover.id));
      if (found && moveFrom) {
        // Two services cannot share a name: the new one takes a temporary
        // name until the old one is gone.
        const id = await create(value, `${descriptor.name} (moving)`);
        await guard(async () => {
          await vault().client.services.delete(found.id);
          await vault().client.services.update(id, { name: descriptor.name });
        });
        moveFrom = null;
        expected = descriptor;
        return id;
      }
      if (found) {
        await guard(() => vault().client.services.setValue(found.id, value, { ifMatch: found.version }));
        return found.id;
      }
      return create(value);
    },
  };
}

/**
 * Native OneCLI translation is confined to this adapter. The seam hands over a
 * destination, a header scheme, and parsed values; the vault id, the update
 * choice, and the stored JSON shape never leave this file.
 */
export function createProviderCredentialConnection(
  target: GatewayCredentialTarget,
  root = process.cwd(),
  connect: () => OneCLIConnection = () => onecliConnection(root),
): GatewayCredentialConnection {
  if (target.kind === 'oauth' && target.oauth.profile !== 'chatgpt') {
    throw new Error(
      `OneCLI stores only the ChatGPT subscription OAuth profile; ${String(target.oauth.profile)} is not supported.`,
    );
  }
  const vault = createOneCliCredentialConnection(
    {
      name: target.name,
      // OneCLI's `openai` LLM key holds the ChatGPT sign-in: it refreshes the
      // token and injects the account header itself.
      type: target.kind === 'oauth' ? 'openai' : 'generic',
      hostPattern: target.host,
      ...(target.path ? { pathPattern: target.path } : {}),
      ...(target.kind === 'api-key' ? { injectionConfig: target.injection } : { authMode: 'oauth' as const }),
    },
    connect,
  );
  // OneCLI injects by host pattern; the runtime's placeholder is never matched.
  void target.proxyValue;
  let observed: string | null | undefined;
  const require = (): string | null => {
    if (observed === undefined) throw new Error(`Look up the ${target.name} credential before keeping or saving it.`);
    return observed;
  };
  // Groups running this provider get the recorded ids; keeping records too, so a retried login repairs it.
  const record = async (id: string) => {
    if (target.provider) await recordProviderCredentials(path.join(root, 'data'), target.provider, [id]);
  };
  return {
    async find(options) {
      observed = await vault.find(options);
      return observed === null ? null : { reusable: vault.reusable() };
    },
    async keep() {
      const id = require();
      if (id === null) throw new Error(`No stored ${target.name} credential to keep; enter a value.`);
      await vault.keep(id);
      await record(id);
    },
    async save(value) {
      const id = require();
      observed = await vault.save(encodeOneCliValue(target, value), id);
      await record(observed);
    },
  };
}

/** OneCLI's `openai` sign-in has its own login-file shape; a parsed chatgpt OAuth login is re-encoded into it. */
export function encodeOneCliValue(target: GatewayCredentialTarget, value: string | GatewayOAuthCredential): string {
  if (target.kind === 'api-key') {
    if (typeof value !== 'string') throw new Error('An API-key connection stores a string value.');
    return value;
  }
  if (typeof value === 'string' || value.profile !== target.oauth.profile) {
    throw new Error(`This connection stores the ${target.oauth.profile} OAuth profile.`);
  }
  return JSON.stringify({
    tokens: {
      access_token: value.accessToken,
      refresh_token: value.refreshToken,
      account_id: value.accountId,
    },
    OPENAI_API_KEY: null,
    last_refresh: new Date().toISOString(),
  });
}
