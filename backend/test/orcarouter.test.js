import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { buildAccountsOverview, getAccountProvider } from '../src/lib/accounts.js';
import { isModelProviderHarnessCompatible } from '../src/lib/constants.js';
import { modelCatalogEntry } from '../src/lib/modelCatalog.js';
import { configuredModelProviders } from '../src/lib/modelProviders.js';
import { assertModelSelectionAvailable } from '../src/lib/modelSelection.js';
import {
  providerCredentialStatuses,
  readManagedCredentialsSync,
  removeManagedProviderCredential,
  saveManagedProviderCredential,
  validateProviderCredential,
} from '../src/lib/providerCredentials.js';

test('OrcaRouter keys are private, isolated, removable and durable', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'kritt-orca-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const options = {
    credentialsPath: join(dir, 'providers.json'),
    environmentFilePath: join(dir, '.env'),
  };
  await writeFile(options.environmentFilePath, 'OPENROUTER_API_KEY=keep-existing\n');
  await saveManagedProviderCredential('orcarouter', 'synthetic-orca-key', options);
  assert.equal(readManagedCredentialsSync(options.credentialsPath).orcarouter, 'synthetic-orca-key');
  assert.equal((await stat(options.credentialsPath)).mode & 0o777, 0o600);
  assert.match(await readFile(options.environmentFilePath, 'utf8'), /OPENROUTER_API_KEY=keep-existing/);
  assert.match(await readFile(options.environmentFilePath, 'utf8'), /ORCAROUTER_API_KEY=synthetic-orca-key/);
  const statuses = providerCredentialStatuses({
    env: {},
    credentialsPath: options.credentialsPath,
  });
  const status = statuses.find((provider) => provider.id === 'orcarouter');
  assert.equal(status.management, 'api_key');
  assert.equal(status.source, 'managed_api_key');
  assert.equal(JSON.stringify(buildAccountsOverview(statuses)).includes('synthetic-orca-key'), false);
  const account = await getAccountProvider('orcarouter', {
    statusOptions: { env: {}, credentialsPath: options.credentialsPath },
    executorOptions: {
      fetchImpl: () => {
        throw new Error('Orca must not call the OpenRouter health API');
      },
    },
  });
  assert.equal(account.loadError, null);
  assert.equal(account.accounts[0].path, 'ORCAROUTER_API_KEY');
  const configuredProviders = configuredModelProviders({
    env: {},
    credentialsPath: options.credentialsPath,
  });
  assert.ok(configuredProviders.includes('orcarouter'));
  assert.equal(configuredProviders.filter((provider) => provider === 'orcarouter').length, 1);
  await removeManagedProviderCredential('orcarouter', {
    ...options,
    disableEnvironment: true,
  });
  assert.equal(
    providerCredentialStatuses({
      env: { ORCAROUTER_API_KEY: 'old-env' },
      credentialsPath: options.credentialsPath,
    }).find((p) => p.id === 'orcarouter').configured,
    false
  );
});

test('OrcaRouter supports exact IDs without a catalog and only compatible harnesses', async () => {
  assert.equal(validateProviderCredential('orcarouter', 'valid-test-key'), null);
  assert.ok(validateProviderCredential('orcarouter', 'invalid\nkey'));
  for (const harness of ['codex', 'claude-code'])
    assert.equal(isModelProviderHarnessCompatible('orcarouter', harness), true);
  for (const harness of ['cursor', 'grok-build'])
    assert.equal(isModelProviderHarnessCompatible('orcarouter', harness), false);
  assert.equal(modelCatalogEntry('orcarouter', null).input, 'text');
  await assertModelSelectionAvailable(
    {
      modelProvider: 'orcarouter',
      model: 'vendor/custom',
      thinkingEffort: 'default',
    },
    {
      providerConfigured: () => true,
      getCatalog: () => {
        throw new Error('exact IDs must work without discovery');
      },
    }
  );
  await assert.rejects(
    assertModelSelectionAvailable(
      { modelProvider: 'orcarouter', model: 'vendor/custom' },
      { providerConfigured: () => false }
    )
  );
});
