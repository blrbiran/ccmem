import { beforeSeparator, CliError, CliUsageError, parseIntent } from './lib/cli-intent.mjs';
import { commandPage, groupPage, groupUsageLine, usageLine } from './lib/cli/help.mjs';
import { findCommand, findGroup } from './lib/cli/registry.mjs';

// #686 (spec 2026-12-21-path-launcher-follows-current-design.md §9 B1): the tree a PATH call reached before the launcher
// followed `current`; only `release build` reads it (its source). Taken out of the environment so no child inherits it.
const invokedRoot = process.env.CCMEM_INVOKED_ROOT || null;
delete process.env.CCMEM_INVOKED_ROOT;

// docs/handoff/reference.md R6.3: `ccmem admin daemon status | head -1` died with an unhandled EPIPE stack once head had its line and closed
// the pipe. A reader that stops reading is a normal end of output, not a failure: the rest of stdout is dropped and the
// command finishes with its own status, so whatever it was doing to the database is not cut off halfway. Any other stdout
// error still fails as before.
process.stdout.on('error', (error) => {
  if (error?.code === 'EPIPE') return;
  throw error;
});

const args = process.argv.slice(2);
// `admin -- <command>` is the legacy separator; for other commands `--` belongs to the user's positionals.
if (args[0] === 'admin' && args[1] === '--') args.splice(1, 1);

process.exitCode = await main();

/** Finds the command's entry and does with it, in this order: help, arguments, store, run. Returns the exit code. */
async function main() {
  const entry = findCommand(args);
  // Tester #615: reading help must never write, so a help flag anywhere before `--` wins over everything else.
  const help = !entry?.raw && beforeSeparator(args).some((arg) => arg === '--help' || arg === '-h');
  if (!entry) return answerGroup(findGroup(args), help);
  if (help) {
    process.stdout.write(commandPage(entry));
    return 0;
  }

  const rest = args.slice(entry.path.length);
  let store;
  try {
    const intent = entry.raw ? rest : parseIntent(entry, rest);
    entry.check?.(intent);
    const mode = typeof entry.store === 'function' ? entry.store(intent) : entry.store;
    if (mode !== 'none') store = (await import('./lib/cli/store.mjs')).lazyStore(mode);
    const [module, name] = entry.run;
    const command = (await import(`./lib/cli/commands/${module}.mjs`))[name];
    return await command(intent, { openStore: store?.open, verb: entry.path.at(-1), invokedRoot }) ?? 0;
  } catch (error) {
    return reportFailure(error, entry, rest);
  } finally {
    store?.close();
  }
}

function answerGroup(group, help) {
  const word = args[group.length];
  if (help || (group.length === 0 && (word === undefined || word === 'help'))) {
    process.stdout.write(groupPage(group));
    return 0;
  }
  const name = ['', ...group].join(' ');
  process.stderr.write(`ccmem: ${word === undefined ? `missing${name} verb` : `unknown${name} ${group.length ? 'verb' : 'command'}: ${word}`}\n`);
  process.stderr.write(`usage: ${groupUsageLine(group)}\n`);
  return 64;
}

async function reportFailure(error, entry, rest) {
  const message = error?.message ?? String(error);
  if (error instanceof CliUsageError && entry.usageError) {
    process.stderr.write(`${entry.usageError(rest)}\n`);
    return entry.usageExit;
  }
  process.stderr.write(`ccmem: ${message}\n`);
  if (error instanceof CliUsageError) process.stderr.write(`usage: ${usageLine(entry)}\n`);
  if (entry.options?.json && beforeSeparator(rest).includes('--json')) {
    process.stdout.write(`${JSON.stringify(error.report ?? { status: 'failed', error: message })}\n`);
  }
  if (error instanceof CliError) return error.exitCode;
  const { ConfigError } = await import('./lib/config.mjs');
  if (!(error instanceof ConfigError)) {
    process.stderr.write('ccmem: run `ccmem admin diagnose` to check the database, the daemon and the installs (CCMEM_DEBUG=1 shows the stack)\n');
  }
  if (process.env.CCMEM_DEBUG === '1' && error?.stack) process.stderr.write(`${error.stack}\n`);
  return 1;
}
