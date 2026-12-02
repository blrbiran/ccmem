# Plan: contradiction audit order (spec 2026-12-02-contradiction-audit-order-design.md, Revision 1 + R1.6)

Written 2026-12-02 by the implementing subagent of Orca session 9dc99821, on `fix/audit-and-small-batch`.
No migration; no default changes (threshold 0.7, cap 700). Production config and data are not touched.

1. `contradiction-audit.mjs`: replace the positional cursor with per-scope marks + members/entered + retry list in the
   same `config_kv` row; hot (14-day `recent_injections`) owners first; batches never mix scopes; run record gains
   `hot_ids`, `hot_calls`, `retry_dropped`, `pairs_pending`. Tests: R1.5 #1–#7 in
   `tests/integration/contradiction-audit-order.test.mjs`; the W3 assertion of
   `contradiction-audit-batch-failure.test.mjs` becomes "nothing re-sent; a new memory's pairs are".
2. Mutations in a `git clone --local` copy under `/private/tmp`; targeted test files, then the full gate.
