/**
 * Saves the host's Dial API key in this install's OneCLI vault, as an API key
 * for api.getdial.ai, and prints the service id. An existing "Dial API"
 * service is given the new value in place, so its id and every grant stay.
 * The key is read from the host auth file and never reaches argv or stdout.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { onecliConnection, type OneCLIConnection } from '../../add-onecli/scripts/onecli-api.js';
import { createOneCliCredentialConnection } from '../../add-onecli/scripts/provider-credentials.js';

export const DIAL_SECRET = {
  name: 'Dial API',
  type: 'generic',
  hostPattern: 'api.getdial.ai',
  injectionConfig: { headerName: 'Authorization', valueFormat: 'Bearer {value}' },
} as const;

export function dialAuthFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'dial', 'auth.v1.json');
}

export async function storeDialKey(
  authFile = dialAuthFile(),
  connect: () => OneCLIConnection = () => onecliConnection(),
): Promise<string> {
  let key = '';
  try {
    const value = (JSON.parse(fs.readFileSync(authFile, 'utf8')) as { apiKey?: unknown }).apiKey;
    key = typeof value === 'string' ? value.trim() : '';
  } catch {
    // Reported below without echoing the file.
  }
  if (!key) {
    throw new Error('no Dial API key in the host auth file: sign in with dial auth login / verify-otp, then re-run');
  }
  const vault = createOneCliCredentialConnection(DIAL_SECRET, connect);
  return vault.save(key, await vault.find());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  storeDialKey().then(
    (id) => console.log(id),
    (err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    },
  );
}
