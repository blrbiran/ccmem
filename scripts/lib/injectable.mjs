import { notRetrievalOnlySql } from './retrieval-only.mjs';

// #585: "injectable" was written out three times — twice in injection-cache.mjs (the global and project cache writers)
// and once in stable-section.mjs (the reader that turns cached member_ids back into rows). The reader's copy omitted the
// retrieval-only term, so an Orca correction that reached a cache by any path stayed injectable after the writers would
// have dropped it. The tester measured the gap and could inject a row the writer excludes. One predicate now, used by
// all three, so a fourth caller cannot copy two thirds of it.
//
// `alias` is the memories table alias ('' when there is none). A caller that adds a term here changes what every
// injection path admits at once — which is the point.
const TERMS = [
  "status = 'active'",
  "decay_status IN ('active', 'probation')",
];

const visibleTerms = (prefix) => [
  ...TERMS.map((term) => `AND ${prefix}${term}`),
  `AND (${prefix}expires_at IS NULL OR ${prefix}expires_at > (strftime('%s','now') * 1000))`
];

/** What a prompt may be given: live and unexpired. The caller adds the scope. */
export const RETRIEVABLE_WHERE = visibleTerms('').join('\n       ');

/** What may be injected unasked: the same, without retrieval-only rows. */
export function injectableWhere(alias = '') {
  const prefix = alias ? `${alias}.` : '';
  return [...visibleTerms(prefix), `AND ${notRetrievalOnlySql(alias)}`].join('\n       ');
}

/** The same predicate for a bare `id IN (…)` reader, whose columns need no alias. */
export const INJECTABLE_WHERE = injectableWhere();

/**
 * What a window is given at its start, before anything is asked: this project's rules, and the global rows a person pinned
 * or saved. A global row a model inferred waits for a prompt that matches it (session-scoped recall spec, Correction
 * 2026-12-26: at the start 9 of 1,129 judged deliveries were used, on a match 585 of 4,670).
 * The cache writers and the reader both apply it, so a row that loses its pin leaves at once.
 */
export const STANDING_WHERE = `${INJECTABLE_WHERE}
       AND (scope = 'project' OR pinned = 1 OR source = 'user_explicit')`;
