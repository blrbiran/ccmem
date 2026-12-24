import { CliUsageError, nonNegativeInteger, positiveInteger } from '../cli-intent.mjs';
import { parseMemoryId } from '../memory-id.mjs';
import { MODES } from '../mode.mjs';

/**
 * The one table of ccmem commands (spec 2026-12-23-cli-command-table): what a command accepts, what help says about it,
 * how it may open the store and what it runs are read from its entry and nowhere else.
 *
 * - `positionals`: in order; `required`, `rest` (takes every remaining word). `options`: node:util parseArgs shape plus
 *   `value` (its placeholder in help), `help`, `required`, `optionalValue` (what the bare flag means). Both take `choices`
 *   (the only accepted words) and `parse(raw, name)`.
 * - `check(intent)`: rules across arguments; throws CliUsageError.
 * - `store`: `none` (opens nothing, or its own connection), `existing-read` (an existing store or null, never created),
 *   `read` (may answer from a store whose migration is pending), `write`, `daemon-control` (works while a migration is
 *   pending: a daemon restart is what applies it), or a function of the intent.
 * - `run`: [module in ./commands, its export]. This file loads for every command, so it imports nothing heavy.
 * - `when`: a second entry for the same path, chosen when one of these flags is given; it stands before the plain one.
 * - `raw`: the arguments go to the implementation untouched. `usageExit` + `usageError(args)`: a fixed answer to a bad call.
 */

const JSON_FLAG = { json: { type: 'boolean', help: 'print one JSON document, errors included' } };
const days = (help) => ({ days: { type: 'string', value: 'N', parse: positiveInteger, help } });
const RELEASE_SWITCH = { restart: { type: 'boolean', help: 'restart the daemon and wait until it runs the release' }, ...JSON_FLAG };
const scope = (help) => ({ scope: { type: 'string', choices: ['project', 'global', 'all'], help } });

const memoryId = {
  name: 'id',
  required: true,
  parse(raw) {
    const id = parseMemoryId(raw);
    if (id === null) throw new CliUsageError(`invalid memory id '${raw}' (expected 123 or m123)`);
    return id;
  }
};

function keepBytes(raw, name) {
  if (!(Number(raw) > 0 && Number.isFinite(Number(raw)))) throw new CliUsageError(`${name} must be a positive number, got ${JSON.stringify(raw)}`);
  return Number(raw);
}

const RESURRECT_MODES = {
  quarantined: 'quarantined memories',
  alerts: 'memories that repeat across scopes',
  revalidation: 'memories flagged as possibly outdated',
  contradictions: 'memories that contradict each other',
  'promote-candidates': 'project memories that several projects share'
};

const DIAGNOSE_VIEWS = {
  key: 'the project key of this directory and where it comes from',
  sessions: 'recent sessions and what was injected into them',
  security: 'the last security audit and the quarantine pool',
  tuning: 'threshold suggestions from the daily rollups',
  metrics: 'hook latency, LLM calls and pool flow',
  retrieval: 'lexical share, candidates, vectors',
  injections: 'injection volume, scores and coverage',
  synthesis: 'the weekly synthesis pipeline',
  'restart-history': 'daemon restarts',
  config: 'config keys that differ from the defaults or are unknown',
  migrations: 'the schema and applied migrations, read-only',
  feedback: 'injection feedback from the metric files; opens no store',
  cost: 'what the daemon\'s LLM calls cost, from its log; opens no store'
};
const flags = (named) => Object.fromEntries(Object.entries(named).map(([name, help]) => [name, { type: 'boolean', help }]));

function checkDiagnose(intent) {
  const separately = (a, b) => new CliUsageError(`run \`ccmem admin diagnose --${a}\` and \`ccmem admin diagnose --${b}\` separately`);
  if (intent.migrations) {
    for (const other of ['retrieval', 'feedback', 'cost']) if (intent[other]) throw separately('migrations', other);
    if ((intent['embedding-circuit'] ?? 'status') !== 'status') throw separately('migrations', `embedding-circuit ${intent['embedding-circuit']}`);
  }
  const file = ['feedback', 'cost'].find((view) => intent[view]);
  const other = file && Object.keys(intent).find((name) => ![file, 'days', 'json'].includes(name));
  if (other) throw new CliUsageError(`--${file} cannot be combined with --${other}`);
}

function diagnoseStore(intent) {
  if (intent.feedback || intent.cost) return 'none';
  if (intent.migrations) return 'existing-read';
  // `--embedding-circuit open|close` writes config_kv: on an older store it is refused like any write.
  return ['open', 'close'].includes(intent['embedding-circuit']) ? 'write' : 'read';
}

const agentInstall = (agent, what) => [
  { path: ['install', agent], summary: `add the ccmem ${what}; backs up and shows the diff`, store: 'none', run: ['install', 'install'] },
  { path: ['uninstall', agent], summary: 'remove exactly what install added', store: 'none', run: ['install', 'uninstall'] }
];

export const COMMANDS = [
  {
    path: ['save'],
    summary: 'save a memory; a near-duplicate is saved and named on stderr',
    positionals: [{ name: 'content', required: true, rest: true }],
    options: {
      global: { type: 'boolean', help: 'visible in every project (default: this project)' },
      expires: { type: 'string', value: '<date|+Nd>', help: 'an ISO 8601 date, or +<n>d, +<n>h, +<n>m from now' },
      replaces: { type: 'string', value: '<id>', help: 'the memory this one supersedes' }
    },
    store: 'write',
    run: ['save', 'save']
  },
  {
    path: ['list'],
    summary: 'list memories, or search this project\'s',
    positionals: [{ name: 'query', rest: true }],
    options: {
      limit: { type: 'string', value: 'N', parse: nonNegativeInteger, help: 'default 20' },
      offset: { type: 'string', value: 'N', parse: nonNegativeInteger },
      ...JSON_FLAG,
      ...scope('default project, which includes global'),
      quarantined: { type: 'boolean', help: 'only quarantined memories' },
      'never-injected': { type: 'boolean', help: 'only memories not injected in the last --days' },
      ...days('for --never-injected; default 30'),
      score: { type: 'boolean', help: 'print the retrieval scores of a query' }
    },
    // A flag the chosen list cannot use is refused: ignoring it answers a different question.
    check({ query, ...flags }) {
      const diagnostic = ['quarantined', 'never-injected'].find((flag) => flags[flag]);
      if (diagnostic) {
        if (query) throw new CliUsageError(`--${diagnostic} does not accept a query`);
        const takes = diagnostic === 'quarantined' ? ['limit'] : ['limit', 'days'];
        const extra = Object.keys(flags).find((flag) => flag !== diagnostic && !takes.includes(flag) && flags[flag] !== undefined && flags[flag] !== false);
        if (extra) throw new CliUsageError(`--${diagnostic} does not accept --${extra}`);
      } else if (flags.days !== undefined) {
        throw new CliUsageError('--days needs --never-injected');
      } else if (flags.score && !query) {
        throw new CliUsageError('--score needs a query');
      } else if (query && (flags.scope ?? 'project') !== 'project') {
        throw new CliUsageError('a list query supports only --scope project');
      }
    },
    store: 'read',
    run: ['read', 'list']
  },
  { path: ['show'], summary: 'show one memory', positionals: [memoryId], options: JSON_FLAG, store: 'read', run: ['read', 'show'] },
  {
    path: ['forget'],
    summary: 'archive a memory: never retrieved or injected again; audited',
    positionals: [memoryId],
    store: 'write',
    run: ['memory', 'forget']
  },
  {
    path: ['unarchive'],
    summary: 'bring an archived memory back, whatever archived it; one that came from quarantine returns there',
    positionals: [memoryId],
    store: 'write',
    run: ['memory', 'unarchive']
  },
  {
    path: ['revert'],
    when: ['--batch'],
    summary: 'undo one automatic stale or archive batch; rows changed since are skipped and named',
    options: { batch: { type: 'string', value: '<audit-id>', required: true, parse: positiveInteger, help: 'from `ccmem audit list --action lifecycle_flagged` (or lifecycle_archived)' } },
    store: 'write',
    run: ['memory', 'revertBatch']
  },
  {
    path: ['revert'],
    summary: 'undo a replacement or a current weekly synthesis merge and restore its source memories',
    positionals: [memoryId],
    store: 'write',
    run: ['memory', 'revert']
  },
  {
    path: ['pin'],
    summary: 'pin a memory so decay never takes it',
    positionals: [memoryId],
    options: { remove: { type: 'boolean', help: 'unpin it' } },
    store: 'write',
    run: ['memory', 'pin']
  },
  {
    path: ['promote'],
    summary: 'turn an episode into a rule, after a typed confirmation',
    positionals: [memoryId],
    options: { global: { type: 'boolean', help: 'make it visible in every project instead' } },
    store: 'write',
    run: ['memory', 'promote']
  },
  {
    path: ['resurrect'],
    summary: 'review memories one by one and keep, forget or skip them',
    options: {
      ...flags(RESURRECT_MODES),
      all: { type: 'boolean', help: 'with --promote-candidates: candidates of every project' },
      ...days('with --revalidation: flagged in the last N days; default 30'),
      limit: { type: 'string', value: 'N', parse: positiveInteger, help: 'default 10' }
    },
    check(intent) {
      // #570: the bare grey-zone mode is gone; a mode must be named.
      const modes = Object.keys(RESURRECT_MODES);
      if (!modes.some((mode) => intent[mode])) throw new CliUsageError(`resurrect needs a mode: ${modes.map((mode) => `--${mode}`).join(' | ')}`);
      if (intent.days !== undefined && !intent.revalidation) throw new CliUsageError('--days needs --revalidation');
    },
    store: 'write',
    run: ['resurrect', 'resurrect']
  },
  {
    path: ['export'],
    when: ['--current-for-run', '--query-stdin'],
    summary: 'current project and global memories as of one read, for an Orca run',
    options: {
      json: { ...JSON_FLAG.json, required: true },
      'current-for-run': { type: 'boolean', required: true },
      'query-stdin': { type: 'boolean', help: 'only the memories relevant to the task text on stdin' }
    },
    usageExit: 2,
    usageError: (args) => (args.includes('--query-stdin') ? 'ccmem: ccmem-task-query-invalid' : 'usage: ccmem export --json --current-for-run'),
    store: 'none',
    run: ['export', 'exportForRun']
  },
  {
    path: ['export'],
    summary: 'print memories as one JSON document, the file `import` reads',
    options: { ...JSON_FLAG, ...scope('default all') },
    store: 'read',
    run: ['export', 'exportMemories']
  },
  {
    path: ['import'],
    summary: 'import an exported file; rows already present are skipped',
    positionals: [{ name: 'file', required: true }],
    store: 'write',
    run: ['save', 'importFile']
  },
  { path: ['mode'], summary: 'show or set the mode', positionals: [{ name: 'mode', choices: MODES }], store: ({ mode }) => (mode === undefined ? 'existing-read' : 'write'), run: ['read', 'mode'] },
  { path: ['stats'], summary: 'memory counts and the state of each tier', options: { ...JSON_FLAG, buckets: { type: 'boolean', help: 'with --json: add the bucket counts' } }, store: 'read', run: ['stats', 'stats'] },
  {
    path: ['audit', 'show'],
    summary: 'print one audit row as JSON',
    positionals: [{ name: 'id', required: true, parse: positiveInteger }],
    options: JSON_FLAG,
    store: 'existing-read',
    run: ['read', 'auditShow']
  },
  {
    path: ['audit', 'list'],
    summary: 'the newest audit rows: id, time, action and how many memories each names',
    options: {
      action: { type: 'string', value: '<action>', help: 'only this one, e.g. lifecycle_flagged' },
      limit: { type: 'string', value: 'N', parse: positiveInteger, help: 'default 20' },
      ...JSON_FLAG
    },
    store: 'existing-read',
    run: ['read', 'auditList']
  },
  { path: ['orca-correction', 'upsert'], summary: 'record a correction (JSON on stdin; cwd = the target repository)', options: JSON_FLAG, store: 'write', run: ['orca', 'correction'] },
  { path: ['orca-correction', 'withdraw'], summary: 'withdraw a correction (JSON on stdin; cwd = the target repository)', options: JSON_FLAG, store: 'write', run: ['orca', 'correction'] },
  { path: ['orca-outcome', 'upsert'], summary: 'record a run\'s outcome (JSON on stdin; cwd = the target repository)', options: JSON_FLAG, store: 'write', run: ['orca', 'outcomeUpsert'] },
  {
    path: ['orca-outcome', 'list'],
    summary: 'list recorded outcomes and a tally per memory',
    options: { project: { type: 'string', value: 'KEY' }, since: { type: 'string', value: 'DATE' }, ...JSON_FLAG },
    store: 'write',
    run: ['orca', 'outcomeList']
  },
  {
    path: ['eval'],
    raw: true,
    usage: 'ccmem eval replay --bundle <synthetic-json> --json | build|replay|judge|report --name <bundle> ...',
    summary: 'an isolated, offline lexical replay, or the private corpus (scripts/analysis/eval-corpus.mjs)',
    store: 'none',
    run: ['eval', 'evaluate']
  },
  { path: ['install'], summary: 'move every installed place that loads ccmem code onto <data root>/current (runs the installs below that are needed)', store: 'none', run: ['install', 'installAll'] },
  {
    path: ['install', 'claude'],
    summary: 'link the Claude plugin and the ccmem CLI to <data root>/current',
    options: { 'bin-link': { type: 'string', value: '<path>', help: 'where the CLI link goes (default: the ccmem on PATH)' } },
    check: (intent) => { if (intent['bin-link'] === '') throw new CliUsageError('--bin-link requires a path'); },
    store: 'none',
    run: ['install', 'installClaudeLinks']
  },
  ...agentInstall('codex', 'hooks to Codex CLI'),
  ...agentInstall('omp', 'extension to oh-my-pi'),
  ...agentInstall('pi', 'extension to pi'),
  { path: ['admin', 'daemon', 'status'], summary: 'the daemon, its backends, extraction and queue', options: JSON_FLAG, store: 'read', run: ['daemon', 'daemonStatus'] },
  { path: ['admin', 'daemon', 'start'], summary: 'start the daemon', store: 'daemon-control', run: ['daemon', 'daemonControl'] },
  { path: ['admin', 'daemon', 'stop'], summary: 'stop the daemon', store: 'daemon-control', run: ['daemon', 'daemonControl'] },
  { path: ['admin', 'daemon', 'restart'], summary: 'restart the daemon onto the current code; applies a pending migration', store: 'daemon-control', run: ['daemon', 'daemonControl'] },
  { path: ['admin', 'daemon', 'install'], summary: 'install and load the launchd agent', store: 'write', run: ['daemon', 'daemonControl'] },
  { path: ['admin', 'daemon', 'uninstall'], summary: 'unload and remove the launchd agent', store: 'write', run: ['daemon', 'daemonControl'] },
  {
    path: ['admin', 'daemon', 'rotate-log'],
    summary: 'keep the end of daemon.err.log in a .tail file and empty the log',
    options: { 'keep-bytes': { type: 'string', value: 'N', parse: keepBytes, help: 'default 5 MiB' } },
    store: 'write',
    run: ['daemon', 'daemonControl']
  },
  {
    path: ['admin', 'migrate'],
    summary: 'back up and upgrade an existing database',
    options: { 'dry-run': { type: 'boolean', help: 'what it would do, writing nothing' }, json: { type: 'boolean', help: 'with --dry-run: print JSON' } },
    check: (intent) => { if (intent.json && !intent['dry-run']) throw new CliUsageError('--json needs --dry-run'); },
    store: 'none',
    run: ['maintenance', 'migrate']
  },
  {
    path: ['admin', 'repair-legacy-schema'],
    summary: 'preview (the default) or apply the repair of a known legacy CHECK; stop the daemon, disable automatic restarts and drain database clients before --apply',
    options: {
      table: { type: 'string', multiple: true, required: true, choices: ['memory_feedback', 'tasks'], help: 'repeat it to name both' },
      'dry-run': { type: 'boolean', help: 'preview only (the default)' },
      apply: { type: 'boolean', help: 'repair; needs --confirm' },
      confirm: { type: 'string', value: '<plan-id>', help: 'the plan id the preview printed' },
      ...JSON_FLAG
    },
    check({ table, apply, confirm, 'dry-run': dryRun }) {
      if (new Set(table).size !== table.length) throw new CliUsageError(`repeated --table ${table[0]}`);
      if (apply && dryRun) throw new CliUsageError('--apply and --dry-run are incompatible');
      if (apply && !confirm) throw new CliUsageError('--apply requires --confirm');
      if (!apply && confirm !== undefined) throw new CliUsageError('--confirm requires --apply');
    },
    store: 'none',
    run: ['maintenance', 'repairLegacySchema']
  },
  {
    path: ['admin', 'tasks-prune'],
    summary: 'delete old finished task rows; a dry run by default',
    options: {
      'failed-days': { type: 'string', value: 'N', required: true, parse: positiveInteger, help: 'failed rows older than this' },
      'success-days': { type: 'string', value: 'N', required: true, parse: positiveInteger, help: 'successful rows older than this' },
      'dry-run': { type: 'boolean', help: 'count only (the default)' },
      apply: { type: 'boolean', help: 'back up the database, then delete' }
    },
    check: (intent) => { if (intent.apply && intent['dry-run']) throw new CliUsageError('--apply and --dry-run are mutually exclusive'); },
    store: 'none',
    run: ['maintenance', 'tasksPrune']
  },
  {
    path: ['admin', 'cron', 'list'],
    summary: 'scheduled tasks and their last runs',
    options: {
      issues: { type: 'boolean', help: 'only what failed, is stuck or overdue' },
      history: { type: 'string', value: 'N', optionalValue: '10', parse: positiveInteger, help: 'the last N runs (at most 50) of --task' },
      task: { type: 'string', value: '<type>' },
      verbose: { type: 'boolean', help: 'add the last audit summary' }
    },
    check({ issues, history, task }) {
      if ((history === undefined) !== (task === undefined)) throw new CliUsageError('--history and --task go together');
      if (issues && task !== undefined) throw new CliUsageError('--issues cannot be combined with --history');
    },
    store: 'write',
    run: ['cron', 'cronList']
  },
  {
    path: ['admin', 'cron', 'run'],
    summary: 'queue one task now',
    positionals: [{ name: 'type', required: true }],
    options: { session: { type: 'string', value: '<id>', help: 'summarize_pending needs it' } },
    store: 'write',
    run: ['cron', 'cronRun']
  },
  { path: ['admin', 'llm', 'status'], summary: 'which backend runs background LLM work', store: 'write', run: ['llm', 'llm'] },
  { path: ['admin', 'llm', 'use'], summary: 'prefer one backend: claude, codex or omp', positionals: [{ name: 'backend', required: true }], store: 'write', run: ['llm', 'llm'] },
  { path: ['admin', 'llm', 'order'], summary: 'the failover order, e.g. claude,codex,omp', positionals: [{ name: 'order', required: true }], store: 'write', run: ['llm', 'llm'] },
  {
    path: ['admin', 'llm', 'approve'],
    summary: 'approve the proposed backend switch; refuses (77) without a terminal',
    options: { yes: { type: 'boolean', help: 'approve from a script' } },
    store: 'write',
    run: ['llm', 'llm']
  },
  { path: ['admin', 'llm', 'reject'], summary: 'reject the proposed backend switch and keep waiting', store: 'write', run: ['llm', 'llm'] },
  {
    path: ['admin', 'semantic', 'on'],
    summary: 'turn embeddings on for the provider named or configured',
    options: { provider: { type: 'string', choices: ['transformers-local', 'openai', 'jina', 'ollama'] } },
    store: 'write',
    run: ['retrieval', 'semantic']
  },
  { path: ['admin', 'semantic', 'off'], summary: 'turn embeddings off; vectors are kept for a later on', store: 'write', run: ['retrieval', 'semantic'] },
  { path: ['admin', 'semantic', 'status'], summary: 'the provider, model, dimensions and backfill progress', store: 'write', run: ['retrieval', 'semantic'] },
  {
    path: ['admin', 'retrieval-check'],
    summary: 'recall and precision over a corpus file',
    options: {
      corpus: { type: 'string', value: '<path>' },
      k: { type: 'string', value: 'N,N', parse: (raw, name) => [...new Set(raw.split(',').map((n) => positiveInteger(n.trim(), name)))], help: 'default 1,3,5' }
    },
    store: 'write',
    run: ['retrieval', 'retrievalCheck']
  },
  {
    path: ['admin', 'recall-report'],
    summary: 'injected vs referenced per memory (#570; read-only)',
    options: {
      ...days('default: the injection retention'),
      top: { type: 'string', value: 'N', parse: positiveInteger, help: 'default 10' },
      'by-agent': { type: 'boolean', help: 'split by agent' },
      ...JSON_FLAG
    },
    store: 'read',
    run: ['retrieval', 'recallReport']
  },
  { path: ['admin', 'db-stats'], summary: 'rows and size per table, file and WAL size, adjacent backups (read-only)', options: JSON_FLAG, store: 'none', run: ['maintenance', 'dbStats'] },
  {
    path: ['admin', 'diagnose'],
    summary: 'check the database, the daemon, the agent installs and hook coverage; a flag shows one view instead',
    options: {
      ...JSON_FLAG,
      ...flags(DIAGNOSE_VIEWS),
      'embedding-circuit': { type: 'string', choices: ['open', 'close', 'status'], optionalValue: 'status', help: 'show or set the embedding circuit breaker' },
      ...days('the window; default 14 (--feedback and --cost: 7)')
    },
    check: checkDiagnose,
    store: diagnoseStore,
    run: ['diagnose', 'diagnose']
  },
  {
    path: ['admin', 'alias'],
    summary: 'move every memory from one project key to another, after a typed confirmation',
    positionals: [{ name: 'old-project-key', required: true }, { name: 'new-project-key', required: true }],
    store: 'write',
    run: ['memory', 'alias']
  },
  {
    path: ['admin', 'release', 'build'],
    summary: 'snapshot the runnable tree into <data root>/releases/<id>',
    options: { label: { type: 'string', value: '<name>' } },
    check: ({ label }) => { if (label !== undefined && !label.trim()) throw new CliUsageError('--label requires a non-empty value'); },
    store: 'none',
    run: ['release', 'build']
  },
  { path: ['admin', 'release', 'list'], summary: 'the releases', options: JSON_FLAG, store: 'none', run: ['release', 'list'] },
  {
    path: ['admin', 'release', 'show'],
    summary: 'one release',
    positionals: [{ name: 'id', required: true }],
    options: { verify: { type: 'boolean', help: 'compare its files with the manifest' }, ...JSON_FLAG },
    store: 'none',
    run: ['release', 'show']
  },
  {
    path: ['admin', 'release', 'use'],
    summary: 'point <data root>/current at a release; every install follows it',
    positionals: [{ name: 'id', required: true }],
    options: RELEASE_SWITCH,
    store: 'none',
    run: ['release', 'use']
  },
  {
    path: ['admin', 'release', 'rollback'],
    summary: 'swap <data root>/current and previous',
    options: RELEASE_SWITCH,
    store: 'none',
    run: ['release', 'rollback']
  },
  { path: ['admin', 'release', 'status'], summary: 'current, previous, how each install routes and what the daemon loaded', options: JSON_FLAG, store: 'none', run: ['release', 'status'] },
  { path: ['admin', 'store', 'backup'], summary: 'VACUUM INTO global.db.bak.<ms> beside the store (never overwrites)', store: 'write', run: ['release', 'storeBackup'] }
];

const startsWith = (args, path) => path.every((word, i) => args[i] === word);

/** The entry with the longest path that `args` starts with, or null. */
export function findCommand(args) {
  let found = null;
  for (const entry of COMMANDS) {
    if (entry.path.length > (found?.path.length ?? 0) && startsWith(args, entry.path)
      && (!entry.when || entry.when.some((flag) => args.includes(flag)))) found = entry;
  }
  return found;
}

/** The longest start of `args` that names a group (`admin daemon`); [] is the top level. */
export function findGroup(args) {
  let length = 0;
  while (length < args.length && commandsUnder(args.slice(0, length + 1)).length > 0) length += 1;
  return args.slice(0, length);
}

export const commandsUnder = (group) => COMMANDS.filter((entry) => entry.path.length > group.length && startsWith(entry.path, group));
