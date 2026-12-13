import fs from 'node:fs';
import path from 'node:path';

import { createProviderCredentialConnection } from './provider-credentials.js';
import {
  hasProviderCredential,
  recordProviderCredentials,
} from '../payload/src/gateway-providers/onecli-provider-credentials.js';
import { apiError, onecliConnection, serviceRows, type OneCLIConnection } from './onecli-api.js';

import type { ProviderCredentialStore } from '../../../../setup/gateways/credential-store.js';

export function createCredentialStore(
  root = process.cwd(),
  connect: () => OneCLIConnection = () => onecliConnection(root),
): ProviderCredentialStore {
  const check = (provider: string) => {
    if (provider !== 'codex') throw new Error(`OneCLI credential adapter does not support ${provider}`);
  };
  return {
    connection: (target) => createProviderCredentialConnection(target, root, connect),
    connectionPaths: true,
    // Connected means Codex groups will get a recorded credential.
    async has(provider) {
      check(provider);
      let rows;
      try {
        rows = await serviceRows(connect());
      } catch {
        throw new Error('Cannot read the NanoClaw vault in OneCLI; check that OneCLI is running.');
      }
      return hasProviderCredential(path.join(root, 'data'), provider, rows);
    },
    async save(provider, credential) {
      check(provider);
      // A ChatGPT sign-in is its login file, as Codex writes it; OneCLI refreshes it.
      const value = credential.kind === 'oauth' ? fs.readFileSync(credential.file, 'utf8') : credential.value;
      const { client, vaultId } = connect();
      let id: string;
      try {
        id = (await client.services.create(vaultId, { kind: 'llm_key', provider: 'openai', name: 'Codex', value })).id;
      } catch (err) {
        if (apiError(err)?.status === 409) {
          // Another key holds the name: OneCLI names this one itself.
          try {
            id = (await client.services.create(vaultId, { kind: 'llm_key', provider: 'openai', value })).id;
          } catch {
            throw new Error('Cannot save Codex credentials in the NanoClaw vault.');
          }
        } else if (apiError(err)?.status === 422) {
          throw new Error('OpenAI refused this key. Check it and try again.');
        } else {
          throw new Error('Cannot save Codex credentials in the NanoClaw vault.');
        }
      }
      // Codex groups get only the recorded model credential.
      await recordProviderCredentials(path.join(root, 'data'), provider, [id]);
    },
  };
}
