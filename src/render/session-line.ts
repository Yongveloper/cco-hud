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

  const cost = renderCost(ctx);
  if (cost) parts.push(cost);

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
  const model = colorize(shortenModelName(ctx.stdin.model.display_name), COLORS.cyan);
  const badges = ctx.config.display?.showBadges !== false && ctx.trim < TRIM.BADGES ? renderBadges(ctx, t) : [];
  const group = [model, ...badges].join(' ');
  if (!ctx.planKnown || ctx.config.display?.showPlan === false) return group;
  return colorize(PLAN_LABEL[ctx.plan], COLORS.magenta) + SEP + group;
}

function renderBadges(ctx: RenderContext, t: Translations): string[] {
  const { stdin } = ctx;
  const badges: string[] = [];

  if (stdin.effort?.level) {
    const abbr = EFFORT_ABBR[stdin.effort.level] ?? stdin.effort.level.slice(0, 2).toUpperCase();
    // Same cyan as the model: `Opus 5.5 (H)` reads as one unit
    badges.push(colorize(`(${abbr})`, COLORS.cyan));
  }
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

function resolveContextPercent(ctx: RenderContext): { percent: number; used: number } | null {
  const cw = ctx.stdin.context_window;
  const usage = cw.current_usage;
  const used = usage
    ? usage.input_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens
    : 0;

  if (cw.used_percentage != null) {
    return { percent: Math.min(100, Math.round(cw.used_percentage)), used };
  }
  if (usage && cw.context_window_size > 0) {
    return { percent: Math.min(100, Math.round((used / cw.context_window_size) * 100)), used };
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
  const relaxed = limit.is_active !== true && limit.utilization < COLOR_THRESHOLD_WARNING;
  return ` ${relaxed ? dim(`(${text})`) : `(${text})`}`;
}

function renderBurnWarning(hitsLimitAt: string | undefined, ctx: RenderContext, t: Translations): string {
  if (!hitsLimitAt) return '';
  const eta = formatTimeRemaining(hitsLimitAt, t, ctx.now);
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
    items.push(text);
  }

  if (ctx.trim < TRIM.SCOPED) {
    if (seven_day_sonnet) items.push(renderLimit(t.labels['7d_sonnet'], seven_day_sonnet));
    if (seven_day_scoped) items.push(renderLimit(seven_day_scoped.model, seven_day_scoped));
  }

  if (items.length === 0) return null;
  return items.join(SEP_INNER) + renderBurnWarning(limits.burn?.seven_day?.hitsLimitAt, ctx, t);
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

// --- cost -----------------------------------------------------------------

function formatCostUsd(cost: number): string {
  if (cost >= 100) return `$${Math.round(cost)}`;
  if (cost >= 10) return `$${cost.toFixed(1)}`;
  return `$${cost.toFixed(2)}`;
}

function renderCost(ctx: RenderContext): string | null {
  if (ctx.plan === 'enterprise') return null; // already shown in place of limits
  if (ctx.config.display?.showCost === false || ctx.trim >= TRIM.COST) return null;
  return dim(formatCostUsd(ctx.stdin.cost.total_cost_usd));
}
