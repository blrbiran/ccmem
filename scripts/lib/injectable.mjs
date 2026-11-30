import { notRetrievalOnlySql } from './retrieval-only.mjs';

// #585: "injectable" was written out three times — twice in injection-cache.mjs (the global and project cache writers)
// and once in context-file.mjs (the reader that turns cached member_ids back into rows). The reader's copy omitted the
// retrieval-only term, so an Orca correction that reached a cache by any path stayed injectable after the writers would
// have dropped it. The tester measured the gap and could inject a row the writer excludes. One predicate now, used by
// all three, so a fourth caller cannot copy two thirds of it.
//
// `alias` is the memories table alias ('' when there is none). A caller that adds a term here changes what every
// injection path admits at once — which is the point.
const TERMS = [
  "status = 'active'",
  "decay_status IN ('active', 'probation')",
  // #568: an expired row is never injected -- not until the next maintenance pass archives it, and not from a cache that
  // still names it. The term is a literal, not a bound parameter: the writers bind zero or one positional value and the
  // reader binds one, so a named/late `?` here would either drop every dated row (an unbound named param compares NULL) or
  // break the zero-argument call. It carries no leading identifier on purpose: the alias prefixer below rewrites only the
  // first word, which would half-qualify a two-column term.
  "(expires_at IS NULL OR expires_at > (strftime('%s','now') * 1000))",
];

/** The WHERE fragment that decides whether a memories row may be injected into a session's stable section. */
export function injectableWhere(alias = '') {
  const prefix = alias ? `${alias}.` : '';
  const own = TERMS.map((term) => `AND ${term.replace(/^(\w+)/, (_m, column) => `${prefix}${column}`)}`);
  return [...own, `AND ${notRetrievalOnlySql(alias)}`].join('\n       ');
}

/** The same predicate for a bare `id IN (…)` reader, whose columns need no alias. */
export const INJECTABLE_WHERE = injectableWhere();