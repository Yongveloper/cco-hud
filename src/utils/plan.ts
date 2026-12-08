import { readFile } from 'node:fs/promises';
import type { Plan, PlanSetting } from '../types.js';
import { claudeStatePath } from './paths.js';
import { debugError } from './errors.js';

/**
 * Explicit config wins; 'auto' reads the logged-in account's plan.
 * Legacy names: max100 → max, max200 → ultra (Max 20x was renamed Ultra, 2026-10).
 */
export async function resolvePlan(setting: PlanSetting | undefined): Promise<Plan> {
  if (setting === 'max100') return 'max';
  if (setting === 'max200') return 'ultra';
  if (setting && setting !== 'auto') return setting;
  return (await detectPlan()) ?? 'max';
}

interface OAuthAccount {
  planDisplayName?: string | null;
  organizationType?: string | null;
  organizationRateLimitTier?: string | null;
}

async function detectPlan(): Promise<Plan | null> {
  try {
    const state = JSON.parse(await readFile(claudeStatePath(), 'utf-8'));
    return planFromAccount(state?.oauthAccount);
  } catch (e) {
    debugError('plan detect', e);
    return null;
  }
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
