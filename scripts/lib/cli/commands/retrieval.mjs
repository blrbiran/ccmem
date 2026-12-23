import { cmdRecallReport, formatRecallReport } from '../../admin/recall-report.mjs';
import { cmdRetrievalCheck, readCorpus } from '../../admin/retrieval-check.mjs';
import { cmdAdminSemantic } from '../../admin/semantic.mjs';
import { CliError } from '../../cli-intent.mjs';

export async function semantic({ provider }, { openStore, verb }) {
  const result = await cmdAdminSemantic(openStore(), { verb, provider });
  process.stdout.write(
    `ccmem: semantic ${result.status} enabled=${result.enabled} loaded=${result.loaded} provider=${result.provider} embedded=${result.embedded} pending=${result.pending} model=${result.model} dim=${result.dim}${result.reachable === undefined ? '' : ` reachable=${result.reachable}`}${result.health ? ` health=${result.health}` : ''}\n`
  );
}

export function recallReport({ days, top, 'by-agent': byAgent, json }, { openStore }) {
  const report = cmdRecallReport(openStore(), { days, top, byAgent });
  process.stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : formatRecallReport(report));
}

export async function retrievalCheck({ corpus, k }, { openStore }) {
  const items = readCorpus(corpus); // before the store opens
  let result;
  try {
    result = await cmdRetrievalCheck(openStore(), { cwd: process.cwd(), corpus, items, k });
  } catch (error) {
    // Tester #525: a corpus that does not fit this store is the person's next step, not a crash.
    const text = String(error?.message ?? error);
    if (!/^E_CORPUS_/.test(text)) throw error;
    throw new CliError(text.startsWith('E_CORPUS_STALE')
      ? `${text}\nccmem: a corpus names memories of the store it was written for; pass --corpus <path> with one written for this store, or ccmem save the memory it names`
      : `${text}\nccmem: fix the corpus file, or pass --corpus <path> with another one`);
  }
  for (const metric of result.metrics) {
    process.stdout.write(`recall@${metric.k}: ${(metric.recall * 100).toFixed(1)}%\n`);
    process.stdout.write(`precision@${metric.k}: ${(metric.precision * 100).toFixed(1)}%\n`);
  }
  process.stdout.write(`\nCorpus: ${result.total} items (${result.adversarial} adversarial)\n`);
}
