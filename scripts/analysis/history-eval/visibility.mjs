/**
 * When was each memory retrievable? (spec: ccmem_paper 2026-12-23-historical-replay-evaluation-design.md §6.1-6.2)
 *
 * Pure: rows + audit rows + recorded deliveries in, half-open [from, to) intervals out. A population switches one
 * governance stage off by ignoring its exits (and, for merge/abstract, its products); nothing else changes.
 */
const QUARANTINE_IN = new Set(['security_quarantine_in', 'revalidation_quarantine_in']);

const parse = (text, fallback) => {
  try { return JSON.parse(text) ?? fallback; } catch { return fallback; }
};

// Hidden spans per memory: at most one is open (to === Infinity) at a time.
const isOpen = (spans, id) => spans.get(id)?.at(-1)?.to === Infinity;
const open = (spans, id, ts) => { if (!isOpen(spans, id)) spans.set(id, [...(spans.get(id) ?? []), { from: ts, to: Infinity }]); };
const close = (spans, id, ts) => { if (isOpen(spans, id)) spans.get(id).at(-1).to = ts; };

export function deriveFacts({ rows, audits, deliveries, frozenAt, archiveWaitMs }) {
  const byId = new Map(rows.map((row) => [Number(row.id), row]));
  const supersededAt = new Map(); // id -> { ts, product, versioned }
  const products = new Map(); // versioned merge product -> its source ids
  const expiredAudit = new Set();
  // Judged stale before they expired: expiry overwrote the earlier time, so they stay visible until their date.
  const staleBeforeExpiry = new Set();
  const quarantine = new Map(); // id -> [{ from, to }]
  const flagged = new Map(); // id -> [{ from, to }], the recorded verdicts of the automatic lifecycle batches
  const reverted = new Map();
  let expiryLiveAt = Infinity;

  for (const audit of [...audits].sort((a, b) => a.ts - b.ts)) {
    const ids = parse(audit.affected_ids, []).map(Number);
    if (audit.action === 'synthesis_dedup_merged') {
      const details = parse(audit.details, {});
      const sources = (details.superseded_ids ?? []).map(Number);
      const versioned = details.version !== undefined;
      if (versioned) products.set(ids[0], sources);
      for (const id of sources) supersededAt.set(id, { ts: audit.ts, versioned });
    } else if (audit.action === 'memory_expired') {
      expiryLiveAt = Math.min(expiryLiveAt, audit.ts);
      const stale = parse(audit.details, {}).previous_decay_status === 'candidate_expire';
      for (const id of ids) { expiredAudit.add(id); if (stale && !isOpen(flagged, id)) staleBeforeExpiry.add(id); }
    } else if (QUARANTINE_IN.has(audit.action)) {
      for (const id of ids) open(quarantine, id, audit.ts);
    } else if (audit.action === 'security_quarantine_released') {
      for (const id of ids) close(quarantine, id, audit.ts);
    } else if (audit.action === 'lifecycle_flagged') {
      for (const id of ids) open(flagged, id, audit.ts);
    } else if (audit.action === 'lifecycle_reverted' || audit.action === 'memory_unarchived') {
      // Undoing only the archive step leaves the row flagged, so still hidden.
      if (['active', 'probation'].includes(parse(audit.details, {}).lifecycle?.to)) for (const id of ids) close(flagged, id, audit.ts);
    } else if (audit.action === 'trust_floor_archive_reverted') {
      for (const id of ids) reverted.set(id, audit.ts);
    }
  }

  const approximate = new Set();
  const lastDelivery = new Map();
  for (const { id, ts } of deliveries) {
    if (reverted.has(id) && ts < reverted.get(id)) lastDelivery.set(id, Math.max(lastDelivery.get(id) ?? 0, ts));
  }
  const gaps = new Map();
  for (const [id, to] of reverted) {
    approximate.add(id);
    // Visible at the delivery itself, hidden from the next instant.
    gaps.set(id, { from: (lastDelivery.get(id) ?? byId.get(id)?.created_at ?? 0) + 1, to });
  }

  const agedAt = new Map();
  const archivedAt = new Map(); // archived without a record of when it was marked: that was `archiveWaitMs` earlier, or later
  const age = (id, ts) => agedAt.set(id, Math.min(agedAt.get(id) ?? Infinity, ts));
  for (const [id, row] of byId) {
    if (row.expires_at != null) {
      const at = Math.max(Number(row.expires_at), expiryLiveAt);
      if (at <= frozenAt) age(id, at);
    }
    if (row.decay_status === 'candidate_expire') age(id, Number(row.updated_at));
    if (row.decay_status === 'archived' && !expiredAudit.has(id) && !quarantine.has(id) && !isOpen(flagged, id)) {
      archivedAt.set(id, { likely: Number(row.updated_at) - archiveWaitMs, latest: Number(row.updated_at) });
      approximate.add(id);
    }
  }

  const leavesOf = (id) => (products.has(id) ? products.get(id).flatMap(leavesOf) : [id]);
  const isAbstract = (id) => byId.get(id)?.source === 'cron_consolidated';
  const abstract = new Set();
  let mixedProducts = 0;
  for (const id of byId.keys()) {
    const leaves = leavesOf(id);
    if (leaves.every(isAbstract)) abstract.add(id);
    else if (products.has(id) && leaves.some(isAbstract)) mixedProducts += 1;
  }
  return { byId, supersededAt, products, quarantine, flagged, gaps, agedAt, archivedAt, abstract, approximate, staleBeforeExpiry, mixedProducts, leavesOf, expiryLiveAt };
}

/**
 * `population`: `{ merge, abstract, aging }`, each true (the stage happened) unless set to false. `latest` moves every
 * approximated exit to the last moment it can have happened, to show how much the approximation can matter.
 */
export function intervalsFor(facts, { merge = true, abstract = true, aging = true, latest = false } = {}) {
  const out = new Map();
  for (const [id, row] of facts.byId) {
    if (!merge && facts.products.has(id)) continue;
    if (!abstract && facts.abstract.has(id)) continue;
    let end = Infinity;
    const superseded = facts.supersededAt.get(id);
    if (superseded && (merge || !superseded.versioned)) end = Math.min(end, superseded.ts);
    if (aging && facts.agedAt.has(id)) end = Math.min(end, facts.agedAt.get(id));
    if (aging && facts.archivedAt.has(id)) end = Math.min(end, facts.archivedAt.get(id)[latest ? 'latest' : 'likely']);
    let spans = [{ from: Number(row.created_at), to: end }];
    for (const gap of [...(facts.quarantine.get(id) ?? []), ...(aging ? facts.flagged.get(id) ?? [] : []), ...(facts.gaps.has(id) && !latest ? [facts.gaps.get(id)] : [])]) {
      spans = spans.flatMap((span) => [{ from: span.from, to: Math.min(span.to, gap.from) }, { from: Math.max(span.from, gap.to), to: span.to }]);
    }
    spans = spans.filter((span) => span.from < span.to);
    if (spans.length) out.set(id, spans);
  }
  return out;
}

export function visibleAt(intervals, id, ts) {
  return (intervals.get(id) ?? []).some((span) => span.from <= ts && ts < span.to);
}
