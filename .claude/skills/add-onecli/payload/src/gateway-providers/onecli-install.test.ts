import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

const setup = await import(pathToFileURL(path.resolve('.claude/skills/add-onecli/scripts/setup.ts')).href);
const { installerUrls, isLocalHost, majorOf, withEnvVar, withGatewayNoProxy } = setup;

describe('OneCLI setup: .env writes', () => {
  it('replaces a variable in place and appends a new one', () => {
    const written = withEnvVar('ONECLI_URL=http://old\nKEEP=yes\n', 'ONECLI_URL', 'http://127.0.0.1:10256');
    expect(withEnvVar(written, 'ONECLI_VAULT_ID', 'vault1')).toBe(
      'ONECLI_URL=http://127.0.0.1:10256\nKEEP=yes\nONECLI_VAULT_ID=vault1\n',
    );
    expect(withEnvVar('', 'ONECLI_API_KEY', 'oc_key_x')).toBe('ONECLI_API_KEY=oc_key_x\n');
  });

  it('does not touch a variable whose name only starts the same', () => {
    expect(withEnvVar('ONECLI_URL_OLD=a\n', 'ONECLI_URL', 'b')).toBe('ONECLI_URL_OLD=a\nONECLI_URL=b\n');
  });

  it('adds a local API host to NO_PROXY once, keeping the entries and their quotes out', () => {
    const once = withGatewayNoProxy('NO_PROXY="localhost,example.internal"\n', 'http://172.17.0.1:10256');
    expect(once).toBe('NO_PROXY=localhost,example.internal,172.17.0.1\n');
    expect(withGatewayNoProxy(once, 'http://172.17.0.1:10256')).toBe(once);
    expect(withGatewayNoProxy('', 'http://127.0.0.1:10256')).toBe('NO_PROXY=127.0.0.1\n');
  });

  it('leaves NO_PROXY alone for a remote API or an address it cannot read', () => {
    expect(withGatewayNoProxy('A=1\n', 'https://onecli.example.com')).toBe('A=1\n');
    expect(withGatewayNoProxy('A=1\n', 'not a url')).toBe('A=1\n');
  });

  it.each([
    ['127.0.0.1', true],
    ['10.1.2.3', true],
    ['192.168.1.5', true],
    ['172.17.0.1', true],
    ['100.64.0.1', true],
    ['localhost', true],
    ['host.docker.internal', true],
    ['nas.local', true],
    ['onecli', true],
    ['8.8.8.8', false],
    ['172.32.0.1', false],
    ['onecli.example.com', false],
  ])('%s needs no outbound proxy: %s', (host, local) => {
    expect(isLocalHost(host)).toBe(local);
  });
});

describe('OneCLI setup: installer and versions', () => {
  it('reads the dashboard and API addresses from the installer output', () => {
    const output = [
      'Pulling images...',
      '  OneCLI is running.',
      '  Dashboard: http://127.0.0.1:10254',
      '  API:       http://127.0.0.1:10256  ',
      'Docs: https://onecli.sh/docs',
    ].join('\n');
    expect(installerUrls(output)).toEqual({ dashboard: 'http://127.0.0.1:10254', api: 'http://127.0.0.1:10256' });
    expect(installerUrls('failed')).toEqual({ dashboard: undefined, api: undefined });
  });

  it.each([
    ['3.3.1', 3],
    ['v3.14.1', 3],
    [' 1.45.0\n', 1],
    ['latest', null],
    ['', null],
    [undefined, null],
  ])('reads the major version of %j as %j', (version, major) => {
    expect(majorOf(version)).toBe(major);
  });
});
