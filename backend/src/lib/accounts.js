import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { accountActivityId, accountIsActive, readAccountActivity, saveAccountActivity } from './accountActivity.js';
import { renewClaudeCredential } from './claudeCredentials.js';
import { probeGrokCredential } from './grokCredentials.js';
import { providerCredentialStatuses } from './providerCredentials.js';
import { CLAUDE_ACCOUNTS_ROOT, CLAUDE_HOME, GROK_ACCOUNTS_ROOT, GROK_PRIMARY_HOME } from './providerLogins.js';

const EXECUTOR_VIEW_URL = process.env.EXECUTOR_VIEW_URL || 'http://executor-view:8090';
const EXECUTOR_VIEW_INTERNAL_TOKEN_FILE =
  process.env.EXECUTOR_VIEW_INTERNAL_TOKEN_FILE || '/executor-auth/internal-token';
const EXECUTOR_ACCOUNT_PROVIDER_IDS = ['codex', 'claude', 'openrouter', 'xai'];
const EXECUTOR_ACCOUNT_TIMEOUT_MS = 180000;
const ACCOUNT_STATUS_KINDS = new Set(['available', 'limited', 'stale', 'expired', 'warning', 'missing']);
const VERIFIED_ACCESS_STATUSES = new Set([
  'active',
  'security_key_signin_required',
  'security_setup_required',
  'inactive',
  'unavailable',
  'error',
  'unknown',
]);
const VERIFIED_ACCESS_LEVELS = new Set(['tac1', 'tac2', 'tac3', 'government']);
const VERIFIED_ACCESS_SOURCES = new Set(['individual', 'organization']);
const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function safeText(value, limit = 500) {
  return typeof value === 'string' ? value.slice(0, limit) : null;
}

function safeDetail(detail) {
  if (!detail || typeof detail !== 'object') return null;
  const label = safeText(detail.label, 100);
  const value = safeText(String(detail.value ?? ''), 500);
  if (!label || !value) return null;
  return { label, value, mono: Boolean(detail.mono) };
}

function safeLimit(limit) {
  if (!limit || typeof limit !== 'object') return null;
  return {
    usedPercent: Number.isFinite(Number(limit.usedPercent)) ? Number(limit.usedPercent) : null,
    windowMinutes: safeNumber(limit.windowMinutes),
    resetsAt: safeText(limit.resetsAt, 100),
  };
}

function safeManualResetCredits(credits) {
  if (!credits || typeof credits !== 'object') return null;
  const availableCount = safeNumber(credits.availableCount);
  const applicableAvailableCount = safeNumber(credits.applicableAvailableCount);
  const sanitizedCredits = Array.isArray(credits.credits)
    ? credits.credits
        .map((credit) => {
          if (!credit || typeof credit !== 'object') return null;
          const expiresAt = safeText(credit.expiresAt, 100);
          if (!expiresAt) return null;
          return {
            title: safeText(credit.title, 100) || 'Usage reset',
            expiresAt,
          };
        })
        .filter(Boolean)
        .slice(0, 50)
    : [];
  if (availableCount === null && applicableAvailableCount === null && !sanitizedCredits.length) return null;
  const result = {
    availableCount: availableCount === null ? null : Math.max(0, Math.trunc(availableCount)),
    applicableAvailableCount:
      applicableAvailableCount === null ? null : Math.max(0, Math.trunc(applicableAvailableCount)),
  };
  if (sanitizedCredits.length) result.credits = sanitizedCredits;
  return result;
}

function safeNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function safeCredit(credit) {
  if (!credit || typeof credit !== 'object') return null;
  const result = {
    usage: safeNumber(credit.usage),
    limit: safeNumber(credit.limit),
    remaining: safeNumber(credit.remaining),
    usedPercent: safeNumber(credit.usedPercent),
    dailyUsage: safeNumber(credit.dailyUsage),
    weeklyUsage: safeNumber(credit.weeklyUsage),
    monthlyUsage: safeNumber(credit.monthlyUsage),
    limitReset: safeText(credit.limitReset, 50),
    expiresAt: safeText(credit.expiresAt, 100),
  };
  return Object.values(result).some((value) => value !== null) ? result : null;
}

function safeVerifiedAccess(access) {
  const status = VERIFIED_ACCESS_STATUSES.has(access?.status) ? access.status : 'unknown';
  return {
    status,
    checkedAt: safeText(access?.checkedAt, 100),
    grantLevel: status === 'active' && VERIFIED_ACCESS_LEVELS.has(access?.grantLevel) ? access.grantLevel : null,
    grantSource: status === 'active' && VERIFIED_ACCESS_SOURCES.has(access?.grantSource) ? access.grantSource : null,
  };
}

function safeAccount(account, provider, activity) {
  if (!account || typeof account !== 'object') return null;
  const statusKind = ACCOUNT_STATUS_KINDS.has(account.statusKind) ? account.statusKind : 'warning';
  const id = safeText(account.id, 200);
  const path = safeText(account.path, 4096);
  return {
    id,
    label: safeText(account.label, 200) || 'Account',
    email: safeText(account.email, 320),
    path,
    available: Boolean(account.active),
    active: accountIsActive(provider, path, activity),
    activityId: path ? accountActivityId(path) : null,
    canRemove: Boolean(id && account.canRemove),
    status: safeText(account.status, 200) || 'unknown',
    statusKind,
    verifiedAccess: provider === 'codex' ? safeVerifiedAccess(account.verifiedAccess) : null,
    authError: safeText(account.authError, 500),
    plan: safeText(account.plan, 100),
    subscriptionUntil: safeText(account.subscriptionUntil, 100),
    details: Array.isArray(account.details) ? account.details.map(safeDetail).filter(Boolean).slice(0, 20) : [],
    credit: safeCredit(account.credit),
    rateLimits: account.rateLimits
      ? {
          observedAt: safeText(account.rateLimits.observedAt, 100),
          source: safeText(account.rateLimits.source, 100),
          primary: safeLimit(account.rateLimits.primary),
          secondary: safeLimit(account.rateLimits.secondary),
          manualResetCredits: safeManualResetCredits(account.rateLimits.manualResetCredits),
        }
      : null,
  };
}

async function executorInternalToken({ internalToken, internalTokenFile = EXECUTOR_VIEW_INTERNAL_TOKEN_FILE } = {}) {
  const configured = String(internalToken ?? process.env.EXECUTOR_VIEW_INTERNAL_TOKEN ?? '').trim();
  if (configured) return configured;
  try {
    const value = (await readFile(internalTokenFile, 'utf8')).trim();
    return value.length <= 4096 ? value : '';
  } catch {
    return '';
  }
}

function accountActionError(message, statusCode = 502) {
  return Object.assign(new Error(message), { statusCode });
}

function grokAccountHome(account, primaryHome, accountsRoot) {
  if (!account || account.path === 'XAI_API_KEY' || account.id === 'xai-api-key') return null;
  if (account.id === 'primary') return primaryHome;
  return ACCOUNT_ID_PATTERN.test(account.id || '') ? join(accountsRoot, account.id, '.grok') : null;
}

async function refreshGrokLoginStatuses(provider, { primaryHome, accountsRoot, probeLogin }) {
  if (!Array.isArray(provider?.accounts)) return provider;
  const accounts = await Promise.all(
    provider.accounts.map(async (account) => {
      const home = grokAccountHome(account, primaryHome, accountsRoot);
      if (!home) return account;
      let result;
      try {
        result = await probeLogin(home);
      } catch {
        return account;
      }
      if (result?.statusKind !== 'expired') return account;
      return {
        ...account,
        active: false,
        status: 'sign-in required',
        statusKind: 'expired',
        authError: 'Grok rejected the saved login.',
      };
    })
  );
  return { ...provider, accounts };
}

export async function consumeCodexManualReset(
  accountId,
  { executorViewUrl = EXECUTOR_VIEW_URL, internalToken, internalTokenFile } = {}
) {
  const token = await executorInternalToken({ internalToken, internalTokenFile });
  if (!token) throw accountActionError('Account service is unavailable.', 503);
  try {
    const response = await fetch(
      new URL(`/api/accounts/codex/${encodeURIComponent(accountId)}/reset`, executorViewUrl),
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(12000),
      }
    );
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      const statusCode = response.status >= 400 && response.status < 500 ? response.status : 502;
      throw accountActionError(payload?.error || 'Could not use the Codex reset.', statusCode);
    }
    if (!['reset', 'alreadyRedeemed'].includes(payload?.outcome)) {
      throw accountActionError('Codex returned an unexpected reset response.');
    }
    return payload;
  } catch (error) {
    if (error?.statusCode) throw error;
    throw accountActionError('Account service is unavailable.', 503);
  }
}

export async function fetchExecutorProvider(
  providerId,
  {
    refresh = false,
    executorViewUrl = EXECUTOR_VIEW_URL,
    internalToken,
    internalTokenFile,
    timeoutMs = EXECUTOR_ACCOUNT_TIMEOUT_MS,
    claudeHome = CLAUDE_HOME,
    claudeAccountsRoot = CLAUDE_ACCOUNTS_ROOT,
    renewClaudeLogin = renewClaudeCredential,
    grokHome = GROK_PRIMARY_HOME,
    grokAccountsRoot = GROK_ACCOUNTS_ROOT,
    probeGrokLogin = probeGrokCredential,
  } = {}
) {
  if (!EXECUTOR_ACCOUNT_PROVIDER_IDS.includes(providerId)) return null;
  try {
    const token = await executorInternalToken({ internalToken, internalTokenFile });
    if (!token) return null;
    const requestProvider = async () => {
      const url = new URL(`/api/accounts/${providerId}`, executorViewUrl);
      if (refresh) url.searchParams.set('refresh', '1');
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) return null;
      const payload = await response.json();
      return payload?.kind === providerId ? payload : null;
    };

    let provider = await requestProvider();
    const claudeLoginRejected =
      providerId === 'claude' && refresh && provider?.accounts?.some((account) => account?.statusKind === 'expired');
    if (claudeLoginRejected) {
      let renewed = false;
      const homes = new Set(
        provider.accounts
          .filter((account) => account?.statusKind === 'expired')
          .map((account) => {
            if (!account?.id || account.id === 'default') return claudeHome;
            return ACCOUNT_ID_PATTERN.test(account?.id || '') ? join(claudeAccountsRoot, account.id, '.claude') : null;
          })
          .filter(Boolean)
      );
      for (const home of homes) {
        try {
          renewed = (await renewClaudeLogin(home)) || renewed;
        } catch {
          // Preserve the sanitized sign-in response when local renewal cannot run.
        }
      }
      if (renewed) provider = await requestProvider();
    }
    if (providerId === 'xai' && refresh && provider) {
      provider = await refreshGrokLoginStatuses(provider, {
        primaryHome: grokHome,
        accountsRoot: grokAccountsRoot,
        probeLogin: probeGrokLogin,
      });
    }
    return provider;
  } catch {
    return null;
  }
}

export async function fetchExecutorAccounts({
  refresh = false,
  executorViewUrl = EXECUTOR_VIEW_URL,
  internalToken,
  internalTokenFile,
  claudeHome,
  claudeAccountsRoot,
  renewClaudeLogin,
  grokHome,
  grokAccountsRoot,
  probeGrokLogin,
} = {}) {
  const providers = await Promise.all(
    EXECUTOR_ACCOUNT_PROVIDER_IDS.map((providerId) =>
      fetchExecutorProvider(providerId, {
        refresh,
        executorViewUrl,
        internalToken,
        internalTokenFile,
        claudeHome,
        claudeAccountsRoot,
        renewClaudeLogin,
        grokHome,
        grokAccountsRoot,
        probeGrokLogin,
      })
    )
  );
  const loaded = providers.filter(Boolean);
  return loaded.length ? { providers: loaded } : null;
}

export function buildAccountsOverview(statuses, executorAccounts, activity = []) {
  const executorProviders = new Map(
    (Array.isArray(executorAccounts?.providers) ? executorAccounts.providers : [])
      .filter((provider) => provider && typeof provider.kind === 'string')
      .map((provider) => [provider.kind, provider])
  );

  const providers = statuses.map((status) => {
    const executorProvider = executorProviders.get(status.id);
    const accounts = Array.isArray(executorProvider?.accounts)
      ? executorProvider.accounts
          .map((account) => safeAccount(account, status.id, activity))
          .filter((account) => account && account.statusKind !== 'missing')
      : [];
    if (status.apiKeyConfigured && !accounts.some((account) => account.path === status.apiKeyPath)) {
      accounts.push(
        safeAccount(
          {
            id: `${status.id}-api-key`,
            path: status.apiKeyPath,
            label: `${status.label} API key`,
            active: true,
            status: 'key configured',
            statusKind: 'available',
          },
          status.id,
          activity
        )
      );
    }
    const configured = status.configured || accounts.some((account) => account.available);
    return {
      ...status,
      configured,
      active: accounts.filter((account) => account.active).length,
      total: accounts.length,
      limited: accounts.filter((account) => account.statusKind === 'limited').length,
      stale: accounts.filter((account) => account.statusKind === 'stale').length,
      accounts,
    };
  });

  return {
    generatedAt: new Date().toISOString(),
    configuredProviders: providers.filter((provider) => provider.configured).length,
    providerCount: providers.length,
    active: providers.reduce((total, provider) => total + provider.active, 0),
    total: providers.reduce((total, provider) => total + provider.total, 0),
    providers,
  };
}

export async function getAccountsOverview({ refresh = false, statusOptions, executorOptions } = {}) {
  const [statuses, executorAccounts] = await Promise.all([
    Promise.resolve(providerCredentialStatuses(statusOptions)),
    fetchExecutorAccounts({ refresh, ...executorOptions }),
  ]);
  return buildAccountsOverview(statuses, executorAccounts, readAccountActivity());
}

export function getAccountsSummary({ statusOptions } = {}) {
  return buildAccountsOverview(providerCredentialStatuses(statusOptions), null, readAccountActivity());
}

export async function getAccountProvider(providerId, { refresh = false, statusOptions, executorOptions } = {}) {
  const status = providerCredentialStatuses(statusOptions).find((provider) => provider.id === providerId);
  if (!status) return null;
  if (providerId === 'deepseek' || providerId === 'orcarouter') {
    return {
      ...buildAccountsOverview([status], null, readAccountActivity()).providers[0],
      loadError: null,
    };
  }
  const executorProvider = await fetchExecutorProvider(providerId, { refresh, ...executorOptions });
  const provider = buildAccountsOverview(
    [status],
    executorProvider ? { providers: [executorProvider] } : null,
    readAccountActivity()
  ).providers[0];
  return {
    ...provider,
    loadError: executorProvider ? null : 'Account status is unavailable.',
  };
}

export async function setAccountActive(
  providerId,
  activityId,
  active,
  { getProvider = getAccountProvider, activityPath } = {}
) {
  if (typeof active !== 'boolean') throw accountActionError('Active must be a boolean.', 422);
  const provider = await getProvider(providerId);
  if (!provider) throw accountActionError('Unknown account provider.', 404);
  if (provider.loadError) throw accountActionError('Account status is unavailable. Retry when Accounts can load.', 503);
  const account = provider.accounts.find((candidate) => candidate.activityId === activityId);
  if (!account?.path) throw accountActionError('Account not found. Refresh Accounts and try again.', 404);
  return saveAccountActivity(providerId, account.path, active, activityPath);
}
