import test from 'node:test';
import assert from 'node:assert/strict';

// #577: which agent called a hook decides two different things. Behaviour (output shape, compaction wording, transcript
// format) must always have an answer, so an unrecognised id falls back to Claude Code's. Attribution must not guess: an
// unrecognised id is NULL, never "claude-code", and only an id the three CHECKed columns admit may be written to them.
const { KNOWN_AGENTS, STORABLE_AGENTS, attributionOf, parseAgentArg, storableAgent } = await import('../../scripts/lib/agents.mjs');

test('storableAgent admits exactly the CHECK set and maps every other value to NULL', () => {
  // Migration 024 admits 'pi'; tests/integration/migration-024.test.mjs checks this set against the live CHECKs.
  assert.deepEqual(STORABLE_AGENTS, ['claude-code', 'codex', 'omp', 'pi']);
  for (const agent of STORABLE_AGENTS) assert.equal(storableAgent(agent), agent);
  // mutation: return the value unchanged -> 'bogus' reaches a CHECKed column, red
  for (const value of ['bogus', '', null, undefined]) assert.equal(storableAgent(value), null, String(value));
});

test('parseAgentArg: absent is claude-code, known ids are themselves, anything else is NULL attribution', () => {
  assert.ok(KNOWN_AGENTS.includes('pi'));
  // mutation: treat an absent --agent as unrecognised -> attribution null, red
  assert.deepEqual(parseAgentArg([]), { behaviour: 'claude-code', attribution: 'claude-code', unrecognised: null });
  for (const agent of ['claude-code', 'codex', 'omp', 'pi']) {
    assert.deepEqual(parseAgentArg(['--agent', agent]), { behaviour: agent, attribution: agent, unrecognised: null });
  }
  assert.deepEqual(parseAgentArg(['--agent', 'bogus']), { behaviour: 'claude-code', attribution: null, unrecognised: 'bogus' });
  assert.deepEqual(parseAgentArg(['--agent']), { behaviour: 'claude-code', attribution: null, unrecognised: '' });
  assert.equal(parseAgentArg(['--agent', 'x'.repeat(200)]).unrecognised.length, 64);
});

test('attributionOf keeps an explicit NULL and falls back to the behaviour value only when the hook set no attribution', () => {
  // mutation: read attribution through `?? 'claude-code'` -> the explicit null becomes claude-code, red
  assert.equal(attributionOf({ ccmem_agent: 'claude-code', ccmem_attribution: null }), null);
  assert.equal(attributionOf({ ccmem_agent: 'pi', ccmem_attribution: 'pi' }), 'pi');
  assert.equal(attributionOf({ ccmem_agent: 'codex' }), 'codex');
  assert.equal(attributionOf({}), 'claude-code');
});
