import fs from 'node:fs';
import path from 'node:path';
import type {
  StdinInput,
  StdinRateLimit,
  Plan,
  UsageLimits,
  RateLimitInfo,
  BurnEstimate,
} from '../types.js';
import { fetchUsageLimits } from './api-client.js';
import { debugError } from './errors.js';
import { claudeConfigDir } from './paths.js';

// Per account: lives in the account's config dir so samples never mix across accounts
const historyFile = () => path.join(claudeConfigDir(), 'cco-hud-usage-history.json');
const SAMPLE_MIN_INTERVAL_MS = 60_000;
const HISTORY_RETENTION_MS = 6 * 60 * 60_000;
const BURN_MIN_SPAN_MS = 5 * 60_000;
/** resets_at within this distance = same window (API and native differ by sub-seconds) */
const SAME_WINDOW_MS = 2 * 60_000;
const TMP_MAX_AGE_MS = 60_000;
export const FIVE_HOUR_MS = 5 * 60 * 60_000;
export const SEVEN_DAY_MS = 7 * 24 * 60 * 60_000;

export interface UsageSample {
  /** epoch ms */
  t: number;
  five_hour?: number;
  seven_day?: number;
}

type BurnKey = 'five_hour' | 'seven_day';

export async function resolveRateLimits(
  stdin: StdinInput,
  plan: Plan,
  ttlSeconds: number,
): Promise<UsageLimits | null> {
  try {
    const native = fromNative(stdin.rate_limits);

    let api: UsageLimits | null = null;
    if (plan !== 'pro') {
      try {
        api = await fetchUsageLimits(ttlSeconds);
      } catch (e) {
        debugError('rate-limits api', e);
      }
    }

    if (!native && !api) return null;

    const now = Date.now();
    const merged = merge(native, api, now);
    merged.burn = computeBurnAll(merged, now);
    return merged;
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

// --- Burn rate ---

function computeBurnAll(limits: UsageLimits, nowMs: number): UsageLimits['burn'] {
  const samples = updateHistory(limits, nowMs);
  const burn: NonNullable<UsageLimits['burn']> = {};
  const fh = limits.five_hour;
  if (fh) {
    const est = computeBurn(samples, 'five_hour', fh.utilization, fh.resets_at, FIVE_HOUR_MS, nowMs);
    if (est) burn.five_hour = est;
  }
  const sd = limits.seven_day;
  if (sd) {
    const est = computeBurn(samples, 'seven_day', sd.utilization, sd.resets_at, SEVEN_DAY_MS, nowMs);
    if (est) burn.seven_day = est;
  }
  return Object.keys(burn).length > 0 ? burn : undefined;
}

/**
 * Pure linear burn estimate.
 * Only samples inside the current window (t >= resets_at - windowMs) count.
 * Values are a running max: usage can't drop inside a window, so dips are stale readings
 * (e.g. another session's old native value) and must not create a fake slope.
 * Needs >= 2 samples spanning >= 5 minutes. hitsLimitAt only set when before resets_at.
 */
export function computeBurn(
  samples: UsageSample[],
  key: BurnKey,
  current: number,
  resetsAtIso: string | undefined,
  windowMs: number,
  nowMs: number,
): BurnEstimate | undefined {
  const resetsAtMs = resetsAtIso ? Date.parse(resetsAtIso) : NaN;
  const windowStart = Number.isFinite(resetsAtMs) ? resetsAtMs - windowMs : nowMs - windowMs;

  const pts = samples
    .filter((s) => typeof s[key] === 'number' && s.t >= windowStart && s.t <= nowMs)
    .sort((a, b) => a.t - b.t);
  if (pts.length < 2) return undefined;

  const first = pts[0];
  const last = pts[pts.length - 1];
  const spanMs = last.t - first.t;
  if (spanMs < BURN_MIN_SPAN_MS) return undefined;

  const peak = pts.reduce((m, p) => Math.max(m, p[key] as number), -Infinity);
  const hours = spanMs / 3_600_000;
  const ratePerHour = (peak - (first[key] as number)) / hours;
  const est: BurnEstimate = { ratePerHour };

  if (ratePerHour > 0 && current < 100) {
    const hitMs = nowMs + ((100 - current) / ratePerHour) * 3_600_000;
    if (!Number.isFinite(resetsAtMs) || hitMs < resetsAtMs) {
      est.hitsLimitAt = new Date(hitMs).toISOString();
    }
  }
  return est;
}

// --- Sample history (<config dir>/cco-hud-usage-history.json) ---

function updateHistory(limits: UsageLimits, nowMs: number): UsageSample[] {
  let samples = loadHistory();
  samples = samples.filter((s) => nowMs - s.t <= HISTORY_RETENTION_MS);

  const last = samples[samples.length - 1];
  const hasData = limits.five_hour !== undefined || limits.seven_day !== undefined;
  if (hasData && (!last || nowMs - last.t >= SAMPLE_MIN_INTERVAL_MS)) {
    const sample: UsageSample = { t: nowMs };
    if (limits.five_hour) sample.five_hour = limits.five_hour.utilization;
    if (limits.seven_day) sample.seven_day = limits.seven_day.utilization;
    samples.push(sample);
    saveHistory(samples);
  }
  return samples;
}

function loadHistory(): UsageSample[] {
  try {
    const raw = JSON.parse(fs.readFileSync(historyFile(), 'utf-8'));
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (s): s is UsageSample => s && typeof s.t === 'number' && Number.isFinite(s.t),
    );
  } catch {
    return [];
  }
}

function saveHistory(samples: UsageSample[]): void {
  try {
    const file = historyFile();
    const dir = path.dirname(file);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(samples), { mode: 0o600 });
    fs.renameSync(tmp, file);
    cleanStaleTmp(dir);
  } catch (e) {
    debugError('usage history write', e);
  }
}

/** A process killed mid-write leaves `cco-hud-*.tmp` behind; sweep old ones (runs ≤ 1/min) */
function cleanStaleTmp(dir: string): void {
  const now = Date.now();
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith('cco-hud-') || !name.endsWith('.tmp')) continue;
    try {
      const p = path.join(dir, name);
      if (now - fs.statSync(p).mtimeMs > TMP_MAX_AGE_MS) fs.unlinkSync(p);
    } catch {
      /* raced with another process */
    }
  }
}
