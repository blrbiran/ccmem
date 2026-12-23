import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// #579: an agent can run all day with ccmem never hearing of it, and nothing said so. `admin diagnose` already compares
// Codex's own session files with the sessions ccmem's hooks recorded (codexSessionReach, tester #452); the same count
// now covers omp and pi, from their session directories (stat only, no file is read), with the same mode guard. It also
// counts hook calls from an unrecognised --agent, which are otherwise attributed to no one (#577).
// Every directory here is a temp dir; the real ~/.pi, ~/.omp, ~/.codex and ~/.claude/ccmem are never read.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'scripts/cli.mjs');
const HOOK = path.join(ROOT, 'scripts/hook.mjs');
const NODE = process.execPath;
const base = mkdtempSync(path.join(tmpdir(), 'ccmem-diagnose-agents-'));
const dataRoot = path.join(base, 'data');
const piDir = path.join(base, 'pi-agent');
const ompDir = path.join(base, 'omp-agent');
const home = path.join(base, 'home');
const cwd = path.join(base, 'cwd');
for (const dir of [dataRoot, home, cwd]) mkdirSync(dir, { recursive: true });

const env = {
  ...process.env,
  CCMEM_TEST_MODE: '1',
  CCMEM_DATA_ROOT: dataRoot,
  CCMEM_LAUNCHAGENT_DIR: path.join(base, 'launch-agents'),
  CODEX_HOME: path.join(base, 'codex'),
  CCMEM_PI_AGENT_DIR: piDir,
  CCMEM_OMP_AGENT_DIR: ompDir,
  HOME: home
};
for (const name of ['CCMEM_CONFIG_PATH', 'CCMEM_INTERNAL', 'PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR']) delete env[name];
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
process.env.CCMEM_PI_AGENT_DIR = piDir;
process.env.CCMEM_OMP_AGENT_DIR = ompDir;

const { openDb } = await import('../../scripts/lib/db.mjs');
const { setMode } = await import('../../scripts/lib/mode.mjs');
const { cmdAdminDiagnose } = await import('../../scripts/lib/admin/diagnose.mjs');
const { installPi } = await import('../../scripts/lib/install/pi.mjs');

test.after(() => rmSync(base, { recursive: true, force: true }));

const diagnose = () => {
  const result = spawnSync(NODE, ['--no-warnings', '--experimental-sqlite', CLI, 'admin', '--', 'diagnose'], { cwd, env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
};
const diagnoseResult = async () => {
  const db = openDb();
  try {
    return await cmdAdminDiagnose(db, { cwd });
  } finally {
    db.close();
  }
};
const withDb = (fn) => {
  const db = openDb();
  try { return fn(db); } finally { db.close(); }
};

// pi and omp both keep sessions/<cwd-slug>/<timestamp>_<session id>.jsonl; omp also nests a subagent's sessions in a
// directory named after the parent file, which is deliberately one level too deep to count.
function writeSession(agentDir, id, ageMs = 0) {
  const dir = path.join(agentDir, 'sessions', '--work-demo--');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `2026-12-01T09-00-00-000Z_${id}.jsonl`);
  writeFileSync(file, '{"type":"session","version":3}\n');
  const at = (Date.now() - ageMs) / 1000;
  utimesSync(file, at, at);
  return file;
}

const PI_ID = '01a1ef40-133c-76bc-8110-b425a2740001';

test('pi running with no install and no hook: counted, labelled, with the install command (#579)', async () => {
  writeSession(piDir, PI_ID);
  writeSession(piDir, '01a1ef40-133c-76bc-8110-b425a2740002', 48 * 3600 * 1000); // outside the 24 h window
  const subDir = path.join(piDir, 'sessions', '--work-demo--', `2026-12-01T09-00-00-000Z_${PI_ID}`);
  mkdirSync(subDir, { recursive: true });
  writeFileSync(path.join(subDir, '2026-12-01T09-01-00-000Z_01a1ef40-133c-76bc-8110-b425a2740003.jsonl'), '{}\n');

  // Review: the count cannot tell an interactive session from a print/json run (the session header does not record the
  // mode, and the adapter skips those on purpose), so the line says what it includes and gives no advice it cannot back.
  // mutation: drop the "includes print/json runs" label -> red
  assert.match(diagnose(), /^pi {7}: extension not installed \(ccmem install pi\); last 24h 1 sessions on disk \(includes print\/json runs, which ccmem skips\), 0 seen by ccmem$/m);
  const result = await diagnoseResult();
  assert.deepEqual(result.pi_sessions_24h, { sessions: 1, missed: 1, installed: false, mode: 'active' });
  // No omp directory at all: nothing to say about omp.
  assert.deepEqual(result.omp_sessions_24h, { sessions: 0, missed: 0, installed: false, mode: 'active' });
  assert.doesNotMatch(diagnose(), /^OMP {6}:/m);
});

test('pi installed but no session seen: the count is reported, with no restart advice it cannot back (#579, review)', async () => {
  installPi({ agentDir: piDir, dataRoot, repoRoot: ROOT, execPath: NODE });
  const out = diagnose();
  // mutation: ignore the install record -> "not installed", red
  assert.match(out, /^pi {7}: extension installed; last 24h 1 sessions on disk \(includes print\/json runs, which ccmem skips\), 0 seen by ccmem$/m);
  // mutation: restore "installed but no hook has run ... restart pi" -> red
  assert.doesNotMatch(out, /restart|no hook has run|zero coverage/);
  assert.equal((await diagnoseResult()).pi_sessions_24h.installed, true);
});

test('a pi session the hooks recorded is not counted as missed (#579)', async () => {
  withDb((db) => db.prepare(`INSERT INTO session_context (session_id, project_key, tool_calls, message_count, duration_ms, last_seq, updated_at, agent)
    VALUES (?, 'p', 0, 0, 0, 0, ?, 'pi')`).run(PI_ID, Date.now()));
  writeSession(piDir, '01a1ef40-133c-76bc-8110-b425a2740004');
  // mutation: count sessions without the session_context lookup -> 0 seen, red
  assert.match(diagnose(), /^pi {7}: extension installed; last 24h 2 sessions on disk \(includes print\/json runs, which ccmem skips\), 1 seen by ccmem$/m);
});

test('omp gets the same count from its own directory (#579)', async () => {
  writeSession(ompDir, '01a1ef97-cb7c-7649-b87c-f052ac400001');
  assert.match(diagnose(), /^OMP {6}: extension not installed \(ccmem install omp\); last 24h 1 sessions on disk \(includes print runs, which ccmem skips\), 0 seen by ccmem$/m);
});

test('with ccmem off or in shadow the counts are not checked against the hooks, for pi and omp alike', async () => {
  try {
    for (const mode of ['off', 'shadow']) {
      withDb((db) => setMode(db, mode));
      const out = diagnose();
      // mutation: ignore the mode -> a missed count / zero-coverage line again, red
      assert.doesNotMatch(out, /seen by ccmem/, mode);
      assert.match(out, new RegExp(`^pi {7}: last 24h 2 sessions; not checked against the ccmem hooks while ccmem mode is ${mode} \\(hooks record no session then; ccmem mode active\\)$`, 'm'));
      assert.match(out, new RegExp(`^OMP {6}: last 24h 1 sessions; not checked against the ccmem hooks while ccmem mode is ${mode} `, 'm'));
      const result = await diagnoseResult();
      assert.equal(result.pi_sessions_24h.missed, null);
      assert.equal(result.omp_sessions_24h.missed, null);
    }
  } finally {
    withDb((db) => setMode(db, 'active'));
  }
});

test('hook calls from an unrecognised agent are counted per value (#577)', async () => {
  assert.doesNotMatch(diagnose(), /unrecognised agent/, 'omitted when zero');
  for (let i = 0; i < 2; i += 1) {
    const run = spawnSync(NODE, ['--no-warnings', '--experimental-sqlite', HOOK, 'prompt-submit', '--agent', 'bogus'],
      { cwd, env, encoding: 'utf8', input: JSON.stringify({ session_id: `bogus-${i}`, cwd, prompt: 'hello' }) });
    assert.equal(run.status, 0, run.stderr);
  }
  // mutation: drop the counter -> no line, red
  assert.match(diagnose(), /^Hooks {4}: 2 hook calls from an unrecognised agent 'bogus'$/m);
  assert.deepEqual((await diagnoseResult()).unrecognised_agents, [{ value: 'bogus', calls: 2 }]);
});

test('#577/#525: diagnose counts injections per agent in the last 24 h, and --json prints the result object', () => {
  const now = Date.now();
  withDb((db) => {
    const insert = db.prepare(`INSERT INTO recent_injections (session_id, prompt_idx, inject_source, mem_ids, created_at, agent) VALUES (?, ?, 'prompt_submit', '[]', ?, ?)`);
    insert.run('s-pi-1', 1, now - 1000, 'pi');
    insert.run('s-pi-1', 2, now - 900, 'pi');
    insert.run('s-codex-1', 1, now - 800, 'codex');
    insert.run('s-old', 1, now - 2 * 24 * 3_600_000, 'omp');
  });
  // mutation: drop injectionsByAgent from the result -> no line and no key, red
  assert.match(diagnose(), /^Injected : last 24h by agent: .*pi 2 \(1 sessions\)/m);
  assert.doesNotMatch(diagnose(), /^Injected : .*omp/m, 'older than 24 h is not counted');
  const json = spawnSync(NODE, ['--no-warnings', '--experimental-sqlite', CLI, 'admin', '--', 'diagnose', '--json'], { cwd, env, encoding: 'utf8' });
  assert.equal(json.status, 0, json.stderr);
  // mutation: drop the --json branch -> the text report is not JSON, red
  const parsed = JSON.parse(json.stdout);
  assert.deepEqual(parsed.injections_by_agent_24h.find((row) => row.agent === 'codex'), { agent: 'codex', injections: 1, sessions: 1 });
  assert.equal(typeof parsed.db.schema_version, 'number');
});

// #579 itself: pi and omp ran for days with session_start and stop in metrics.jsonl and no prompt_submit at all -- their
// turns were all started by extension messages, which ran no prompt hook -- and every readout looked healthy. diagnose
// now names an agent whose sessions start but whose prompts never reach the prompt hook.
test('an agent that starts sessions but never runs the prompt hook is named (#579)', async () => {
  const runHook = (mode, agent, sessionId, extra = {}) => {
    const run = spawnSync(NODE, ['--no-warnings', '--experimental-sqlite', HOOK, mode, '--agent', agent],
      { cwd, env, encoding: 'utf8', input: JSON.stringify({ session_id: sessionId, cwd, ...extra }) });
    assert.equal(run.status, 0, run.stderr);
  };
  runHook('session-start', 'omp', 'omp-cov-1');
  runHook('session-start', 'omp', 'omp-cov-2');
  runHook('session-start', 'pi', 'pi-cov-1');
  runHook('prompt-submit', 'pi', 'pi-cov-1', { prompt: 'how does the daemon restart' });

  const text = diagnose();
  // mutation: drop the WARN loop in commands/diagnose.mjs (or make no_prompt_coverage always false) -> no line, red
  assert.match(text, /^WARN {5}: omp ran 2 session starts and 0 prompt hooks in the last 14 days -- none of its prompts got per-prompt memory retrieval/m);
  // mutation: drop the prompt_submit === 0 condition -> pi is named too, red
  assert.doesNotMatch(text, /^WARN {5}: pi ran/m, 'pi ran its prompt hook');
  const { hook_calls_by_agent: calls } = await diagnoseResult();
  assert.equal(calls.days, 14);
  const omp = calls.agents.find((row) => row.agent === 'omp');
  assert.equal(omp.session_start, 2);
  assert.equal(omp.prompt_submit, 0);
  assert.equal(omp.no_prompt_coverage, true);
  assert.equal(calls.agents.find((row) => row.agent === 'pi').no_prompt_coverage, false);
});
