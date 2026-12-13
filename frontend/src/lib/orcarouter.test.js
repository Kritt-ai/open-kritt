import { describe, expect, it } from 'vitest';
import {
  configuredModelCatalog,
  configuredModelProviders,
  defaultHarnessForModelProvider,
  isModelSelectionValid,
  modelsForModelProvider,
  thinkingEffortsForModel,
  usesFreeTextModelInput,
} from './modelProviders.js';
import { PROVIDER_LABELS, visibleProviderIds } from './providerVisibility.js';

describe('OrcaRouter', () => {
  it('offers the provider and Claude Code by default', () => {
    expect(PROVIDER_LABELS.orcarouter).toBe('OrcaRouter');
    expect(configuredModelProviders({ providers: ['orcarouter'] })).toEqual(['orcarouter']);
    expect(defaultHarnessForModelProvider('orcarouter')).toBe('claude-code');
    expect(visibleProviderIds(['openrouter', 'orcarouter'], [], 'orcarouter')).toEqual(['orcarouter']);
  });
  it('keeps exact IDs usable when discovery fails and displays available suggestions', () => {
    expect(usesFreeTextModelInput({}, 'orcarouter')).toBe(true);
    expect(isModelSelectionValid('vendor/private-model', {}, 'orcarouter')).toBe(true);
    const catalog = configuredModelCatalog({
      providers: [
        {
          provider: 'orcarouter',
          input: 'text',
          status: 'ready',
          models: [{ id: 'vendor/tool-model', thinkingEfforts: ['default'] }],
        },
      ],
    });
    expect(modelsForModelProvider(catalog, 'orcarouter')[0].id).toBe('vendor/tool-model');
    expect(thinkingEffortsForModel(catalog, 'orcarouter', 'vendor/tool-model', [], 'claude-code')).toEqual(['default']);
  });
});
