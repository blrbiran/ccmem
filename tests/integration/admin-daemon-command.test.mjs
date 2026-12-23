import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');

const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-admin-daemon-'));
const launchAgentDir = path.join(dataRoot, 'LaunchAgents');
const fakeLaunchctlPath = path.join(dataRoot, 'fake-launchctl.sh');
const fakeLaunchctlLog = path.join(dataRoot, 'fake-launchctl.log');
const fakeLaunchctlStatePath = path.join(dataRoot, 'fake-launchctl.loaded');
const DEFAULT_FAKE_LAUNCHCTL_SCRIPT = "#!/bin/sh\nprintf '%s\\n' \"$@\" >> \"$CCMEM_LAUNCHCTL_LOG\"\nexit 0\n";
mkdirSync(launchAgentDir, { recursive: true });
writeFileSync(fakeLaunchctlPath, DEFAULT_FAKE_LAUNCHCTL_SCRIPT);
chmodSync(fakeLaunchctlPath, 0o755);

function writeFakeLaunchctlScript(script) {
  writeFileSync(fakeLaunchctlPath, script);
  chmodSync(fakeLaunchctlPath, 0o755);
}

function resetFakeLaunchctlScript() {
  writeFakeLaunchctlScript(DEFAULT_FAKE_LAUNCHCTL_SCRIPT);
}

function createFakeClaudeBinary(dirName, helpText = '--json-schema') {
  const fakeClaudeDir = path.join(dataRoot, dirName);
  const fakeClaudePath = path.join(fakeClaudeDir, 'claude');
  mkdirSync(fakeClaudeDir, { recursive: true });
  writeFileSync(fakeClaudePath, `#!/bin/sh\nif [ \"$1\" = \"-p\" ] && [ \"$2\" = \"--help\" ]; then\n  printf %s\\n ${JSON.stringify(helpText)}\n  exit 0\nfi\nexit 0\n`);
  chmodSync(fakeClaudePath, 0o755);
  return { fakeClaudeDir, fakeClaudePath };
}

function withPrependedPath(dir, run) {
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}:${process.env.PATH ?? ''}`;

  try {
    return run();
  } finally {
    if (previousPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = previousPath;
    }
  }
}

function withDaemonInstallEnv(run) {
  const previousApiKey = process.env.ANTHROPIC_API_KEY;
  const previousSonnet = process.env.ANTHROPIC_DEFAULT_SONNET_MODEL;
  const previousFoundry = process.env.CLAUDE_CODE_USE_FOUNDRY;
  process.env.ANTHROPIC_API_KEY = 'test-api-key';
  process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'claude-sonnet-test';
  process.env.CLAUDE_CODE_USE_FOUNDRY = '1';

  try {
    return run();
  } finally {
    if (previousApiKey === undefined) {
      delete process.env.ANTHROPIC_API_KEY;
    } else {
      process.env.ANTHROPIC_API_KEY = previousApiKey;
    }
    if (previousSonnet === undefined) {
      delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL;
    } else {
      process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = previousSonnet;
    }
    if (previousFoundry === undefined) {
      delete process.env.CLAUDE_CODE_USE_FOUNDRY;
    } else {
      process.env.CLAUDE_CODE_USE_FOUNDRY = previousFoundry;
    }
  }
}

// The state file holds the loaded job's program (ProgramArguments[0] of the plist
// it was bootstrapped from), so `print` can answer what launchd runs. #625: like
// the real launchctl, bootstrap refuses an already loaded job with error 5, and
// print fails for a job that is not loaded. `slowBootout` leaves the lock row to
// a daemon that releases it a second later; `bootoutFails` refuses the bootout
// and keeps the job loaded.
function launchdLifecycleScript({ slowBootout = false, bootoutFails = false } = {}) {
  return [
    '#!/bin/sh',
    'printf \'%s\\n\' "$@" >> "$CCMEM_LAUNCHCTL_LOG"',
    'DB="$CCMEM_DATA_ROOT/global.db"',
    `STATE=${JSON.stringify(fakeLaunchctlStatePath)}`,
    'NOW=$(($(date +%s) * 1000))',
    'set_lock() {',
    '  sqlite3 "$DB" "INSERT OR REPLACE INTO daemon_lock (id, holder_pid, hostname, acquired_at, heartbeat_at, alive) VALUES (1, 9876, \'launchd-test-host\', $NOW, $NOW, 1);" >/dev/null 2>&1',
    '}',
    'case "$1" in',
    '  print)',
    '    if [ ! -f "$STATE" ]; then',
    '      echo "Could not find service com.ccmem.daemon in domain for user gui: 501" >&2',
    '      exit 113',
    '    fi',
    '    printf \'%s\\n\' "gui/501/com.ccmem.daemon = {" "	program = $(cat "$STATE")" "	pid = 9876" "}"',
    '    ;;',
    '  bootout)',
    ...(bootoutFails
      ? ['    echo "Boot-out failed: 1: Operation not permitted" >&2', '    exit 1']
      : [
        '    rm -f "$STATE"',
        slowBootout
          ? '    ( sleep 1; sqlite3 "$DB" "DELETE FROM daemon_lock;" ) >/dev/null 2>&1 &'
          : '    sqlite3 "$DB" "DELETE FROM daemon_lock; DELETE FROM tasks WHERE status = \'running\';" >/dev/null 2>&1'
      ]),
    '    ;;',
    '  bootstrap)',
    '    if [ -f "$STATE" ]; then',
    '      echo "Bootstrap failed: 5: Input/output error" >&2',
    '      exit 5',
    '    fi',
    '    echo "lock-rows-at-bootstrap=$(sqlite3 "$DB" "SELECT COUNT(*) FROM daemon_lock;" 2>/dev/null)" >> "$CCMEM_LAUNCHCTL_LOG"',
    '    awk \'/<key>ProgramArguments<\\/key>/ { f = 1; next } f && /<string>/ { sub(/.*<string>/, ""); sub(/<\\/string>.*/, ""); print; exit }\' "$3" > "$STATE"',
    '    set_lock',
    '    ;;',
    '  kickstart)',
    '    if [ ! -f "$STATE" ]; then',
    '      printf %s\\n "service not loaded" >&2',
    '      exit 1',
    '    fi',
    '    set_lock',
    '    ;;',
    'esac',
    'exit 0',
    ''
  ].join('\n');
}

function clearLaunchctlLog() {
  rmSync(fakeLaunchctlLog, { force: true });
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function restoreDaemonInstallEnv(previous) {
  if (previous.apiKey === undefined) {
    delete process.env.ANTHROPIC_API_KEY;
  } else {
    process.env.ANTHROPIC_API_KEY = previous.apiKey;
  }

  if (previous.sonnet === undefined) {
    delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL;
  } else {
    process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = previous.sonnet;
  }

  if (previous.foundry === undefined) {
    delete process.env.CLAUDE_CODE_USE_FOUNDRY;
  } else {
    process.env.CLAUDE_CODE_USE_FOUNDRY = previous.foundry;
  }
}

function saveDaemonInstallEnv() {
  return {
    apiKey: process.env.ANTHROPIC_API_KEY,
    sonnet: process.env.ANTHROPIC_DEFAULT_SONNET_MODEL,
    foundry: process.env.CLAUDE_CODE_USE_FOUNDRY
  };
}

function applyDaemonInstallEnv() {
  process.env.ANTHROPIC_API_KEY = 'test-api-key';
  process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'claude-sonnet-test';
  process.env.CLAUDE_CODE_USE_FOUNDRY = '1';
}

function withConfiguredDaemonInstallEnv(run) {
  const previous = saveDaemonInstallEnv();
  applyDaemonInstallEnv();

  try {
    return run();
  } finally {
    restoreDaemonInstallEnv(previous);
  }
}

function withPrependedPathEnv(dir, run) {
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}:${process.env.PATH ?? ''}`;

  try {
    return run();
  } finally {
    if (previousPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = previousPath;
    }
  }
}

function escapedPathPattern(value) {
  return new RegExp(escapeRegExp(value));
}

function setDefaultFakeLaunchctlScript() {
  resetFakeLaunchctlScript();
}

setDefaultFakeLaunchctlScript();

// Hermetic by default: codex / omp resolve to paths that do not exist, so the
// install check never runs a real codex or omp found on the developer's PATH.
// Tests that need them write their own config via writeBackendConfig().
const ABSENT_BACKEND_COMMANDS = {
  codex: path.join(dataRoot, 'absent-bin', 'codex'),
  omp: path.join(dataRoot, 'absent-bin', 'omp')
};

function writeBackendConfig(llm = {}) {
  writeFileSync(
    path.join(dataRoot, 'config.json'),
    JSON.stringify({ llm: { ...llm, commands: { ...ABSENT_BACKEND_COMMANDS, ...(llm.commands ?? {}) } } })
  );
}

writeBackendConfig();

process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_TEST_DAEMON_STABLE_ROOT = dataRoot;
process.env.CCMEM_DATA_ROOT = dataRoot;
process.env.CCMEM_LAUNCHAGENT_DIR = launchAgentDir;

const env = {
  ...process.env,
  CCMEM_TEST_MODE: '1',
  CCMEM_DATA_ROOT: dataRoot,
  CCMEM_LAUNCHAGENT_DIR: launchAgentDir
};

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NODE = process.execPath;
const CLI = path.join(ROOT, 'scripts/cli.mjs');
const BIN = path.join(ROOT, 'bin/ccmem');

const { openDb } = await import('../../scripts/lib/db.mjs');
const { cmdAdminDaemon, getLaunchAgentPath, maybeRespawnContainerFallback, resolveInstallNodePath } = await import('../../scripts/lib/admin/daemon.mjs');

function resetAdminTables(db) {
  db.prepare(`DELETE FROM daemon_lock`).run();
  db.prepare(`DELETE FROM tasks`).run();
}

function seedAliveDaemon(db, now = Date.now()) {
  db.prepare(
    `INSERT INTO daemon_lock (id, holder_pid, hostname, acquired_at, heartbeat_at, alive)
     VALUES (1, ?, ?, ?, ?, 1)`
  ).run(4321, 'test-host', now - 5000, now - 800);
  db.prepare(
    `INSERT INTO config_kv (key, value, set_at)
     VALUES ('daemon_startup_schema_version', '10', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, set_at = excluded.set_at`
  ).run(now - 5000);

  db.prepare(
    `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, started_at, status)
     VALUES ('summarize_pending', '{}', ?, ?, ?, 'running')`
  ).run(now - 2000, now - 2000, now - 1000);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readDaemonLock() {
  const db = openDb();
  const row = db.prepare(`SELECT holder_pid, hostname, heartbeat_at FROM daemon_lock WHERE id = 1`).get() ?? null;
  db.close();
  return row;
}

async function waitForDaemonLock(present, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const row = readDaemonLock();
    if (present && row) {
      return row;
    }

    if (!present && !row) {
      return true;
    }

    await sleep(50);
  }

  return null;
}

async function stopRunningDaemon() {
  const row = readDaemonLock();
  if (!row) {
    return;
  }

  try {
    process.kill(row.holder_pid, 'SIGTERM');
  } catch (error) {
    if (error?.code !== 'ESRCH') {
      throw error;
    }
  }

  const stopped = await waitForDaemonLock(false);
  if (!stopped) {
    const db = openDb();
    db.prepare(`DELETE FROM daemon_lock WHERE id = 1`).run();
    db.close();
  }
}

function readLaunchctlLog() {
  return existsSync(fakeLaunchctlLog) ? readFileSync(fakeLaunchctlLog, 'utf8') : '';
}

async function withFakeLaunchctl(run) {
  const previousBin = process.env.CCMEM_LAUNCHCTL_BIN;
  const previousLog = process.env.CCMEM_LAUNCHCTL_LOG;
  process.env.CCMEM_LAUNCHCTL_BIN = fakeLaunchctlPath;
  process.env.CCMEM_LAUNCHCTL_LOG = fakeLaunchctlLog;
  rmSync(fakeLaunchctlLog, { force: true });

  try {
    return await run();
  } finally {
    if (previousBin === undefined) {
      delete process.env.CCMEM_LAUNCHCTL_BIN;
    } else {
      process.env.CCMEM_LAUNCHCTL_BIN = previousBin;
    }

    if (previousLog === undefined) {
      delete process.env.CCMEM_LAUNCHCTL_LOG;
    } else {
      process.env.CCMEM_LAUNCHCTL_LOG = previousLog;
    }
  }
}

test.afterEach(async (t) => {
  const wrapperCommand = `/bin/sh ${path.join(dataRoot, 'daemon-wrapper.sh')}`;
  // A daemon lock can be gone before the detached supervisor has exited. A
  // fixture-owned supervisor must be stopped too; otherwise it can recreate
  // global.db while teardown removes the temporary store.
  const wrapperGroups = () => execFileSync('/bin/ps', ['-ax', '-o', 'pgid=', '-o', 'command='], { encoding: 'utf8' })
    .split('\n').flatMap((line) => {
      const match = line.trim().match(/^(\d+)\s+(.+)$/);
      return match?.[2] === wrapperCommand ? [Number(match[1])] : [];
    });
  const groups = wrapperGroups();
  if (groups.length) {
    t.diagnostic(`stopping ${groups.length} surviving fixture wrapper(s)`);
    for (const group of groups) {
      try {
        process.kill(-group, 'SIGTERM');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
    const deadline = Date.now() + 3000;
    while (wrapperGroups().length && Date.now() < deadline) await sleep(50);
    assert.deepEqual(wrapperGroups(), [], 'fixture supervisors cannot outlive teardown');
  }
  await stopRunningDaemon();
  rmSync(getLaunchAgentPath(), { force: true });
  rmSync(fakeLaunchctlLog, { force: true });
  rmSync(fakeLaunchctlStatePath, { force: true });
  resetFakeLaunchctlScript();
  const db = openDb();
  resetAdminTables(db);
  db.close();
});

test('cmdAdminDaemon returns live daemon status and running task', async () => {
  const db = openDb();
  resetAdminTables(db);
  seedAliveDaemon(db);

  const result = await cmdAdminDaemon(db, { verb: 'status' });

  assert.equal(result.alive, true);
  assert.equal(result.pid, 4321);
  assert.equal(result.hostname, 'test-host');
  assert.equal(result.startup_schema_version, 10);
  assert.equal(typeof result.uptime_sec, 'number');
  assert.equal(result.running_task.type, 'summarize_pending');
  assert.equal(typeof result.heartbeat_age_ms, 'number');
  db.close();
});

test('cmdAdminDaemon start, restart, and stop manage the daemon lifecycle', async () => {
  const db = openDb();
  resetAdminTables(db);

  const started = await cmdAdminDaemon(db, { verb: 'start' });
  assert.equal(started.status, 'started');
  assert.equal(typeof started.pid, 'number');

  const liveRow = await waitForDaemonLock(true);
  assert.equal(liveRow?.holder_pid, started.pid);

  const restarted = await cmdAdminDaemon(db, { verb: 'restart' });
  assert.equal(restarted.status, 'restarted');
  assert.equal(restarted.previous_pid, started.pid);
  assert.equal(typeof restarted.pid, 'number');

  const restartedRow = await waitForDaemonLock(true);
  assert.equal(restartedRow?.holder_pid, restarted.pid);

  const stopped = await cmdAdminDaemon(db, { verb: 'stop' });
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.pid, restarted.pid);
  db.close();

  assert.equal(await waitForDaemonLock(false), true);
});

// Tester #460: stop SIGTERMed whatever pid the lock row named. A global.db restored or copied from elsewhere carries
// another machine's or another process's pid, and on the tester's machine stopping a copied store stopped the real
// daemon (launchd bootout of the one global job). Stop now signals only a ccmem daemon of this host, and boots out the
// launchd job only when it serves this data root; otherwise it refuses by name and signals nothing.
function bystander() {
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  return child;
}
function seedLock(db, pid, hostname) {
  const now = Date.now();
  db.prepare(`INSERT INTO daemon_lock (id, holder_pid, hostname, acquired_at, heartbeat_at, alive) VALUES (1, ?, ?, ?, ?, 1)`).run(pid, hostname, now - 5000, now - 100);
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('daemon stop refuses a lock row from another host and signals nothing (#460)', async () => {
  const db = openDb();
  resetAdminTables(db);
  const child = bystander();
  try {
    seedLock(db, child.pid, 'some-other-host');
    const result = await cmdAdminDaemon(db, { verb: 'stop' });
    // mutation: drop the hostname check -> the bystander is SIGTERMed and status is stopped/stop_timeout, red
    assert.equal(result.status, 'refused');
    assert.match(result.reason, /some-other-host/);
    assert.equal(alive(child.pid), true, 'the process the lock row named was not signalled');
    assert.ok(db.prepare(`SELECT 1 FROM daemon_lock WHERE id = 1`).get(), 'the lock row is left for the person to judge');
  } finally {
    child.kill('SIGKILL');
    db.close();
  }
});

test('daemon stop refuses a pid of this host that is not a ccmem daemon and signals nothing (#460)', async () => {
  const db = openDb();
  resetAdminTables(db);
  const child = bystander();
  try {
    seedLock(db, child.pid, os.hostname());
    const result = await cmdAdminDaemon(db, { verb: 'stop' });
    // mutation: drop the process identity check -> the bystander is SIGTERMed, red
    assert.equal(result.status, 'refused');
    assert.match(result.reason, new RegExp(`pid ${child.pid} is not a ccmem daemon`));
    assert.equal(alive(child.pid), true);
  } finally {
    child.kill('SIGKILL');
    db.close();
  }
});

test('daemon stop does not boot out a launchd daemon that serves another data root (#460)', async () => {
  await withFakeLaunchctl(async () => {
    mkdirSync(path.dirname(getLaunchAgentPath()), { recursive: true });
    writeFileSync(getLaunchAgentPath(), '<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.ccmem.daemon</string>'
      + '<key>EnvironmentVariables</key><dict><key>CCMEM_DATA_ROOT</key><string>/Users/someone/.claude/ccmem</string></dict></dict></plist>\n');
    const db = openDb();
    resetAdminTables(db);
    try {
      const result = await cmdAdminDaemon(db, { verb: 'stop' });
      // mutation: drop the data-root comparison -> launchctl bootout is called, red
      assert.equal(result.status, 'refused');
      assert.match(result.reason, /serves \/Users\/someone\/\.claude\/ccmem/);
      assert.doesNotMatch(readLaunchctlLog(), /bootout/);
    } finally {
      db.close();
    }
  });
});

// #460 residual: restart stops before it starts, so it booted out the one global launchd job even when that job served
// another data root -- the same harm `daemon stop` refuses. It now refuses the same way, through the CLI too.
test('daemon restart does not boot out a launchd daemon that serves another data root (#460)', async () => {
  mkdirSync(path.dirname(getLaunchAgentPath()), { recursive: true });
  writeFileSync(getLaunchAgentPath(), '<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.ccmem.daemon</string>'
    + '<key>EnvironmentVariables</key><dict><key>CCMEM_DATA_ROOT</key><string>/Users/someone/.claude/ccmem</string></dict></dict></plist>\n');
  const db = openDb();
  resetAdminTables(db);
  db.close();
  rmSync(fakeLaunchctlLog, { force: true });
  try {
    const result = spawnSync(NODE, [CLI, 'admin', '--', 'daemon', 'restart'], {
      cwd: REPO_ROOT,
      env: { ...env, CCMEM_LAUNCHCTL_BIN: fakeLaunchctlPath, CCMEM_LAUNCHCTL_LOG: fakeLaunchctlLog },
      encoding: 'utf8'
    });
    // mutation: restart calls stopDaemon without the data-root check -> launchctl bootout is called, red
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /ccmem: daemon restart refused — the installed launchd daemon serves \/Users\/someone\/\.claude\/ccmem/);
    assert.equal(existsSync(fakeLaunchctlLog) ? readFileSync(fakeLaunchctlLog, 'utf8') : '', '', 'launchctl was not called at all');
  } finally {
    rmSync(getLaunchAgentPath(), { force: true });
  }
});

test('cmdAdminDaemon install and uninstall manage a launchd plist', async () => {
  await withFakeLaunchctl(async () => {
    const fakeClaudeDir = path.join(dataRoot, 'fake-claude-bin');
    const fakeClaudePath = path.join(fakeClaudeDir, 'claude');
    mkdirSync(fakeClaudeDir, { recursive: true });
    writeFileSync(fakeClaudePath, '#!/bin/sh\nif [ "$1" = "-p" ] && [ "$2" = "--help" ]; then\n  printf %s\\n "--json-schema"\n  exit 0\nfi\nexit 0\n');
    chmodSync(fakeClaudePath, 0o755);

    const previousApiKey = process.env.ANTHROPIC_API_KEY;
    const previousSonnet = process.env.ANTHROPIC_DEFAULT_SONNET_MODEL;
    const previousFoundry = process.env.CLAUDE_CODE_USE_FOUNDRY;
    const previousPath = process.env.PATH;
    process.env.ANTHROPIC_API_KEY = 'test-api-key';
    process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'claude-sonnet-test';
    process.env.CLAUDE_CODE_USE_FOUNDRY = '1';
    process.env.PATH = `${fakeClaudeDir}:${process.env.PATH ?? ''}`;

    const db = openDb();
    resetAdminTables(db);

    try {
      const installed = await cmdAdminDaemon(db, { verb: 'install' });
      assert.equal(installed.status, 'installed');
      assert.equal(existsSync(installed.plist_path), true);
      assert.match(installed.plist, /com\.ccmem\.daemon/);
      assert.match(installed.plist, /--no-warnings/);
      assert.match(installed.plist, /--experimental-sqlite/);
      assert.match(installed.plist, /CCMEM_DATA_ROOT/);
      assert.match(installed.plist, /CCMEM_CLAUDE_P_COMMAND/);
      assert.match(installed.plist, new RegExp(fakeClaudePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.match(installed.plist, />1</);
      assert.match(installed.plist, /ANTHROPIC_API_KEY/);
      assert.match(installed.plist, /test-api-key/);
      assert.match(installed.plist, /ANTHROPIC_DEFAULT_SONNET_MODEL/);
      assert.match(installed.plist, /claude-sonnet-test/);
      assert.match(installed.plist, /CLAUDE_CODE_USE_FOUNDRY/);
      assert.match(installed.plist, new RegExp(dataRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

      const uninstalled = await cmdAdminDaemon(db, { verb: 'uninstall' });
      assert.equal(uninstalled.status, 'uninstalled');
      assert.equal(existsSync(installed.plist_path), false);

      const log = readLaunchctlLog();
      assert.match(log, /bootstrap/);
      assert.match(log, /bootout/);
    } finally {
      db.close();
      if (previousApiKey === undefined) {
        delete process.env.ANTHROPIC_API_KEY;
      } else {
        process.env.ANTHROPIC_API_KEY = previousApiKey;
      }
      if (previousSonnet === undefined) {
        delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL;
      } else {
        process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = previousSonnet;
      }
      if (previousFoundry === undefined) {
        delete process.env.CLAUDE_CODE_USE_FOUNDRY;
      } else {
        process.env.CLAUDE_CODE_USE_FOUNDRY = previousFoundry;
      }
      if (previousPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = previousPath;
      }
    }
  });
});

function createFakeBackendBinary(dirName, name, helpText) {
  const dir = path.join(dataRoot, dirName);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  // Answers --help only; any other call fails, so a probe that ran a prompt would show.
  writeFileSync(file, `#!/bin/sh\nfor a in "$@"; do [ "$a" = "--help" ] && { printf %s\\n ${JSON.stringify(helpText)}; exit 0; }; done\nexit 1\n`);
  chmodSync(file, 0o755);
  return dir;
}

async function installWithBackends({ llm, codexHelp, ompHelp }) {
  const { fakeClaudeDir } = createFakeClaudeBinary(`fake-backend-claude-${Math.random().toString(36).slice(2)}`);
  const dirs = [fakeClaudeDir];
  const commands = {};
  if (codexHelp !== undefined) {
    const dir = createFakeBackendBinary(`fake-codex-${Math.random().toString(36).slice(2)}`, 'codex', codexHelp);
    dirs.push(dir);
    // Absolute: the dir is deliberately not on the install shell PATH, so it can
    // only reach the plist PATH through the backend resolution under test.
    commands.codex = path.join(dir, 'codex');
  }
  if (ompHelp !== undefined) {
    const dir = createFakeBackendBinary(`fake-omp-${Math.random().toString(36).slice(2)}`, 'omp', ompHelp);
    dirs.push(dir);
    commands.omp = path.join(dir, 'omp');
  }
  writeBackendConfig({ ...llm, commands });

  return withFakeLaunchctl(async () => {
    const savedEnv = saveDaemonInstallEnv();
    const previousPath = process.env.PATH;
    applyDaemonInstallEnv();
    process.env.PATH = `${dirs[0]}${path.delimiter}${previousPath ?? ''}`;
    const db = openDb();
    resetAdminTables(db);
    try {
      const result = await cmdAdminDaemon(db, { verb: 'install' });
      if (result.status === 'installed') await cmdAdminDaemon(db, { verb: 'uninstall' });
      return { result, dirs };
    } finally {
      db.close();
      process.env.PATH = previousPath;
      restoreDaemonInstallEnv(savedEnv);
      writeBackendConfig();
    }
  });
}

test('install fails when llm.backend=codex lacks --ephemeral', async () => {
  const { result } = await installWithBackends({ llm: { backend: 'codex' }, codexHelp: 'usage: codex exec' });
  assert.equal(result.status, 'version_check_failed');
  assert.match(result.reason, /codex capability check failed/);
  assert.match(result.reason, /--ephemeral/);
});

test('install fails when llm.backend=omp is missing', async () => {
  const { result } = await installWithBackends({ llm: { backend: 'omp' } });
  assert.equal(result.status, 'version_check_failed');
  assert.match(result.reason, /llm\.backend=omp/);
});

test('install with every backend good puts each binary dir on the plist PATH', async () => {
  const { result, dirs } = await installWithBackends({ llm: {}, codexHelp: '--ephemeral', ompHelp: '--no-extensions' });
  assert.equal(result.status, 'installed');
  assert.equal(result.warnings, undefined);
  const pathValue = /<key>PATH<\/key><string>([^<]*)<\/string>/.exec(result.plist)[1].split(path.delimiter);
  for (const dir of dirs) {
    assert.ok(pathValue.includes(dir), `${dir} missing from plist PATH`);
  }
});

test('a missing failover-only backend warns and is left off PATH instead of failing install', async () => {
  const { result, dirs } = await installWithBackends({ llm: {}, ompHelp: '--no-extensions' });
  assert.equal(result.status, 'installed');
  assert.deepEqual(result.warnings, ['codex not found; failover to codex will not work']);
  assert.equal(result.plist.includes('absent-bin'), false);
  assert.match(result.plist, new RegExp(escapeRegExp(dirs[1])));
});

test('a failover-only backend failing its probe warns and names the backend', async () => {
  const { result } = await installWithBackends({ llm: {}, codexHelp: 'usage: codex exec', ompHelp: '--no-extensions' });
  assert.equal(result.status, 'installed');
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /codex capability check failed/);
  assert.match(result.warnings[0], /--ephemeral/);
});

test('resolveInstallNodePath prefers explicit and configured existing node paths', () => {
  const existingNodePath = fileURLToPath(import.meta.url);

  assert.equal(
    resolveInstallNodePath(
      { CCMEM_INSTALL_NODE_PATH: existingNodePath },
      { daemon: { platform_install_fallback_node_paths: ['/missing/node'] } }
    ),
    existingNodePath
  );

  assert.equal(
    resolveInstallNodePath(
      {},
      { daemon: { platform_install_fallback_node_paths: ['/missing/node', existingNodePath] } }
    ),
    existingNodePath
  );
});

test('cli admin daemon status prints live daemon summary', () => {
  const db = openDb();
  resetAdminTables(db);
  seedAliveDaemon(db);
  db.close();

  const output = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'status'], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8'
  });

  assert.match(output, /ccmem: daemon alive pid=4321/);
  assert.match(output, /host=test-host/);
  assert.match(output, /startup_schema=10/);
  assert.match(output, /uptime_sec=\d+/);
  assert.match(output, /running=summarize_pending#\d+/);
});

// #581: seedAliveDaemon records no code stamp, so status must say the running code's freshness
// is unknown rather than claim it fresh. A daemon started before this feature (or one whose
// code has since changed on disk) must not read as healthy.
test('cli admin daemon status reports stale code when no startup code stamp was recorded (#581)', () => {
  const db = openDb();
  resetAdminTables(db);
  db.prepare(`DELETE FROM config_kv WHERE key LIKE 'daemon_startup_code_stamp'`).run();
  seedAliveDaemon(db);
  db.close();

  const output = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'status'], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8'
  });

  assert.match(output, /code\/schema STALE/);
  assert.match(output, /unknown-startup-stamp/);
});

test('cli admin daemon status reports the code fresh when the stamp matches the file on disk (#581)', async () => {
  const { daemonCodeStamp } = await import('../../scripts/daemon/self-restart.mjs');
  const db = openDb();
  resetAdminTables(db);
  seedAliveDaemon(db);
  const stamp = daemonCodeStamp();
  db.prepare(
    `INSERT INTO config_kv (key, value, set_at)
     VALUES ('daemon_startup_code_stamp', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, set_at = excluded.set_at`
  ).run(JSON.stringify(stamp), Date.now());
  // Align the schema pair so only the code verdict is under test.
  const latest = (await import('../../scripts/lib/db.mjs')).latestMigrationVersion();
  db.prepare(
    `INSERT INTO config_kv (key, value, set_at)
     VALUES ('daemon_startup_schema_version', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, set_at = excluded.set_at`
  ).run(String(latest), Date.now());
  db.close();

  const output = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'status'], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8'
  });

  assert.doesNotMatch(output, /code\/schema STALE/);
});

// Tester #445: the daemon read "alive" for weeks while every summarize_pending
// run failed (backend exit 1), so status must say when extraction last worked.
// The newest success is a pre-#444 'completed' row: older stores still carry
// those, and ignoring them would report an extraction outage that never happened.
test('cli admin daemon status shows when memory extraction last succeeded and recent failures', () => {
  const now = Date.now();
  const hour = 60 * 60 * 1000;
  const newestError = `codex exec exit 1 ${'x'.repeat(200)}`;
  const db = openDb();
  resetAdminTables(db);
  seedAliveDaemon(db, now);
  const insert = db.prepare(
    `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, started_at, finished_at, status, error_excerpt, outcome)
     VALUES (?, '{}', ?, ?, ?, ?, ?, ?, ?)`
  );
  const row = (type, finishedAt, status, error = null) => insert.run(type, finishedAt, finishedAt, finishedAt, finishedAt, status, error, error === null ? 'success' : 'failure');
  row('summarize_pending', now - 30 * hour, 'success');
  row('summarize_pending', now - 20 * hour, 'completed');
  row('summarize_pending', now - 26 * hour, 'failed', 'too old for the 24h count');
  row('summarize_pending', now - 3 * hour, 'failed', 'older failure');
  row('summarize_pending', now - 1 * hour, 'failed', newestError);
  row('security_audit', now - 10 * 60 * 1000, 'failed', 'another task type is not extraction');
  db.close();

  const output = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'status'], { cwd: REPO_ROOT, env, encoding: 'utf8' });

  const d = new Date(now - 20 * hour);
  const pad = (n) => String(n).padStart(2, '0');
  const expectedTime = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const line = output.split('\n').find((l) => l.startsWith('ccmem: memory extraction '));
  assert.ok(line, `no memory extraction line in:\n${output}`);
  assert.equal(
    line,
    `ccmem: memory extraction last_success=${expectedTime} skipped_24h=0 failed_24h=2 timeouts_24h=0 last_error=${newestError.slice(0, 120)}`
  );
});

test('cli admin daemon status shows reclaimed, retry and gap counts separately from failures', () => {
  const now = Date.now();
  const hour = 60 * 60 * 1000;
  const db = openDb();
  resetAdminTables(db);
  seedAliveDaemon(db, now);
  const insert = db.prepare(
    `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, started_at, finished_at, status, error_excerpt, outcome)
     VALUES ('summarize_pending', '{}', ?, ?, ?, ?, ?, ?, ?)`
  );
  const row = (at, status, error, outcome) => insert.run(at, at, at, at, status, error, outcome);
  row(now - 4 * hour, 'failed', 'provider exit 2', 'failure');
  row(now - 3 * hour, 'skipped', 'skipped: chunk_retry: exit 9', 'chunk_retry');
  row(now - 2 * hour, 'skipped', 'skipped: chunk_failed: exhausted', 'observation_gap');
  row(now - hour, 'failed', 'daemon exited while this task was running', 'reclaimed');
  db.close();

  const output = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'status'], { cwd: REPO_ROOT, env, encoding: 'utf8' });

  assert.match(output, /^ccmem: memory extraction .* skipped_24h=0 failed_24h=3 timeouts_24h=0 last_error=skipped: chunk_failed: exhausted$/m);
  assert.match(output, /^ccmem: memory extraction recovery reclaimed_24h=1 chunk_retry_24h=1 observation_gap_24h=1$/m);
});

test('cli admin daemon status says never when memory extraction has never succeeded', () => {
  const now = Date.now();
  const db = openDb();
  resetAdminTables(db);
  seedAliveDaemon(db, now);
  db.close();

  const output = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'status'], { cwd: REPO_ROOT, env, encoding: 'utf8' });

  assert.match(output, /^ccmem: memory extraction last_success=never skipped_24h=0 failed_24h=0 timeouts_24h=0 last_error=none$/m);
});

// Tester #496: a summarize task with no transcript was recorded 'success', so the
// extraction line stayed green while nothing was extracted. A bad payload in the
// last 24h must produce a warn line naming it.
test('cli admin daemon status warns when a summarize task had no transcript', () => {
  const now = Date.now();
  const db = openDb();
  resetAdminTables(db);
  seedAliveDaemon(db, now);
  db.prepare(
    `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, started_at, finished_at, status, error_excerpt, outcome)
     VALUES ('summarize_pending', '{}', ?, ?, ?, ?, 'skipped', 'skipped: no-transcript', 'skip')`
  ).run(now - 2000, now - 2000, now - 1000, now - 1000);
  db.prepare(
    `INSERT INTO audit_log (ts, action, affected_ids, details) VALUES (?, 'summarize_pending_bad_payload', NULL, '{"reason":"no-transcript"}')`
  ).run(now - 1000);
  db.close();

  try {
    const result = spawnSync(NODE, [CLI, 'admin', '--', 'daemon', 'status'], { cwd: REPO_ROOT, env, encoding: 'utf8' });

    assert.match(result.stderr, /^ccmem: warn 1 summarize task\(s\) in the last 24h had no transcript/m);
    assert.match(result.stderr, /skipped_24h=1/);
  } finally {
    // resetAdminTables clears tasks, not the audit rows this fixture wrote; a
    // leaked bad-payload row would make every later status read warn.
    const cleanup = openDb();
    cleanup.prepare(`DELETE FROM audit_log WHERE action = 'summarize_pending_bad_payload'`).run();
    cleanup.close();
  }
});

test('cli admin daemon status stays quiet when every summarize task had a transcript', () => {
  const now = Date.now();
  const db = openDb();
  resetAdminTables(db);
  seedAliveDaemon(db, now);
  db.close();

  const result = spawnSync(NODE, [CLI, 'admin', '--', 'daemon', 'status'], { cwd: REPO_ROOT, env, encoding: 'utf8' });

  assert.ok(!/had no transcript/.test(result.stderr), `unexpected warn line:\n${result.stderr}`);
});

// Tester #496 (remaining): a skip that is NOT a bad payload (a short session, an
// incomplete snapshot, an excerpt the cleaner emptied) writes no bad-payload audit,
// so the warn line above stays silent. The health read must still distinguish it
// from a real extraction: skipped_24h counts it, last_success does not.
test('cli admin daemon status counts a non-payload skip without claiming a success', () => {
  const now = Date.now();
  const db = openDb();
  resetAdminTables(db);
  seedAliveDaemon(db, now);
  db.prepare(
    `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, started_at, finished_at, status, error_excerpt, outcome)
     VALUES ('summarize_pending', '{}', ?, ?, ?, ?, 'skipped', 'skipped: incomplete-snapshot', 'skip')`
  ).run(now - 2000, now - 2000, now - 1000, now - 1000);
  db.close();

  const result = spawnSync(NODE, [CLI, 'admin', '--', 'daemon', 'status'], { cwd: REPO_ROOT, env, encoding: 'utf8' });

  assert.match(result.stdout, /^ccmem: memory extraction last_success=never skipped_24h=1 failed_24h=0 /m);
  // No bad-payload audit: the no-transcript warn does not fire, and it should not.
  assert.ok(!/had no transcript/.test(result.stderr), `unexpected warn line:\n${result.stderr}`);
});

// Tester #475: a summarize_pending sat 'queued' for 242 s and nothing said whether it was waiting
// or lost. Status names the oldest due task's age, marks it past the cron --issues threshold, and
// says how long ago the daemon was last woken. A task scheduled in the future is not due yet.
test('cli admin daemon status reports the oldest due queued task and the last wake', () => {
  const now = Date.now();
  const db = openDb();
  resetAdminTables(db);
  seedAliveDaemon(db, now);
  const insert = db.prepare(
    `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status) VALUES (?, '{}', ?, ?, 'queued')`
  );
  insert.run('summarize_pending', now - 400 * 1000, now - 400 * 1000);
  insert.run('summarize_pending', now - 10 * 1000, now - 10 * 1000);
  insert.run('vec_backfill', now + 3600 * 1000, now);
  db.close();
  rmSync(path.join(dataRoot, 'daemon.wake'), { force: true });
  rmSync(path.join(dataRoot, 'daemon.wake.now'), { force: true });

  const output = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'status'], { cwd: REPO_ROOT, env, encoding: 'utf8' });

  const line = output.split('\n').find((l) => l.startsWith('ccmem: queue '));
  assert.ok(line, `no queue line in:\n${output}`);
  assert.match(line, /^ccmem: queue due=2 oldest_age_sec=(400|401|402) OVERDUE last_wake_sec=never$/);
});

test('cli admin daemon status queue line has no overdue mark when the queue is fresh', () => {
  const now = Date.now();
  const db = openDb();
  resetAdminTables(db);
  seedAliveDaemon(db, now);
  db.prepare(
    `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status) VALUES ('summarize_pending', '{}', ?, ?, 'queued')`
  ).run(now - 20 * 1000, now - 20 * 1000);
  db.close();
  writeFileSync(path.join(dataRoot, 'daemon.wake'), String(now));

  const output = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'status'], { cwd: REPO_ROOT, env, encoding: 'utf8' });

  assert.match(output, /^ccmem: queue due=1 oldest_age_sec=(20|21|22) last_wake_sec=\d+$/m);
});

// The real store holds millions of task rows with no index on (type, status, finished_at): a full scan took
// 24.68 s there, so status reads only the newest rows by rowid, and says so instead of claiming "never".
test('extraction health reads only the newest tasks and names the window when no success is inside it', async () => {
  const { describeExtractionHealth } = await import('../../scripts/lib/admin/daemon.mjs');
  const now = Date.now();
  const db = openDb();
  resetAdminTables(db);
  const insert = db.prepare(
    `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, started_at, finished_at, status, error_excerpt, outcome)
     VALUES (?, '{}', ?, ?, ?, ?, ?, ?, ?)`
  );
  insert.run('summarize_pending', now - 5000, now - 5000, now - 5000, now - 5000, 'success', null, 'success');
  insert.run('vec_backfill', now - 2000, now - 2000, now - 2000, now - 2000, 'failed', '429', 'failure');
  insert.run('summarize_pending', now - 1000, now - 1000, now - 1000, now - 1000, 'failed', 'exit 1', 'failure');
  try {
    // Ruling: tester #496 — describeExtractionHealth now also counts what it used to
    // call a success: a summarize task with no transcript is 'skipped', and the
    // bad-payload audit it still writes is counted. The two zeroes below are the
    // point (this fixture has neither), so the shape assertion gains them rather
    // than being loosened.
    // Ruling (human, 2026-12-01 session 94b2f66d: necessary criteria may be rewritten): the #496 follow-up adds the
    // newest extracted memory's time; this fixture holds none, so it is null, asserted rather than dropped.
    // Transcript cursor Rev6 adds the lost-Stop sweep count; this fixture swept nothing, so it is 0.
    // #767 adds the resumable-outcome counts beside failures; this fixture has no reclaim, retry or gap rows.
    // Spec 2026-12-23 B3 adds the backend retries and their newest error; none here either.
    assert.deepEqual(describeExtractionHealth(db, now, 2), {
      last_success_at: null,
      newest_memory_at: null,
      failed_24h: 1,
      timeouts_24h: 0,
      skipped_24h: 0,
      reclaimed_24h: 0,
      backend_retry_24h: 0,
      chunk_retry_24h: 0,
      observation_gap_24h: 0,
      bad_payload_24h: 0,
      stop_swept_24h: 0,
      last_error: 'exit 1',
      last_backend_error: null,
      scanned_rows: 2
    });
    assert.equal(describeExtractionHealth(db, now, 10).last_success_at, now - 5000);
    // A window wider than the table's highest id covers every row, so the answer is not windowed.
    assert.equal(describeExtractionHealth(db, now, Number.MAX_SAFE_INTEGER).scanned_rows, null);
  } finally {
    db.close();
  }
});

test('bin ccmem suppresses sqlite experimental warning for daemon status', () => {
  const db = openDb();
  resetAdminTables(db);
  seedAliveDaemon(db);
  db.close();

  const output = execFileSync(BIN, ['admin', 'daemon', 'status'], {
    cwd: ROOT,
    env,
    encoding: 'utf8'
  });

  assert.doesNotMatch(output, /ExperimentalWarning/);
  assert.match(output, /ccmem: daemon alive pid=4321/);
  assert.match(output, /startup_schema=10/);
  assert.match(output, /running=summarize_pending#\d+/);
});

test('cli admin daemon start, restart, and stop manage a detached daemon', async () => {
  const db = openDb();
  resetAdminTables(db);
  db.close();

  const startOutput = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'start'], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8'
  });
  assert.match(startOutput, /ccmem: daemon started pid=\d+/);

  const startedRow = await waitForDaemonLock(true);
  assert.equal(typeof startedRow?.holder_pid, 'number');

  const restartOutput = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'restart'], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8'
  });
  assert.match(restartOutput, /ccmem: daemon restarted pid=\d+/);

  const restartedRow = await waitForDaemonLock(true);
  assert.equal(typeof restartedRow?.holder_pid, 'number');

  const stopOutput = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'stop'], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8'
  });
  assert.match(stopOutput, /ccmem: daemon stopped pid=\d+/);
  assert.equal(await waitForDaemonLock(false), true);
});

test('cli admin daemon install and uninstall manage a launchd plist', () => {
  rmSync(fakeLaunchctlLog, { force: true });
  const fakeClaudeDir = path.join(dataRoot, 'fake-cli-claude-bin');
  const fakeClaudePath = path.join(fakeClaudeDir, 'claude');
  mkdirSync(fakeClaudeDir, { recursive: true });
  writeFileSync(fakeClaudePath, '#!/bin/sh\nif [ "$1" = "-p" ] && [ "$2" = "--help" ]; then\n  printf %s\\n "--json-schema"\n  exit 0\nfi\nexit 0\n');
  chmodSync(fakeClaudePath, 0o755);

  const cliEnv = {
    ...env,
    PATH: `${fakeClaudeDir}:${env.PATH ?? process.env.PATH ?? ''}`,
    ANTHROPIC_API_KEY: 'test-api-key',
    ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-test',
    CLAUDE_CODE_USE_FOUNDRY: '1',
    CCMEM_LAUNCHCTL_BIN: fakeLaunchctlPath,
    CCMEM_LAUNCHCTL_LOG: fakeLaunchctlLog
  };

  const installOutput = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'install'], {
    cwd: ROOT,
    env: cliEnv,
    encoding: 'utf8'
  });
  assert.match(installOutput, /ccmem: daemon installed /);
  assert.equal(existsSync(getLaunchAgentPath()), true);
  const plist = readFileSync(getLaunchAgentPath(), 'utf8');
  assert.match(plist, /CCMEM_CLAUDE_P_COMMAND/);
  assert.match(plist, new RegExp(fakeClaudePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  const uninstallOutput = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'uninstall'], {
    cwd: ROOT,
    env: cliEnv,
    encoding: 'utf8'
  });
  assert.match(uninstallOutput, /ccmem: daemon uninstalled /);
  assert.equal(existsSync(getLaunchAgentPath()), false);

  const log = readLaunchctlLog();
  assert.match(log, /bootstrap/);
  assert.match(log, /bootout/);
});

test('cli admin daemon restart reboots a launchd service after bootout unloads it', () => {
  clearLaunchctlLog();
  writeFakeLaunchctlScript(launchdLifecycleScript());
  const { fakeClaudeDir } = createFakeClaudeBinary('fake-restart-claude-bin');

  const cliEnv = {
    ...env,
    PATH: `${fakeClaudeDir}:${env.PATH ?? process.env.PATH ?? ''}`,
    ANTHROPIC_API_KEY: 'test-api-key',
    ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-test',
    CLAUDE_CODE_USE_FOUNDRY: '1',
    CCMEM_LAUNCHCTL_BIN: fakeLaunchctlPath,
    CCMEM_LAUNCHCTL_LOG: fakeLaunchctlLog
  };

  const installOutput = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'install'], {
    cwd: ROOT,
    env: cliEnv,
    encoding: 'utf8'
  });
  assert.match(installOutput, /ccmem: daemon installed /);

  const statusBefore = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'status'], {
    cwd: ROOT,
    env: cliEnv,
    encoding: 'utf8'
  });
  assert.match(statusBefore, /ccmem: daemon alive pid=9876/);

  const restartResult = spawnSync(NODE, [CLI, 'admin', '--', 'daemon', 'restart'], {
    cwd: ROOT,
    env: cliEnv,
    encoding: 'utf8'
  });
  assert.equal(restartResult.status, 0);
  assert.match(restartResult.stdout, /ccmem: daemon restarted pid=9876/);

  const statusAfter = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'status'], {
    cwd: ROOT,
    env: cliEnv,
    encoding: 'utf8'
  });
  assert.match(statusAfter, /ccmem: daemon alive pid=9876/);

  const log = readLaunchctlLog();
  assert.match(log, /bootout/);
  assert.match(log, /kickstart/);
  assert.match(log, /bootstrap/);
});

// launchd's view of the job, scripted per test: `print` fails (job absent) and,
// optionally, `bootout` fails the way launchctl does for an absent job.
function launchdJobAbsentScript({ bootoutFails, launchdPid = null }) {
  return [
    '#!/bin/sh',
    'printf \'%s\\n\' "$@" >> "$CCMEM_LAUNCHCTL_LOG"',
    'DB="$CCMEM_DATA_ROOT/global.db"',
    'NOW=$(($(date +%s) * 1000))',
    'case "$1" in',
    '  print)',
    ...(launchdPid == null
      ? ['    echo "Could not find service com.ccmem.daemon in domain for user gui: 501" >&2', '    exit 113']
      : [`    printf '%s\\n' "gui/501/com.ccmem.daemon = {" "	state = running" "	pid = ${launchdPid}" "}"`, '    exit 0']),
    '    ;;',
    '  bootout)',
    bootoutFails
      ? '    echo "Boot-out failed: 5: Input/output error" >&2; exit 5'
      : '    sqlite3 "$DB" "DELETE FROM daemon_lock;" >/dev/null 2>&1',
    '    ;;',
    '  kickstart)',
    '    printf %s\\n "service not loaded" >&2',
    '    exit 1',
    '    ;;',
    '  bootstrap)',
    // Starts a process (the lock appears) but leaves no job launchd will keep —
    // the shape seen from a sandbox on 2026-10-20.
    '    sqlite3 "$DB" "INSERT OR REPLACE INTO daemon_lock (id, holder_pid, hostname, acquired_at, heartbeat_at, alive) VALUES (1, 5555, \'unmanaged-host\', $NOW, $NOW, 1);" >/dev/null 2>&1',
    '    ;;',
    'esac',
    'exit 0',
    ''
  ].join('\n');
}

function runRestartAgainst(script, claudeDirName, verbs = ['restart']) {
  clearLaunchctlLog();
  writeFakeLaunchctlScript(launchdLifecycleScript());
  const { fakeClaudeDir } = createFakeClaudeBinary(claudeDirName);
  const cliEnv = {
    ...env,
    PATH: `${fakeClaudeDir}:${env.PATH ?? process.env.PATH ?? ''}`,
    ANTHROPIC_API_KEY: 'test-api-key',
    ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-test',
    CLAUDE_CODE_USE_FOUNDRY: '1',
    CCMEM_LAUNCHCTL_BIN: fakeLaunchctlPath,
    CCMEM_LAUNCHCTL_LOG: fakeLaunchctlLog
  };
  execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'install'], { cwd: ROOT, env: cliEnv, encoding: 'utf8' });
  writeFakeLaunchctlScript(script);
  try {
    let result;
    for (const verb of verbs) {
      result = spawnSync(NODE, [CLI, 'admin', '--', 'daemon', verb], { cwd: ROOT, env: cliEnv, encoding: 'utf8' });
    }
    return result;
  } finally {
    resetFakeLaunchctlScript();
  }
}

test('cli admin daemon restart does not claim success when the started daemon has no launchd job', () => {
  const result = runRestartAgainst(launchdJobAbsentScript({ bootoutFails: false }), 'fake-unmanaged-claude-bin');

  assert.doesNotMatch(result.stdout, /daemon restarted/, 'a daemon nothing will restart is not "restarted"');
  assert.match(readLaunchctlLog(), /^print$/m, 'the job was looked up in launchd');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no com\.ccmem\.daemon job/);
  assert.match(result.stderr, /ccmem admin daemon install/);
});

test('cli admin daemon restart does not claim success when launchd runs a different process than the lock holder', () => {
  const result = runRestartAgainst(launchdJobAbsentScript({ bootoutFails: false, launchdPid: 4242 }), 'fake-otherpid-claude-bin');

  assert.doesNotMatch(result.stdout, /daemon restarted/, 'launchd keeping some other process alive does not manage this daemon');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /launchd runs pid=4242/);
});

test('cli admin daemon start says a daemon launchd does not manage is not a clean start', () => {
  const result = runRestartAgainst(launchdJobAbsentScript({ bootoutFails: false }), 'fake-start-unmanaged-claude-bin', ['stop', 'start']);

  assert.doesNotMatch(result.stdout, /daemon started/);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /pid=5555 is running but nothing will restart it/);
  assert.match(result.stderr, /ccmem admin daemon install/);
});

test('cli admin daemon restart names the absent launchd job instead of only the bootout I/O error', () => {
  const result = runRestartAgainst(launchdJobAbsentScript({ bootoutFails: true }), 'fake-absent-claude-bin');

  assert.equal(result.status, 1);
  assert.match(result.stderr, /phase=stop/);
  assert.match(result.stderr, /Input\/output error/, 'launchctl\'s own words are kept');
  assert.match(result.stderr, /no com\.ccmem\.daemon job/);
  assert.match(result.stderr, /ccmem admin daemon install/);
});

test('cli admin daemon install falls back when launchctl bus is unavailable', async () => {
  clearLaunchctlLog();
  writeFakeLaunchctlScript([
    '#!/bin/sh',
    'printf \'%s\\n\' "$@" >> "$CCMEM_LAUNCHCTL_LOG"',
    'if [ "$1" = "bootstrap" ]; then',
    '  printf %s\\n "Failed to connect to bus: No such file or directory" >&2',
    '  exit 1',
    'fi',
    'exit 0',
    ''
  ].join('\n'));
  const { fakeClaudeDir } = createFakeClaudeBinary('fake-container-fallback-claude-bin');
  const wrapperPath = path.join(dataRoot, 'daemon-wrapper.sh');
  const pidPath = path.join(dataRoot, 'daemon-wrapper.pid');

  const cliEnv = {
    ...env,
    PATH: `${fakeClaudeDir}:${env.PATH ?? process.env.PATH ?? ''}`,
    ANTHROPIC_API_KEY: 'test-api-key',
    ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-test',
    CLAUDE_CODE_USE_FOUNDRY: '1',
    CCMEM_LAUNCHCTL_BIN: fakeLaunchctlPath,
    CCMEM_LAUNCHCTL_LOG: fakeLaunchctlLog
  };

  const installOutput = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'install'], {
    cwd: ROOT,
    env: cliEnv,
    encoding: 'utf8'
  });
  assert.match(installOutput, /ccmem: daemon installed \(linux\/container-fallback\) /);
  assert.equal(existsSync(wrapperPath), true);
  assert.equal(existsSync(pidPath), true);
  const wrapper = readFileSync(wrapperPath, 'utf8');
  assert.match(wrapper, /ccmem daemon wrapper/);
  assert.match(wrapper, /--experimental-sqlite/);
  assert.match(wrapper, /sleep 10/);

  const startedRow = await waitForDaemonLock(true);
  assert.equal(typeof startedRow?.holder_pid, 'number');

  const statusOutput = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'status'], {
    cwd: ROOT,
    env: cliEnv,
    encoding: 'utf8'
  });
  assert.match(statusOutput, /ccmem: daemon alive pid=\d+/);
  assert.match(statusOutput, /source=container-fallback/);

  const uninstallOutput = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'uninstall'], {
    cwd: ROOT,
    env: cliEnv,
    encoding: 'utf8'
  });
  assert.match(uninstallOutput, /ccmem: daemon uninstalled /);
  assert.equal(await waitForDaemonLock(false), true);
  assert.equal(existsSync(wrapperPath), false);
  assert.equal(existsSync(pidPath), false);

  const log = readLaunchctlLog();
  assert.match(log, /bootstrap/);
});


test('cli admin daemon fallback supports stop, start, and restart after install', async () => {
  clearLaunchctlLog();
  writeFakeLaunchctlScript([
    '#!/bin/sh',
    'printf \'%s\\n\' "$@" >> "$CCMEM_LAUNCHCTL_LOG"',
    'if [ "$1" = "bootstrap" ]; then',
    '  printf %s\\n "Failed to connect to bus: No such file or directory" >&2',
    '  exit 1',
    'fi',
    'exit 0',
    ''
  ].join('\n'));
  const { fakeClaudeDir } = createFakeClaudeBinary('fake-container-restart-claude-bin');
  const cliEnv = {
    ...env,
    PATH: `${fakeClaudeDir}:${env.PATH ?? process.env.PATH ?? ''}`,
    ANTHROPIC_API_KEY: 'test-api-key',
    ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-test',
    CLAUDE_CODE_USE_FOUNDRY: '1',
    CCMEM_LAUNCHCTL_BIN: fakeLaunchctlPath,
    CCMEM_LAUNCHCTL_LOG: fakeLaunchctlLog
  };

  const installOutput = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'install'], {
    cwd: ROOT,
    env: cliEnv,
    encoding: 'utf8'
  });
  assert.match(installOutput, /ccmem: daemon installed \(linux\/container-fallback\) /);
  assert.equal(await waitForDaemonLock(true) !== null, true);

  const stopOutput = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'stop'], {
    cwd: ROOT,
    env: cliEnv,
    encoding: 'utf8'
  });
  assert.match(stopOutput, /ccmem: daemon stopped pid=\d+/);
  assert.equal(await waitForDaemonLock(false), true);

  const startOutput = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'start'], {
    cwd: ROOT,
    env: cliEnv,
    encoding: 'utf8'
  });
  assert.match(startOutput, /ccmem: daemon started pid=\d+/);
  const restartedRow = await waitForDaemonLock(true);
  assert.equal(typeof restartedRow?.holder_pid, 'number');

  const restartOutput = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'restart'], {
    cwd: ROOT,
    env: cliEnv,
    encoding: 'utf8'
  });
  assert.match(restartOutput, /ccmem: daemon restarted pid=\d+/);
  const restartedAgainRow = await waitForDaemonLock(true);
  assert.equal(typeof restartedAgainRow?.holder_pid, 'number');

  const uninstallOutput = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'uninstall'], {
    cwd: ROOT,
    env: cliEnv,
    encoding: 'utf8'
  });
  assert.match(uninstallOutput, /ccmem: daemon uninstalled /);
  assert.equal(await waitForDaemonLock(false), true);
});

test('maybeRespawnContainerFallback restarts a stale fallback wrapper', async () => {
  const db = openDb();
  resetAdminTables(db);
  const installStatePath = path.join(dataRoot, 'daemon-install-state.json');
  const pidPath = path.join(dataRoot, 'daemon-wrapper.pid');

  writeFileSync(installStatePath, JSON.stringify({
    variant: 'container-fallback',
    source: 'wrapper',
    node_path: process.execPath
  }));
  writeFileSync(pidPath, '999999');

  try {
    const before = await cmdAdminDaemon(db, { verb: 'status' });
    assert.equal(before.install_variant, 'container-fallback');
    assert.equal(before.wrapper_alive, false);
    assert.equal(before.stale_pid, 999999);

    assert.equal(maybeRespawnContainerFallback(db), true);
    const startedRow = await waitForDaemonLock(true);
    assert.equal(typeof startedRow?.holder_pid, 'number');

    const after = await cmdAdminDaemon(db, { verb: 'status' });
    assert.equal(after.wrapper_alive, true);
    assert.equal(typeof after.wrapper_pid, 'number');
    assert.notEqual(after.wrapper_pid, 999999);
    assert.equal(after.stale_pid, null);

    const uninstalled = await cmdAdminDaemon(db, { verb: 'uninstall' });
    assert.equal(uninstalled.status, 'uninstalled');
    assert.equal(await waitForDaemonLock(false), true);
  } finally {
    db.close();
    rmSync(installStatePath, { force: true });
    rmSync(pidPath, { force: true });
    rmSync(path.join(dataRoot, 'daemon-wrapper.sh'), { force: true });
  }
});

test('cli admin daemon install blocks claude binaries without json-schema support', () => {
  rmSync(fakeLaunchctlLog, { force: true });
  const fakeClaudeDir = path.join(dataRoot, 'fake-old-claude-bin');
  const fakeClaudePath = path.join(fakeClaudeDir, 'claude');
  mkdirSync(fakeClaudeDir, { recursive: true });
  writeFileSync(fakeClaudePath, '#!/bin/sh\nif [ "$1" = "-p" ] && [ "$2" = "--help" ]; then\n  printf %s\\n "Usage: claude -p [options]"\n  exit 0\nfi\nexit 0\n');
  chmodSync(fakeClaudePath, 0o755);

  const cliEnv = {
    ...env,
    PATH: `${fakeClaudeDir}:${env.PATH ?? process.env.PATH ?? ''}`,
    CCMEM_LAUNCHCTL_BIN: fakeLaunchctlPath,
    CCMEM_LAUNCHCTL_LOG: fakeLaunchctlLog
  };

  const result = spawnSync(NODE, [CLI, 'admin', '--', 'daemon', 'install'], {
    cwd: ROOT,
    env: cliEnv,
    encoding: 'utf8'
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /json-schema/i);
  assert.equal(existsSync(getLaunchAgentPath()), false);
  assert.equal(readLaunchctlLog(), '');
});

// Ruling: human approved rewriting necessary criteria (Orca session 74135111, 2026-12-03)
test('bin ccmem resolves the real script path when invoked through a symlink', () => {
  rmSync(fakeLaunchctlLog, { force: true });
  const symlinkPath = path.join(dataRoot, 'ccmem');
  rmSync(symlinkPath, { force: true });
  symlinkSync(BIN, symlinkPath);

  const cliEnv = {
    ...env,
    PATH: `/usr/local/bin:${process.env.PATH ?? ''}`,
    CCMEM_CLAUDE_P_COMMAND: createFakeClaudeBinary('symlink-claude').fakeClaudePath,
    ANTHROPIC_API_KEY: 'test-api-key',
    ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-test',
    CLAUDE_CODE_USE_FOUNDRY: '1',
    CCMEM_LAUNCHCTL_BIN: fakeLaunchctlPath,
    CCMEM_LAUNCHCTL_LOG: fakeLaunchctlLog
  };

  const installOutput = execFileSync(symlinkPath, ['admin', 'daemon', 'install'], {
    cwd: ROOT,
    env: cliEnv,
    encoding: 'utf8'
  });
  assert.doesNotMatch(installOutput, /ExperimentalWarning/);
  assert.match(installOutput, /ccmem: daemon installed /);
  assert.equal(existsSync(getLaunchAgentPath()), true);
  assert.match(readFileSync(getLaunchAgentPath(), 'utf8'), /ANTHROPIC_API_KEY/);
  assert.match(readFileSync(getLaunchAgentPath(), 'utf8'), /ANTHROPIC_DEFAULT_SONNET_MODEL/);

  const uninstallOutput = execFileSync(symlinkPath, ['admin', 'daemon', 'uninstall'], {
    cwd: ROOT,
    env: cliEnv,
    encoding: 'utf8'
  });
  assert.match(uninstallOutput, /ccmem: daemon uninstalled /);
  assert.equal(existsSync(getLaunchAgentPath()), false);

  const log = readLaunchctlLog();
  assert.match(log, /bootstrap/);
  assert.match(log, /bootout/);
});

test('cli admin daemon status prints not running when daemon lock is absent', () => {
  const db = openDb();
  resetAdminTables(db);
  db.close();

  const output = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'status'], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8'
  });

  assert.match(output, /ccmem: daemon not running/);
});

test('cli help does not create a database file', () => {
  const helpDataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-help-'));
  const helpEnv = {
    ...env,
    CCMEM_DATA_ROOT: helpDataRoot
  };
  const dbPath = path.join(helpDataRoot, 'global.db');

  try {
    const output = execFileSync(NODE, [CLI, '--help'], {
      cwd: ROOT,
      env: helpEnv,
      encoding: 'utf8'
    });

    assert.match(output, /Usage: ccmem <command> \[options\]/);
    assert.equal(existsSync(dbPath), false);
  } finally {
    rmSync(helpDataRoot, { recursive: true, force: true });
  }
});

test('cli admin daemon install uses configured fallback node path in plist', () => {
  rmSync(fakeLaunchctlLog, { force: true });
  const configPath = path.join(dataRoot, 'daemon-install-config.json');
  const fakeConfiguredNodePath = path.join(dataRoot, 'fake-configured-node');
  const { fakeClaudeDir } = createFakeClaudeBinary('fake-config-node-claude-bin');
  writeFileSync(fakeConfiguredNodePath, '#!/bin/sh\nexit 0\n');
  chmodSync(fakeConfiguredNodePath, 0o755);
  writeFileSync(
    configPath,
    JSON.stringify({
      daemon: {
        platform_install_fallback_node_paths: [fakeConfiguredNodePath]
      },
      llm: { commands: ABSENT_BACKEND_COMMANDS }
    })
  );

  const cliEnv = {
    ...env,
    PATH: `${fakeClaudeDir}:${env.PATH ?? process.env.PATH ?? ''}`,
    ANTHROPIC_API_KEY: 'test-api-key',
    ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-test',
    CLAUDE_CODE_USE_FOUNDRY: '1',
    CCMEM_LAUNCHCTL_BIN: fakeLaunchctlPath,
    CCMEM_LAUNCHCTL_LOG: fakeLaunchctlLog,
    CCMEM_CONFIG_PATH: configPath,
    CCMEM_INSTALL_NODE_PATH: '/missing/install-node'
  };

  const installOutput = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'install'], {
    cwd: ROOT,
    env: cliEnv,
    encoding: 'utf8'
  });
  assert.match(installOutput, /ccmem: daemon installed /);

  const plist = readFileSync(getLaunchAgentPath(), 'utf8');
  assert.match(plist, new RegExp(escapeRegExp(fakeConfiguredNodePath)));

  const uninstallOutput = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'uninstall'], {
    cwd: ROOT,
    env: cliEnv,
    encoding: 'utf8'
  });
  assert.match(uninstallOutput, /ccmem: daemon uninstalled /);
});

test.after(async () => {
  await stopRunningDaemon();
  rmSync(dataRoot, { recursive: true, force: true });
});

// Tester #496 (follow-up from the 2026-12-01 audit): the incident was three months with no new memory while every
// status line was green. The newest extracted memory's age is its own line, so "nothing is being extracted" shows
// even when no task failed.
test('cli admin daemon status names the newest extracted memory and its age, or never', () => {
  const now = Date.now();
  const db = openDb();
  resetAdminTables(db);
  seedAliveDaemon(db, now);
  db.prepare("DELETE FROM memories WHERE source = 'auto_inferred'").run();
  db.close();
  const never = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'status'], { cwd: REPO_ROOT, env, encoding: 'utf8' });
  // mutation: drop the line -> red
  assert.match(never, /^ccmem: newest extracted memory=never$/m);

  const seeded = openDb();
  seeded.prepare(
    `INSERT INTO memories (scope, project_key, type, content, source, trust_score, status, decay_status, created_at, updated_at, last_touched_at)
     VALUES ('global', NULL, 'fact', 'an extracted fact', 'auto_inferred', 0.5, 'active', 'active', ?, ?, ?)`
  ).run(now - 3 * 86_400_000, now - 3 * 86_400_000, now - 3 * 86_400_000);
  seeded.close();
  const aged = execFileSync(NODE, [CLI, 'admin', '--', 'daemon', 'status'], { cwd: REPO_ROOT, env, encoding: 'utf8' });
  // mutation: read MIN instead of MAX, or count consolidated rows -> the age moves, red
  assert.match(aged, /^ccmem: newest extracted memory=\d{4}-\d{2}-\d{2} \d{2}:\d{2} \(3d ago\)$/m);
  const cleanup = openDb();
  cleanup.prepare("DELETE FROM memories WHERE content = 'an extracted fact'").run();
  cleanup.close();
});

// ---------------------------------------------------------------------------
// #625: `daemon install` on a machine where the job is already loaded. Before
// the fix it wrote the plist, then `launchctl bootstrap` hit the loaded job
// (`Bootstrap failed: 5`) and install exited 1 with launchd still on the old
// job -- the node 22 -> 24 upgrade on 2026-12-02. Human ruling for #625 (Orca
// session 3fed6364, 2026-12-02): unchanged plist + loaded job running the same
// program is a no-op (rc 0, launchd untouched); anything else is written, the
// loaded job booted out, and the new one bootstrapped.

function runCliInstall(extraEnv = {}) {
  const cliEnv = {
    ...env,
    CCMEM_LAUNCHCTL_BIN: fakeLaunchctlPath,
    CCMEM_LAUNCHCTL_LOG: fakeLaunchctlLog,
    ...extraEnv
  };
  if (!('CCMEM_CLAUDE_P_COMMAND' in extraEnv)) delete cliEnv.CCMEM_CLAUDE_P_COMMAND;
  return spawnSync(NODE, [CLI, 'admin', '--', 'daemon', 'install'], { cwd: ROOT, env: cliEnv, encoding: 'utf8' });
}

function runCliStatus(extraEnv = {}) {
  const cliEnv = { ...env, CCMEM_LAUNCHCTL_BIN: fakeLaunchctlPath, CCMEM_LAUNCHCTL_LOG: fakeLaunchctlLog, ...extraEnv };
  if (!('CCMEM_CLAUDE_P_COMMAND' in extraEnv)) delete cliEnv.CCMEM_CLAUDE_P_COMMAND;
  return spawnSync(NODE, [CLI, 'admin', '--', 'daemon', 'status'], { cwd: ROOT, env: cliEnv, encoding: 'utf8' });
}

function launchctlVerbs() {
  return readLaunchctlLog().split('\n').filter((line) => ['print', 'bootout', 'bootstrap', 'kickstart'].includes(line));
}

function installedEnv() {
  return parsePlistEnv(readFileSync(getLaunchAgentPath(), 'utf8'));
}

function parsePlistEnv(plist) {
  const env = {};
  for (const [, key, value] of plist.matchAll(/<key>([^<]+)<\/key><string>([^<]*)<\/string>/g)) env[key] = value;
  return env;
}

function installedProgram() {
  return /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>/.exec(readFileSync(getLaunchAgentPath(), 'utf8'))[1];
}

test('#625 install run twice: the second run changes nothing and exits 0', () => {
  writeFakeLaunchctlScript(launchdLifecycleScript());
  const { fakeClaudeDir } = createFakeClaudeBinary('fake-625-twice-claude');
  const pathValue = `${fakeClaudeDir}:${env.PATH}`;

  const first = runCliInstall({ PATH: pathValue });
  assert.equal(first.status, 0, first.stderr);
  const bytes = readFileSync(getLaunchAgentPath(), 'utf8');
  clearLaunchctlLog();

  const second = runCliInstall({ PATH: pathValue });
  // Before the fix: bootstrap on the loaded job -> `Bootstrap failed: 5`, exit 1.
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /nothing changed/);
  assert.equal(readFileSync(getLaunchAgentPath(), 'utf8'), bytes, 'the plist bytes must not change');
  // mutation: drop the no-op branch -> bootout + bootstrap appear, red
  assert.deepEqual(launchctlVerbs(), ['print'], 'a no-op install must not boot out or bootstrap the running job');
});

test('#625 install with a changed plist boots out the loaded job, then bootstraps the new one, exit 0', () => {
  writeFakeLaunchctlScript(launchdLifecycleScript());
  const { fakeClaudeDir } = createFakeClaudeBinary('fake-625-changed-claude');
  const pathValue = `${fakeClaudeDir}:${env.PATH}`;

  assert.equal(runCliInstall({ PATH: pathValue }).status, 0);
  clearLaunchctlLog();

  const second = runCliInstall({ PATH: pathValue, ANTHROPIC_SMALL_FAST_MODEL: 'claude-fast-625' });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(installedEnv().ANTHROPIC_SMALL_FAST_MODEL, 'claude-fast-625');
  // mutation: drop the bootout -> bootstrap answers 5, exit 1, red
  assert.deepEqual(launchctlVerbs().filter((verb) => verb !== 'print'), ['bootout', 'bootstrap']);
  assert.match(second.stdout, /booted out the loaded job/);
});

test('#625 install with the same plist but a loaded job running another program reloads it', () => {
  writeFakeLaunchctlScript(launchdLifecycleScript());
  const { fakeClaudeDir } = createFakeClaudeBinary('fake-625-program-claude');
  const pathValue = `${fakeClaudeDir}:${env.PATH}`;

  assert.equal(runCliInstall({ PATH: pathValue }).status, 0);
  // launchd still runs what it loaded before the plist was rewritten (the
  // shape of #625: the file already named node 24, launchd ran node 22).
  writeFileSync(fakeLaunchctlStatePath, '/old/nvm/v22/bin/node\n');
  clearLaunchctlLog();

  const second = runCliInstall({ PATH: pathValue });
  assert.equal(second.status, 0, second.stderr);
  // mutation: compare only the plist bytes, not launchd's program -> no-op, red
  assert.deepEqual(launchctlVerbs().filter((verb) => verb !== 'print'), ['bootout', 'bootstrap']);
  assert.equal(readFileSync(fakeLaunchctlStatePath, 'utf8').trim(), installedProgram());
});

test('#625 install with the same plist but no loaded job bootstraps it without a bootout', () => {
  writeFakeLaunchctlScript(launchdLifecycleScript());
  const { fakeClaudeDir } = createFakeClaudeBinary('fake-625-unloaded-claude');
  const pathValue = `${fakeClaudeDir}:${env.PATH}`;

  assert.equal(runCliInstall({ PATH: pathValue }).status, 0);
  rmSync(fakeLaunchctlStatePath, { force: true });
  clearLaunchctlLog();

  const second = runCliInstall({ PATH: pathValue });
  assert.equal(second.status, 0, second.stderr);
  // mutation: treat "not loaded" as a no-op -> nothing bootstrapped, red
  assert.deepEqual(launchctlVerbs().filter((verb) => verb !== 'print'), ['bootstrap']);
});

test('#625 install waits for the old daemon to release the lock before bootstrapping the new job', async () => {
  writeFakeLaunchctlScript(launchdLifecycleScript());
  const { fakeClaudeDir } = createFakeClaudeBinary('fake-625-slow-claude');
  const pathValue = `${fakeClaudeDir}:${env.PATH}`;
  assert.equal(runCliInstall({ PATH: pathValue }).status, 0);

  // A live holder: bootout returns at once, the daemon lets go a second later.
  const holder = spawn('sleep', ['30'], { stdio: 'ignore' });
  try {
    const db = openDb();
    db.prepare('UPDATE daemon_lock SET holder_pid = ? WHERE id = 1').run(holder.pid);
    db.close();
    writeFakeLaunchctlScript(launchdLifecycleScript({ slowBootout: true }));
    clearLaunchctlLog();

    const second = runCliInstall({ PATH: pathValue, ANTHROPIC_SMALL_FAST_MODEL: 'claude-fast-625-slow' });
    assert.equal(second.status, 0, second.stderr);
    // mutation: drop the wait -> bootstrap runs while the old lock row is still there, red
    assert.match(readLaunchctlLog(), /^lock-rows-at-bootstrap=0$/m);
  } finally {
    holder.kill('SIGKILL');
    await sleep(1200);
  }
});

// Ruling: human approved rewriting necessary criteria (Orca session 74135111, 2026-12-03)
test('#625 install names the failure when the loaded job cannot be booted out', () => {
  writeFakeLaunchctlScript(launchdLifecycleScript());
  const { fakeClaudeDir } = createFakeClaudeBinary('fake-625-bootout-fails-claude');
  const pathValue = `${fakeClaudeDir}:${env.PATH}`;
  assert.equal(runCliInstall({ PATH: pathValue }).status, 0);

  const original = readFileSync(getLaunchAgentPath(), 'utf8');
  writeFakeLaunchctlScript(launchdLifecycleScript({ bootoutFails: true }));
  clearLaunchctlLog();
  const second = runCliInstall({ PATH: pathValue, ANTHROPIC_SMALL_FAST_MODEL: 'claude-fast-625-refused' });
  // mutation: ignore the bootout error -> bootstrap answers 5 and the reason no longer names the bootout, red
  assert.equal(second.status, 1);
  assert.match(second.stderr, /could not boot out the loaded job/);
  assert.match(second.stderr, /Operation not permitted/);
  assert.deepEqual(launchctlVerbs().filter((verb) => verb !== 'print'), ['bootout']);
  assert.equal(readFileSync(getLaunchAgentPath(), 'utf8'), original);
  writeFakeLaunchctlScript(launchdLifecycleScript());
  clearLaunchctlLog();
  const retry = runCliInstall({ PATH: pathValue, ANTHROPIC_SMALL_FAST_MODEL: 'claude-fast-625-refused' });
  assert.equal(retry.status, 0, retry.stderr);
  assert.doesNotMatch(retry.stdout, /nothing changed/);
  assert.deepEqual(launchctlVerbs().filter((verb) => verb !== 'print'), ['bootout', 'bootstrap']);
  assert.equal(installedEnv().ANTHROPIC_SMALL_FAST_MODEL, 'claude-fast-625-refused');
});

// nvm upgrade (#625 rulings 2 and 3). A fake nvm tree; the version being
// installed is the one CCMEM_INSTALL_NODE_PATH names.
function createFakeNvm() {
  const versions = path.join(mkdtempSync(path.join(dataRoot, 'nvm-')), '.nvm', 'versions', 'node');
  const make = (version, { claudeHelp = null, codexHelp = null } = {}) => {
    const bin = path.join(versions, version, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, 'node'), '#!/bin/sh\nexit 0\n');
    chmodSync(path.join(bin, 'node'), 0o755);
    if (claudeHelp !== null) {
      writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nif [ "$1" = "-p" ] && [ "$2" = "--help" ]; then\n  printf %s\\\\n ${JSON.stringify(claudeHelp)}\n  exit 0\nfi\nexit 1\n`);
      chmodSync(path.join(bin, 'claude'), 0o755);
    }
    if (codexHelp !== null) {
      // Named so no real codex on the developer's PATH can answer for it.
      writeFileSync(path.join(bin, 'codex-625'), `#!/bin/sh\nfor a in "$@"; do [ "$a" = "--help" ] && { printf %s\\\\n ${JSON.stringify(codexHelp)}; exit 0; }; done\nexit 1\n`);
      chmodSync(path.join(bin, 'codex-625'), 0o755);
    }
    return { bin, node: path.join(bin, 'node'), claude: path.join(bin, 'claude') };
  };
  return { versions, make };
}

// Installs from node 22 (claude under v22), then re-runs install from node 24
// with both versions on PATH, the way the shell looked after `nvm use 24`.
function upgradeFrom22To24({ v24ClaudeHelp, v22CodexHelp = null }) {
  writeFakeLaunchctlScript(launchdLifecycleScript());
  const nvm = createFakeNvm();
  const v22 = nvm.make('v22.0.0', { claudeHelp: '--json-schema', codexHelp: v22CodexHelp });
  const v24 = nvm.make('v24.0.0', { claudeHelp: v24ClaudeHelp });
  const codexLeftover = path.join(nvm.versions, 'v22.0.0', 'lib', 'node_modules', '@openai', 'codex', 'bin');

  const first = runCliInstall({ CCMEM_INSTALL_NODE_PATH: v22.node, PATH: `${v22.bin}:${env.PATH}` });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(installedEnv().CCMEM_CLAUDE_P_COMMAND, v22.claude);

  const upgradeEnv = { CCMEM_INSTALL_NODE_PATH: v24.node, PATH: `${v24.bin}:${v22.bin}:${codexLeftover}:${env.PATH}` };
  const second = runCliInstall(upgradeEnv);
  return { second, v22, v24, upgradeEnv };
}

test('#625 nvm upgrade: install moves claude and PATH to the node being installed and status reads in_sync', () => {
  const { second, v24, upgradeEnv } = upgradeFrom22To24({ v24ClaudeHelp: '--json-schema' });
  assert.equal(second.status, 0, second.stderr);
  const env22 = installedEnv();
  assert.equal(installedProgram(), v24.node);
  // mutation: always keep the installed command -> stays on v22, red
  assert.equal(env22.CCMEM_CLAUDE_P_COMMAND, v24.claude);
  // mutation: copy the caller PATH as is -> the v22 dirs stay, red
  assert.deepEqual(env22.PATH.split(':').filter((dir) => dir.includes('v22.0.0')), []);
  assert.doesNotMatch(second.stderr, /ccmem: warning — keeping/);

  const status = runCliStatus(upgradeEnv);
  assert.match(status.stdout, /plist=in_sync/, status.stdout);
  assert.doesNotMatch(status.stdout, /differs/);
});

test('#625 nvm upgrade: no claude under the new node keeps the old command and says why', () => {
  const { second, v22, v24 } = upgradeFrom22To24({ v24ClaudeHelp: null });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(installedEnv().CCMEM_CLAUDE_P_COMMAND, v22.claude);
  assert.equal(installedProgram(), v24.node);
  // mutation: drop the warning -> red
  assert.match(second.stderr, new RegExp(`ccmem: warning — .*${escapeRegExp(v22.claude)}.*v22\\.0\\.0`));
  assert.match(second.stderr, new RegExp(`${escapeRegExp(v24.claude)} does not exist`));
});

// Ruling: human approved rewriting necessary criteria (Orca session 74135111, 2026-12-03)
test('#625 nvm upgrade: a claude under the new node that fails the probe keeps the old command and says why', () => {
  const { second, v22, v24 } = upgradeFrom22To24({ v24ClaudeHelp: 'Usage: claude -p [options]' });
  assert.equal(second.status, 0, second.stderr);
  // mutation: accept the new claude without the probe -> install switches, red
  assert.equal(installedEnv().CCMEM_CLAUDE_P_COMMAND, v22.claude);
  assert.match(second.stderr, new RegExp(`ccmem: warning — .*${escapeRegExp(v22.claude)}`));
  assert.match(second.stderr, new RegExp(`${escapeRegExp(v24.claude)} failed the claude probe.*json-schema`));
  const status = runCliStatus({ PATH: `${v24.bin}:${v22.bin}:${env.PATH}` });
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /plist=in_sync/);
  const before = readFileSync(getLaunchAgentPath(), 'utf8');
  const restarted = spawnSync(NODE, [CLI, 'admin', 'daemon', 'restart'], { cwd: ROOT, encoding: 'utf8', env: {
    ...env, PATH: `${v24.bin}:${v22.bin}:${env.PATH}`, CCMEM_LAUNCHCTL_BIN: fakeLaunchctlPath, CCMEM_LAUNCHCTL_LOG: fakeLaunchctlLog
  } });
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.equal(readFileSync(getLaunchAgentPath(), 'utf8'), before);
});

// #625 residual (2026-12-02 night, the human's machine): the daemon's node was /usr/local/bin/node, not an nvm one, so
// the nvm handling above was off entirely; after `nvm alias default` moved v22.23.4 -> v24.22.3 an install kept
// CCMEM_CLAUDE_P_COMMAND under v22 and put the v22 bin dir first on the daemon PATH. The version the installing shell
// uses is the first nvm version dir on its PATH (what `nvm use` / the default puts first); it anchors the same rules.
function upgradeWithPlainNode({ v24ClaudeHelp }) {
  writeFakeLaunchctlScript(launchdLifecycleScript());
  const nvm = createFakeNvm();
  const v22 = nvm.make('v22.0.0', { claudeHelp: '--json-schema' });
  const v24 = nvm.make('v24.0.0', { claudeHelp: v24ClaudeHelp });
  const plainBin = path.join(mkdtempSync(path.join(dataRoot, 'plain-node-')), 'bin');
  mkdirSync(plainBin, { recursive: true });
  const plainNode = path.join(plainBin, 'node');
  writeFileSync(plainNode, '#!/bin/sh\nexit 0\n');
  chmodSync(plainNode, 0o755);
  const codexLeftover = path.join(nvm.versions, 'v22.0.0', 'lib', 'node_modules', '@openai', 'codex', 'bin');

  const first = runCliInstall({ CCMEM_INSTALL_NODE_PATH: plainNode, PATH: `${v22.bin}:${env.PATH}` });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(installedEnv().CCMEM_CLAUDE_P_COMMAND, v22.claude);

  const upgradeEnv = { CCMEM_INSTALL_NODE_PATH: plainNode, PATH: `${v24.bin}:${v22.bin}:${codexLeftover}:${env.PATH}` };
  return { second: runCliInstall(upgradeEnv), v22, v24, plainNode, upgradeEnv };
}

test('#625 nvm default switched, daemon node outside nvm: install follows the shell\'s first nvm version', () => {
  const { second, v24, plainNode, upgradeEnv } = upgradeWithPlainNode({ v24ClaudeHelp: '--json-schema' });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(installedProgram(), plainNode, 'precondition: the daemon node is not an nvm one');
  const installed = installedEnv();
  // mutation: anchor only on the daemon node (the pre-fix nvmVersionOf(nodePath)) -> stays on v22, red
  assert.equal(installed.CCMEM_CLAUDE_P_COMMAND, v24.claude);
  // mutation: same -> the v22 dirs are copied onto the daemon PATH (and v22/bin was prepended), red
  assert.deepEqual(installed.PATH.split(':').filter((dir) => dir.includes('v22.0.0')), []);
  assert.doesNotMatch(second.stderr, /ccmem: warning — keeping/);

  const status = runCliStatus(upgradeEnv);
  assert.match(status.stdout, /plist=in_sync/, status.stdout);
});

test('#625 nvm default switched, daemon node outside nvm: no claude under the new version keeps the old one and says why', () => {
  const { second, v22, v24 } = upgradeWithPlainNode({ v24ClaudeHelp: null });
  // mutation: anchor only on the daemon node -> v22 kept with no warning, red
  assert.equal(second.status, 0, second.stderr);
  assert.equal(installedEnv().CCMEM_CLAUDE_P_COMMAND, v22.claude);
  assert.match(second.stderr, new RegExp(`ccmem: warning — .*${escapeRegExp(v22.claude)}.*v22\\.0\\.0.*v24\\.0\\.0`));
  assert.match(second.stderr, new RegExp(`${escapeRegExp(v24.claude)} does not exist`));
});

test('#625 nvm upgrade: a backend found only under the old node keeps that PATH dir and says so', () => {
  writeBackendConfig({ backend_order: ['claude', 'codex'], commands: { codex: 'codex-625' } });
  try {
    const { second, v22 } = upgradeFrom22To24({ v24ClaudeHelp: '--json-schema', v22CodexHelp: '--ephemeral' });
    assert.equal(second.status, 0, second.stderr);
    const dirs = installedEnv().PATH.split(':');
    // mutation: drop the keep -> codex falls off PATH (and install warns codex not found), red
    assert.ok(dirs.includes(v22.bin), 'the v22 dir codex resolves from must stay');
    assert.deepEqual(dirs.filter((dir) => dir.includes('v22.0.0') && dir !== v22.bin), [], 'other v22 dirs still go');
    assert.match(second.stderr, new RegExp(`ccmem: warning — .*${escapeRegExp(v22.bin)}.*codex resolves only from there`));
  } finally {
    writeBackendConfig();
  }
});

test('#625 install replaces an installed claude command that no longer exists with a discovered one that passes the probe', () => {
  writeFakeLaunchctlScript(launchdLifecycleScript());
  const { fakeClaudePath: gone } = createFakeClaudeBinary('fake-625-gone-claude');
  const { fakeClaudeDir: found, fakeClaudePath: foundClaude } = createFakeClaudeBinary('fake-625-found-claude');
  assert.equal(runCliInstall({ CCMEM_CLAUDE_P_COMMAND: gone }).status, 0);
  assert.equal(installedEnv().CCMEM_CLAUDE_P_COMMAND, gone);
  rmSync(gone);

  const second = runCliInstall({ PATH: `${found}:${env.PATH}` });
  // Before the fix: the gone path is kept, the probe cannot run it, exit 1.
  assert.equal(second.status, 0, second.stderr);
  assert.equal(installedEnv().CCMEM_CLAUDE_P_COMMAND, foundClaude);
});

test('#625 install keeps a gone claude command and says so when the discovered one fails the probe', () => {
  writeFakeLaunchctlScript(launchdLifecycleScript());
  const { fakeClaudePath: gone } = createFakeClaudeBinary('fake-625-gone2-claude');
  const { fakeClaudeDir: old } = createFakeClaudeBinary('fake-625-old-claude', 'Usage: claude -p [options]');
  assert.equal(runCliInstall({ CCMEM_CLAUDE_P_COMMAND: gone }).status, 0);
  rmSync(gone);

  const second = runCliInstall({ PATH: `${old}:${env.PATH}` });
  // The kept command cannot run, so install is still blocked -- but it says which path it kept and why.
  assert.equal(second.status, 1);
  // mutation: drop the warning on the version_check_failed result -> red
  assert.match(second.stderr, new RegExp(`ccmem: warning — .*${escapeRegExp(gone)}.*no longer exists`));
  assert.match(second.stderr, /failed the claude probe/);
});

// #525: `ccmem admin daemon bogus` reached cmdAdminDaemon's `throw new Error('unsupported admin daemon verb')` and the
// CLI's try (which has only a finally) let Node print a stack trace. A mistyped verb is an input error: usage, exit 64.
test('#525 an unknown admin daemon verb prints the usage and exits 64, not a stack trace', () => {
  const result = spawnSync(NODE, [CLI, 'admin', 'daemon', 'bogus'], { cwd: ROOT, env, encoding: 'utf8' });
  // mutation: drop the verb check in cli.mjs -> exit 1 with "at cmdAdminDaemon" in stderr, red
  assert.equal(result.status, 64, result.stderr);
  assert.match(result.stderr, /ccmem: unknown admin daemon verb: bogus/);
  assert.match(result.stderr, /usage: ccmem admin daemon <status\|start\|stop\|restart\|install\|uninstall\|rotate-log>/);
  assert.doesNotMatch(result.stderr, /\n\s+at /);
});

// #525: `admin daemon status bogus` ignored the extra word and ran status with exit 0, so a typo looked like an answer.
test('#525 an argument a daemon verb does not take is a usage error (64), and nothing runs', () => {
  for (const [extra, reason] of [[['status', 'bogus'], 'unexpected argument "bogus"'], [['stop', 'now'], 'unexpected argument "now"'],
    [['rotate-log', '--keep'], "Unknown option '--keep'"]]) {
    const result = spawnSync(NODE, [CLI, 'admin', 'daemon', ...extra], { cwd: ROOT, env, encoding: 'utf8' });
    // mutation: drop the surplus-positional check in parseIntent -> status runs and exits 0, red
    assert.equal(result.status, 64, `${extra.join(' ')}: ${result.stdout}${result.stderr}`);
    assert.ok(result.stderr.startsWith(`ccmem: admin daemon ${extra[0]}: ${reason}\n`), result.stderr);
    assert.equal(result.stdout, '', 'nothing ran');
  }
});

// #525: the CLI's top-level try had only a finally, so any unexpected error printed a raw Node stack trace.
test('#525 an unexpected error prints one ccmem line and the diagnose hint, exit 1, no stack unless CCMEM_DEBUG=1', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ccmem-525-'));
  try {
    const notADir = path.join(dir, 'file');
    writeFileSync(notADir, 'x');
    const run = (extra = {}) => spawnSync(NODE, [CLI, 'stats'], { cwd: ROOT, env: { ...env, CCMEM_DATA_ROOT: notADir, ...extra }, encoding: 'utf8' });
    const result = run();
    // mutation: remove the catch -> Node prints the stack ("    at ..."), red
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /^ccmem: EEXIST/m);
    assert.match(result.stderr, /^ccmem: run `ccmem admin diagnose` to check/m);
    assert.doesNotMatch(result.stderr, /\n\s+at /);
    // mutation: print the stack unconditionally (or never) -> one of these two is red
    assert.match(run({ CCMEM_DEBUG: '1' }).stderr, /\n\s+at /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#525 --help points at admin diagnose for troubleshooting', () => {
  const result = spawnSync(NODE, [CLI, '--help'], { cwd: ROOT, env, encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /^Something not working\? Run `ccmem admin diagnose` first/m);
});

// #581: `admin daemon status --json` ignored the flag and printed the text lines, so a script could not read the status.
test('#581 admin daemon status --json prints the status fields as one JSON object', () => {
  const cliEnv = { ...env, CCMEM_LAUNCHCTL_BIN: fakeLaunchctlPath, CCMEM_LAUNCHCTL_LOG: fakeLaunchctlLog };
  delete cliEnv.CCMEM_CLAUDE_P_COMMAND;
  const result = spawnSync(NODE, [CLI, 'admin', 'daemon', 'status', '--json'], { cwd: ROOT, env: cliEnv, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  // mutation: ignore --json for status -> stdout is "ccmem: daemon ..." text, JSON.parse throws, red
  const status = JSON.parse(result.stdout);
  for (const field of ['alive', 'pid', 'plist_drift', 'llm', 'extraction', 'queue']) {
    assert.ok(field in status, `field ${field}`);
  }
  assert.equal(typeof status.extraction.failed_24h, 'number');
  assert.equal(typeof status.queue.due, 'number');
});


test('install discards per-session PATH entries and keeps stable lookup order across sessions', () => {
  writeFakeLaunchctlScript(launchdLifecycleScript());
  const { fakeClaudeDir } = createFakeClaudeBinary('stable-normalization-claude');
  const stable = path.join(dataRoot, 'codex-path');
  mkdirSync(stable, { recursive: true });
  const codexHome = path.join(dataRoot, 'codex-home');
  const firstSession = path.join(codexHome, 'tmp', 'session');
  const secondSession = path.join(dataRoot, 'b6e748ab-b90d-45e1-8f65-763b991dceaf');
  const arg0 = path.join(dataRoot, 'codex-arg0Fake');
  const fixedTemp = path.dirname(dataRoot);
  mkdirSync(arg0);
  const fakeSessionClaude = path.join(firstSession, 'claude');
  mkdirSync(firstSession, { recursive: true });
  mkdirSync(secondSession, { recursive: true });
  writeFileSync(fakeSessionClaude, '#!/bin/sh\nexit 127\n', { mode: 0o700 });
  const ambient = `${stable}:${fakeClaudeDir}:/bin:/usr/bin:${stable}:relative:${dataRoot}/gone:${fixedTemp}:${arg0}`;
  const mode = process.umask(0o022);
  try {
    const first = runCliInstall({ PATH: `${firstSession}:${ambient}`, CODEX_HOME: codexHome, TMPDIR: dataRoot });
    assert.equal(first.status, 0, first.stderr);
    assert.equal(installedEnv().PATH, `${stable}:${fakeClaudeDir}:/bin:/usr/bin`);
    assert.ok(first.stderr.includes(firstSession));
    assert.ok(first.stderr.includes(fakeSessionClaude));
    assert.match(first.stderr, /using .*stable-normalization-claude/);
    assert.ok(first.stderr.includes(`${JSON.stringify(fixedTemp)} from install PATH discovery (temp-directory)`));
    assert.ok(first.stderr.includes(`${JSON.stringify(arg0)} from install PATH discovery (codex-session)`));
    assert.match(first.stderr, /duplicate/);
    assert.match(first.stderr, /relative/);
    assert.match(first.stderr, /missing/);
    assert.equal(statSync(getLaunchAgentPath()).mode & 0o777, 0o600);
    const bytes = readFileSync(getLaunchAgentPath(), 'utf8');
    const second = runCliInstall({ PATH: `${secondSession}:${ambient}`, CODEX_HOME: '/different-codex' });
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /nothing changed/);
    assert.ok(second.stderr.includes(secondSession));
    assert.equal(readFileSync(getLaunchAgentPath(), 'utf8'), bytes);
  } finally {
    process.umask(mode);
  }
});


// Ruling: follow-up implementation review, Orca session 74135111 (2026-12-03): keep the command, not its PATH directory.
test('install only honors a session Claude command while it is explicit', () => {
  writeFakeLaunchctlScript(launchdLifecycleScript());
  const { fakeClaudeDir, fakeClaudePath } = createFakeClaudeBinary('cmux-cli-shims/installed-shim');
  const stable = createFakeClaudeBinary('stable-replacement-claude');
  const pathValue = `${fakeClaudeDir}:${stable.fakeClaudeDir}:/usr/bin:/bin`;
  const explicit = runCliInstall({ PATH: pathValue, CCMEM_CLAUDE_P_COMMAND: fakeClaudePath });
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.match(explicit.stderr, /explicit CCMEM_CLAUDE_P_COMMAND/);
  assert.equal(installedEnv().CCMEM_CLAUDE_P_COMMAND, fakeClaudePath);
  assert.ok(!installedEnv().PATH.split(':').includes(fakeClaudeDir));
  const diagnostic = runCliStatus({ PATH: '/bin:/usr/bin', TMPDIR: dataRoot });
  assert.match(diagnostic.stderr, /installed Claude is in a session directory.*explicit Claude override/);
  assert.ok(diagnostic.stderr.includes(fakeClaudeDir));
  const next = runCliInstall({ PATH: pathValue });
  assert.equal(next.status, 0, next.stderr);
  assert.match(next.stderr, /session-scoped/);
  assert.equal(installedEnv().CCMEM_CLAUDE_P_COMMAND, stable.fakeClaudePath);
  assert.equal(installedEnv().PATH.includes(fakeClaudeDir), false);
});


test('install supplies stable defaults when every caller PATH entry is excluded', () => {
  writeFakeLaunchctlScript(launchdLifecycleScript());
  const { fakeClaudePath } = createFakeClaudeBinary('explicit-with-empty-path');
  const result = runCliInstall({ PATH: 'relative', CCMEM_CLAUDE_P_COMMAND: fakeClaudePath });
  assert.equal(result.status, 0, result.stderr);
  const dirs = installedEnv().PATH.split(path.delimiter);
  assert.ok(dirs.includes('/usr/bin'));
  assert.ok(dirs.includes('/bin'));
  assert.ok(dirs.every((dir) => path.isAbsolute(dir)));
});


test('install skips session executable symlinks and non-executable PATH matches', () => {
  writeFakeLaunchctlScript(launchdLifecycleScript());
  const { fakeClaudePath, fakeClaudeDir } = createFakeClaudeBinary('cmux-cli-shims/link-target');
  const stable = createFakeClaudeBinary('stable-claude-after-link');
  const linkDir = path.join(dataRoot, 'durable-link-dir');
  const nonExecDir = path.join(dataRoot, 'non-executable-dir');
  mkdirSync(linkDir);
  mkdirSync(nonExecDir);
  const link = path.join(linkDir, 'claude');
  symlinkSync(fakeClaudePath, link);
  writeFileSync(path.join(nonExecDir, 'claude'), 'not executable', { mode: 0o600 });
  const PATH = `${linkDir}:${nonExecDir}:${stable.fakeClaudeDir}:/usr/bin:/bin`;
  const implicit = runCliInstall({ PATH });
  assert.equal(implicit.status, 0, implicit.stderr);
  assert.equal(installedEnv().CCMEM_CLAUDE_P_COMMAND, stable.fakeClaudePath);
  assert.ok(!installedEnv().PATH.split(':').includes(linkDir));
  const explicit = runCliInstall({ PATH, CCMEM_CLAUDE_P_COMMAND: link });
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(installedEnv().CCMEM_CLAUDE_P_COMMAND, link);
  assert.ok(explicit.stderr.includes('explicit CCMEM_CLAUDE_P_COMMAND'));
  assert.ok(!installedEnv().PATH.split(':').includes(fakeClaudeDir));
});


test('fallback lifecycle refuses a foreign or malformed plist before stop or spawn', async () => {
  await withFakeLaunchctl(async () => {
    const foreignRoot = mkdtempSync(path.join(dataRoot, 'foreign-store-'));
    const record = path.join(dataRoot, 'daemon-install-state.json');
    const pid = path.join(dataRoot, 'daemon-wrapper.pid');
    const wrapper = path.join(dataRoot, 'daemon-wrapper.sh');
    const db = openDb();
    try {
      writeFileSync(record, JSON.stringify({ variant: 'container-fallback', node_path: process.execPath }));
      writeFileSync(pid, '999999');
      for (const body of [
        `<key>CCMEM_DATA_ROOT</key><string>${foreignRoot.slice(1)}</string>`,
        '<key>CCMEM_DATA_ROOT</key><data>bad</data>'
      ]) {
        writeFileSync(getLaunchAgentPath(), `<key>ProgramArguments</key><array><string>${process.execPath}</string></array><key>EnvironmentVariables</key><dict>${body}</dict>`);
        const stop = await cmdAdminDaemon(db, { verb: 'stop' });
        assert.equal(stop.status, 'refused');
        assert.match(stop.reason, /serves|cannot read/);
        assert.equal(readFileSync(pid, 'utf8'), '999999');
        assert.equal((await cmdAdminDaemon(db, { verb: 'restart' })).status, 'refused');
        assert.equal((await cmdAdminDaemon(db, { verb: 'start' })).status, 'refused');
        assert.equal(maybeRespawnContainerFallback(db), false);
        assert.equal(existsSync(wrapper), false);
        assert.equal(existsSync(path.join(foreignRoot, 'global.db')), false);
        assert.equal(readLaunchctlLog(), '');
      }
    } finally {
      db.close();
      rmSync(record, { force: true });
      rmSync(pid, { force: true });
    }
  });
});


test('install and restart refuse a plist symlink without touching its target', async () => {
  const target = path.join(dataRoot, 'do-not-write.txt');
  writeFileSync(target, 'unchanged surrogate');
  symlinkSync(target, getLaunchAgentPath());
  const { fakeClaudePath } = createFakeClaudeBinary('symlink-install-claude');
  const install = runCliInstall({ CCMEM_CLAUDE_P_COMMAND: fakeClaudePath });
  assert.equal(install.status, 1, install.stderr);
  assert.match(install.stderr, /expected a readable regular plist file/);
  await withFakeLaunchctl(async () => {
    const db = openDb();
    try {
      const restart = await cmdAdminDaemon(db, { verb: 'restart' });
      assert.equal(restart.status, 'refused');
      assert.match(restart.reason, /not a symlink/);
      assert.equal(readLaunchctlLog(), '');
    } finally {
      db.close();
    }
  });
  assert.equal(readFileSync(target, 'utf8'), 'unchanged surrogate');
});


test('install never publishes a partial plist and restores the unloaded job', async () => {
  await withFakeLaunchctl(async () => {
    const fs = (await import('node:fs')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const { fakeClaudePath } = createFakeClaudeBinary('partial-install-claude');
    writeFakeLaunchctlScript(launchdLifecycleScript());
    assert.equal(runCliInstall({ CCMEM_CLAUDE_P_COMMAND: fakeClaudePath }).status, 0);
    const file = getLaunchAgentPath();
    chmodSync(file, 0o640);
    const before = readFileSync(file, 'utf8');
    const write = fs.writeFileSync;
    const previousEnv = process.env;
    process.env = { ...previousEnv, CCMEM_CLAUDE_P_COMMAND: fakeClaudePath, ANTHROPIC_SMALL_FAST_MODEL: 'new-local-model' };
    const db = openDb();
    try {
      let injected = false;
      fs.writeFileSync = (target, value, options) => {
        if (typeof target === 'number' && typeof value === 'string' && value.startsWith('<?xml')) {
          injected = true;
          write(target, value.slice(0, 32));
          throw Object.assign(new Error('synthetic partial write'), { code: 'ENOSPC' });
        }
        return write(target, value, options);
      };
      syncBuiltinESMExports();
      clearLaunchctlLog();
      const failed = await cmdAdminDaemon(db, { verb: 'install' });
      assert.equal(injected, true);
      assert.equal(failed.status, 'install_failed');
      assert.match(failed.reason, /ENOSPC.*reloaded the previous plist/);
      assert.equal(readFileSync(file, 'utf8'), before);
      assert.equal(statSync(file).mode & 0o777, 0o640);
      assert.deepEqual(launchctlVerbs().filter((verb) => verb !== 'print'), ['bootout', 'bootstrap']);
    } finally {
      fs.writeFileSync = write;
      syncBuiltinESMExports();
      process.env = previousEnv;
      db.close();
    }
  });
});


test('a retained absolute Claude does not restore a filtered Codex directory', () => {
  writeFakeLaunchctlScript(launchdLifecycleScript());
  const claude = createFakeClaudeBinary('retained-absolute-claude');
  const stable = createFakeBackendBinary('stable-bare-codex', 'codex', '--ephemeral');
  const session = createFakeBackendBinary('cmux-cli-shims/codex-target', 'codex', 'session shim');
  const shellPath = `${claude.fakeClaudeDir}:${stable}:/usr/bin:/bin`;
  writeBackendConfig({ backend: 'codex', backend_order: ['codex'], commands: { codex: 'codex' } });
  try {
    assert.equal(runCliInstall({ PATH: shellPath }).status, 0);
    assert.equal(installedEnv().CCMEM_CLAUDE_P_COMMAND, claude.fakeClaudePath);
    symlinkSync(path.join(session, 'codex'), path.join(claude.fakeClaudeDir, 'codex'));
    const updated = runCliInstall({ PATH: shellPath });
    assert.equal(updated.status, 0, updated.stderr);
    assert.equal(installedEnv().CCMEM_CLAUDE_P_COMMAND, claude.fakeClaudePath);
    assert.equal(installedEnv().PATH, `${stable}:/usr/bin:/bin`);
    const actual = spawnSync('/bin/sh', ['-c', 'command -v codex; codex exec --help'], {
      env: { PATH: installedEnv().PATH }, encoding: 'utf8'
    });
    assert.equal(actual.status, 0, actual.stderr);
    assert.match(actual.stdout, new RegExp(`^${escapeRegExp(path.join(stable, 'codex'))}\\n--ephemeral`));
    const status = runCliStatus({ PATH: shellPath });
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /plist=in_sync/);
  } finally {
    writeBackendConfig();
  }
});


test('install does not bootstrap a plist replaced during bootout lock wait', async () => {
  await withFakeLaunchctl(async () => {
    writeFakeLaunchctlScript(launchdLifecycleScript());
    const { fakeClaudePath } = createFakeClaudeBinary('concurrent-plist-claude');
    assert.equal(runCliInstall({ CCMEM_CLAUDE_P_COMMAND: fakeClaudePath }).status, 0);
    const file = getLaunchAgentPath();
    const foreign = mkdtempSync(path.join(dataRoot, 'concurrent-foreign-'));
    const foreignPlist = readFileSync(file, 'utf8').replace(`<string>${dataRoot}</string>`, `<string>${foreign}</string>`);
    const substitute = path.join(launchAgentDir, 'replacement-not-ours');
    writeFileSync(substitute, foreignPlist);
    const db = openDb();
    const holder = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
    const previous = process.env;
    process.env = { ...previous, CCMEM_CLAUDE_P_COMMAND: fakeClaudePath, ANTHROPIC_SMALL_FAST_MODEL: 'other-local-model' };
    try {
      db.prepare('UPDATE daemon_lock SET holder_pid = ? WHERE id = 1').run(holder.pid);
      // Leave the lock in place at bootout. The test releases it after replacing the plist.
      const script = launchdLifecycleScript().replace(/    sqlite3 .*DELETE FROM daemon_lock; DELETE FROM tasks.*\n/, '');
      assert.notEqual(script, launchdLifecycleScript());
      writeFakeLaunchctlScript(script);
      clearLaunchctlLog();
      const pending = cmdAdminDaemon(db, { verb: 'install' });
      assert.deepEqual(launchctlVerbs().filter((verb) => verb !== 'print'), ['bootout']);
      const { renameSync } = await import('node:fs');
      renameSync(substitute, file);
      db.prepare('DELETE FROM daemon_lock').run();
      const failed = await pending;
      assert.equal(failed.status, 'install_failed');
      assert.match(failed.reason, /PLIST_CHANGED.*shared plist changed.*no job was bootstrapped/);
      assert.doesNotMatch(failed.reason, /reloaded the previous plist/);
      assert.deepEqual(launchctlVerbs().filter((verb) => verb !== 'print'), ['bootout']);
      assert.equal(readFileSync(file, 'utf8'), foreignPlist);
    } finally {
      process.env = previous;
      holder.kill('SIGTERM');
      db.close();
    }
  });
});


test('install I/O recovery will not bootstrap an unverified previous plist', async () => {
  await withFakeLaunchctl(async () => {
    const fs = (await import('node:fs')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const { fakeClaudePath } = createFakeClaudeBinary('verify-recovery-claude');
    const file = getLaunchAgentPath();
    const foreign = mkdtempSync(path.join(dataRoot, 'recovery-foreign-'));
    const write = fs.writeFileSync;
    const fstat = fs.fstatSync;
    const previous = process.env;
    process.env = { ...previous, CCMEM_CLAUDE_P_COMMAND: fakeClaudePath, ANTHROPIC_SMALL_FAST_MODEL: 'different-local-model' };
    const db = openDb();
    try {
      for (const mismatch of ['identity', 'bytes', 'store']) {
        fs.writeFileSync = write;
        fs.fstatSync = fstat;
        syncBuiltinESMExports();
        writeFakeLaunchctlScript(launchdLifecycleScript());
        assert.equal(runCliInstall({ CCMEM_CLAUDE_P_COMMAND: fakeClaudePath }).status, 0);
        const prior = readFileSync(file, 'utf8');
        const modified = mismatch === 'store'
          ? prior.replace(`<string>${dataRoot}</string>`, `<string>${foreign}</string>`)
          : prior.replace('<integer>60</integer>', '<integer>61</integer>');
        assert.notEqual(prior, modified);
        if (mismatch === 'store') write(file, modified);
        const originalTarget = statSync(file);
        let injected = false;
        fs.fstatSync = (fd) => {
          const current = fstat(fd);
          // Model unchanged metadata even though the file contents changed.
          return injected && mismatch === 'bytes' && current.ino === originalTarget.ino && current.dev === originalTarget.dev
            ? originalTarget : current;
        };
        fs.writeFileSync = (target, value, options) => {
          if (typeof target !== 'number' || typeof value !== 'string' || !value.startsWith('<?xml')) return write(target, value, options);
          injected = true;
          if (mismatch === 'identity') {
            const copy = path.join(launchAgentDir, 'same-bytes-new-inode');
            write(copy, prior);
            fs.renameSync(copy, file);
          }
          if (mismatch === 'bytes') write(file, modified);
          throw Object.assign(new Error('injected staging error'), { code: 'EIO' });
        };
        syncBuiltinESMExports();
        clearLaunchctlLog();
        const failed = await cmdAdminDaemon(db, { verb: 'install' });
        assert.equal(injected, true, mismatch);
        assert.equal(failed.status, 'install_failed', mismatch);
        assert.match(failed.reason, /EIO.*could not verify the previous plist/, mismatch);
        assert.deepEqual(launchctlVerbs().filter((verb) => verb !== 'print'), ['bootout'], mismatch);
        assert.equal(readFileSync(file, 'utf8'), mismatch === 'identity' ? prior : modified, mismatch);
      }
    } finally {
      fs.writeFileSync = write;
      fs.fstatSync = fstat;
      syncBuiltinESMExports();
      process.env = previous;
      db.close();
    }
  });
});
