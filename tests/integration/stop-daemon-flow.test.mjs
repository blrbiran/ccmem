import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { raceLoop } from '../helpers/loop-timeout.mjs';
import { setClaudeBridgeEnv, useClaudeBridgeScript } from '../helpers/daemon-test-builders.mjs';

process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = mkdtempSync(path.join(tmpdir(), 'ccmem-daemon-'));
const baseConfigPath = path.join(process.env.CCMEM_DATA_ROOT, 'stop-daemon-base-config.json');
writeFileSync(baseConfigPath, JSON.stringify({
  summarize: {
    min_transcript_after_clean: 1
  }
}));
process.env.CCMEM_CONFIG_PATH = baseConfigPath;

const wakePath = path.join(process.env.CCMEM_DATA_ROOT, 'daemon.wake');
const { touchWakeFile } = await import('../../scripts/daemon/wake.mjs');
const { dispatchTask } = await import('../../scripts/daemon/dispatch.mjs');
const { acquireDaemonLock, isDaemonAlive } = await import('../../scripts/daemon/lock.mjs');
const { mainLoop, runTask } = await import('../../scripts/daemon/loop.mjs');
const { handleStop } = await import('../../scripts/handlers/stop.mjs');
const { openDb } = await import('../../scripts/lib/db.mjs');

function resetStopDaemonState(db) {
  db.prepare(`DELETE FROM audit_log_targets`).run();
  db.prepare(`DELETE FROM audit_log`).run();
  db.prepare(`DELETE FROM recent_injections`).run();
  db.prepare(`DELETE FROM memory_feedback`).run();
  db.prepare(`DELETE FROM session_context`).run();
  db.prepare(`DELETE FROM injection_cache`).run();
  db.prepare(`DELETE FROM task_runs`).run();
  db.prepare(`DELETE FROM tasks`).run();
  db.prepare(`DELETE FROM memories`).run();
  db.prepare(`DELETE FROM daemon_lock`).run();
  rmSync(wakePath, { force: true });
}

function clearClaudeBridgeEnv() {
  setClaudeBridgeEnv({
    CCMEM_ENABLE_REAL_CLAUDE_P: null,
    CCMEM_CLAUDE_P_COMMAND: null,
    CCMEM_CLAUDE_P_ARGS_JSON: null,
    CCMEM_CLAUDE_P_TIMEOUT_MS: null
  });
}

function setTaskTimeoutConfig(taskType, timeoutMs, name) {
  const configPath = path.join(process.env.CCMEM_DATA_ROOT, `${name}-config.json`);
  const originalConfigPath = process.env.CCMEM_CONFIG_PATH;

  writeFileSync(
    configPath,
    JSON.stringify({
      summarize: {
        min_transcript_after_clean: 1
      },
      llm: {
        claude_p_timeout_per_task: {
          [taskType]: timeoutMs
        }
      }
    })
  );

  process.env.CCMEM_CONFIG_PATH = configPath;

  return () => {
    if (originalConfigPath === undefined) {
      delete process.env.CCMEM_CONFIG_PATH;
    } else {
      process.env.CCMEM_CONFIG_PATH = originalConfigPath;
    }
  };
}

function buildBridgeScriptSuccess(outputText) {
  return "process.stdin.setEncoding('utf8');let input='';process.stdin.on('data',(chunk)=>{input+=chunk;});process.stdin.on('end',()=>{process.stdout.write(JSON.stringify([{content: input.includes('remember my preference') ? '" + outputText + "' : 'Wrong prompt', type: 'rule', scope: 'project', tags: ['stop-bridge']}]))});";
}

// The structured-output stand-in for `claude`: it answers only when called with --output-format json and an
// object --json-schema, then runs `writeStatement` (which sees `input`, the prompt on stdin).
function buildBridgeScriptSchemaGate(writeStatement) {
  return [
    "process.stdin.setEncoding('utf8');",
    "let input='';",
    "process.stdin.on('data',(chunk)=>{input+=chunk;});",
    "process.stdin.on('end',()=>{",
    "const args=process.argv.slice(2);",
    "const outputFormatIndex=args.indexOf('--output-format');",
    "const schemaIndex=args.indexOf('--json-schema');",
    "const hasStructuredOutput=outputFormatIndex!==-1&&args[outputFormatIndex+1]==='json'&&schemaIndex!==-1&&args[schemaIndex+1];",
    "if(!hasStructuredOutput){process.stdout.write('Saved 1 new memories.');return;}",
    "const schema=JSON.parse(args[schemaIndex+1]);",
    "if(schema?.type!=='object'||schema?.properties?.synthesized?.type!=='array'){process.stdout.write('Wrong schema');return;}",
    writeStatement,
    '});'
  ].join('');
}

function buildBridgeScriptSchemaOnly(outputText) {
  return buildBridgeScriptSchemaGate(
    `process.stdout.write(JSON.stringify({synthesized:[{content: input.includes('remember my preference') ? ${JSON.stringify(outputText)} : 'Wrong prompt', type: 'rule', scope: 'project', tags: ['stop-bridge']}]}));`
  );
}

function buildBridgeScriptSchemaEnvelopeOnly(outputText) {
  return buildBridgeScriptSchemaGate(
    `process.stdout.write(JSON.stringify({type:'result',subtype:'success',is_error:false,result:JSON.stringify({synthesized:[{content: input.includes('remember my preference') ? ${JSON.stringify(outputText)} : 'Wrong prompt', type: 'rule', scope: 'project', tags: ['stop-bridge']}]})}));`
  );
}

function buildBridgeScriptSchemaTailOnly(outputText) {
  return buildBridgeScriptSchemaGate(
    `process.stdout.write(JSON.stringify({synthesized: input.includes('remember my preference') ? [{content: ${JSON.stringify(outputText)}, type: 'rule', scope: 'project', tags: ['stop-bridge']}] : []}));`
  );
}

function buildBridgeScriptFailure(stderrText, exitCode) {
  return `process.stderr.write(${JSON.stringify(stderrText)});process.exit(${exitCode});`;
}

function writeTranscript(filePath, userText, assistantText) {
  writeFileSync(
    filePath,
    `{"type":"user","message":{"role":"user","content":[{"type":"text","text":${JSON.stringify(userText)}}]}}\n` +
      `{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":${JSON.stringify(assistantText)}}]}}\n`
  );
}

function setBridgeCommand(scriptPath) {
  useClaudeBridgeScript(scriptPath);
}

function setBridgeCommandWithoutEnable(scriptPath) {
  setClaudeBridgeEnv({
    CCMEM_ENABLE_REAL_CLAUDE_P: null,
    CCMEM_CLAUDE_P_COMMAND: process.execPath,
    CCMEM_CLAUDE_P_ARGS_JSON: JSON.stringify([scriptPath])
  });
}

function getStopTask(db, sessionId) {
  return db.prepare(
    `SELECT status, error_excerpt
     FROM tasks
     WHERE type = 'summarize_pending'
       AND json_extract(payload, '$.session_id') = ?`
  ).get(sessionId);
}

function getLatestAutoMemory(db) {
  return db.prepare(
    `SELECT content, source, tags
     FROM memories
     WHERE source = 'auto_inferred'
     ORDER BY id DESC
     LIMIT 1`
  ).get();
}

function getLatestAudit(db, action) {
  return db.prepare(
    `SELECT action, details
     FROM audit_log
     WHERE action = ?
     ORDER BY id DESC
     LIMIT 1`
  ).get(action);
}

function countAutoMemories(db) {
  return db.prepare(
    `SELECT COUNT(*) AS n
     FROM memories
     WHERE source = 'auto_inferred'`
  ).get();
}

function runUntilFirstTask(db) {
  let stop = false;

  return raceLoop(
    mainLoop(db, () => stop, async (loopDb, task) => {
      const result = await dispatchTask(loopDb, task);
      stop = true;
      return result;
    })
  );
}

function runUntilFailure(db) {
  let stop = false;

  return raceLoop(
    mainLoop(db, () => stop, async (loopDb, task) => {
      stop = true;
      return dispatchTask(loopDb, task);
    })
  );
}

function assertWakeAndApplied(db, sessionId, expectedContent) {
  const task = getStopTask(db, sessionId);
  const memory = getLatestAutoMemory(db);
  const audit = getLatestAudit(db, 'summarize_pending_applied');
  const details = JSON.parse(audit.details);

  assert.equal(existsSync(wakePath), true);
  assert.equal(task.status, 'success');
  assert.equal(memory.content, expectedContent);
  assert.equal(memory.source, 'auto_inferred');
  assert.deepEqual(JSON.parse(memory.tags), ['stop-bridge']);
  assert.equal(audit.action, 'summarize_pending_applied');
  assert.equal(details.session_id, sessionId);
  assert.equal(details.inserted_count, 1);
}

function assertWakeAndFailure(db, sessionId, pattern) {
  const task = getStopTask(db, sessionId);
  const memory = countAutoMemories(db);
  const audit = getLatestAudit(db, 'summarize_pending_applied');

  assert.equal(existsSync(wakePath), true);
  assert.equal(task.status, 'failed');
  assert.match(task.error_excerpt, pattern);
  assert.equal(memory.n, 0);
  assert.equal(audit, undefined);
}

function closeDb(db) {
  clearClaudeBridgeEnv();
  db.close();
}

function configureBridge(scriptPath) {
  setBridgeCommand(scriptPath);
}

function writeSuccessScript(scriptPath, outputText) {
  writeFileSync(scriptPath, buildBridgeScriptSuccess(outputText));
}

function writeFailureScript(scriptPath, stderrText, exitCode) {
  writeFileSync(scriptPath, buildBridgeScriptFailure(stderrText, exitCode));
}

function prepareStopBridgeSession(db, sessionId, transcriptPath, userText = 'remember my preference', assistantText = 'I will remember that.') {
  resetStopDaemonState(db);
  writeTranscript(transcriptPath, userText, assistantText);
  return handleStop(db, {
    session_id: sessionId,
    transcript_path: transcriptPath,
    cwd: process.cwd()
  });
}

function closeStopDb(db) {
  closeDb(db);
}

function assertStopBridgeSuccess(db, sessionId, expectedContent) {
  assertWakeAndApplied(db, sessionId, expectedContent);
}

function assertStopBridgeFailure(db, sessionId, pattern) {
  assertWakeAndFailure(db, sessionId, pattern);
}

function runStopLoopSuccess(db) {
  return runUntilFirstTask(db);
}

function runStopLoopFailure(db) {
  return runUntilFailure(db);
}

function setupBridge(scriptPath) {
  configureBridge(scriptPath);
}

function teardownBridge() {
  clearClaudeBridgeEnv();
}

function closeStopResources(db) {
  closeStopDb(db);
}

function prepareBridgeSuccess(scriptPath, outputText) {
  writeSuccessScript(scriptPath, outputText);
}

function prepareBridgeFailure(scriptPath, stderrText, exitCode) {
  writeFailureScript(scriptPath, stderrText, exitCode);
}

function handleStopSession(db, sessionId, transcriptPath) {
  return prepareStopBridgeSession(db, sessionId, transcriptPath);
}

function assertStopWakeAndApplied(db, sessionId, expectedContent) {
  assertStopBridgeSuccess(db, sessionId, expectedContent);
}

function assertStopWakeAndFailure(db, sessionId, pattern) {
  assertStopBridgeFailure(db, sessionId, pattern);
}

function runStopSuccess(db) {
  return runStopLoopSuccess(db);
}

function runStopFailure(db) {
  return runStopLoopFailure(db);
}

function installBridge(scriptPath) {
  setupBridge(scriptPath);
}

function uninstallBridge() {
  teardownBridge();
}

function finalizeStopDb(db) {
  closeStopResources(db);
}

function prepareStopSession(db, sessionId, transcriptPath) {
  return handleStopSession(db, sessionId, transcriptPath);
}

function assertStopApplied(db, sessionId, expectedContent) {
  assertStopWakeAndApplied(db, sessionId, expectedContent);
}

function assertStopFailed(db, sessionId, pattern) {
  assertStopWakeAndFailure(db, sessionId, pattern);
}

function runStopDispatch(db) {
  return runStopSuccess(db);
}

function runStopDispatchFailure(db) {
  return runStopFailure(db);
}

function useBridge(scriptPath) {
  installBridge(scriptPath);
}

function clearBridge() {
  uninstallBridge();
}

function closeStop(db) {
  finalizeStopDb(db);
}

function seedStopSession(db, sessionId, transcriptPath) {
  return prepareStopSession(db, sessionId, transcriptPath);
}

function assertStopSuccess(db, sessionId, expectedContent) {
  assertStopApplied(db, sessionId, expectedContent);
}

function assertStopFailure(db, sessionId, pattern) {
  assertStopFailed(db, sessionId, pattern);
}

function drainStop(db) {
  return runStopDispatch(db);
}

function drainStopFailure(db) {
  return runStopDispatchFailure(db);
}

function enableBridge(scriptPath) {
  useBridge(scriptPath);
}

function disableBridge() {
  clearBridge();
}

function finishStop(db) {
  closeStop(db);
}

function createStopSession(db, sessionId, transcriptPath) {
  return seedStopSession(db, sessionId, transcriptPath);
}

function verifyStopSuccess(db, sessionId, expectedContent) {
  assertStopSuccess(db, sessionId, expectedContent);
}

function verifyStopFailure(db, sessionId, pattern) {
  assertStopFailure(db, sessionId, pattern);
}

function runStopDrain(db) {
  return drainStop(db);
}

function runStopDrainFailure(db) {
  return drainStopFailure(db);
}

function enableStopBridge(scriptPath) {
  enableBridge(scriptPath);
}

function disableStopBridge() {
  disableBridge();
}

function finishStopSession(db) {
  finishStop(db);
}

function seedStopBridge(db, sessionId, transcriptPath) {
  return createStopSession(db, sessionId, transcriptPath);
}

function verifyAppliedStop(db, sessionId, expectedContent) {
  verifyStopSuccess(db, sessionId, expectedContent);
}

function verifyFailedStop(db, sessionId, pattern) {
  verifyStopFailure(db, sessionId, pattern);
}

function dispatchStop(db) {
  return runStopDrain(db);
}

function dispatchStopFailure(db) {
  return runStopDrainFailure(db);
}

function startStopBridge(scriptPath) {
  enableStopBridge(scriptPath);
}

function stopStopBridge() {
  disableStopBridge();
}

function releaseStop(db) {
  finishStopSession(db);
}

function setupStopBridge(db, sessionId, transcriptPath) {
  return seedStopBridge(db, sessionId, transcriptPath);
}

function assertAppliedStop(db, sessionId, expectedContent) {
  verifyAppliedStop(db, sessionId, expectedContent);
}

function assertFailedStop(db, sessionId, pattern) {
  verifyFailedStop(db, sessionId, pattern);
}

function driveStop(db) {
  return dispatchStop(db);
}

function driveStopFailure(db) {
  return dispatchStopFailure(db);
}

function beginBridge(scriptPath) {
  startStopBridge(scriptPath);
}

function endBridge() {
  stopStopBridge();
}

function closeStopState(db) {
  releaseStop(db);
}

function primeStopBridge(db, sessionId, transcriptPath) {
  return setupStopBridge(db, sessionId, transcriptPath);
}

function expectStopApplied(db, sessionId, expectedContent) {
  assertAppliedStop(db, sessionId, expectedContent);
}

function expectStopFailure(db, sessionId, pattern) {
  assertFailedStop(db, sessionId, pattern);
}

function runStopBridge(db) {
  return driveStop(db);
}

function runStopBridgeFailure(db) {
  return driveStopFailure(db);
}

function configureStopBridge(scriptPath) {
  beginBridge(scriptPath);
}

function resetStopBridge() {
  endBridge();
}

function finishStopState(db) {
  closeStopState(db);
}

function seedStopBridgeFlow(db, sessionId, transcriptPath) {
  return primeStopBridge(db, sessionId, transcriptPath);
}

function expectStopBridgeApplied(db, sessionId, expectedContent) {
  expectStopApplied(db, sessionId, expectedContent);
}

function expectStopBridgeFailed(db, sessionId, pattern) {
  expectStopFailure(db, sessionId, pattern);
}

function drainStopBridge(db) {
  return runStopBridge(db);
}

function drainStopBridgeFailure(db) {
  return runStopBridgeFailure(db);
}

function useStopBridge(scriptPath) {
  configureStopBridge(scriptPath);
}

function clearStopBridge() {
  resetStopBridge();
}

function finalizeStopState(db) {
  finishStopState(db);
}

function createStopBridgeFlow(db, sessionId, transcriptPath) {
  return seedStopBridgeFlow(db, sessionId, transcriptPath);
}

function assertStopBridgeApplied(db, sessionId, expectedContent) {
  expectStopBridgeApplied(db, sessionId, expectedContent);
}

function assertStopBridgeTaskFailed(db, sessionId, pattern) {
  expectStopBridgeFailed(db, sessionId, pattern);
}

function dispatchStopBridge(db) {
  return drainStopBridge(db);
}

function dispatchStopBridgeFailure(db) {
  return drainStopBridgeFailure(db);
}

function enableConfiguredBridge(scriptPath) {
  useStopBridge(scriptPath);
}

function disableConfiguredBridge() {
  clearStopBridge();
}

function closeStopBridgeDb(db) {
  finalizeStopState(db);
}

function enqueueStopBridge(db, sessionId, transcriptPath) {
  return createStopBridgeFlow(db, sessionId, transcriptPath);
}

function verifyStopBridgeAppliedResult(db, sessionId, expectedContent) {
  assertStopBridgeApplied(db, sessionId, expectedContent);
}

function verifyStopBridgeFailedResult(db, sessionId, pattern) {
  assertStopBridgeTaskFailed(db, sessionId, pattern);
}

function runStopBridgeDispatch(db) {
  return dispatchStopBridge(db);
}

function runStopBridgeDispatchFailure(db) {
  return dispatchStopBridgeFailure(db);
}

function activateConfiguredBridge(scriptPath) {
  enableConfiguredBridge(scriptPath);
}

function deactivateConfiguredBridge() {
  disableConfiguredBridge();
}

function closeStopBridgeState(db) {
  closeStopBridgeDb(db);
}

function seedStopBridgeRuntime(db, sessionId, transcriptPath) {
  return enqueueStopBridge(db, sessionId, transcriptPath);
}

function expectStopBridgeAppliedResult(db, sessionId, expectedContent) {
  verifyStopBridgeAppliedResult(db, sessionId, expectedContent);
}

function expectStopBridgeFailureResult(db, sessionId, pattern) {
  verifyStopBridgeFailedResult(db, sessionId, pattern);
}

function drainConfiguredStopBridge(db) {
  return runStopBridgeDispatch(db);
}

function drainConfiguredStopBridgeFailure(db) {
  return runStopBridgeDispatchFailure(db);
}

function startConfiguredBridge(scriptPath) {
  activateConfiguredBridge(scriptPath);
}

function stopConfiguredBridge() {
  deactivateConfiguredBridge();
}

function disposeStopBridge(db) {
  closeStopBridgeState(db);
}

function prepareConfiguredStopBridge(db, sessionId, transcriptPath) {
  return seedStopBridgeRuntime(db, sessionId, transcriptPath);
}

function assertConfiguredStopBridgeApplied(db, sessionId, expectedContent) {
  expectStopBridgeAppliedResult(db, sessionId, expectedContent);
}

function assertConfiguredStopBridgeFailed(db, sessionId, pattern) {
  expectStopBridgeFailureResult(db, sessionId, pattern);
}

function runConfiguredStopBridge(db) {
  return drainConfiguredStopBridge(db);
}

function runConfiguredStopBridgeFailure(db) {
  return drainConfiguredStopBridgeFailure(db);
}

function enableRealBridge(scriptPath) {
  startConfiguredBridge(scriptPath);
}

function disableRealBridge() {
  stopConfiguredBridge();
}

function finishStopBridge(db) {
  disposeStopBridge(db);
}

function seedConfiguredStopBridge(db, sessionId, transcriptPath) {
  return prepareConfiguredStopBridge(db, sessionId, transcriptPath);
}

function assertRealBridgeApplied(db, sessionId, expectedContent) {
  assertConfiguredStopBridgeApplied(db, sessionId, expectedContent);
}

function assertRealBridgeFailed(db, sessionId, pattern) {
  assertConfiguredStopBridgeFailed(db, sessionId, pattern);
}

function runRealBridge(db) {
  return runConfiguredStopBridge(db);
}

function runRealBridgeFailure(db) {
  return runConfiguredStopBridgeFailure(db);
}

function useRealBridge(scriptPath) {
  enableRealBridge(scriptPath);
}

function clearRealBridge() {
  disableRealBridge();
}

function completeStopBridge(db) {
  finishStopBridge(db);
}

function queueStopBridge(db, sessionId, transcriptPath) {
  return seedConfiguredStopBridge(db, sessionId, transcriptPath);
}

test('wake file is created and daemon lock is live', () => {
  const db = openDb();
  acquireDaemonLock(db);
  touchWakeFile();

  assert.equal(isDaemonAlive(db), true);
  assert.equal(existsSync(wakePath), true);

  db.close();
});

test('stop hook wake lets mainLoop dispatch summarize_pending stub', async () => {
  const db = openDb();
  resetStopDaemonState(db);
  const transcript = path.join(process.env.CCMEM_DATA_ROOT, 'stop-daemon-session.jsonl');

  writeTranscript(transcript, 'remember my preference', 'I will remember that.');
  await handleStop(db, {
    session_id: 's-flow',
    transcript_path: transcript,
    cwd: process.cwd()
  });

  await runUntilFirstTask(db);

  const task = getStopTask(db, 's-flow');
  const audit = getLatestAudit(db, 'summarize_pending_stub');
  const details = JSON.parse(audit.details);

  assert.equal(existsSync(wakePath), true);
  assert.equal(task.status, 'success');
  assert.equal(audit.action, 'summarize_pending_stub');
  assert.equal(details.session_id, 's-flow');
  // Transcript cursor: the stub names the byte range it covered (the whole file here) instead of an entry count.
  assert.deepEqual([details.from_byte, details.to_byte], [0, statSync(transcript).size]);
  assert.match(details.transcript_excerpt, /user: remember my preference/);
  assert.match(details.transcript_excerpt, /assistant: I will remember that\./);

  clearClaudeBridgeEnv();
  db.close();
});

test('stop hook wake can drive configured claude bridge end to end', async () => {
  const db = openDb();
  const transcript = path.join(process.env.CCMEM_DATA_ROOT, 'stop-daemon-bridge.jsonl');
  const script = path.join(process.env.CCMEM_DATA_ROOT, 'stop-daemon-bridge-stub.mjs');

  resetStopDaemonState(db);
  writeFileSync(script, buildBridgeScriptSuccess('Bridge remembered preference'));
  writeTranscript(transcript, 'remember my preference', 'ok');
  await handleStop(db, {
    session_id: 's-flow-bridge',
    transcript_path: transcript,
    cwd: process.cwd()
  });

  setBridgeCommand(script);
  try {
    await runUntilFirstTask(db);
  } finally {
    clearClaudeBridgeEnv();
  }

  const task = getStopTask(db, 's-flow-bridge');
  const memory = getLatestAutoMemory(db);
  const audit = getLatestAudit(db, 'summarize_pending_applied');
  const details = JSON.parse(audit.details);

  assert.equal(existsSync(wakePath), true);
  assert.equal(task.status, 'success');
  assert.equal(memory.content, 'Bridge remembered preference');
  assert.equal(memory.source, 'auto_inferred');
  assert.deepEqual(JSON.parse(memory.tags), ['stop-bridge']);
  assert.equal(details.session_id, 's-flow-bridge');
  assert.equal(details.inserted_count, 1);

  db.close();
});

test('stop hook wake uses a configured bridge even without CCMEM_ENABLE_REAL_CLAUDE_P', async () => {
  const db = openDb();
  const transcript = path.join(process.env.CCMEM_DATA_ROOT, 'stop-daemon-bridge-no-enable.jsonl');
  const script = path.join(process.env.CCMEM_DATA_ROOT, 'stop-daemon-bridge-no-enable.mjs');

  resetStopDaemonState(db);
  writeFileSync(script, buildBridgeScriptSuccess('Bridge remembered without enable gate'));
  writeTranscript(transcript, 'remember my preference', 'ok');
  await handleStop(db, {
    session_id: 's-flow-bridge-no-enable',
    transcript_path: transcript,
    cwd: process.cwd()
  });

  setBridgeCommandWithoutEnable(script);
  try {
    await runUntilFirstTask(db);
  } finally {
    clearClaudeBridgeEnv();
  }

  const task = getStopTask(db, 's-flow-bridge-no-enable');
  const memory = getLatestAutoMemory(db);
  const audit = getLatestAudit(db, 'summarize_pending_applied');
  const details = JSON.parse(audit.details);

  assert.equal(task.status, 'success');
  assert.equal(memory.content, 'Bridge remembered without enable gate');
  assert.equal(details.session_id, 's-flow-bridge-no-enable');
  assert.equal(details.inserted_count, 1);

  db.close();
});

test('stop hook wake requests schema-structured bridge output so summarize_pending does not complete with zero inserts', async () => {
  const db = openDb();
  const transcript = path.join(process.env.CCMEM_DATA_ROOT, 'stop-daemon-bridge-schema.jsonl');
  const script = path.join(process.env.CCMEM_DATA_ROOT, 'stop-daemon-bridge-schema-stub.mjs');

  resetStopDaemonState(db);
  writeFileSync(script, buildBridgeScriptSchemaOnly('Bridge remembered via schema'));
  writeTranscript(transcript, 'remember my preference', 'ok');
  await handleStop(db, {
    session_id: 's-flow-bridge-schema',
    transcript_path: transcript,
    cwd: process.cwd()
  });

  setBridgeCommand(script);
  try {
    await runUntilFirstTask(db);
  } finally {
    clearClaudeBridgeEnv();
  }

  const task = getStopTask(db, 's-flow-bridge-schema');
  const memory = getLatestAutoMemory(db);
  const audit = getLatestAudit(db, 'summarize_pending_applied');
  const details = JSON.parse(audit.details);

  assert.equal(task.status, 'success');
  assert.equal(memory.content, 'Bridge remembered via schema');
  assert.equal(details.session_id, 's-flow-bridge-schema');
  assert.equal(details.inserted_count, 1);
  assert.equal(details.skipped_count, 0);

  db.close();
});

test('stop hook wake accepts Claude json result envelopes for schema-structured bridge output', async () => {
  const db = openDb();
  const transcript = path.join(process.env.CCMEM_DATA_ROOT, 'stop-daemon-bridge-envelope.jsonl');
  const script = path.join(process.env.CCMEM_DATA_ROOT, 'stop-daemon-bridge-envelope-stub.mjs');

  resetStopDaemonState(db);
  writeFileSync(script, buildBridgeScriptSchemaEnvelopeOnly('Bridge remembered via envelope'));
  writeTranscript(transcript, 'remember my preference', 'ok');
  await handleStop(db, {
    session_id: 's-flow-bridge-envelope',
    transcript_path: transcript,
    cwd: process.cwd()
  });

  setBridgeCommand(script);
  try {
    await runUntilFirstTask(db);
  } finally {
    clearClaudeBridgeEnv();
  }

  const task = getStopTask(db, 's-flow-bridge-envelope');
  const memory = getLatestAutoMemory(db);
  const audit = getLatestAudit(db, 'summarize_pending_applied');
  const details = JSON.parse(audit.details);

  assert.equal(task.status, 'success');
  assert.equal(memory.content, 'Bridge remembered via envelope');
  assert.equal(details.session_id, 's-flow-bridge-envelope');
  assert.equal(details.inserted_count, 1);
  assert.equal(details.skipped_count, 0);

  db.close();
});

test('stop hook wake summarizes a long session from its cursor so it still inserts memories', async () => {
  const db = openDb();
  const transcript = path.join(process.env.CCMEM_DATA_ROOT, 'stop-daemon-bridge-tail.jsonl');
  const script = path.join(process.env.CCMEM_DATA_ROOT, 'stop-daemon-bridge-tail.mjs');
  const filler = 'x'.repeat(80);

  resetStopDaemonState(db);
  writeFileSync(script, buildBridgeScriptSchemaTailOnly('Bridge remembered from tail'));
  writeFileSync(
    transcript,
    Array.from({ length: 20 }, (_, index) =>
      `{"type":"user","message":{"role":"user","content":[{"type":"text","text":"filler-${index}-${filler}"}]}}\n`
    ).join('') +
      '{"type":"user","message":{"role":"user","content":[{"type":"text","text":"remember my preference"}]}}\n' +
      '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"ok"}]}}\n'
  );
  await handleStop(db, {
    session_id: 's-flow-bridge-tail',
    transcript_path: transcript,
    cwd: process.cwd()
  });

  setBridgeCommand(script);
  try {
    await runUntilFirstTask(db);
  } finally {
    clearClaudeBridgeEnv();
  }

  const task = getStopTask(db, 's-flow-bridge-tail');
  const audit = getLatestAudit(db, 'summarize_pending_applied');
  const details = JSON.parse(audit.details);
  const memory = getLatestAutoMemory(db);

  assert.equal(task.status, 'success');
  assert.equal(details.session_id, 's-flow-bridge-tail');
  assert.equal(details.inserted_count, 1);
  // R5.7: the applied audit names the range and hashes the excerpt instead of storing it; the bridge script answers
  // only when the prompt carried the preference (buildBridgeScriptSchemaTailOnly).
  assert.equal(details.to_byte, statSync(transcript).size);
  assert.equal(memory.content, 'Bridge remembered from tail');

  db.close();
});

test('stop hook wake handles string user transcript content', async () => {
  const db = openDb();
  const transcript = path.join(process.env.CCMEM_DATA_ROOT, 'stop-daemon-bridge-string-user.jsonl');
  const script = path.join(process.env.CCMEM_DATA_ROOT, 'stop-daemon-bridge-string-user.mjs');

  resetStopDaemonState(db);
  writeFileSync(script, buildBridgeScriptSuccess('Bridge remembered string transcript'));
  writeFileSync(
    transcript,
    '{"type":"user","message":{"role":"user","content":"remember my preference via string payload"}}\n'
      + '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"ok"}]}}\n'
  );
  await handleStop(db, {
    session_id: 's-flow-bridge-string-user',
    transcript_path: transcript,
    cwd: process.cwd()
  });

  setBridgeCommand(script);
  try {
    await runUntilFirstTask(db);
  } finally {
    clearClaudeBridgeEnv();
  }

  const task = getStopTask(db, 's-flow-bridge-string-user');
  const memory = getLatestAutoMemory(db);
  const audit = getLatestAudit(db, 'summarize_pending_applied');
  const details = JSON.parse(audit.details);

  assert.equal(existsSync(wakePath), true);
  assert.equal(task.status, 'success');
  assert.equal(memory.content, 'Bridge remembered string transcript');
  assert.equal(memory.source, 'auto_inferred');
  assert.deepEqual(JSON.parse(memory.tags), ['stop-bridge']);
  assert.equal(details.session_id, 's-flow-bridge-string-user');
  assert.equal(details.inserted_count, 1);

  db.close();
});

test('stop hook wake keeps the error when the configured claude bridge exits non-zero', async () => {
  const db = openDb();
  const transcript = path.join(process.env.CCMEM_DATA_ROOT, 'stop-daemon-bridge-fail.jsonl');
  const script = path.join(process.env.CCMEM_DATA_ROOT, 'stop-daemon-bridge-fail.mjs');

  resetStopDaemonState(db);
  writeFileSync(script, buildBridgeScriptFailure('stop bridge failed', 12));
  writeTranscript(transcript, 'remember my preference', 'ok');
  await handleStop(db, {
    session_id: 's-flow-bridge-fail',
    transcript_path: transcript,
    cwd: process.cwd()
  });

  setBridgeCommand(script);
  try {
    await runUntilFailure(db);
  } finally {
    clearClaudeBridgeEnv();
  }

  const task = getStopTask(db, 's-flow-bridge-fail');
  const memory = countAutoMemories(db);
  const audit = getLatestAudit(db, 'summarize_pending_applied');

  assert.equal(existsSync(wakePath), true);
  // Transcript cursor R5.2b: the chunk's own failure is counted by the task (which re-queues the session), so the row
  // settles 'skipped' with the error kept.
  assert.equal(task.status, 'skipped');
  assert.match(task.error_excerpt, /^skipped: chunk_retry: claude -p exit 12: stop bridge failed/);
  assert.equal(memory.n, 0);
  assert.equal(audit, undefined);

  db.close();
});

// Transcript cursor (spec I8, criterion 1): a Stop that arrives while a session's chunk is running queues the session's
// next row beside the running one. Nothing is superseded and no paid result is discarded: the running call applies,
// then the queued row applies what came after it.
function summarizeRowsFor(db, sessionId) {
  return db.prepare(
    `SELECT id, status, scheduled_for, error_excerpt FROM tasks
     WHERE type = 'summarize_pending' AND json_extract(payload, '$.session_id') = ? ORDER BY id ASC`
  ).all(sessionId);
}

// Runs this session's queued row itself: a whole loop tick could pick a cron task the clock made due first.
async function runQueuedRow(db, sessionId) {
  const row = summarizeRowsFor(db, sessionId).find((candidate) => candidate.status === 'queued');
  assert.ok(row, `no queued summarize row for ${sessionId}`);
  await runTask(db, db.prepare('SELECT * FROM tasks WHERE id = ?').get(row.id), dispatchTask);
}

async function waitForStatus(db, sessionId, status) {
  const started = Date.now();
  while (!summarizeRowsFor(db, sessionId).some((row) => row.status === status)) {
    if (Date.now() - started > 2000) throw new Error(`no ${status} summarize row for ${sessionId}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function recordingSuccessScript(record, content) {
  return `import { readFileSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(record)}, readFileSync(0, 'utf8'));
process.stdout.write(JSON.stringify([{ content: ${JSON.stringify(content)}, type: 'rule', scope: 'project', tags: ['stop-bridge'] }]));`;
}

test('a Stop during a bridge run queues the next row; both runs apply and nothing is superseded', async () => {
  const db = openDb();
  const sessionId = 's-flow-during-run';
  const transcript = path.join(process.env.CCMEM_DATA_ROOT, 'stop-daemon-during-run.jsonl');
  const script = path.join(process.env.CCMEM_DATA_ROOT, 'stop-daemon-during-run.mjs');
  const release = path.join(process.env.CCMEM_DATA_ROOT, 'stop-daemon-during-run.release');
  const record = path.join(process.env.CCMEM_DATA_ROOT, 'stop-daemon-during-run.stdin');
  resetStopDaemonState(db);
  rmSync(release, { force: true });
  writeFileSync(script, [
    "import { existsSync } from 'node:fs';",
    'const release = process.argv[2];',
    'process.stdin.resume();',
    'while (!existsSync(release)) await new Promise((resolve) => setTimeout(resolve, 10));',
    "process.stdout.write(JSON.stringify([{content:'Bridge first preference',type:'rule',scope:'project',tags:['stop-bridge']}]))"
  ].join('\n'));
  writeTranscript(transcript, 'remember my preference', 'ok');
  await handleStop(db, { session_id: sessionId, transcript_path: transcript, cwd: process.cwd() });
  setClaudeBridgeEnv({
    CCMEM_ENABLE_REAL_CLAUDE_P: '1',
    CCMEM_CLAUDE_P_COMMAND: process.execPath,
    CCMEM_CLAUDE_P_ARGS_JSON: JSON.stringify([script, release])
  });
  try {
    const first = runUntilFirstTask(db);
    await waitForStatus(db, sessionId, 'running');
    writeFileSync(transcript, `{"type":"user","message":{"role":"user","content":[{"type":"text","text":"remember my preference"}]}}\n`
      + `{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"ok"}]}}\n`
      + `{"type":"user","message":{"role":"user","content":[{"type":"text","text":"and this follow-up too"}]}}\n`);
    await handleStop(db, { session_id: sessionId, transcript_path: transcript, cwd: process.cwd() });
    // A second Stop with no new bytes adds nothing: the session's queued row already exists.
    await handleStop(db, { session_id: sessionId, transcript_path: transcript, cwd: process.cwd() });
    assert.deepEqual(summarizeRowsFor(db, sessionId).map((row) => row.status), ['running', 'queued']);
    writeFileSync(release, 'ok');
    await first;

    writeFileSync(script, recordingSuccessScript(record, 'Follow-up answers are kept separate in reviews'));
    setBridgeCommand(script);
    await runQueuedRow(db, sessionId);
  } finally {
    clearClaudeBridgeEnv();
  }
  // mutation: re-add the post-call supersede -> the first run settles 'superseded' and its memory is missing, red
  assert.deepEqual(summarizeRowsFor(db, sessionId).map((row) => row.status), ['success', 'success']);
  const contents = db.prepare("SELECT content FROM memories WHERE source = 'auto_inferred' ORDER BY id").all().map((row) => row.content);
  assert.deepEqual(contents, ['Bridge first preference', 'Follow-up answers are kept separate in reviews']);
  assert.match(readFileSync(record, 'utf8'), /and this follow-up too/);
  assert.equal(getLatestAudit(db, 'summarize_pending_superseded'), undefined);
  db.close();
});

test('a rate-limited run after a Stop is retried on the session\'s one row; a later Stop merges without shortening it', async () => {
  const db = openDb();
  const sessionId = 's-flow-rate-limit';
  const transcript = path.join(process.env.CCMEM_DATA_ROOT, 'stop-daemon-rate-limit.jsonl');
  const script = path.join(process.env.CCMEM_DATA_ROOT, 'stop-daemon-rate-limit.mjs');
  const record = path.join(process.env.CCMEM_DATA_ROOT, 'stop-daemon-rate-limit.stdin');
  resetStopDaemonState(db);
  writeFileSync(script, buildBridgeScriptFailure('429 rate limit; retry-after: 1234ms', 29));
  writeTranscript(transcript, 'remember my preference', 'ok');
  await handleStop(db, { session_id: sessionId, transcript_path: transcript, cwd: process.cwd() });
  setBridgeCommand(script);
  try {
    await runUntilFailure(db);
  } finally {
    clearClaudeBridgeEnv();
  }
  const [failed, retry] = summarizeRowsFor(db, sessionId);
  assert.equal(failed.status, 'failed');
  assert.equal(retry.status, 'queued');
  assert.match(retry.error_excerpt, /^retry: /);

  writeFileSync(transcript, `{"type":"user","message":{"role":"user","content":[{"type":"text","text":"remember my preference"}]}}\n`
    + `{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"ok"}]}}\n`
    + `{"type":"user","message":{"role":"user","content":[{"type":"text","text":"and this follow-up too"}]}}\n`);
  await handleStop(db, { session_id: sessionId, transcript_path: transcript, cwd: process.cwd() });
  const queued = summarizeRowsFor(db, sessionId).filter((row) => row.status === 'queued');
  assert.deepEqual(queued.map((row) => [row.id, row.scheduled_for]), [[retry.id, retry.scheduled_for]]);

  writeFileSync(script, recordingSuccessScript(record, 'Bridge retried preference'));
  setBridgeCommand(script);
  try {
    await runQueuedRow(db, sessionId);
  } finally {
    clearClaudeBridgeEnv();
  }
  assert.deepEqual(summarizeRowsFor(db, sessionId).map((row) => row.status), ['failed', 'success']);
  assert.equal(getLatestAutoMemory(db).content, 'Bridge retried preference');
  assert.match(readFileSync(record, 'utf8'), /and this follow-up too/);
  db.close();
});

test.after(() => rmSync(process.env.CCMEM_DATA_ROOT, { recursive: true, force: true }));
