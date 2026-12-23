import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * #697 E1: the private-corpus commands are eval-corpus.mjs itself (one implementation); `replay --bundle` stays the
 * synthetic fixture replay. Both read `args` themselves, usage exit included.
 */
export async function evaluate(args) {
  if (['build', 'judge', 'report'].includes(args[0]) || (args[0] === 'replay' && args.includes('--name'))) {
    const corpus = fileURLToPath(new URL('../../../analysis/eval-corpus.mjs', import.meta.url));
    return spawnSync(process.execPath, ['--no-warnings', '--experimental-sqlite', corpus, ...args], { stdio: 'inherit' }).status ?? 1;
  }
  const { runFixtureReplay } = await import('../../../analysis/lexical-fixture.mjs');
  return runFixtureReplay(args);
}
