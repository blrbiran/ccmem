export function recencyFactor(daysSinceTouched, halfLifeDays) {
  return Math.pow(0.5, daysSinceTouched / halfLifeDays);
}

export function effectiveHalfLifeDays(mem) {
  if (mem?.temporal_type === 'permanent') {
    return Number.POSITIVE_INFINITY;
  }

  const halfLife = Number(mem?.half_life_days ?? 60);
  return Number.isFinite(halfLife) && halfLife > 0 ? halfLife : 60;
}

export function computePriority(mem) {
  const base = {
    rule: 1.8,
    fact: 1.2,
    episode: 0.8,
    consolidated: Math.min(1.5 + (0.2 * Number(mem?.consolidation_depth ?? 0)), 2.5)
  }[mem?.type] ?? 1.0;

  const lastTouchedAt = Number(mem?.last_touched_at ?? Date.now());
  const daysSinceTouched = Math.max(0, (Date.now() - lastTouchedAt) / 86400000);
  const trustScore = Number(mem?.trust_score ?? 0);

  // #570: no helpful/unhelpful factor -- those counters are frozen regex noise; trust is derived (trust.mjs).
  return base
    * recencyFactor(daysSinceTouched, effectiveHalfLifeDays(mem))
    * Math.max(trustScore, 0.2);
}
