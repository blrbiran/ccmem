import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliUsageError, parseIntent } from '../../scripts/lib/cli-intent.mjs';
import { COMMANDS, commandsUnder, findCommand } from '../../scripts/lib/cli/registry.mjs';
import { isolatedEnv } from '../helpers/frozen-store.mjs';

/**
 * Spec 2026-12-23-cli-command-table A2, A5, R3: every entry of the command table is walked, so a command added later is
 * covered without a line here. A bad call exits 64 (or the entry's own `usageExit`), names the argument and the usage line,
 * and writes nothing; `--help` exits 0 and writes nothing. The exemptions (`raw`, `usageExit`) are read from the entry.
 */
const CLI = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));
const base = mkdtempSync(path.join(tmpdir(), 'ccmem-walk-'));
test.after(() => rmSync(base, { recursive: true, force: true }));

/** Runs the CLI with everything it could write to inside one empty directory, which must still be empty afterwards. */
let runs = 0;
async function runWritingNothing(argv) {
  const home = path.join(base, String(runs += 1));
  mkdirSync(home);
  const env = isolatedEnv(path.join(home, 'store'), {
    HOME: home, CODEX_HOME: path.join(home, 'codex'), CCMEM_OMP_AGENT_DIR: path.join(home, 'omp'), CCMEM_PI_AGENT_DIR: path.join(home, 'pi'),
    CCMEM_PLUGIN_LINK: path.join(home, 'plugins', 'ccmem'), CCMEM_BIN_LINK: path.join(home, 'bin-ccmem'), CCMEM_EVAL_DIR: path.join(home, 'eval')
  });
  const out = await new Promise((resolve) => {
    const child = execFile(process.execPath, ['--no-warnings', CLI, ...argv], { cwd: home, env, encoding: 'utf8', timeout: 60_000 },
      (error, stdout, stderr) => resolve({ status: error ? error.code : 0, stdout, stderr }));
    child.stdin.end();
  });
  assert.deepEqual(readdirSync(home), [], `${argv.join(' ')} wrote something`);
  return out;
}

const valueOf = (spec) => spec.choices?.[0] ?? '1';
const optionArgs = ([name, spec]) => (spec.type === 'boolean' ? [`--${name}`] : [`--${name}`, valueOf(spec)]);
const required = (named) => named.filter(([, spec]) => spec.required);

/** The shortest call the entry accepts: every required positional and option, and nothing else. */
function shortestCall(entry) {
  return [...(entry.positionals ?? []).filter((spec) => spec.required).map(valueOf), ...required(Object.entries(entry.options ?? {})).flatMap(optionArgs)];
}

async function refuses(entry, args, named) {
  const argv = [...entry.path, ...args];
  const out = await runWritingNothing(argv);
  const said = `${argv.join(' ')}\n${out.stdout}${out.stderr}`;
  assert.equal(out.status, entry.usageExit ?? 64, said);
  if (entry.usageError) {
    assert.equal(out.stderr, `${entry.usageError(args)}\n`);
    assert.equal(out.stdout, '');
    return;
  }
  assert.ok(out.stderr.split('\n')[0].includes(named), `the message names ${named}: ${said}`);
  assert.ok(out.stderr.includes(`\nusage: ccmem ${entry.path.join(' ')}`), said);
  if (entry.options?.json && args.includes('--json')) assert.equal(JSON.parse(out.stdout).status, 'invalid_arguments', said);
  else assert.equal(out.stdout, '', said);
}

for (const entry of COMMANDS) {
  const label = [...entry.path, ...(entry.when ? [entry.when[0]] : [])].join(' ');
  const options = Object.entries(entry.options ?? {});

  test(`${label}: the table reaches it and its handler exists`, async () => {
    assert.equal(findCommand([...entry.path, ...(entry.when ? [entry.when[0]] : [])]), entry);
    assert.ok(entry.summary);
    const [module, name] = entry.run;
    assert.equal(typeof (await import(`../../scripts/lib/cli/commands/${module}.mjs`))[name], 'function');
  });

  if (entry.raw) continue;

  test(`${label}: help, unknown, repeated, surplus and missing arguments`, async () => {
    const call = shortestCall(entry);
    const checks = [
      ...['--help', '-h'].map(async (flag) => {
        const help = await runWritingNothing([...entry.path, ...call, flag]);
        assert.equal(help.status, 0, help.stderr);
        assert.ok(help.stdout.startsWith(`Usage: ccmem ${entry.path.join(' ')}`), help.stdout);
        for (const [name] of options) assert.ok(help.stdout.includes(`--${name}`), `help names --${name}`);
      }),
      refuses(entry, [...call, '--frobnicate'], '--frobnicate')
    ];
    // Without a JSON form `--json` is itself an unknown argument; with one, the refusal is JSON as well.
    checks.push(entry.options?.json ? refuses(entry, [...call.filter((arg) => arg !== '--json'), '--json', '--frobnicate'], '--frobnicate') : refuses(entry, [...call, '--json'], '--json'));
    const once = options.find(([, spec]) => !spec.multiple);
    if (once) checks.push(refuses(entry, [...call, ...optionArgs(once), ...optionArgs(once)], `--${once[0]}`));
    if (!entry.positionals?.at(-1)?.rest) {
      const full = (entry.positionals ?? []).filter((spec) => !spec.required).map(valueOf);
      checks.push(refuses(entry, [...call, ...full, 'surplus-word'], 'surplus-word'));
    }
    const missing = call.length ? (entry.positionals ?? []).find((spec) => spec.required)?.name ?? required(options)[0][0] : null;
    // A `when` entry keeps the flag that selects it: without it the call is the plain command's.
    if (missing) checks.push(refuses(entry, entry.when ? [entry.when[0]] : [], missing));
    await Promise.all(checks);
  });

  test(`${label}: every option is refused when repeated or left without its value`, () => {
    const call = shortestCall(entry);
    const bad = (args, name) => assert.throws(() => parseIntent(entry, args), (error) => error instanceof CliUsageError && error.message.includes(name), args.join(' '));
    parseIntent(entry, call);
    for (const [name, spec] of options) {
      if (!spec.multiple) bad([...call, ...optionArgs([name, spec]), ...optionArgs([name, spec])], `--${name}`);
      if (spec.type === 'string' && spec.optionalValue === undefined) bad([...call, `--${name}`], `--${name}`);
    }
  });
}

const groups = [...new Set(COMMANDS.flatMap(({ path: words }) => words.slice(0, -1).map((_, i) => words.slice(0, i + 1).join(' '))))]
  .filter((name) => !COMMANDS.some((entry) => entry.path.join(' ') === name));

for (const name of groups) {
  test(`${name}: a group without a known verb is a usage error, and its help lists its commands`, async () => {
    const group = name.split(' ');
    const [bare, unknown, help] = await Promise.all([[], ['frobnicate'], ['--help']].map((extra) => runWritingNothing([...group, ...extra])));
    for (const out of [bare, unknown]) {
      assert.equal(out.status, 64);
      assert.equal(out.stdout, '');
      assert.ok(out.stderr.includes(`\nusage: ccmem ${name} <`), out.stderr);
    }
    assert.match(unknown.stderr, /frobnicate/);
    assert.equal(help.status, 0, help.stderr);
    for (const entry of commandsUnder(group)) assert.ok(help.stdout.includes(`\n  ${entry.path.join(' ')}`), entry.path.join(' '));
  });
}

test('an unknown command exits 64 and names itself', async () => {
  const out = await runWritingNothing(['frobnicate', '--json']);
  assert.equal(out.status, 64);
  assert.match(out.stderr, /^ccmem: unknown command: frobnicate\nusage: ccmem <command>/);
});
