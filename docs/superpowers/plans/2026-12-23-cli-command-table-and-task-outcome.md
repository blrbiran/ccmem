# Plan: one CLI command table; a stored task outcome

Spec: `docs/superpowers/specs/2026-12-23-cli-command-table-and-task-outcome-design.md` (Revision 1 wins). Session `df795fb6`, 2026-12-23.
Two branches from the same commit; Part B lands first because it is small, then Part A rebases on it.

## Part B (`feat/1223-task-outcome`)

1. Tests of spec B5, red at the base.
2. `isAdditiveMigration` learns the new-column UPDATE (R9) with negative tests.
3. Migration 027: column, backfill, rollback steps in its header; agreement test against the old classifier's rules on fixtures.
4. Writers: `loop.mjs` settlements in one transaction with the retry (R11, R12), `reclaimOrphanedTasks`, skips as values.
5. Readers move to the column; the text classifier is deleted (R13 to R19).
6. Readouts, README, AGENTS.md table if a write path changed.

## Part A (`feat/1223-cli-table`)

1. Characterization tests over the inventory below and spec A4 / R6, green at the base.
2. Registry, dispatcher, generated help, `parseIntent` additions (R1 to R5).
3. Write commands, then read commands; delete the old chain, `isReadOnlyVerb` and the help literal.
4. The registry walk; README and command docs; the two tests of R8.

## Inventory (today' in l and 'agent-message' in l:
      def walk(o):
          global t
          if isinstance(o,str) and '## Inventory (today' in o and '
