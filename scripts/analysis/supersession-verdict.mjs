#!/usr/bin/env node
/**
 * The apply criterion for the contradiction auto-resolver (spec 2026-12-02-fact-supersession-design.md, Revision 1
 * §R1.8). Shadow mode records what `apply` would retire; this decides, by code, whether that record is good enough.
 *
 *   --db <file> --dump              every shadow decision with both contents, one JSON per line (read-only open)
 *   --db <file> --labels <file>     the verdict over an independent judge's labels, one {alert_id, label} per line,
 *                                   label: correct | wrong | lost
 *
 * Exit 0 only if every label names a shadow decision, n >= MIN_LABELS, lost = 0 and correct / n >= MIN_PRECISION;
 * exit 1 otherwise; exit 2 on bad input. Exit 0 means the agent may set contradiction.auto_resolve.mode = apply.
 *
 * Usage: node --experimental-sqlite scripts/analysis/supersession-verdict.mjs --db <file> (--dump | --labels <file>)
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

export const MIN_LABELS = 40;
export const MIN_PRECISION = 0.95;
const LABELS = new Set(['correct', 'wrong', 'lost']);

export class VerdictInputError extends Error {}

export function shadowDecisions(db) {
  return db.prepare(
    `SELECT a.id AS audit_id, a.ts, a.details,
            r.content AS replaced_content, n.content AS replacement_content
     FROM audit_log a
     LEFT JOIN memories r ON r.id = json_extract(a.details, '$.replaced_id')
     LEFT JOIN memories n ON n.id = json_extract(a.details, '$.replacement_id')
     WHERE a.action = 'contradiction_auto_resolve_shadow'
     ORDER BY a.id`
  ).all().map((row) => ({ ...JSON.parse(row.details), ts: row.ts, replaced_content: row.replaced_content, replacement_content: row.replacement_content }));
}

/** Pure: labels (parsed) against the alert ids that have a shadow decision. */
export function supersessionVerdict(labels, decisionAlertIds) {
  const known = new Set(decisionAlertIds.map(Number));
  const seen = new Set();
  for (const item of labels) {
    if (!known.has(Number(item?.alert_id))) {
      throw new VerdictInputError(`label names alert ${item?.alert_id}, which has no shadow decision`);
    }
    if (!LABELS.has(item.label)) {
      throw new VerdictInputError(`alert ${item.alert_id}: label must be correct | wrong | lost, got ${JSON.stringify(item.label)}`);
    }
    if (seen.has(Number(item.alert_id))) {
      throw new VerdictInputError(`alert ${item.alert_id} is labelled twice`);
    }
    seen.add(Number(item.alert_id));
  }
  const n = labels.length;
  const count = (label) => labels.filter((item) => item.label === label).length;
  const correct = count('correct');
  const lost = count('lost');
  const precision = n ? correct / n : 0;
  const qualifies = n >= MIN_LABELS && lost === 0 && precision >= MIN_PRECISION;
  return { n, correct, wrong: count('wrong'), lost, precision, min_labels: MIN_LABELS, min_precision: MIN_PRECISION, qualifies };
}

async function main() {
  const value = (name) => {
    const at = process.argv.indexOf(`--${name}`);
    return at >= 0 ? process.argv[at + 1] : undefined;
  };
  const dbPath = value('db');
  if (!dbPath || (!process.argv.includes('--dump') && !value('labels'))) {
    process.stderr.write('usage: supersession-verdict.mjs --db <file> (--dump | --labels <file>)\n');
    return 2;
  }
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const decisions = shadowDecisions(db);
    if (process.argv.includes('--dump')) {
      for (const decision of decisions) process.stdout.write(`${JSON.stringify(decision)}\n`);
      process.stderr.write(`shadow decisions: ${decisions.length}\n`);
      return 0;
    }
    const labels = readFileSync(value('labels'), 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
    const verdict = supersessionVerdict(labels, decisions.map((decision) => decision.alert_id));
    process.stdout.write(`${JSON.stringify({ shadow_decisions: decisions.length, ...verdict })}\n`);
    return verdict.qualifies ? 0 : 1;
  } catch (error) {
    if (error instanceof VerdictInputError || error instanceof SyntaxError) {
      process.stderr.write(`supersession-verdict: ${error.message}\n`);
      return 2;
    }
    throw error;
  } finally {
    db.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  process.exitCode = await main();
}
