import type { StdinInput, StdinRateLimit, Plan, UsageLimits, RateLimitInfo } from '../types.js';
import { fetchUsageLimits } from './api-client.js';
import { debugError } from './errors.js';

/** resets_at within this distance = same window (API and native differ by sub-seconds) */
const SAME_WINDOW_MS = 2 * 60_000;

export async function resolveRateLimits(
  stdin: StdinInput,
  plan: Plan,
  ttlSeconds: number,
  account = '',
): Promise<UsageLimits | null> {
  try {
    const native = fromNative(stdin.rate_limits);

    let api: UsageLimits | null = null;
    if (plan !== 'pro') {
      try {
        api = await fetchUsageLimits(ttlSeconds, account);
      } catch (e) {
        debugError('rate-limits api', e);
      }
    }

    if (!native && !api) return null;

    return merge(native, api, Date.now());
  } catch (e) {
    debugError('rate-limits', e);
    return null;
  }
}

// --- Native ---

function fromNative(rl: StdinInput['rate_limits']): UsageLimits | null {
  if (!rl) return null;
  const five_hour = mapNative(rl.five_hour);
  const seven_day = mapNative(rl.seven_day);
  if (!five_hour && !seven_day) return null;
  return { five_hour, seven_day, source: 'native' };
}

function mapNative(l: StdinRateLimit | undefined): RateLimitInfo | undefined {
  if (!l || typeof l.used_percentage !== 'number') return undefined;
  const info: RateLimitInfo = { utilization: l.used_percentage };
  if (typeof l.resets_at === 'number' && Number.isFinite(l.resets_at)) {
    info.resets_at = new Date(l.resets_at * 1000).toISOString();
  }
  return info;
}

// --- Merge ---

function merge(native: UsageLimits | null, api: UsageLimits | null, now: number): UsageLimits {
  const n = native ?? undefined;
  const a = api ?? undefined;
  return {
    five_hour: a?.no_session ? undefined : mergeInfo(n?.five_hour, a?.five_hour, now),
    seven_day: mergeInfo(n?.seven_day, a?.seven_day, now),
    seven_day_sonnet: mergeInfo(undefined, a?.seven_day_sonnet, now),
    seven_day_scoped: a?.seven_day_scoped && {
      ...mergeInfo(undefined, a.seven_day_scoped, now)!,
      model: a.seven_day_scoped.model,
    },
    no_session: a?.no_session,
    source: n && a ? 'merged' : n ? 'native' : 'api',
  };
}

const resetMs = (i: RateLimitInfo): number => (i.resets_at ? Date.parse(i.resets_at) : NaN);

/** Window already rolled over: the value belongs to the previous window */
function isExpired(i: RateLimitInfo, now: number): boolean {
  const r = resetMs(i);
  return Number.isFinite(r) && r <= now;
}

/**
 * Native stdin can be stale (an idle session keeps its last value), so neither source
 * simply wins:
 * - values past their reset are dropped; if nothing live is left the limit reads 0%
 * - same window → the higher utilization (usage only grows inside a window)
 * - different windows → the later window
 * API adds is_active/severity when it describes the chosen window.
 */
function mergeInfo(
  native: RateLimitInfo | undefined,
  api: RateLimitInfo | undefined,
  now: number,
): RateLimitInfo | undefined {
  const n = native && !isExpired(native, now) ? native : undefined;
  const a = api && !isExpired(api, now) ? api : undefined;
  if (!n && !a) return native || api ? { utilization: 0 } : undefined;
  if (!n) return a;
  if (!a) return n;

  const nr = resetMs(n);
  const ar = resetMs(a);
  if (Number.isFinite(nr) && Number.isFinite(ar) && Math.abs(nr - ar) > SAME_WINDOW_MS) {
    return nr > ar ? n : a;
  }
  const out: RateLimitInfo = { ...n, utilization: Math.max(n.utilization, a.utilization) };
  if (a.is_active !== undefined) out.is_active = a.is_active;
  if (a.severity !== undefined) out.severity = a.severity;
  if (out.resets_at === undefined && a.resets_at !== undefined) out.resets_at = a.resets_at;
  return out;
}
