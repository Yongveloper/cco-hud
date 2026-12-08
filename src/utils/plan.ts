import { readFile } from 'node:fs/promises';
import type { Plan } from '../types.js';
import { claudeStatePath } from './paths.js';
import { debugError } from './errors.js';

/**
 * Plan of the logged-in account. Always detected — no config override, since one fixed
 * value would apply to every account. `known` = false when detection failed.
 */
export async function resolvePlan(): Promise<{ plan: Plan; known: boolean }> {
  const detected = planFromAccount(await loadAccount());
  // Unknown account: behave like Max (show whatever limits exist) but don't label it
  return detected ? { plan: detected, known: true } : { plan: 'max', known: false };
}

interface OAuthAccount {
  accountUuid?: string;
  planDisplayName?: string | null;
  organizationType?: string | null;
  organizationRateLimitTier?: string | null;
}

let accountPromise: Promise<OAuthAccount | undefined> | null = null;

/** Logged-in account from .claude.json (read once per render) */
function loadAccount(): Promise<OAuthAccount | undefined> {
  accountPromise ??= readFile(claudeStatePath(), 'utf-8')
    .then((raw) => JSON.parse(raw)?.oauthAccount ?? undefined)
    .catch((e) => {
      debugError('account read', e);
      return undefined;
    });
  return accountPromise;
}

/**
 * Stable account id used to tag the usage cache. Config dirs can be copied or synced
 * from another account (e.g. profile tools copying ~/.claude), so the directory alone
 * doesn't prove whose data a file holds. '' when unknown.
 */
export async function accountId(): Promise<string> {
  return (await loadAccount())?.accountUuid ?? '';
}

export function planFromAccount(acc: OAuthAccount | undefined): Plan | null {
  if (!acc) return null;
  const name = (acc.planDisplayName ?? '').toLowerCase();
  if (name.includes('ultra')) return 'ultra';
  switch (acc.organizationType) {
    case 'claude_max':
      return (acc.organizationRateLimitTier ?? '').includes('20x') ? 'ultra' : 'max';
    case 'claude_pro':
      return 'pro';
    case 'claude_team':
      return 'team';
    case 'claude_enterprise':
      return 'enterprise';
    default:
      return null;
  }
}
