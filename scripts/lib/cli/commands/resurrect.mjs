import { cmdResurrect } from '../../cmd/resurrect.mjs';
import { createStdinLineReader, formatAgeDays } from '../text.mjs';

/** What an empty review prints, and the actions a finished one counts. */
const SUMMARIES = {
  quarantined: { empty: 'no quarantined memories' },
  alerts: { empty: 'no pending cross-scope alerts', counts: ['keep_global', 'keep_project', 'keep_both', 'forget_both'] },
  revalidation: { empty: 'no revalidation flags pending', counts: ['keep', 'forget', 'quarantine'] },
  contradictions: { empty: 'no contradictions detected', counts: ['keep_a', 'keep_b', 'keep_both', 'merged'] },
  promote_candidates: { empty: 'no cross-project patterns detected', counts: ['promote', 'dismiss', 'blocked'] }
};

export async function resurrect(intent, { openStore }) {
  const readLine = createStdinLineReader();
  const result = await cmdResurrect(openStore(), {
    cwd: process.cwd(),
    limit: intent.limit,
    days: intent.days,
    quarantined: intent.quarantined,
    alerts: intent.alerts,
    revalidation: intent.revalidation,
    contradictions: intent.contradictions,
    promoteCandidates: intent['promote-candidates'],
    all: intent.all,
    merge: (_row, outcome) => confirmMerge(outcome, readLine),
    decide(row) {
      ask(intent, row);
      return readLine();
    }
  });

  const tally = (action) => result.items.filter((item) => item.action === action).length;
  const { empty, counts } = SUMMARIES[result.mode];
  if (!result.items.length) {
    process.stdout.write(`ccmem: ${empty}\n`);
  } else if (counts) {
    process.stdout.write(`ccmem: ${result.mode} ${counts.map((action) => `${action}=${tally(action)}`).join(' ')} skipped=${tally('skip')}\n`);
  } else {
    process.stdout.write(`ccmem: resurrected ${tally('keep')}, archived ${tally('forget')}, skipped ${tally('skip')}\n`);
  }
}

function confirmMerge(outcome, readLine) {
  process.stdout.write('  merging via LLM...\n');
  if (!outcome?.merge_possible) {
    if (outcome?.error) {
      process.stderr.write(`ccmem: merge failed (${outcome.error}) — try a/b/B instead\n`);
    } else {
      process.stdout.write(`  LLM says merge not possible: ${outcome?.reason ?? 'unknown'}\n`);
      process.stdout.write('  Falling back to a/b/B/s menu.\n');
    }
    return { action: 'skip' };
  }
  process.stdout.write(`  Merged: "${outcome.merged_content}"\n`);
  process.stdout.write('  Accept? [y/N]: ');
  const confirm = readLine().trim().toLowerCase();
  if (confirm !== 'y') {
    process.stdout.write('  cancelled — alert not acknowledged\n');
    return { action: 'skip' };
  }
  return { action: 'merged' };
}

/** Prints one item and its choices, for the mode that is being reviewed. */
function ask(intent, row) {
  if (intent.alerts) {
    process.stdout.write(
      `[alert#${row.id}] similarity=${Number(row.similarity ?? 0).toFixed(2)} detected ${formatAgeDays(row.detected_at)}\n` +
      `  GLOBAL  [m${row.global_mem_id}] ${row.global_type} trust=${Number(row.global_trust_score ?? 0).toFixed(2)} ${row.global_content ?? ''}\n` +
      `  PROJECT [m${row.project_mem_id}] ${row.project_type} trust=${Number(row.project_trust_score ?? 0).toFixed(2)} (${row.project_key}) ${row.project_content ?? ''}\n` +
      `  evidence: ${row.evidence ?? ''}\n` +
      '  [G]keep-global / [P]keep-project / [B]keep-both / [X]forget-both / [s]kip: '
    );
  } else if (intent.revalidation) {
    process.stdout.write(
      `[m${row.id}] ${row.type}|${row.scope} trust=${Number(row.trust_score ?? 0).toFixed(2)}${Number(row.pinned ?? 0) === 1 ? ' ★pinned' : ''}\n` +
      `  flagged ${formatAgeDays(row.flag_ts)} — ${row.trigger_pattern ?? 'unknown pattern'}\n` +
      `  flag reason: ${row.flag_reason ?? 'unknown'}\n` +
      `  content: ${row.content}\n` +
      '  [k]eep / [f]orget / [q]uarantine / [s]kip: '
    );
  } else if (intent.contradictions) {
    const reason = (() => {
      try {
        return JSON.parse(row.evidence ?? '{}')?.llm_reason ?? '';
      } catch {
        return '';
      }
    })();
    process.stdout.write(
      `[alert#${row.id}] cosine=${Number(row.cosine_similarity ?? 0).toFixed(2)} detected ${formatAgeDays(row.detected_at)}\n` +
      `  A [m${row.mem_id_a}] ${row.type_a} trust=${Number(row.trust_a ?? 0).toFixed(2)}\n` +
      `    ${row.content_a ?? ''}\n` +
      `  B [m${row.mem_id_b}] ${row.type_b} trust=${Number(row.trust_b ?? 0).toFixed(2)}\n` +
      `    ${row.content_b ?? ''}\n` +
      `${reason ? `  reason: ${reason}\n` : ''}` +
      '  [a]keep-A / [b]keep-B / [B]keep-both / [m]merge / [s]kip: '
    );
  } else if (intent.quarantined) {
    process.stdout.write(
      `[m${row.id}] ${row.type}|${row.scope} trust=${Number(row.trust_score ?? 0).toFixed(2)} quarantined ${formatAgeDays(row.quarantined_at)}\n` +
      `  reason: ${row.reason ?? 'unknown'}\n` +
      `  ${row.content}\n` +
      '  [k]eep / [f]orget / [s]kip: '
    );
  } else {
    process.stdout.write(
      `[candidate#${row.candidate_id}] detected ${formatAgeDays(row.detected_at)}\n` +
      `  [m${row.mem_id}] ${row.type}|project:${row.project_key} trust=${Number(row.trust_score ?? 0).toFixed(2)}\n` +
      `    ${String(row.content ?? '').slice(0, 100)}\n` +
      `  Similar in ${Array.isArray(row.similar) ? row.similar.length : 0} other project(s):\n`
    );
    for (const similar of (row.similar ?? []).slice(0, 5)) {
      process.stdout.write(
        `    project:${similar.project_key} [m${similar.mem_id}] cosine=${Number(similar.cosine ?? 0).toFixed(3)}\n`
      );
    }
    process.stdout.write('  [p]romote to global / [d]ismiss / [s]kip: ');
  }
}
