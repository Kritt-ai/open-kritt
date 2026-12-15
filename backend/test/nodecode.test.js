import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createNodecodeClient } from '../src/lib/nodecode.js';
import { getAccountProvider } from '../src/lib/accounts.js';
import { configuredModelProviders } from '../src/lib/modelProviders.js';
import {
  providerCredentialStatuses,
  readManagedCredentialsSync,
  removeManagedProviderCredential,
  saveManagedProviderCredential,
} from '../src/lib/providerCredentials.js';

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'open-kritt-nodecode-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return {
    credentialsPath: path.join(dir, 'credentials.json'),
    environmentFilePath: path.join(dir, 'provider-credentials.env'),
  };
}

test('Nodecode keys reuse protected storage and expose an active scan provider account', async (t) => {
  const options = await fixture(t);
  await saveManagedProviderCredential('openrouter', 'fake-other-key', options);
  await saveManagedProviderCredential('nodecode', 'sk-nc-fake-key', options);
  const statuses = providerCredentialStatuses({ ...options, env: {} });
  const provider = statuses.find((item) => item.id === 'nodecode');
  assert.equal(provider.configured, true);
  assert.equal(provider.management, 'api_key');
  assert.equal(JSON.stringify(statuses).includes('sk-nc-fake-key'), false);
  assert.equal((await stat(options.credentialsPath)).mode & 0o777, 0o600);
  assert.equal((await stat(options.environmentFilePath)).mode & 0o777, 0o600);
  assert.match(await readFile(options.environmentFilePath, 'utf8'), /NODECODE_API_KEY=sk-nc-fake-key/);
  assert.equal(configuredModelProviders({ ...options, env: {} }).includes('nodecode'), true);
  const overview = await getAccountProvider('nodecode', { statusOptions: { ...options, env: {} } });
  assert.equal(overview.loadError, null);
  assert.equal(overview.configured, true);
  assert.equal(overview.accounts.length, 1);
  assert.equal(overview.accounts[0].path, 'NODECODE_API_KEY');
  assert.equal(overview.accounts[0].active, true);
  await removeManagedProviderCredential('nodecode', { ...options, disableEnvironment: true });
  assert.deepEqual(readManagedCredentialsSync(options.credentialsPath), { openrouter: 'fake-other-key' });
  const client = createNodecodeClient({ ...options, env: { NODECODE_API_KEY: 'sk-nc-env-key' } });
  await assert.rejects(client.listModels(), { statusCode: 409 });
});

test('Nodecode model discovery filters image models and checks chat completions at fixed endpoint', async (t) => {
  const options = await fixture(t);
  await saveManagedProviderCredential('nodecode', 'sk-nc-managed-key', options);
  const requests = [];
  const client = createNodecodeClient({
    ...options,
    env: {},
    fetchImpl: async (url, init) => {
      requests.push({ url, method: init.method, auth: init.headers.Authorization, body: init.body });
      if (url.endsWith('/models')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'nodecode-cyber-v1', kind: 'chat' },
              { id: 'nodecode-image-v1', kind: 'image' },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'OK' } }] }),
        { status: 200 }
      );
    },
  });
  const listed = await client.listModels();
  assert.deepEqual(listed.models, [{ id: 'nodecode-cyber-v1', label: 'nodecode-cyber-v1' }]);
  assert.deepEqual(await client.check('nodecode-cyber-v1'), { status: 'ok', model: 'nodecode-cyber-v1' });
  assert.equal(requests[0].url, 'https://api.nodecode.ai/v1/models');
  assert.equal(requests[1].url, 'https://api.nodecode.ai/v1/models');
  assert.equal(requests[2].url, 'https://api.nodecode.ai/v1/chat/completions');
  assert.equal(requests[0].auth, 'Bearer sk-nc-managed-key');
});
