import type { Plan, RateLimitInfo, RenderContext, Translations } from '../types.js';
import {
  COLORS,
  RESET,
  BOLD,
  SEP,
  SEP_INNER,
  colorize,
  dim,
  getColorForPercent,
  renderProgressBar,
} from '../utils/colors.js';
import {
  formatTokens,
  formatTimeRemaining,
  formatDaysRemaining,
  formatCostUsd,
  formatResetDay,
  shortenModelName,
} from '../utils/formatters.js';
import {
  CONTEXT_HIGH_THRESHOLD,
  CONTEXT_WARN_THRESHOLD,
  CONTEXT_DANGER_THRESHOLD,
  CACHE_WARN_THRESHOLD,
  PROGRESS_BAR_WIDTH,
  PROGRESS_BAR_WIDTH_COMPACT,
  TRIM,
  COLOR_THRESHOLD_WARNING,
} from '../constants.js';

export function renderSessionLine(ctx: RenderContext, t: Translations): string {
  const parts: string[] = [];

  parts.push(renderModelGroup(ctx, t));

  const context = renderContextGroup(ctx, t);
  if (!context) {
    parts.push(dim(t.errors.no_context));
    return parts.join(SEP);
  }
  parts.push(context);

  parts.push(...renderRateLimitGroups(ctx, t));

  return parts.join(SEP);
}

// --- model + badges -------------------------------------------------------

/** Effort as a model qualifier: `Opus 5.5 (H)` */
const EFFORT_ABBR: Record<string, string> = {
  low: 'L',
  medium: 'M',
  high: 'H',
  xhigh: 'XH',
  max: 'MAX',
};

const PLAN_LABEL: Record<Plan, string> = {
  pro: 'Pro',
  max: 'Max',
  ultra: 'Ultra',
  team: 'Team',
  enterprise: 'Ent',
};

/** `Ultra │ Fable 5.1 (H)` — plan first so the account in use is obvious when switching */
function renderModelGroup(ctx: RenderContext, t: Translations): string {
  const showBadges = ctx.config.display?.showBadges !== false;
  const items = [colorize(shortenModelName(ctx.stdin.model.display_name), COLORS.cyan)];
  // Effort is part of the model (`Opus 5.5 (H)`), so it outlives the other badges when narrow
  const effort = showBadges && ctx.trim < TRIM.EFFORT ? renderEffort(ctx) : null;
  if (effort) items.push(effort);
  if (showBadges && ctx.trim < TRIM.BADGES) items.push(...renderBadges(ctx, t));
  const group = items.join(' ');
  if (!ctx.planKnown || ctx.config.display?.showPlan === false) return group;
  return colorize(PLAN_LABEL[ctx.plan], COLORS.magenta) + SEP + group;
}

function renderEffort(ctx: RenderContext): string | null {
  const level = ctx.stdin.effort?.level;
  if (!level) return null;
  const abbr = EFFORT_ABBR[level] ?? level.slice(0, 2).toUpperCase();
  // Same cyan as the model: `Opus 5.5 (H)` reads as one unit
  return colorize(`(${abbr})`, COLORS.cyan);
}

function renderBadges(ctx: RenderContext, t: Translations): string[] {
  const { stdin } = ctx;
  const badges: string[] = [];

  if (stdin.fast_mode) badges.push(dim('fast'));
  if (stdin.thinking?.enabled) badges.push(dim('θ'));
  if (stdin.prompt_cache?.hit_ratio != null) {
    const pct = Math.round(stdin.prompt_cache.hit_ratio * 100);
    const color = pct < CACHE_WARN_THRESHOLD ? COLORS.yellow : COLORS.dim;
    badges.push(colorize(`${t.labels.cache} ${pct}%`, color));
  }
  return badges;
}

// --- context --------------------------------------------------------------

/**
 * Context fill against the model's real window: `215K/1M` → 22%.
 * Not `used_percentage`: since Claude Code 2.1.336 it is relative to the auto-compact
 * window (400K by default on 1M models), so it disagreed with the token count shown.
 * It stays only as a fallback when no token counts are sent.
 */
function resolveContextPercent(ctx: RenderContext): { percent: number; used: number } | null {
  const cw = ctx.stdin.context_window;
  const usage = cw.current_usage;
  const used = usage
    ? usage.input_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens
    : (cw.total_input_tokens ?? 0);

  if (used > 0 && cw.context_window_size > 0) {
    return { percent: Math.min(100, Math.round((used / cw.context_window_size) * 100)), used };
  }
  if (cw.used_percentage != null) {
    return { percent: Math.min(100, Math.round(cw.used_percentage)), used };
  }
  return null;
}

function renderContextGroup(ctx: RenderContext, _t: Translations): string | null {
  const resolved = resolveContextPercent(ctx);
  if (!resolved) return null;
  const { percent, used } = resolved;
  const cw = ctx.stdin.context_window;

  const danger = percent >= CONTEXT_DANGER_THRESHOLD;
  const color = getColorForPercent(percent);
  const textColor = danger ? COLORS.red : COLORS.dim;
  const width = ctx.trim >= TRIM.BAR ? PROGRESS_BAR_WIDTH_COMPACT : PROGRESS_BAR_WIDTH;

  const items: string[] = [renderProgressBar(percent, width, color), colorize(`${percent}%`, color)];

  if (ctx.trim < TRIM.TOKENS) {
    items.push(danger ? colorize(`${formatTokens(used)}/${formatTokens(cw.context_window_size)}`, COLORS.red) : `${formatTokens(used)}/${formatTokens(cw.context_window_size)}`);

    if (
      percent >= CONTEXT_HIGH_THRESHOLD &&
      cw.current_usage &&
      ctx.config.display?.showTokenBreakdown !== false
    ) {
      const u = cw.current_usage;
      const inTok = formatTokens(u.input_tokens);
      const cacheTok = formatTokens(u.cache_creation_input_tokens + u.cache_read_input_tokens);
      items.push(colorize(`(in ${inTok} · cache ${cacheTok})`, textColor));
    }
  }

  if (percent >= CONTEXT_WARN_THRESHOLD) {
    items.push(colorize('⚠ /compact', danger ? COLORS.red : COLORS.yellow));
  }

  return items.join(' ');
}

// --- rate limits ----------------------------------------------------------

function renderPct(limit: RateLimitInfo): string {
  const pct = Math.round(limit.utilization);
  const prefix = limit.is_active === true ? BOLD : '';
  return `${prefix}${getColorForPercent(pct)}${pct}%${RESET}`;
}

/** `label: 27%` — labels in default fg, pct always colored (green/yellow/red) */
function renderLimit(label: string, limit: RateLimitInfo): string {
  return `${label}: ${renderPct(limit)}`;
}

/** ` (49분)` — dimmed while the limit has headroom so the binding one stands out */
function renderReset(text: string, limit: RateLimitInfo): string {
  // Same rounding/threshold as the green pct (getColorForPercent): green ⇔ dimmed reset
  const relaxed = limit.is_active !== true && Math.round(limit.utilization) <= COLOR_THRESHOLD_WARNING;
  return ` ${relaxed ? dim(`(${text})`) : `(${text})`}`;
}

function renderBurnWarning(hitsLimitAt: string | undefined, ctx: RenderContext, t: Translations): string {
  if (!hitsLimitAt) return '';
  const eta = formatDaysRemaining(hitsLimitAt, t, ctx.now); // `2일4시`, or `4시20분` under a day
  return ` ${colorize(`⚠ ${t.labels.limitIn} ${eta}`, COLORS.yellow)}`;
}

function renderFiveHour(limit: RateLimitInfo, ctx: RenderContext, t: Translations): string {
  let text = renderLimit(t.labels['5h'], limit);
  if (limit.resets_at) text += renderReset(formatTimeRemaining(limit.resets_at, t, ctx.now), limit);
  text += renderBurnWarning(ctx.rateLimits?.burn?.five_hour?.hitsLimitAt, ctx, t);
  return text;
}

function renderSevenDay(ctx: RenderContext, t: Translations): string | null {
  const limits = ctx.rateLimits!;
  const { seven_day, seven_day_sonnet, seven_day_scoped } = limits;
  if (!seven_day && !seven_day_sonnet && !seven_day_scoped) return null;

  const items: string[] = [];

  if (seven_day) {
    let text = renderLimit(t.labels['7d'], seven_day);
    if (ctx.trim < TRIM.WEEKLY_RESET && seven_day.resets_at) {
      // `4일23시 · 일 15시` — time left, then when (weekday drops first when narrow)
      let reset = formatDaysRemaining(seven_day.resets_at, t, ctx.now);
      const day = ctx.trim < TRIM.WEEKLY_DAY ? formatResetDay(seven_day.resets_at, t, ctx.now) : null;
      if (day) reset += ` · ${day}`;
      text += renderReset(reset, seven_day);
    }
    // Burn ETA belongs to the 7d item, not after Fable/Sonnet
    text += renderBurnWarning(limits.burn?.seven_day?.hitsLimitAt, ctx, t);
    items.push(text);
  }

  if (ctx.trim < TRIM.SCOPED) {
    if (seven_day_sonnet) items.push(renderLimit(t.labels['7d_sonnet'], seven_day_sonnet));
    if (seven_day_scoped) items.push(renderLimit(seven_day_scoped.model, seven_day_scoped));
  }

  if (items.length === 0) return null;
  return items.join(SEP_INNER);
}

function renderRateLimitGroups(ctx: RenderContext, t: Translations): string[] {
  const limits = ctx.rateLimits;
  const groups: string[] = [];

  if (ctx.plan === 'enterprise') {
    groups.push(`${t.labels.cost}: ${colorize(formatCostUsd(ctx.stdin.cost.total_cost_usd), COLORS.cyan)}`);
    if (limits?.five_hour) groups.push(renderFiveHour(limits.five_hour, ctx, t));
    return groups;
  }

  if (!limits) return [colorize('? limits', COLORS.yellow)];

  if (limits.five_hour) groups.push(renderFiveHour(limits.five_hour, ctx, t));

  const weekly = renderSevenDay(ctx, t);
  if (weekly) groups.push(weekly);

  return groups;
}
