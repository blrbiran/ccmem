const HALF_LIFE_DAYS = 60;

function recencyFactor(mem) {
  if (mem?.temporal_type === 'permanent') return 1;
  const daysSinceTouched = Math.max(0, (Date.now() - Number(mem?.last_touched_at ?? Date.now())) / 86400000);
  return Math.pow(0.5, daysSinceTouched / HALF_LIFE_DAYS);
}

export function computePriority(mem) {
  const base = {
    rule: 1.8,
    fact: 1.2,
    episode: 0.8,
    consolidated: Math.min(1.5 + (0.2 * Number(mem?.consolidation_depth ?? 0)), 2.5)
  }[mem?.type] ?? 1.0;

  const trustScore = Number(mem?.trust_score ?? 0);

  // #570: no helpful/unhelpful factor -- those counters are frozen regex noise; trust is derived (trust.mjs).
  return base
    * recencyFactor(mem)
    * Math.max(trustScore, 0.2);
}
