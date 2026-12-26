import { cmdResurrect } from '../../cmd/resurrect.mjs';
import { createStdinLineReader, formatAgeDays } from '../text.mjs';

/** What an empty review prints, and the actions a finished one counts. */
const SUMMARIES = {
  quarantined: { empty: 'no quarantined memories' },
  revalidation: { empty: 'no revalidation flags pending', counts: ['keep', 'forget', 'quarantine'] }
};

export async function resurrect(intent, { openStore }) {
  const readLine = createStdinLineReader();
  const result = await cmdResurrect(openStore(), {
    cwd: process.cwd(),
    limit: intent.limit,
    days: intent.days,
    quarantined: intent.quarantined,
    revalidation: intent.revalidation,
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

/** Prints one item and its choices, for the mode that is being reviewed. */
function ask(intent, row) {
  if (intent.revalidation) {
    process.stdout.write(
      `[m${row.id}] ${row.type}|${row.scope} trust=${Number(row.trust_score ?? 0).toFixed(2)}${Number(row.pinned ?? 0) === 1 ? ' ★pinned' : ''}\n` +
      `  flagged ${formatAgeDays(row.flag_ts)} — ${row.trigger_pattern ?? 'unknown pattern'}\n` +
      `  flag reason: ${row.flag_reason ?? 'unknown'}\n` +
      `  content: ${row.content}\n` +
      '  [k]eep / [f]orget / [q]uarantine / [s]kip: '
    );
  } else {
    process.stdout.write(
      `[m${row.id}] ${row.type}|${row.scope} trust=${Number(row.trust_score ?? 0).toFixed(2)} quarantined ${formatAgeDays(row.quarantined_at)}\n` +
      `  reason: ${row.reason ?? 'unknown'}\n` +
      `  ${row.content}\n` +
      '  [k]eep / [f]orget / [s]kip: '
    );
  }
}
