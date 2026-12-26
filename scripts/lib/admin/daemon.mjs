import { spawn, spawnSync } from 'node:child_process';
import { accessSync, chmodSync, closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, truncateSync, writeFileSync, writeSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { backendOrder, describeBackendState, preferredBackend } from '../../daemon/backend-state.mjs';
import { clearStartHistory } from '../../daemon/crash-guard.mjs';
import { clearMigrationMarker, liveRunningMigration, readMigrationMarker, waitForStartAllowingMigration } from '../../daemon/migration-marker.mjs';
import { daemonLockCredential, isLockRowAlive, readDaemonLock, releaseObservedDaemonLock } from '../../daemon/lock.mjs';
import { ConfigError, DEFAULT_CONFIG, loadConfig } from '../config.mjs';
import { daemonCostFile } from '../metrics.mjs';
import { TASK_FAILURE_SQL, TASK_OUTCOME } from '../task-outcome.mjs';
import { QUEUE_OVERDUE_MS } from './cron.mjs';
import { lastWakeAt } from '../../daemon/wake.mjs';
import { DB_BUSY_TIMEOUT_MS, getDataRoot, latestMigrationVersion } from '../db.mjs';
import { daemonCodeStamp, liveCodeRoot } from '../../daemon/self-restart.mjs';
import { defaultDataRoot, getCurrentLink } from '../paths.mjs';
import { ensureCurrentLink } from '../install/current.mjs';
import {
  ALL_CLASSIFIED_KEYS,
  classifyKey,
  comparePlist,
  DAEMON_LAUNCH_FLAGS,
  EMPTY_LISTS,
  evaluateGates,
  parseEnvDict,
  parseProgramArguments,
  splitPlist
} from './plist-drift.mjs';

const DAEMON_MAIN = fileURLToPath(new URL('../../daemon/main.mjs', import.meta.url));

// #686: the daemon entry every launcher names. Through `<dataRoot>/current` once an install created it, so a release
// switch never rewrites the plist; this module's own (real) path only before that.
function daemonMain() {
  const link = getCurrentLink();
  try {
    if (lstatSync(link).isSymbolicLink()) return path.join(link, 'scripts', 'daemon', 'main.mjs');
  } catch {
    // absent: not installed through current yet
  }
  return DAEMON_MAIN;
}
// launchd 对 KeepAlive job 的默认节流是 10s；把一个每 30s 就崩一次、每次都往
// daemon.err.log 追加一段 MODULE_NOT_FOUND 的进程改成每分钟一次，是这一侧
// 唯一不需要代码判断的减速手段。crash-guard 在 daemon 进程里另有硬上限。
const THROTTLE_INTERVAL_SECONDS = 60;

const LAUNCHD_LABEL = 'com.ccmem.daemon';
// daemon.err.log is launchd's StandardErrorPath, so the daemon cannot be asked
// to rotate it and a rename would leave the open fd writing to the moved file.
// The operator-invoked verb copies the tail aside and truncates in place: the
// fd stays the same file, and the next write lands at the new end.
const DEFAULT_LOG_KEEP_BYTES = 5 * 1024 * 1024;
const LOG_NOTICE_BYTES = 10 * 1024 * 1024;
const WAIT_INTERVAL_MS = 50;
const WAIT_TIMEOUT_MS = 2000;
// 启动等待与停止等待不同源。restart 是人为动作，没有任何外部截止时间约束它,
// 所以抬高的唯一代价是"真失败时多等 3 秒"；而 2000ms 不够一次冷启动，代价是把
// 一次成功的重启报成失败，并诱使操作者再重启一次。取值与本文件 PLIST_PROBE_TIMEOUT_MS
// 一致，理由也一致（见该常量附近那条注释）。bug-063 缺陷 1。
// 冷启动无法按需复现（当前 uptime 是热的），所以这个数是判断，不是测量出来的 ——
// 真正的安全网是 restart_failed 的可读消息，不是这个数字。
const START_WAIT_TIMEOUT_MS = 5000;
// 停止等待的被等方是 daemon 的 releaseDaemonLock —— 一条 DELETE，撞写锁时按开库时设的
// busy_timeout 等。等待方的预算必须**大于**它，否则 daemon 只是被别的写入方挡了一下，
// stop 就会在它删掉锁行之前放弃，把一次成功的 stop 报成 stop_timeout（形状同 bug-063
// 缺陷 1，当时只修了 start 一侧）。所以这个数从 DB_BUSY_TIMEOUT_MS 导出，而不是自己写一个
// —— 两个数各写各的正是上一次出问题的方式。
// ⚠️ 已知残余：SIGTERM 到达时 daemon 若正好卡在另一条同样被挡住的语句上（比如心跳 UPDATE），
// 两段 busy 等待会串起来，超过这个预算 —— 那种情况仍会报 stop_timeout，两条 stop 测试都不覆盖。
const STOP_WAIT_TIMEOUT_MS = DB_BUSY_TIMEOUT_MS + 1000;
const DEFAULT_PATH = '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin';
export const DAEMON_ENV_PASSTHROUGH = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'ANTHROPIC_FOUNDRY_BASE_URL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'CLAUDE_CODE_USE_FOUNDRY'
];

function executableFile(file) {
  try {
    accessSync(file, constants.X_OK);
    return isRegularFile(file);
  } catch {
    return false;
  }
}

function resolveCommandFromPath(command, envPath, cwd = process.cwd(), accept = () => true) {
  if (!command) return null;
  const candidates = command.includes('/')
    ? [path.resolve(cwd, command)]
    : (envPath ?? DEFAULT_PATH).split(path.delimiter).map((dir) => path.resolve(cwd, dir, command));
  return candidates.find((file) => executableFile(file) && accept(file)) ?? null;
}

// #625: nvm keeps every node version under .nvm/versions/node/<version>, and
// after `nvm use` the install shell's PATH still lists the previous one.
const NVM_VERSION_DIR = /^(.*\/\.nvm\/versions\/node\/)(v[^/]+)(?:\/|$)/;

function nvmVersionOf(file) {
  const match = NVM_VERSION_DIR.exec(String(file ?? ''));
  return match ? { root: match[1], version: match[2], dir: `${match[1]}${match[2]}` } : null;
}

// The nvm version this install belongs to: the daemon node's own, or -- when
// that node is not an nvm one (/usr/local/bin/node on the human's machine,
// 2026-12-02) -- the first nvm version dir on the installing shell's PATH,
// which is what `nvm use` or the nvm default puts first. Null when neither.
function installingNvmVersion(nodePath, envPath) {
  const own = nvmVersionOf(nodePath);
  if (own) return own;
  for (const dir of String(envPath ?? '').split(path.delimiter)) {
    const version = nvmVersionOf(dir);
    if (version) return version;
  }
  return null;
}

// Tells whether a PATH dir belongs to another version under the same nvm root
// as the version being installed; null when there is none.
function otherNvmVersionTest(installing) {
  if (!installing) return null;
  return (dir) => {
    const version = nvmVersionOf(dir);
    return version !== null && version.root === installing.root && version.dir !== installing.dir;
  };
}

// Backends the daemon may run: the active one plus every failover candidate.
// Only llm.backend is required at install; the rest are best effort.
function configuredBackends(cfg) {
  return uniq([cfg.llm?.backend ?? 'claude', ...(cfg.llm?.backend_order ?? [])]);
}

function backendCommandName(cfg, backend) {
  return cfg.llm?.commands?.[backend] ?? backend;
}

export function buildDaemonEnv(baseEnv = process.env, cfg = loadConfig(), {
  resolveCommand = resolveCommandFromPath, canPrepend = () => true
} = {}) {
  const daemonEnv = {
    PATH: baseEnv.PATH ?? DEFAULT_PATH,
    CCMEM_DATA_ROOT: baseEnv.CCMEM_DATA_ROOT ?? getDataRoot()
  };

  const claudeCommand = baseEnv.CCMEM_CLAUDE_P_COMMAND
    ?? resolveCommand('claude', daemonEnv.PATH);
  if (claudeCommand) {
    daemonEnv.CCMEM_CLAUDE_P_COMMAND = claudeCommand;

    const claudeBinDir = claudeCommand.includes('/') ? path.dirname(claudeCommand) : null;
    if (claudeBinDir && canPrepend(claudeBinDir) && !daemonEnv.PATH.split(path.delimiter).includes(claudeBinDir)) {
      daemonEnv.PATH = `${claudeBinDir}${path.delimiter}${daemonEnv.PATH}`;
    }
  }

  // codex / omp are found by PATH, not by an env pointer: put the directory of
  // each one that resolves on the daemon PATH. A missing one is left out here;
  // the install check decides whether that is fatal.
  for (const backend of configuredBackends(cfg)) {
    if (backend === 'claude') continue;
    const resolved = resolveCommand(backendCommandName(cfg, backend), daemonEnv.PATH);
    if (!resolved) continue;
    const binDir = path.dirname(resolved);
    if (canPrepend(binDir) && !daemonEnv.PATH.split(path.delimiter).includes(binDir)) {
      daemonEnv.PATH = `${binDir}${path.delimiter}${daemonEnv.PATH}`;
    }
  }

  const passthroughKeys = [
    'CCMEM_CLAUDE_P_ARGS_JSON',
    'CCMEM_CLAUDE_P_TIMEOUT_MS',
    // Without this the daemon's loadConfig() silently falls back to DEFAULT_CONFIG
    // while the CLI and hooks read the operator's file, so the two processes derive
    // different embedding signatures and semantic retrieval degrades to lexical with
    // nothing reported. The file is the only channel for the key too, which is why
    // provider API keys deliberately stay off this list (see the daemon env test).
    'CCMEM_CONFIG_PATH'
  ];

  for (const key of passthroughKeys) {
    const value = baseEnv[key];
    if (typeof value === 'string' && value) {
      daemonEnv[key] = value;
    }
  }

  for (const key of DAEMON_ENV_PASSTHROUGH) {
    const value = baseEnv[key];
    if (typeof value === 'string' && value) {
      daemonEnv[key] = value;
    }
  }

  return daemonEnv;
}

// The caller's `claude` can be a session-scoped shim (cmux puts one first on
// PATH) that disappears with the terminal; writing it into the plist broke the
// daemon's claude -p on 2026-10-13. So an installed plist's command is kept
// unless the caller sets CCMEM_CLAUDE_P_COMMAND on purpose. Human ruling, Orca
// session 308b874c, 2026-10-20.
function installedClaudeCommand({ installing, envPath, probe, warnings, dropRule, resolveCommand }) {
  if (process.env.CCMEM_CLAUDE_P_COMMAND !== undefined || !isLaunchdInstalled()) {
    return {};
  }

  const parsed = parseEnvDict(splitPlist(readPlist()).envText);
  const command = parsed.ok ? parsed.env.CCMEM_CLAUDE_P_COMMAND : undefined;
  if (!command) return {};
  if (sessionPathRule(dropRule(command))) {
    const candidate = resolveCommand('claude', envPath);
    const result = candidate && probe(candidate);
    warnings.push(`discarding installed session-scoped Claude command ${command}${
      result?.ok ? `; using ${candidate}` : result ? `; ${result.reason}` : '; no stable Claude was found'
    }`);
    return { CCMEM_CLAUDE_P_COMMAND: result?.ok ? candidate : '' };
  }
  return { CCMEM_CLAUDE_P_COMMAND: refreshStaleClaudeCommand(command, { installing, envPath, probe, warnings, dropRule, resolveCommand }) };
}

// #625 (human ruling, Orca session 3fed6364, 2026-12-02): kept as above, except
// that a stale command is replaced when the replacement passes the claude probe:
// (a) it lies under another nvm version than the node being installed and that
// version's bin/claude exists, or (b) it no longer exists and claude is found on
// the PATH. A stale command that cannot be replaced is kept and named in a
// warning. This version swap is evaluated only for install.
function refreshStaleClaudeCommand(command, { installing, envPath, probe, warnings, dropRule, resolveCommand }) {
  const installed = nvmVersionOf(command);
  const why = [];

  if (installing && installed && installed.dir !== installing.dir) {
    const candidate = path.join(installing.dir, 'bin', 'claude');
    if (!existsSync(candidate) || sessionPathRule(dropRule(candidate))) {
      why.push(`${candidate} ${existsSync(candidate) ? "is in a session directory" : "does not exist"}`);
    } else {
      const probed = probe(candidate);
      if (probed.ok) return candidate;
      why.push(`${candidate} failed the claude probe (${probed.reason})`);
    }
  }

  const exists = !!resolveCommand(command, envPath);
  if (!exists) {
    const found = resolveCommand('claude', envPath);
    if (!found) {
      why.push('no claude on the install shell PATH');
    } else {
      const probed = probe(found);
      if (probed.ok) return found;
      why.push(`${found} failed the claude probe (${probed.reason})`);
    }
  }

  if (why.length) {
    const stale = exists
      ? `from node ${installed.version}, not the node ${installing.version} being installed`
      : 'although it no longer exists';
    warnings?.push(`keeping CCMEM_CLAUDE_P_COMMAND=${command} ${stale}: ${why.join('; ')}`);
  }
  return command;
}

// #625 (same ruling): dirs of other nvm versions are left off the daemon PATH,
// unless a configured backend resolves only from one of them; that dir stays and
// is named in a warning.
function daemonPathForNode(envPath, installing, cfg, claudeCommand, warnings) {
  const otherVersion = otherNvmVersionTest(installing);
  if (!otherVersion) return envPath;

  const dirs = envPath.split(path.delimiter);
  const kept = new Set();
  const current = () => dirs.filter((dir) => !otherVersion(dir) || kept.has(dir)).join(path.delimiter);
  for (const backend of configuredBackends(cfg)) {
    if (backend === 'claude' && claudeCommand) continue;
    const name = backend === 'claude' ? 'claude' : backendCommandName(cfg, backend);
    if (resolveCommandFromPath(name, current())) continue;
    const hit = resolveCommandFromPath(name, envPath);
    const dir = hit ? path.dirname(hit) : null;
    if (!dir || !otherVersion(dir) || !dirs.includes(dir)) continue;
    kept.add(dir);
    warnings?.push(`keeping ${dir} (node ${nvmVersionOf(dir).version}) on the daemon PATH: ${backend} resolves only from there, not from node ${installing.version}`);
  }
  return current();
}

function uniq(values) {
  return [...new Set(values.filter((value) => typeof value === 'string' && value.trim()))];
}

function resolveInstallNodePath(baseEnv = process.env, cfg = loadConfig()) {
  const configured = cfg.daemon?.platform_install_fallback_node_paths ?? [];
  const candidates = uniq([
    baseEnv.CCMEM_INSTALL_NODE_PATH,
    ...configured,
    process.execPath
  ]);

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return process.execPath;
}

export { resolveInstallNodePath };

function buildLaunchdProgramArguments(nodePath) {
  return [nodePath, ...DAEMON_LAUNCH_FLAGS, daemonMain()];
}

function renderProgramArguments(args) {
  return args.map((arg) => `    <string>${escapeXml(arg)}</string>`).join('\n');
}

function getInstallStatePath() {
  return path.join(getDataRoot(), 'daemon-install-state.json');
}

function getWrapperScriptPath() {
  return path.join(getDataRoot(), 'daemon-wrapper.sh');
}

function getWrapperPidPath() {
  return path.join(getDataRoot(), 'daemon-wrapper.pid');
}

function readInstallState() {
  if (!existsSync(getInstallStatePath())) {
    return null;
  }

  try {
    return JSON.parse(readFileSync(getInstallStatePath(), 'utf8'));
  } catch {
    return null;
  }
}

function writeInstallState(state) {
  mkdirSync(getDataRoot(), { recursive: true });
  writeFileSync(getInstallStatePath(), JSON.stringify(state));
}

function clearInstallState() {
  rmSync(getInstallStatePath(), { force: true });
}

function readWrapperPid() {
  if (!existsSync(getWrapperPidPath())) {
    return null;
  }

  const value = Number.parseInt(readFileSync(getWrapperPidPath(), 'utf8').trim(), 10);
  return Number.isFinite(value) ? value : null;
}

function isProcessAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) {
    return false;
  }

  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function renderFallbackWrapper(nodePath, outPath, errPath) {
  return `#!/bin/sh
# ccmem daemon wrapper (container fallback) — auto-generated, do not edit
while true; do
  "${nodePath}" --no-warnings --experimental-sqlite "${daemonMain()}" >> "${outPath}" 2>> "${errPath}"
  sleep 10
done
`;
}

function writeFallbackWrapper(nodePath) {
  const dataRoot = path.resolve(getDataRoot());
  const { stdoutPath, stderrPath } = getDaemonPlistPaths(dataRoot);
  const wrapperPath = getWrapperScriptPath();

  mkdirSync(dataRoot, { recursive: true });
  writeFileSync(wrapperPath, renderFallbackWrapper(nodePath, stdoutPath, stderrPath), { mode: 0o755 });
  return wrapperPath;
}

function clearFallbackWrapperFiles() {
  rmSync(getWrapperPidPath(), { force: true });
  rmSync(getWrapperScriptPath(), { force: true });
}

function isFallbackInstalled() {
  return readInstallState()?.variant === 'container-fallback';
}

function shouldUseContainerFallback(reason) {
  return /Failed to connect to bus|No such file or directory|ENOENT|not found/i.test(reason);
}

function spawnDetachedDaemon(nodePath = process.execPath) {
  const child = spawn(nodePath, ['--no-warnings', '--experimental-sqlite', daemonMain()], {
    detached: true,
    stdio: 'ignore',
    env: buildSpawnDaemonEnv()
  });
  child.unref();
  return child;
}

function spawnFallbackWrapper(nodePath, installed) {
  const wrapperEnv = installed ? installed.env : buildSpawnDaemonEnv();
  const wrapperPath = writeFallbackWrapper(nodePath);
  const child = spawn('/bin/sh', [path.resolve(wrapperPath)], {
    detached: true,
    stdio: 'ignore',
    ...(installed ? { cwd: '/' } : {}),
    env: { HOME: os.homedir(), ...wrapperEnv }
  });
  child.unref();
  writeFileSync(getWrapperPidPath(), `${child.pid}`);
  return child;
}

function stopFallbackWrapper() {
  const wrapperPid = readWrapperPid();
  if (!wrapperPid) {
    clearFallbackWrapperFiles();
    return false;
  }

  try {
    process.kill(-wrapperPid, 'SIGTERM');
  } catch (error) {
    if (error?.code !== 'ESRCH') {
      throw error;
    }
  }

  return true;
}

function fallbackNodePath() {
  return readInstallState()?.node_path ?? resolveInstallNodePath(process.env);
}

function resolveInstalledCommand(command, envPath) {
  return resolveCommandFromPath(command, envPath ?? '/usr/bin:/bin', '/');
}

function probeClaudeJsonSchemaSupport(command, daemonEnv, timeoutMs) {
  const executable = timeoutMs ? resolveInstalledCommand(command, daemonEnv.PATH) : resolveCommandFromPath(command, daemonEnv.PATH ?? process.env.PATH);
  if (!executable) return { ok: false, reason: `installed Claude command ${command} is missing` };
  const result = spawnSync(executable, ['-p', '--help'], {
    encoding: 'utf8',
    ...(timeoutMs ? { timeout: timeoutMs, cwd: '/' } : {}),
    env: timeoutMs ? { HOME: os.userInfo().homedir, PATH: DEFAULT_PATH, ...daemonEnv } : { ...process.env, ...daemonEnv }
  });

  // 探针没能跑起来（spawn 失败、超时）跟探针跑完了、答案是"不支持"是两件事：
  // 前者对能力一无所知。合成同一个否定，一次瞬时失败就伪装成永久的能力缺失，
  // 而重写被静默拦下 —— CLI 只打印 blocked_by/reason（cli.mjs:578）。
  if (result.error) {
    return {
      ok: false,
      indeterminate: true,
      reason: `resolved Claude Code binary at ${command} but could not inspect \`claude -p --help\` (${result.error.message}); this says nothing about whether it supports --json-schema`
    };
  }

  if (result.status !== 0) {
    const outcome = result.signal ? `was killed by ${result.signal}` : `exited ${result.status}`;
    return {
      ok: false,
      indeterminate: true,
      reason: `resolved Claude Code binary at ${command} but capability check did not complete: \`claude -p --help\` ${outcome}`
    };
  }

  const helpText = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  if (!helpText.includes('--json-schema')) {
    return {
      ok: false,
      reason: `resolved Claude Code binary at ${command} does not support --json-schema; reinstall from a shell where \`claude\` points to a newer Claude Code build`
    };
  }

  return { ok: true };
}

const BACKEND_PROBES = {
  codex: { args: ['exec', '--help'], flag: '--ephemeral' },
  omp: { args: ['--help'], flag: '--no-extensions' }
};

// `--help` only, never a prompt. Returns { ok } or { ok: false, reason }.
function probeBackendCapability(backend, command, daemonEnv, timeoutMs) {
  const { args, flag } = BACKEND_PROBES[backend];
  const shown = `\`${backend} ${args.join(' ')}\``;
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    cwd: '/',
    ...(timeoutMs ? { timeout: timeoutMs } : {}),
    env: { ...process.env, ...daemonEnv }
  });

  if (result.error) {
    return { ok: false, reason: `${backend} capability check failed: could not run ${shown} at ${command} (${result.error.message})` };
  }
  if (result.status !== 0) {
    return { ok: false, reason: `${backend} capability check failed: ${shown} at ${command} exited ${result.status}` };
  }
  if (!`${result.stdout ?? ''}\n${result.stderr ?? ''}`.includes(flag)) {
    return { ok: false, reason: `${backend} capability check failed: ${command} does not support ${flag}` };
  }
  return { ok: true };
}

// Checks codex / omp. Returns { error, warnings }: a problem with llm.backend is
// the error, a problem with a failover-only backend is a warning.
function checkOtherBackends(cfg, daemonEnv, commandRule) {
  const active = cfg.llm?.backend ?? 'claude';
  const warnings = [];
  for (const backend of configuredBackends(cfg)) {
    if (backend === 'claude') continue;
    const name = backendCommandName(cfg, backend);
    const command = resolveInstalledCommand(name, daemonEnv.PATH);
    let problem = null;
    if (!command) {
      problem = backend === active
        ? `could not resolve \`${name}\` for llm.backend=${backend} from the install shell PATH; install from a shell where ${backend} is available`
        : `${backend} not found; failover to ${backend} will not work`;
    } else if (commandRule(command)) {
      problem = `${backend} resolves to an excluded executable at ${command}; install from a shell where ${backend} is stable`;
    } else if (BACKEND_PROBES[backend]) {
      const probed = probeBackendCapability(backend, command, daemonEnv);
      if (!probed.ok) problem = probed.reason;
    }
    if (!problem) continue;
    if (backend === active) return { error: problem, warnings };
    warnings.push(problem);
  }
  return { error: null, warnings };
}

function buildSpawnDaemonEnv() {
  return buildDaemonEnv(process.env);
}

function renderEnvDict(env) {
  return Object.entries(env)
    .map(([key, value]) => `    <key>${escapeXml(key)}</key><string>${escapeXml(value)}</string>`)
    .join('\n');
}

function getDaemonPlistPaths(dataRoot) {
  return {
    stderrPath: path.join(dataRoot, 'daemon.err.log'),
    stdoutPath: path.join(dataRoot, 'daemon.out.log')
  };
}

function stderrLogPath() {
  return getDaemonPlistPaths(getDataRoot()).stderrPath;
}

// epoch-ms names the tail, and `wx` refuses to overwrite: two rotations in the
// same millisecond must produce two files, not one silently replaced tail.
function createUniqueTailFile(logPath) {
  let timestamp = Date.now();
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const tailPath = `${logPath}.${timestamp}.tail`;
    try {
      return { fd: openSync(tailPath, 'wx', 0o600), tailPath };
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        throw error;
      }
    }
    timestamp += 1;
  }

  throw new Error(`could not find an unused tail path next to ${logPath}`);
}

/**
 * Copy the last `keepBytes` of daemon.err.log to `<path>.<epoch-ms>.tail` and
 * truncate the live file in place. Never renames the live file: launchd and the
 * daemon hold an fd open, and a rename would keep every subsequent write going
 * into the renamed file while a fresh daemon.err.log sat empty.
 */
export function rotateDaemonLog({ keepBytes } = {}) {
  const logPath = stderrLogPath();
  const keep = keepBytes == null || keepBytes === ''
    ? DEFAULT_LOG_KEEP_BYTES
    : Number(keepBytes);

  if (!Number.isFinite(keep) || keep <= 0) {
    return {
      status: 'invalid_keep_bytes',
      path: logPath,
      keep_bytes: keepBytes ?? null,
      default_keep_bytes: DEFAULT_LOG_KEEP_BYTES
    };
  }

  let sourceFd;
  try {
    sourceFd = openSync(logPath, 'r');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { status: 'log_missing', path: logPath };
    }
    throw error;
  }

  let beforeBytes;
  let tail;
  try {
    beforeBytes = fstatSync(sourceFd).size;
    const start = Math.max(0, beforeBytes - keep);
    tail = Buffer.alloc(beforeBytes - start);
    if (tail.length > 0) {
      readSync(sourceFd, tail, 0, tail.length, start);
    }
  } finally {
    closeSync(sourceFd);
  }

  const { fd, tailPath } = createUniqueTailFile(logPath);
  try {
    if (tail.length > 0) {
      writeSync(fd, tail);
    }
  } finally {
    closeSync(fd);
  }

  truncateSync(logPath, 0);

  return {
    status: 'rotated',
    path: logPath,
    before_bytes: beforeBytes,
    kept_bytes: tail.length,
    tail_path: tailPath
  };
}

// Reported by `install` only. Rotation is the operator's call: the log is their
// data, so an oversized one is named, never shrunk behind their back.
function oversizedStderrLog() {
  const logPath = stderrLogPath();
  try {
    const { size } = statSync(logPath);
    return size > LOG_NOTICE_BYTES
      ? { path: logPath, size_bytes: size, default_keep_bytes: DEFAULT_LOG_KEEP_BYTES }
      : null;
  } catch {
    return null;
  }
}

/**
 * Concurrency spec 2026-12-09-hook-service-concurrency-design.md §4.7, slice (p). With no ProcessType launchd applies
 * its default light limits (the observed PRI 20, the utility clamp). The daemon answers the hook socket inside a 100 ms
 * window on every prompt; the §4.6 probe measured that clamp as the tail the window sees. Interactive lifts it. The
 * daemon's own background LLM work stays clamped: claude-p.mjs spawns its children under `taskpolicy -c utility`.
 */
export const DAEMON_PROCESS_TYPE = 'Interactive';

function renderDaemonPlist(dataRoot, daemonEnv, nodePath) {
  const paths = getDaemonPlistPaths(dataRoot);

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${renderProgramArguments(buildLaunchdProgramArguments(nodePath))}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>${THROTTLE_INTERVAL_SECONDS}</integer>
  <key>ProcessType</key><string>${DAEMON_PROCESS_TYPE}</string>
  <key>StandardErrorPath</key><string>${escapeXml(paths.stderrPath)}</string>
  <key>StandardOutPath</key><string>${escapeXml(paths.stdoutPath)}</string>
  <key>EnvironmentVariables</key><dict>
${renderEnvDict(daemonEnv)}
  </dict>
</dict></plist>
`;
}

const DAEMON_TEMP_ROOTS = ['/tmp', '/private/tmp', '/var/folders', '/private/var/folders'];
const UUID_PATH_SEGMENT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function isUnder(dir, root) {
  return dir === root || dir.startsWith(`${root}/`);
}

function daemonPathRule(codexHome) {
  // Integration fixtures can contain durable stand-ins inside an isolated temp tree.
  const fixtureRoot = process.env.CCMEM_TEST_MODE === '1' && process.env.CCMEM_TEST_DAEMON_STABLE_ROOT;
  const fixtureRoots = fixtureRoot && existsSync(fixtureRoot) ? [path.resolve(fixtureRoot), realpathSync(fixtureRoot)] : [];
  const codexTmp = path.resolve(codexHome, 'tmp');
  return (dir) => {
    if (!path.isAbsolute(dir)) return 'relative';
    let canonical = path.normalize(dir);
    let stat;
    try {
      canonical = realpathSync(dir);
      stat = statSync(canonical);
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes(error.code)) throw error;
    }
    for (const name of [path.normalize(dir), canonical]) {
      if (isUnder(name, codexTmp) || name.split('/').some((part) => part.startsWith('codex-arg0'))) return 'codex-session';
      if (name.split('/').includes('cmux-cli-shims')) return 'cmux-session';
      if (name.split('/').some((part) => UUID_PATH_SEGMENT.test(part))) return 'uuid-segment';
      if (DAEMON_TEMP_ROOTS.some((root) => isUnder(name, root)) && !fixtureRoots.some((root) => isUnder(name, root))) return 'temp-directory';
    }
    return stat?.isDirectory() ? null : 'missing';
  };
}

function sessionPathRule(rule) {
  return rule != null && rule !== 'relative' && rule !== 'missing';
}

function daemonPathPolicy(cfg, codexHome) {
  const dropRule = daemonPathRule(codexHome);
  const commandRule = (file) => {
    const dirRule = dropRule(path.dirname(file));
    if (dirRule || !executableFile(file)) return dirRule;
    return dropRule(path.dirname(realpathSync(file)));
  };
  const names = new Set(['claude', ...configuredBackends(cfg).filter((backend) => backend !== 'claude')
    .map((backend) => backendCommandName(cfg, backend))]);
  const directoryRule = (dir) => dropRule(dir) ?? ([...names].some((name) =>
    !name.includes('/') && sessionPathRule(commandRule(path.join(dir, name)))
  ) ? 'session-executable' : null);
  return { commandRule, directoryRule };
}

function normalizeDaemonPath(value, dropRule) {
  const kept = new Set();
  const dropped = [];
  for (const dir of value.split(path.delimiter)) {
    const rule = kept.has(dir) ? 'duplicate' : dropRule(dir);
    if (rule) dropped.push({ dir, rule });
    else kept.add(dir);
  }
  return { path: [...kept].join(path.delimiter), dropped };
}

function renderPlan(dataRoot, daemonEnv, nodePath) {
  return { daemonEnv, nodePath, text: renderDaemonPlist(dataRoot, daemonEnv, nodePath) };
}

function planPlist() {
  const dataRoot = path.resolve(getDataRoot());
  const cfg = loadConfig();
  const nodePath = resolveInstallNodePath(process.env, cfg);
  const warnings = [];
  const { commandRule, directoryRule } = daemonPathPolicy(cfg, process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'));
  const rawPath = process.env.PATH ?? DEFAULT_PATH;
  const { path: stablePath, dropped } = normalizeDaemonPath(rawPath, directoryRule);
  const explicit = process.env.CCMEM_CLAUDE_P_COMMAND;
  const envPath = stablePath || normalizeDaemonPath(DEFAULT_PATH, directoryRule).path;
  const installing = installingNvmVersion(nodePath, envPath);
  const otherVersion = otherNvmVersionTest(installing);
  const discoveryPath = otherVersion
    ? envPath.split(path.delimiter).filter((dir) => !otherVersion(dir)).join(path.delimiter)
    : envPath;
  const probe = (command) => {
    const dir = path.dirname(command);
    const probePath = directoryRule(dir) || envPath.split(path.delimiter).includes(dir) ? envPath : `${dir}${path.delimiter}${envPath}`;
    return probeClaudeJsonSchemaSupport(command, { PATH: probePath });
  };
  const resolveCommand = (name, value) => resolveCommandFromPath(name, value, process.cwd(), (file) => !commandRule(file));
  const installed = installedClaudeCommand({ installing, envPath: discoveryPath, probe, warnings, dropRule: commandRule, resolveCommand });
  const claudeCommand = explicit ?? installed.CCMEM_CLAUDE_P_COMMAND;
  const explicitFile = explicit && resolveCommandFromPath(explicit, rawPath);
  if (explicitFile && sessionPathRule(commandRule(explicitFile))) {
    warnings.push(`keeping explicit CCMEM_CLAUDE_P_COMMAND in a session directory: ${explicitFile}`);
  }
  const daemonEnv = buildDaemonEnv({
    ...process.env,
    PATH: daemonPathForNode(envPath, installing, cfg, claudeCommand, warnings),
    CCMEM_DATA_ROOT: dataRoot,
    ...installed,
    ...(explicitFile ? { CCMEM_CLAUDE_P_COMMAND: explicitFile } : {})
  }, cfg, { resolveCommand, canPrepend: (dir) => !directoryRule(dir) });

  for (const backend of configuredBackends(cfg)) {
    const name = backend === 'claude' ? 'claude' : backendCommandName(cfg, backend);
    const previous = resolveCommandFromPath(name, rawPath);
    if (!previous) continue;
    const rule = commandRule(previous);
    const next = backend === 'claude' ? daemonEnv.CCMEM_CLAUDE_P_COMMAND : resolveCommand(name, daemonEnv.PATH);
    if (rule && next !== previous) warnings.push(`${backend}: ${previous} is in a removed PATH directory (${rule}); ${next ? `using ${next}` : 'no stable command resolved'}`);
  }
  return { ...renderPlan(dataRoot, daemonEnv, nodePath), cfg, warnings, path_dropped: dropped, commandRule };
}

function planInstalledPlist(text) {
  const parts = splitPlist(text);
  const programArgs = parseProgramArguments(parts.programArgs);
  const parsed = parseEnvDict(parts.envText);
  const nodePath = programArgs?.[0];
  if (!parsed.ok || !nodePath || !path.isAbsolute(nodePath)) return null;

  const oldEnv = parsed.env;
  const accountHome = os.userInfo().homedir;
  const dataRoot = oldEnv.CCMEM_DATA_ROOT ?? defaultDataRoot(accountHome);
  const configPath = oldEnv.CCMEM_CONFIG_PATH ? path.resolve('/', oldEnv.CCMEM_CONFIG_PATH) : null;
  const defaultPath = path.resolve('/', dataRoot, 'config.json');
  let cfg = DEFAULT_CONFIG;
  if (oldEnv.CCMEM_DATA_ROOT || configPath) {
    try {
      cfg = loadConfig({ configPath, defaultPath });
    } catch (error) {
      if (!(error instanceof ConfigError) && !['EACCES', 'EPERM', 'EISDIR', 'ENOENT'].includes(error?.code)) throw error;
      const file = configPath && existsSync(configPath) ? configPath : defaultPath;
      return { config_problem: `installed config ${JSON.stringify(file)} must be a readable, valid JSON object` };
    }
  }
  const installedInput = { ...oldEnv, CCMEM_DATA_ROOT: dataRoot };
  const { commandRule, directoryRule } = daemonPathPolicy(cfg, path.join(accountHome, '.codex'));
  const daemonEnv = buildDaemonEnv(installedInput, cfg, {
    resolveCommand: resolveInstalledCommand, canPrepend: (dir) => !directoryRule(dir)
  });
  return { ...renderPlan(dataRoot, daemonEnv, nodePath), oldEnv, cfg, commandRule };
}

export function renderPlist() {
  return planPlist().text;
}

export { getLaunchAgentPath };

function getLaunchAgentDir() {
  return process.env.CCMEM_LAUNCHAGENT_DIR ?? path.join(os.homedir(), 'Library', 'LaunchAgents');
}

function getLaunchAgentPath() {
  return path.join(getLaunchAgentDir(), `${LAUNCHD_LABEL}.plist`);
}

function getLaunchCtlBin() {
  return process.env.CCMEM_LAUNCHCTL_BIN ?? 'launchctl';
}

function getLaunchDomain() {
  return `gui/${process.getuid()}`;
}

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function runLaunchctl(args) {
  return spawnSync(getLaunchCtlBin(), args, { encoding: 'utf8' });
}

function launchctlError(result) {
  return (result.stderr || result.stdout || '').trim() || `launchctl ${result.status}`;
}

// What launchd itself says about the job. An installed plist and a live lock
// do not prove launchd manages the process: from a sandbox (2026-10-20) a
// restart started a daemon launchd had no job for, reported "restarted", and
// nothing brought it back when it exited.
function readLaunchdJob() {
  const result = runLaunchctl(['print', `${getLaunchDomain()}/${LAUNCHD_LABEL}`]);
  if (result.status !== 0) {
    return { loaded: false, pid: null, program: null, last_exit_code: null, reason: launchctlError(result) };
  }
  const text = result.stdout ?? '';
  const pid = /^\s*pid = (\d+)\s*$/m.exec(text);
  const program = /^\s*program = (.+?)\s*$/m.exec(text);
  const exitCode = /^\s*last exit code = (-?\d+)\s*$/m.exec(text);
  return {
    loaded: true,
    pid: pid ? Number(pid[1]) : null,
    program: program ? program[1] : null,
    last_exit_code: exitCode ? Number(exitCode[1]) : null,
    reason: null
  };
}

const LAUNCHD_JOB_ABSENT_HINT = `no ${LAUNCHD_LABEL} job in launchd; run \`ccmem admin daemon install\` from a normal terminal (not a sandbox)`;

function isLaunchdInstalled() {
  return existsSync(getLaunchAgentPath());
}

function readPlistSnapshot() {
  const fd = openSync(getLaunchAgentPath(), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const target = fstatSync(fd);
    if (!target.isFile()) throw Object.assign(new Error('expected regular plist file'), { code: 'NOT_REGULAR' });
    return { target, text: readFileSync(fd, 'utf8') };
  } finally {
    closeSync(fd);
  }
}

function readPlist() {
  return readPlistSnapshot().text;
}

function isRegularFile(candidate) {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

// ProgramArguments 里除了选项（以 - 开头）以外都是 launchd 将来要 exec 的路径。
// 这里不做 PATH 解析：模板写进去的永远是绝对路径，相对路径在 launchd 的 cwd（/）
// 下本来就找不到，按"缺"处理才是实话。
export function findMissingProgramFiles(programArgs) {
  if (!Array.isArray(programArgs)) return [];
  const missing = [];
  for (const arg of programArgs) {
    if (typeof arg !== 'string' || !arg || arg.startsWith('-')) continue;
    if (!path.isAbsolute(arg) || !isRegularFile(arg)) missing.push(arg);
  }
  return missing;
}

function programMissingReason(missing) {
  const currentRepo = path.dirname(path.dirname(DAEMON_MAIN));
  const names = missing.map((candidate) => `\`${candidate}\``).join(', ');
  return `ProgramArguments names ${names}, which ${missing.length === 1 ? 'does not' : 'do not'} exist; if the installed nvm node was removed, the ccmem repository moved or ${getCurrentLink()} is dangling, run \`ccmem admin daemon install\` from the current checkout (${currentRepo})`;
}

function installedProgramArguments() {
  const parsed = splitPlist(readPlist()).programArgs;
  return parseProgramArguments(parsed);
}

function programMissingResult(missing) {
  return {
    status: 'program_missing',
    missing_paths: missing,
    reason: programMissingReason(missing)
  };
}

// `ccmem admin diagnose` 的 failure 判据：已装的 plist 指向不存在的程序，
// 或 launchd 自己报的 last exit code 非零。未安装时不是失败（doctor 常在没有
// launchd 的环境里跑）。
export function describeInstalledPlistHealth() {
  const plistPath = getLaunchAgentPath();
  if (!existsSync(plistPath)) {
    return { installed: false, path: plistPath, ok: true, problems: [] };
  }

  const programArguments = installedProgramArguments() ?? [];
  const missingPaths = findMissingProgramFiles(programArguments);
  const job = readLaunchdJob();
  const problems = [];

  if (missingPaths.length) {
    problems.push(programMissingReason(missingPaths));
  }
  if (job.loaded && job.last_exit_code != null && job.last_exit_code !== 0) {
    problems.push(`launchd reports last exit code ${job.last_exit_code} for ${LAUNCHD_LABEL}`);
  }

  return {
    installed: true,
    path: plistPath,
    program_arguments: programArguments,
    missing_paths: missingPaths,
    launchd: job,
    problems,
    ok: problems.length === 0
  };
}

function loadRunningTask(db) {
  const runningTask = db.prepare(
    `SELECT id, type, started_at
     FROM tasks
     WHERE status = 'running'
     ORDER BY started_at DESC, id DESC
     LIMIT 1`
  ).get();

  return runningTask
    ? { id: runningTask.id, type: runningTask.type, started_at: runningTask.started_at }
    : null;
}

/**
 * #581: the daemon's self-restart watches only the schema version, so a pure code fix with no
 * migration never reaches a long-running process — status still reports plist=in_sync and
 * failed_24h=0 while the running code is old. This decides freshness from the code stamp
 * (newest mtime, total size and file count over the files the daemon loads, recorded at startup) plus the schema pair, so a person
 * can see the process is running code that has since changed.
 *
 * Pure so the unit test feeds it stamps without a database.
 */
export function describeCodeFreshness({ recorded, current, startupSchema, latestMigration }) {
  // #686: a daemon started through <dataRoot>/current is stale once current names another tree.
  const rootChanged = recorded?.root != null && current?.root != null && recorded.root !== current.root;
  const codeStale = recorded == null || current == null || rootChanged || recorded.mtime_ms !== current.mtime_ms || recorded.size !== current.size
    || (recorded.files ?? null) !== (current.files ?? null);
  const codeReason = recorded == null ? 'unknown-startup-stamp' : current == null ? 'current-unresolvable' : rootChanged ? 'code-root-changed' : (codeStale ? 'code-changed' : null);

  // If we cannot read the running schema we must NOT guess stale: an operator would then be
  // sent to a migration that may not be needed. The daemon writes this key on every startup,
  // so null means a pre-#581 process or a missing row.
  const schemaStale = startupSchema != null && latestMigration != null && startupSchema < latestMigration;
  const schemaReason = startupSchema == null ? 'unknown-startup-schema' : (schemaStale ? 'schema-behind' : null);

  return { code_stale: codeStale, schema_stale: schemaStale, code_reason: codeReason, schema_reason: schemaReason };
}

function loadDaemonStatus(db, lock = readDaemonLock(db)) {
  const startupSchemaRow = db.prepare(
    `SELECT value
     FROM config_kv
     WHERE key = 'daemon_startup_schema_version'`
  ).get();
  const startupSchemaVersion = startupSchemaRow?.value == null ? null : Number(startupSchemaRow.value);
  // #581: code freshness — the running process's recorded entry-file stamp versus the file on
  // disk now. A pure fix with no migration only shows up here, not in the schema.
  const startupCodeRow = db.prepare(
    `SELECT value
     FROM config_kv
     WHERE key = 'daemon_startup_code_stamp'`
  ).get();
  let recordedStamp = null;
  try {
    recordedStamp = startupCodeRow?.value ? JSON.parse(startupCodeRow.value) : null;
  } catch {
    recordedStamp = null;
  }
  const liveRoot = liveCodeRoot(recordedStamp);
  const freshness = describeCodeFreshness({
    recorded: recordedStamp,
    current: liveRoot === null ? null : daemonCodeStamp(liveRoot),
    startupSchema: Number.isFinite(startupSchemaVersion) ? startupSchemaVersion : null,
    latestMigration: latestMigrationVersion()
  });
  const installState = readInstallState();
  const wrapperPid = readWrapperPid();
  const wrapperAlive = isProcessAlive(wrapperPid);

  return {
    alive: isLockRowAlive(lock),
    pid: lock?.holder_pid ?? null,
    hostname: lock?.hostname ?? null,
    acquired_at: lock?.acquired_at ?? null,
    heartbeat_at: lock?.heartbeat_at ?? null,
    heartbeat_age_ms: lock ? Math.max(0, Date.now() - lock.heartbeat_at) : null,
    startup_schema_version: Number.isFinite(startupSchemaVersion) ? startupSchemaVersion : null,
    code_stale: freshness.code_stale,
    schema_stale: freshness.schema_stale,
    freshness_reason: freshness.code_reason ?? freshness.schema_reason ?? null,
    uptime_sec: lock?.acquired_at ? Math.max(0, Math.floor((Date.now() - lock.acquired_at) / 1000)) : null,
    running_task: loadRunningTask(db),
    install_variant: installState?.variant ?? null,
    install_source: installState?.source ?? null,
    wrapper_pid: wrapperPid,
    wrapper_alive: wrapperAlive,
    stale_pid: wrapperPid && !wrapperAlive ? wrapperPid : null
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check, timeoutMs = WAIT_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const value = check();
    if (value) {
      return value;
    }

    await sleep(WAIT_INTERVAL_MS);
  }

  return null;
}

export function maybeRespawnContainerFallback(db) {
  const status = loadDaemonStatus(db);
  if (status.install_variant !== 'container-fallback' || status.alive || !status.stale_pid) {
    return false;
  }

  const { installed, refusal } = installedPlistContext();
  if (refusal) return false;
  spawnFallbackWrapper(installed?.nodePath ?? fallbackNodePath(), installed);
  return true;
}

function kickstartDaemon() {
  const result = runLaunchctl(['kickstart', `${getLaunchDomain()}/${LAUNCHD_LABEL}`]);
  if (result.status !== 0) {
    return {
      status: 'start_failed',
      reason: launchctlError(result)
    };
  }

  return null;
}

function bootstrapDaemon() {
  const result = runLaunchctl(['bootstrap', getLaunchDomain(), getLaunchAgentPath()]);
  if (result.status !== 0) {
    return {
      status: 'start_failed',
      reason: launchctlError(result)
    };
  }

  return null;
}

function bootoutDaemon() {
  const result = runLaunchctl(['bootout', getLaunchDomain(), getLaunchAgentPath()]);
  if (![0, 3].includes(result.status ?? 1)) {
    return {
      status: 'stop_failed',
      reason: launchctlError(result)
    };
  }

  return null;
}

function plistTarget(file) {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile()) throw Object.assign(new Error('expected regular plist file'), { code: 'NOT_REGULAR' });
    return stat;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function samePlistTarget(left, right) {
  return left?.dev === right?.dev && left?.ino === right?.ino &&
    left?.mtimeMs === right?.mtimeMs && left?.ctimeMs === right?.ctimeMs;
}

function replacePlist(file, text, expected) {
  const dir = mkdtempSync(path.join(path.dirname(file), '.ccmem-plist-'));
  const staged = path.join(dir, 'plist');
  try {
    const fd = openSync(staged, 'wx', 0o600);
    try {
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const current = plistTarget(file);
    if (!samePlistTarget(current, expected)) {
      throw Object.assign(new Error('installed plist changed during replacement'), { code: 'PLIST_CHANGED' });
    }
    chmodSync(staged, expected ? expected.mode & 0o777 : 0o600);
    renameSync(staged, file);
  } finally {
    rmSync(staged, { force: true });
    try { rmdirSync(dir); } catch (error) {
      process.emitWarning(`could not remove empty plist staging directory ${dir}: ${error.code}`);
    }
  }
}

function recoverInstall(error, original) {
  if (error.code === 'PLIST_CHANGED') return 'the shared plist changed; no job was bootstrapped';
  const current = installedPlistContext();
  if (!original || !current.installed || !samePlistTarget(current.baseline, original.target) || current.text !== original.text) {
    return 'could not verify the previous plist for this store; no job was bootstrapped';
  }
  const recovery = bootstrapDaemon();
  return recovery ? `previous job could not be restored: ${recovery.reason}` : 'reloaded the previous plist';
}

async function installDaemon(db) {
  const plistPath = getLaunchAgentPath();
  let original;
  try {
    if (plistTarget(plistPath)) original = readPlistSnapshot();
  } catch (error) {
    return { status: 'install_failed', plist_path: plistPath, reason: `cannot replace daemon plist (${error.code}); expected a readable regular plist file` };
  }
  const baseline = original?.target;
  // #686: the plist names <dataRoot>/current, which must exist before the plan renders it.
  try {
    ensureCurrentLink();
  } catch (error) {
    return { status: 'install_failed', plist_path: plistPath, reason: error.message };
  }
  const plan = planPlist();
  const { daemonEnv, cfg, warnings, path_dropped } = plan;
  const claudeCommand = daemonEnv.CCMEM_CLAUDE_P_COMMAND;
  const claudeRequired = (cfg.llm?.backend ?? 'claude') === 'claude';
  const withWarnings = () => ({ path_dropped, ...(warnings.length ? { warnings } : {}) });

  if (!claudeCommand && claudeRequired) {
    return {
      status: 'version_check_failed',
      plist_path: plistPath,
      reason: 'could not resolve `claude` from the install shell PATH; install from a shell where Claude Code is available',
      ...withWarnings()
    };
  }

  if (!claudeCommand) {
    warnings.push('claude not found; failover to claude will not work');
  } else {
    const capability = probeClaudeJsonSchemaSupport(claudeCommand, daemonEnv);
    if (!capability.ok) {
      if (claudeRequired) {
        return {
          status: 'version_check_failed',
          plist_path: plistPath,
          reason: capability.reason,
          ...withWarnings()
        };
      }
      warnings.push(capability.reason);
    }
  }

  const others = checkOtherBackends(cfg, daemonEnv, plan.commandRule);
  if (others.error) {
    return {
      status: 'version_check_failed',
      plist_path: plistPath,
      reason: others.error,
      ...withWarnings()
    };
  }
  warnings.push(...others.warnings);

  const nodePath = plan.nodePath;
  const missing = findMissingProgramFiles(buildLaunchdProgramArguments(nodePath));
  if (missing.length) {
    return { ...programMissingResult(missing), plist_path: plistPath, ...withWarnings() };
  }

  const stderrLog = oversizedStderrLog();

  // #625: install is idempotent. The same plist bytes with launchd already
  // running that program is a no-op: nothing written, nothing reloaded.
  // (`program` is null when the job is not loaded.)
  const job = readLaunchdJob();
  if (!isFallbackInstalled() && original?.text === plan.text && job.program === nodePath) {
    return {
      status: 'unchanged',
      plist_path: plistPath,
      pid: job.pid,
      ...withWarnings(),
      ...(stderrLog ? { stderr_log: stderrLog } : {})
    };
  }

  // #625: launchd refuses to bootstrap a loaded job (`Bootstrap failed: 5`), so
  // the loaded one is booted out first -- the bootout restart uses, which takes
  // "not loaded" (3) as done -- and the new job is bootstrapped once the old
  // daemon has let go of the lock.
  let replaced = false;
  if (job.loaded) {
    const bootoutError = bootoutDaemon();
    if (bootoutError) {
      return {
        status: 'install_failed',
        plist_path: plistPath,
        reason: `could not boot out the loaded job (${bootoutError.reason}); left the previous plist and job in place`,
        ...withWarnings()
      };
    }
    replaced = true;
    const released = await waitFor(() => {
      const row = db.prepare(`SELECT holder_pid FROM daemon_lock WHERE id = 1`).get();
      return !row || !isProcessAlive(row.holder_pid) ? true : null;
    }, STOP_WAIT_TIMEOUT_MS);
    if (!released) {
      warnings.push(`the previous daemon still held the lock ${STOP_WAIT_TIMEOUT_MS} ms after bootout; the new job takes over once it exits`);
    }
  }

  try {
    mkdirSync(getLaunchAgentDir(), { recursive: true, mode: 0o700 });
    replacePlist(plistPath, plan.text, baseline);
  } catch (error) {
    const outcome = replaced ? recoverInstall(error, original) : 'no replacement was installed';
    return {
      status: 'install_failed', plist_path: plistPath,
      reason: `could not replace daemon plist (${error.code ?? 'unknown error'}); ${outcome}`, ...withWarnings()
    };
  }
  clearStartHistory();
  // Spec 2026-12-20-daemon-applies-migrations §3.3: an explicit start retries a migration that failed on this code.
  if (readMigrationMarker()?.state === 'failed') clearMigrationMarker();

  const bootstrapError = bootstrapDaemon();
  if (bootstrapError) {
    if (!shouldUseContainerFallback(bootstrapError.reason)) {
      return {
        status: 'install_failed',
        plist_path: plistPath,
        reason: replaced
          ? `${bootstrapError.reason}; the previous job was booted out, so launchd runs no ccmem daemon until install succeeds`
          : bootstrapError.reason,
        ...withWarnings()
      };
    }

    const { installed, refusal } = installedPlistContext();
    if (refusal || !installed) {
      return { status: 'install_failed', plist_path: plistPath, reason: refusal ?? 'installed plist disappeared before fallback start', ...withWarnings() };
    }
    const child = spawnFallbackWrapper(installed.nodePath, installed);
    writeInstallState({ variant: 'container-fallback', source: 'wrapper', node_path: nodePath });
    return {
      status: 'installed',
      plist_path: plistPath,
      plist: readPlist(),
      variant: 'linux/container-fallback',
      pid: child.pid,
      ...withWarnings(),
      ...(stderrLog ? { stderr_log: stderrLog } : {})
    };
  }

  clearFallbackWrapperFiles();
  clearInstallState();
  return {
    status: 'installed',
    plist_path: plistPath,
    plist: readPlist(),
    ...(replaced ? { replaced_loaded_job: true } : {}),
    ...withWarnings(),
    ...(stderrLog ? { stderr_log: stderrLog } : {})
  };
}

async function uninstallDaemon(db) {
  const plistPath = getLaunchAgentPath();
  const fallbackInstalled = isFallbackInstalled();

  if (!existsSync(plistPath) && !fallbackInstalled) {
    return { status: 'not_installed', plist_path: plistPath };
  }

  if (fallbackInstalled) {
    const stopped = await stopDaemon(db);
    if (!['stopped', 'not_running'].includes(stopped.status)) {
      return {
        status: 'uninstall_failed',
        plist_path: plistPath,
        reason: `fallback daemon ${stopped.status}`
      };
    }
    clearFallbackWrapperFiles();
    clearInstallState();
  }

  if (existsSync(plistPath)) {
    const result = runLaunchctl(['bootout', getLaunchDomain(), plistPath]);
    if (![0, 3].includes(result.status ?? 1) && !fallbackInstalled) {
      return {
        status: 'uninstall_failed',
        plist_path: plistPath,
        reason: launchctlError(result)
      };
    }
  }

  clearFallbackWrapperFiles();
  clearInstallState();
  rmSync(plistPath, { force: true });
  return { status: 'uninstalled', plist_path: plistPath };
}

async function startDaemon(db) {
  const current = loadDaemonStatus(db);
  const { installed, refusal } = installedPlistContext();
  if (refusal) return { ...current, status: 'refused', reason: refusal };
  if (current.alive) {
    return { status: 'already_running', ...current };
  }

  if (isFallbackInstalled()) {
    const child = spawnFallbackWrapper(installed?.nodePath ?? fallbackNodePath(), installed);
    // Spec 2026-12-20 §3.5: a start that first migrates the store takes longer than a start.
    const started = await waitForStartAllowingMigration(() => {
      const next = loadDaemonStatus(db);
      return next.alive && next.wrapper_pid === child.pid ? next : null;
    }, START_WAIT_TIMEOUT_MS, { intervalMs: WAIT_INTERVAL_MS });

    return started
      ? { status: 'started', via: 'wrapper', ...started }
      : { status: 'start_timeout', via: 'wrapper', pid: child.pid, alive: false, running_task: null, install_variant: 'container-fallback' };
  }

  if (isLaunchdInstalled()) {
    const kickstartError = kickstartDaemon();
    if (kickstartError) {
      const bootstrapError = bootstrapDaemon();
      if (bootstrapError) {
        return bootstrapError;
      }
    }

    const started = await waitForStartAllowingMigration(() => {
      const next = loadDaemonStatus(db);
      return next.alive ? next : null;
    }, START_WAIT_TIMEOUT_MS, { intervalMs: WAIT_INTERVAL_MS });

    if (!started) {
      return { status: 'start_timeout', via: 'launchctl' };
    }

    const job = readLaunchdJob();
    if (!job.loaded || (job.pid != null && job.pid !== started.pid)) {
      const seen = job.loaded ? `launchd runs pid=${job.pid}` : job.reason;
      return { ...started, status: 'started_unmanaged', via: 'launchctl', launchd_job: 'absent', reason: `${LAUNCHD_JOB_ABSENT_HINT} (${seen})` };
    }

    return { status: 'started', via: 'launchctl', ...started };
  }

  const child = spawnDetachedDaemon(process.execPath);

  const started = await waitFor(() => {
    const next = loadDaemonStatus(db);
    return next.alive && next.pid === child.pid ? next : null;
  }, START_WAIT_TIMEOUT_MS);

  return started
    ? { status: 'started', via: 'spawn', ...started }
    : { status: 'start_timeout', via: 'spawn', pid: child.pid, alive: false, running_task: null };
}

/**
 * Tester #460: stop signals only what it can prove is this store's daemon. A global.db restored or copied from elsewhere
 * carries another host's or another process's pid in its lock row; a launchd job is global (one label per user) and may
 * serve another data root. Returns the refusal reason, or null when stopping is safe.
 */
function probeUnmanagedPid(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return { refusal: `invalid pid ${pid} in the daemon lock; nothing was signalled` };
  }
  try {
    process.kill(pid, 0);
    return {};
  } catch (error) {
    if (error?.code === 'ESRCH') return { absent: true };
    return { refusal: `cannot check daemon pid ${pid} (${error.code ?? error.message}); nothing was signalled` };
  }
}

function lockRowRefusal(current) {
  if (current.hostname && current.hostname !== os.hostname()) {
    return `the lock row names pid ${current.pid} on host ${current.hostname}, not ${os.hostname()}: this store was copied or is shared, and pid ${current.pid} here is some other process; nothing was signalled`;
  }
  const ps = spawnSync('ps', ['-o', 'command=', '-p', String(current.pid)], { encoding: 'utf8' });
  const command = ps.status === 0 ? ps.stdout.trim() : '';
  if (command === '') return `cannot read the command of pid ${current.pid} to check it is a ccmem daemon; nothing was signalled (run from a normal terminal, not a sandbox)`;
  if (!command.includes('daemon/main.mjs')) return `pid ${current.pid} is not a ccmem daemon (${command.slice(0, 120)}); nothing was signalled`;
  return null;
}

function installedPlistContext() {
  let baseline;
  let text;
  try {
    if (!plistTarget(getLaunchAgentPath())) return {};
    ({ target: baseline, text } = readPlistSnapshot());
  } catch (error) {
    return { refusal: `cannot read the installed daemon plist (${error.code}); expected a regular file, not a symlink` };
  }
  const parts = splitPlist(text);
  const parsed = parseEnvDict(parts.envText);
  const programArgs = parseProgramArguments(parts.programArgs);
  if (!parsed.ok) return { programArgs, refusal: 'cannot read the installed daemon plist environment; run `ccmem admin daemon install` to replace it' };
  const env = parsed.env;
  const served = path.resolve('/', env.CCMEM_DATA_ROOT ?? defaultDataRoot(env.HOME ?? os.userInfo().homedir));
  const here = path.resolve(getDataRoot());
  const canonical = (root) => existsSync(root) ? realpathSync(root) : root;
  try {
    if (canonical(served) !== canonical(here)) return { refusal: `the installed launchd daemon serves ${served}, not ${here}; nothing was booted out` };
  } catch (error) {
    return { refusal: `cannot verify the installed daemon store (${error.code})` };
  }
  if (!programArgs?.[0] || !path.isAbsolute(programArgs[0])) {
    return { refusal: 'cannot read the installed daemon plist ProgramArguments; run `ccmem admin daemon install` to replace it' };
  }
  return { installed: { env: { ...env, CCMEM_DATA_ROOT: served }, nodePath: programArgs[0] }, baseline, text, programArgs };
}

async function stopDaemon(db, { checkLaunchdRoot = false } = {}) {
  const lock = readDaemonLock(db) ?? null;
  const current = loadDaemonStatus(db, lock);
  if (checkLaunchdRoot || isFallbackInstalled()) {
    const { refusal } = installedPlistContext();
    if (refusal) return { ...current, status: 'refused', reason: refusal };
  }

  if (isFallbackInstalled()) {
    const hadWrapper = stopFallbackWrapper();
    const stopped = await waitFor(() => {
      const lock = db.prepare(`SELECT 1 FROM daemon_lock WHERE id = 1`).get();
      return lock ? null : true;
    }, STOP_WAIT_TIMEOUT_MS);

    clearFallbackWrapperFiles();
    if (stopped) {
      return { status: hadWrapper ? 'stopped' : 'not_running', via: 'wrapper', ...current };
    }

    return { status: 'stop_timeout', via: 'wrapper', ...current };
  }

  if (isLaunchdInstalled()) {
    const error = bootoutDaemon();
    if (error) {
      if (!readLaunchdJob().loaded) {
        return { ...current, ...error, launchd_job: 'absent', reason: `${LAUNCHD_JOB_ABSENT_HINT} (bootout: ${error.reason})` };
      }
      return { ...current, ...error };
    }

    return { status: current.pid ? 'stopped' : 'not_running', via: 'launchctl', ...current };
  }

  if (!lock) {
    return { status: 'not_running', ...current };
  }

  // The signal target and the cleanup credential come from the same observed row.
  const observed = daemonLockCredential(lock);
  const probe = probeUnmanagedPid(current.pid);
  if (probe.refusal) return { ...current, status: 'refused', reason: probe.refusal };
  if (probe.absent) return stopObservedLock(db, observed, current);

  const refusal = lockRowRefusal(current);
  if (refusal) return { ...current, status: 'refused', reason: refusal };

  try {
    process.kill(current.pid, 'SIGTERM');
  } catch (error) {
    if (error?.code === 'ESRCH') {
      return stopObservedLock(db, observed, current);
    }

    throw error;
  }

  const stopped = await waitFor(() => {
    const lock = db.prepare(`SELECT 1 FROM daemon_lock WHERE id = 1`).get();
    return lock ? null : true;
  }, STOP_WAIT_TIMEOUT_MS);

  return stopped ? { status: 'stopped', ...current } : { status: 'stop_timeout', ...current };
}

function stopObservedLock(db, observed, current) {
  const released = releaseObservedDaemonLock(db, observed);
  if (released === 'changed') {
    return {
      ...current,
      status: 'refused',
      reason: `the daemon lock ownership changed while stopping: pid ${observed.pid} on ${observed.hostname} no longer holds it; left the current owner's row alone`
    };
  }

  return { status: 'stopped', ...current };
}

// 本地进程启动，量级远低于此；restart 是人为动作，宁可等也不要误判。
// 这个值是设计决定，不是实测导出的。不进配置 —— 新增配置项就是新增一个
// 可与代码分歧的面（Finding 12 的形状）。
const PLIST_PROBE_TIMEOUT_MS = 5000;

function rewritePlistIfAllowed(baseline) {
  const plistPath = getLaunchAgentPath();
  if (!existsSync(plistPath)) {
    return { written: false, blocked_by: null, reason: 'daemon is not installed under launchd' };
  }

  const onDisk = readPlist();
  const plan = planInstalledPlist(onDisk);
  if (!plan) {
    return { written: false, blocked_by: 'unparsable', reason: 'the installed plist is not in a shape this build can read; leaving it alone' };
  }
  if (plan.config_problem) {
    return { written: false, blocked_by: 'unparsable', reason: plan.config_problem };
  }
  const { oldEnv, daemonEnv, cfg, text } = plan;
  const ignored = ALL_CLASSIFIED_KEYS.filter((key) =>
    key !== 'CCMEM_DATA_ROOT' && (key === 'CCMEM_CLAUDE_P_COMMAND' || classifyKey(key) !== 'free') &&
    process.env[key] !== undefined && process.env[key] !== oldEnv[key]
  );
  const note = ignored.length ? {
    note: `restart uses the installed environment; run \`ccmem admin daemon install\` to apply shell changes to ${ignored.join(', ')}`
  } : {};
  if (onDisk === text) {
    return { written: false, blocked_by: null, reason: 'plist already matches the installed environment and current template', ...note };
  }

  const verdict = evaluateGates(oldEnv, daemonEnv, {
    defaultDataRoot: daemonEnv.CCMEM_DATA_ROOT,
    claudeConfigured: preferredBackend(cfg) === 'claude' || backendOrder(cfg).includes('claude'),
    probe: (command, env) => probeClaudeJsonSchemaSupport(command, env, PLIST_PROBE_TIMEOUT_MS)
  });
  if (!verdict.ok) {
    return { written: false, blocked_by: verdict.blocked_by, reason: verdict.reason, ...note };
  }

  replacePlist(plistPath, text, baseline);
  return {
    written: true, blocked_by: null, reason: 'plist regenerated from the installed environment', ...note,
    ...(verdict.warning ? { warning: verdict.warning } : {})
  };
}

async function restartDaemon(db) {
  // Verify before stopping anything: an installed plist whose program has moved
  // is the shape launchd keeps restarting into daemon.err.log. Refusing here
  // leaves the plist, the lock and the logs untouched and names the dead path,
  // instead of booting out a job that cannot come back.
  const { refusal, baseline, programArgs } = installedPlistContext();
  if (programArgs) {
    const missing = findMissingProgramFiles(programArgs);
    if (missing.length) return { ...programMissingResult(missing), phase: 'check', plist_rewrite: null };
  }
  const current = loadDaemonStatus(db);
  if (refusal) return { ...current, status: 'refused', reason: refusal, phase: 'check' };
  const stopped = await stopDaemon(db, { checkLaunchdRoot: true });

  // Tester #460: a refusal is reported as itself (`daemon restart refused — …`, exit 1), not as a failed stop phase.
  if (stopped.status === 'refused') return { ...stopped, phase: 'stop', previous_pid: current.pid ?? null };
  if (!['stopped', 'not_running'].includes(stopped.status)) {
    return { ...stopped, status: 'restart_failed', failed_status: stopped.status, phase: 'stop', previous_pid: current.pid ?? null };
  }

  let rewrite;
  try {
    rewrite = rewritePlistIfAllowed(baseline);
  } catch (error) {
    rewrite = { written: false, blocked_by: 'plist_io', reason: `could not replace daemon plist (${error.code ?? 'unknown error'}); restarting with the installed plist` };
  }
  clearStartHistory();
  // Spec 2026-12-20-daemon-applies-migrations §3.3: an explicit start retries a migration that failed on this code.
  if (readMigrationMarker()?.state === 'failed') clearMigrationMarker();

  const started = await startDaemon(db);
  if (!['started', 'already_running'].includes(started.status)) {
    return { ...started, status: 'restart_failed', failed_status: started.status, phase: 'start', previous_pid: current.pid ?? null, plist_rewrite: rewrite };
  }

  return { ...started, status: 'restarted', previous_pid: current.pid ?? null, plist_rewrite: rewrite };
}

// 检测不启子进程 —— 探针只属于门禁。这就是 status 能顺带报 drift 的原因。
function describePlistDrift() {
  const plistPath = getLaunchAgentPath();
  if (!existsSync(plistPath)) {
    return { status: 'not_installed', ...EMPTY_LISTS };
  }

  const onDisk = readPlist();
  const parts = splitPlist(onDisk);
  const parsed = parseEnvDict(parts.envText);
  const missing_programs = findMissingProgramFiles(parseProgramArguments(parts.programArgs));
  const env = parsed.ok ? parsed.env : {};
  if (env.CCMEM_CLAUDE_P_COMMAND && !resolveInstalledCommand(env.CCMEM_CLAUDE_P_COMMAND, env.PATH)) {
    missing_programs.push(env.CCMEM_CLAUDE_P_COMMAND);
  }
  const dropRule = daemonPathRule(path.join(os.userInfo().homedir, '.codex'));
  const session_path_dirs = env.PATH === undefined ? [] : normalizeDaemonPath(env.PATH, dropRule).dropped;
  const plan = planInstalledPlist(onDisk);
  const command = env.CCMEM_CLAUDE_P_COMMAND && resolveInstalledCommand(env.CCMEM_CLAUDE_P_COMMAND, env.PATH);
  const rule = command && plan?.commandRule?.(command);
  const drift = plan?.text ? comparePlist(onDisk, plan.text) : { status: 'unknown', ...EMPTY_LISTS };
  return {
    ...drift, missing_programs: [...new Set(missing_programs)], session_path_dirs,
    ...(sessionPathRule(rule) ? { session_claude_dir: path.dirname(command) } : {}),
    ...(plan?.config_problem ? { config_problem: plan.config_problem } : {})
  };
}

// Count actual extraction calls killed by their timeout, including retries.
// Cost telemetry records the typed outcome even if task settlement fails.
export function countExtractionTimeouts(since, now) {
  const file = daemonCostFile();
  let count = 0;
  // The logger retains the active file and one rotated generation.
  for (const filename of [`${file}.1`, file]) {
    let raw;
    try {
      raw = readFileSync(filename, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      return null; // telemetry may be unavailable while daemon status is readable
    }
    for (const line of raw.split('\n')) {
      if (!line) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event?.task_type === 'summarize_pending' && event.timed_out === true &&
          typeof event.ts === 'number' && event.ts >= since && event.ts <= now) {
        count += 1;
      }
    }
  }
  return count;
}

// Tester #445: a live daemon whose every summarize_pending run fails (backend
// exit 1) looked healthy for weeks. Read the outcome straight from `tasks`; no
// LLM probe (it would cost money). Successful rows are 'success' since #444;
// older stores also hold 'completed', which counts the same.
// The real store holds millions of task rows (mostly vec_backfill) and no index serves this question: the
// unbounded scan took 24.68 s there. Only the newest EXTRACTION_SCAN_ROWS rows by rowid are read (0.36 s,
// same answers); when the table is larger than that, `scanned_rows` says how far the answer reaches.
const EXTRACTION_SCAN_ROWS = 200000;

// The stored outcome says what each run was (task-outcome.mjs): reclaimed rows are interruptions, chunk retries/gaps are
// failures with their own counts, generic skips are separate, deferred work is waiting for more text, and a backend retry
// is waiting for the backend. This is the one reader that can meet a store without the column (status answers while
// migration 027 is pending, #593): what it cannot know is null there, never zero (spec 2026-12-23 R19).
export function describeExtractionHealth(db, now = Date.now(), scanRows = EXTRACTION_SCAN_ROWS) {
  const known = db.prepare('PRAGMA table_info(tasks)').all().some((column) => column.name === 'outcome');
  const since = now - 24 * 60 * 60 * 1000;
  const floor = Number(db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM tasks').get().n) - scanRows;
  const lastSuccess = db.prepare(
    `SELECT finished_at AS at FROM tasks
     WHERE id > ? AND type = 'summarize_pending' AND status IN ('success', 'completed')
     ORDER BY id DESC LIMIT 1`
  ).get(floor);
  const counts = known ? db.prepare(
    `SELECT COUNT(*) FILTER (WHERE ${TASK_FAILURE_SQL}) AS failed,
            COUNT(*) FILTER (WHERE outcome = '${TASK_OUTCOME.SKIP}') AS skipped,
            COUNT(*) FILTER (WHERE outcome = '${TASK_OUTCOME.RECLAIMED}') AS reclaimed,
            COUNT(*) FILTER (WHERE outcome = '${TASK_OUTCOME.CHUNK_RETRY}') AS chunk_retry,
            COUNT(*) FILTER (WHERE outcome = '${TASK_OUTCOME.OBSERVATION_GAP}') AS observation_gap,
            COUNT(*) FILTER (WHERE outcome = '${TASK_OUTCOME.BACKEND_RETRY}') AS backend_retry
     FROM tasks
     WHERE id > ? AND type = 'summarize_pending' AND finished_at >= ?`
  ).get(floor, since) : null;
  const count = (name) => (known ? Number(counts[name]) : null);
  // The same day the counts cover: an older error beside `failed_24h: 0` read as a failure still going on.
  const newestError = (where) => {
    const row = known ? db.prepare(
      `SELECT error_excerpt FROM tasks
       WHERE id > ? AND type = 'summarize_pending' AND ${where} AND finished_at >= ?
       ORDER BY id DESC LIMIT 1`
    ).get(floor, since) : null;
    return row ? String(row.error_excerpt ?? '').replace(/\s+/g, ' ').trim().slice(0, 120) : null;
  };
  // The audit also covers bad payloads that older builds recorded as successes.
  const badPayload24h = db.prepare(
    `SELECT COUNT(*) AS n FROM audit_log
     WHERE action = 'summarize_pending_bad_payload' AND ts >= ?`
  ).get(since);
  // Transcript cursor Rev6: sessions whose lost last Stop the daemon's sweep stood in for.
  const stopSwept24h = db.prepare(
    `SELECT COUNT(*) AS n FROM audit_log
     WHERE action = 'summarize_stop_swept' AND ts >= ?`
  ).get(since);
  // Tester #496 follow-up: the incident was months with no new memory while every count above was green. The newest
  // memory the daemon extracted (source auto_inferred; consolidations are not extraction) is reported on its own.
  const newest = db.prepare(`SELECT MAX(created_at) AS at FROM memories WHERE source = 'auto_inferred'`).get();
  return {
    last_success_at: lastSuccess?.at ?? null,
    newest_memory_at: newest?.at == null ? null : Number(newest.at),
    failed_24h: count('failed'),
    timeouts_24h: countExtractionTimeouts(since, now),
    skipped_24h: count('skipped'),
    reclaimed_24h: count('reclaimed'),
    backend_retry_24h: count('backend_retry'),
    chunk_retry_24h: count('chunk_retry'),
    observation_gap_24h: count('observation_gap'),
    bad_payload_24h: Number(badPayload24h?.n ?? 0),
    stop_swept_24h: Number(stopSwept24h?.n ?? 0),
    last_error: newestError(TASK_FAILURE_SQL),
    last_backend_error: newestError(`outcome = '${TASK_OUTCOME.BACKEND_RETRY}'`),
    scanned_rows: floor > 0 ? scanRows : null
  };
}

// Tester #475: "queued" alone could not tell a task waiting out the idle sleep from one the daemon
// would never pick up. Age of the oldest due task plus the age of the last wake; `overdue` uses the
// same threshold as `admin cron --issues`. Bounded like describeExtractionHealth: `tasks` has no
// index on status, and an unbounded scan of the real store took 24.68 s.
export function describeQueue(db, now = Date.now(), scanRows = EXTRACTION_SCAN_ROWS) {
  const floor = Number(db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM tasks').get().n) - scanRows;
  const row = db.prepare(
    `SELECT COUNT(*) AS n, MIN(scheduled_for) AS oldest FROM tasks
     WHERE id > ? AND status = 'queued' AND scheduled_for <= ?`
  ).get(floor, now);
  const due = Number(row?.n ?? 0);
  const oldestAgeMs = due > 0 ? Math.max(0, now - Number(row.oldest)) : null;
  const wakeAt = lastWakeAt();
  return {
    due,
    oldest_age_ms: oldestAgeMs,
    overdue: oldestAgeMs !== null && oldestAgeMs >= QUEUE_OVERDUE_MS,
    last_wake_age_ms: wakeAt === null ? null : Math.max(0, Math.round(now - wakeAt)),
    scanned_rows: floor > 0 ? scanRows : null
  };
}

export async function cmdAdminDaemon(db, { verb, keepBytes } = {}) {
  if (verb === 'status') {
    const status = loadDaemonStatus(db);
    // Which backend runs LLM work, and any exhaustion or switch waiting for
    // the human (spec G5: visible in the existing status output).
    return {
      ...status,
      // #593: the daemon refuses to start on a pending migration and says so on one stderr line nobody reads; status
      // carries it so "not running" can name why.
      ...(db?.pendingMigration === undefined ? {} : { pending_migration: db.pendingMigration }),
      // Spec 2026-12-20 §3.3: a daemon migrating the store, or a migration that failed for this code.
      ...(() => {
        const marker = readMigrationMarker();
        const shown = marker?.state === 'failed' ? marker : liveRunningMigration(marker);
        return shown ? { migration: shown } : {};
      })(),
      plist_drift: describePlistDrift(),
      llm: describeBackendState(db, loadConfig()),
      extraction: describeExtractionHealth(db),
      queue: describeQueue(db)
    };
  }

  if (verb === 'start') {
    return startDaemon(db);
  }

  if (verb === 'stop') {
    return stopDaemon(db, { checkLaunchdRoot: true });
  }

  if (verb === 'restart') {
    return restartDaemon(db);
  }

  if (verb === 'install') {
    return installDaemon(db);
  }

  if (verb === 'uninstall') {
    return uninstallDaemon(db);
  }

  if (verb === 'rotate-log') {
    return rotateDaemonLog({ keepBytes });
  }

  throw new Error(`unsupported admin daemon verb: ${verb}`);
}
