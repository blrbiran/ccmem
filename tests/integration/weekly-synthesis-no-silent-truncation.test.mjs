import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-weekly-no-trunc-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
// Any LLM call these tests forget to mock must fail, never reach a real model.
process.env.CCMEM_CLAUDE_P_COMMAND = '/usr/bin/false';
delete process.env.CCMEM_CLAUDE_P_ARGS_JSON;
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const configPath = path.join(dataRoot, 'config.json');
function writeConfig(extra = {}) {
  writeFileSync(configPath, JSON.stringify({
    save: { max_chars_per_memory: 500 },
    consolidation: { stale_check_enabled: false, ...extra }
  }));
}
writeConfig();
process.env.CCMEM_CONFIG_PATH = configPath;

const { openDb } = await import('../../scripts/lib/db.mjs');
const { runWeeklySynthesis } = await import('../../scripts/daemon/tasks/weekly-synthesis.mjs');
const { scoreSynthesisOutput } = await import('../../scripts/lib/synthesis-quality.mjs');

/**
 * Spec A2 covers every caller that writes LLM output into memory. Weekly
 * synthesis used to cut merged-duplicate and synthesized content to 500 chars,
 * when parsing the verdict and again in the merge UPDATE, and the quality
 * scorer cut it again to the per-type cap. Each cut stores a fragment nobody
 * can see was cut. Now over-long output is rewritten to the limit or rejected
 * with its full text audited, and a rejected merge supersedes nothing. These
 * tests read back what was stored, superseded and audited.
 */
const PROJECT = 'demo/weekly';
const WORDS = 'Keep verification output whole so exit codes survive every pipeline step. ';

function text(marker, chars) {
  return `${marker} ${WORDS.repeat(Math.ceil(chars / WORDS.length))}`.slice(0, chars).trimEnd().padEnd(chars, 'x');
}

function seedSources(db) {
  db.prepare('DELETE FROM memories').run();
  db.prepare(`DELETE FROM audit_log WHERE action = 'weekly_synthesis_refine_rejected'`).run();
  const now = Date.now();
  const insert = db.prepare(
    `INSERT INTO memories (
      scope, project_key, type, content, pinned, source, trust_score,
      status, decay_status, helpful_count, unhelpful_count, last_touched_at, created_at, updated_at, tags
     ) VALUES ('project', ?, 'fact', ?, 0, 'auto_inferred', 0.6, 'active', 'active', 0, 0, ?, ?, ?, '[]')`
  );
  return ['source one keeps output whole', 'source two keeps exit codes']
    .map((content) => Number(insert.run(PROJECT, content, now, now, now).lastInsertRowid));
}

async function runWith(db, verdict, refinerOutputs) {
  await runWeeklySynthesis(db, {
    id: null,
    scheduled_for: Date.now(),
    payload: JSON.stringify({
      lease_key: 'test-week',
      llm_output: JSON.stringify({ merged_duplicates: [], synthesized: [], ...verdict }),
      ...(refinerOutputs ? { refiner_llm_outputs: refinerOutputs } : {})
    })
  });
}

const row = (db, id) => db.prepare('SELECT content, status FROM memories WHERE id = ?').get(id);
const rejectAudits = (db) => db.prepare(
  `SELECT details FROM audit_log WHERE action = 'weekly_synthesis_refine_rejected' ORDER BY id`
).all().map((r) => JSON.parse(r.details));
const tooLong = (marker) => [JSON.stringify({ content: text(marker, 600) }), JSON.stringify({ content: text(marker, 600) })];

test('weekly synthesis keeps source evidence without storing parents on a rule (#761)', async () => {
  const db = openDb();
  try {
    const sourceIds = seedSources(db);
    db.prepare("UPDATE memories SET origin_agent='claude-code' WHERE id IN (?, ?)").run(...sourceIds);
    // Reproduce the legacy table's CHECK without changing the shared shipped-schema fixture.
    db.exec(`CREATE TEMP TRIGGER enforce_legacy_parents BEFORE INSERT ON memories
      WHEN (NEW.type = 'consolidated') <> (NEW.parent_ids IS NOT NULL)
      BEGIN SELECT RAISE(ABORT, 'legacy parent_ids check'); END`);
    await runWith(db, { synthesized: [
      { content: 'Always retain verification output intact.', output_type: 'rule', source_ids: sourceIds },
      { content: 'Verification output contains the final exit status.', output_type: 'consolidated', source_ids: sourceIds },
    ] });
    const written = db.prepare("SELECT id, type, parent_ids, origin_agent FROM memories WHERE source='cron_consolidated' ORDER BY id").all();
    assert.equal(written.length, 2);
    // Mutation: persist sourceIds for either type and the old database refuses the rule.
    assert.deepEqual(written.map(({ type, parent_ids, origin_agent }) => [type, parent_ids, origin_agent]), [
      ['rule', null, 'claude-code'], ['consolidated', JSON.stringify(sourceIds), 'claude-code'],
    ]);
    const audit = db.prepare("SELECT details FROM audit_log WHERE action='synthesis_output_written' AND affected_ids=?").get(JSON.stringify([written[0].id]));
    assert.deepEqual(JSON.parse(audit.details).source_ids, sourceIds);
  } finally { db.close(); }
});

test('a malformed shown-cluster verdict is not a successful empty week (#761)', async () => {
  const db = openDb();
  try {
    seedSources(db);
    await assert.rejects(runWeeklySynthesis(db, {
      id: null, scheduled_for: Date.now(), payload: JSON.stringify({ lease_key: 'bad-json', llm_output: 'not a synthesis verdict' }),
    }), /invalid weekly synthesis verdict/);
    const result = db.prepare("SELECT details FROM audit_log WHERE action='weekly_synthesis_run' ORDER BY id DESC LIMIT 1").get();
    assert.equal(JSON.parse(result.details).failed_clusters, 1);
  } finally { db.close(); }
});

test('a proposed merge rejected by the ordinary memory gate leaves both sources intact (#761)', async () => {
  const db = openDb();
  try {
    const [keep, other] = seedSources(db);
    // The zero-width character closes the ordinary memory gate; this text is never executed.
    await runWith(db, { merged_duplicates: [{ content: 'unexpected\u200Brow content', source_ids: [keep, other] }] });
    assert.deepEqual([row(db, keep).status, row(db, other).status], ['active', 'active']);
    assert.equal(db.prepare('SELECT count(*) AS n FROM memories').get().n, 2);
  } finally { db.close(); }
});

test('a failed synthesis write rolls back the merge of the same cluster (#761)', async () => {
  const db = openDb();
  try {
    const [keep, other] = seedSources(db);
    const before = db.prepare("SELECT member_ids FROM injection_cache WHERE scope=?").get(`project:${PROJECT}`)?.member_ids;
    db.exec(`CREATE TEMP TRIGGER reject_one_synthesized BEFORE INSERT ON memories
      WHEN NEW.source='cron_consolidated' BEGIN SELECT RAISE(ABORT, 'blocked test insert'); END`);
    await assert.rejects(runWith(db, {
      merged_duplicates: [{ content: 'Keep all verification results.', source_ids: [keep, other] }],
      synthesized: [{ content: 'Record the verification exit code.', output_type: 'consolidated', source_ids: [keep, other] }],
    }), /blocked test insert/);
    // Mutation: let the merge commit separately before the INSERT; both original rows become superseded.
    assert.deepEqual([row(db, keep).status, row(db, other).status], ['active', 'active']);
    assert.equal(db.prepare('SELECT count(*) AS n FROM memories').get().n, 2);
    assert.equal(db.prepare("SELECT count(*) AS n FROM audit_log WHERE action='synthesis_dedup_merged' AND json_extract(details,'$.parent_id')=?").get(keep).n, 0);
    assert.equal(db.prepare("SELECT member_ids FROM injection_cache WHERE scope=?").get(`project:${PROJECT}`)?.member_ids, before);
    const result = db.prepare("SELECT details FROM audit_log WHERE action='weekly_synthesis_run' ORDER BY id DESC LIMIT 1").get();
    assert.equal(JSON.parse(result.details).failed_clusters, 1);
  } finally { db.close(); }
});

test('merged duplicate: over-long and not rewritable is rejected whole, nothing superseded', async () => {
  const db = openDb();
  try {
    const [keep, other] = seedSources(db);
    const content = text('marker-merge-reject', 600);
    await runWith(db, { merged_duplicates: [{ content, source_ids: [keep, other] }] }, tooLong('marker-merge-reject'));

    assert.equal(row(db, keep).content, 'source one keeps output whole', 'the kept row must not take a sliced merge');
    assert.equal(row(db, other).status, 'active', 'a rejected merge supersedes nothing');
    const audits = rejectAudits(db);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].kind, 'merged_duplicate');
    assert.equal(audits[0].reason, 'still_too_long');
    assert.equal(audits[0].content, content, 'the audit keeps the full 600-char output');
    assert.deepEqual(audits[0].source_ids, [keep, other]);
  } finally {
    db.close();
  }
});

test('merged duplicate: over-long is stored as its fitting rewrite', async () => {
  const db = openDb();
  try {
    const [keep, other] = seedSources(db);
    const rewrite = text('marker-merge-rewrite', 300);
    await runWith(
      db,
      { merged_duplicates: [{ content: text('marker-merge-rewrite', 600), source_ids: [keep, other] }] },
      [JSON.stringify({ content: rewrite })]
    );

    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memories').get().n, 3, 'the accepted merge is a new version row');
    assert.equal(row(db, keep).content, 'source one keeps output whole');
    assert.equal(row(db, keep).status, 'superseded');
    assert.equal(row(db, other).content, 'source two keeps exit codes');
    assert.equal(row(db, other).status, 'superseded');
    const merged = db.prepare('SELECT content, status FROM memories WHERE id NOT IN (?, ?)').get(keep, other);
    assert.equal(merged.content, rewrite);
    assert.equal(merged.status, 'active');
    assert.deepEqual(rejectAudits(db), []);
  } finally {
    db.close();
  }
});

test('synthesized: over-long and not rewritable is rejected whole, not stored sliced', async () => {
  const db = openDb();
  try {
    const sources = seedSources(db);
    const content = text('marker-synth-reject', 600);
    await runWith(db, { synthesized: [{ content, output_type: 'consolidated', source_ids: sources }] }, tooLong('marker-synth-reject'));

    const stored = db.prepare(`SELECT content FROM memories WHERE content LIKE '%marker-synth-reject%'`).all();
    assert.deepEqual(stored, [], 'no sliced synthesis may be stored');
    const audits = rejectAudits(db);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].kind, 'synthesized');
    assert.equal(audits[0].content, content);
    assert.deepEqual(audits[0].source_ids, sources);
  } finally {
    db.close();
  }
});

test('synthesized: rewritten to the per-type cap, not sliced to it', async () => {
  const db = openDb();
  writeConfig({ quality: { consolidated_max_chars: 100 } });
  try {
    const sources = seedSources(db);
    const rewrite = text('marker-synth-cap', 90);
    // 300 chars fits the 500 save limit but not the 100-char consolidated cap
    await runWith(
      db,
      { synthesized: [{ content: text('marker-synth-cap', 300), output_type: 'consolidated', source_ids: sources }] },
      [JSON.stringify({ content: rewrite })]
    );

    const stored = db.prepare(`SELECT content FROM memories WHERE content LIKE '%marker-synth-cap%'`).all();
    assert.deepEqual(stored.map((r) => r.content), [rewrite]);
  } finally {
    writeConfig();
    db.close();
  }
});

test('quality scorer rejects over-cap content instead of slicing it', () => {
  const item = { content: 'z'.repeat(600), output_type: 'consolidated', source_ids: [1] };
  const verdict = scoreSynthesisOutput(null, item, [{ id: 1 }]);
  assert.deepEqual(verdict, { pass: false, reason: 'too_long', score: 0 });
  assert.equal(item.content.length, 600, 'the scorer must not mutate content');
});

// A backend that answers every real call with a usage-limit error, the way
// Claude reports an exhausted subscription. Only the refiner makes a real call
// here (the task's own LLM output is mocked).
async function withExhaustedLlm(fn) {
  const stub = path.join(dataRoot, `exhausted-llm-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(stub, "process.stderr.write('Claude usage limit reached. Your limit resets 5pm\\n');\nprocess.exit(1);\n");
  const previous = { command: process.env.CCMEM_CLAUDE_P_COMMAND, args: process.env.CCMEM_CLAUDE_P_ARGS_JSON };
  process.env.CCMEM_CLAUDE_P_COMMAND = process.execPath;
  process.env.CCMEM_CLAUDE_P_ARGS_JSON = JSON.stringify([stub]);
  try {
    return await fn();
  } finally {
    process.env.CCMEM_CLAUDE_P_COMMAND = previous.command;
    if (previous.args == null) delete process.env.CCMEM_CLAUDE_P_ARGS_JSON;
    else process.env.CCMEM_CLAUDE_P_ARGS_JSON = previous.args;
    const db = openDb();
    try {
      db.prepare('DELETE FROM llm_backend_state').run();
      db.prepare('DELETE FROM llm_switch_proposals').run();
    } finally {
      db.close();
    }
  }
}

test('an exhausted backend during the refine is thrown for a retry, not audited as a rejection', async () => {
  const db = openDb();
  try {
    const [keep, other] = seedSources(db);
    await withExhaustedLlm(async () => {
      await assert.rejects(
        runWith(db, { merged_duplicates: [{ content: text('marker-exhausted', 600), source_ids: [keep, other] }] }),
        (error) => error.exhaustion != null
      );
    });
    assert.deepEqual(rejectAudits(db), [], 'an unanswered refine is not a rejection');
    assert.equal(row(db, keep).content, 'source one keeps output whole');
    assert.equal(row(db, other).status, 'active');
  } finally {
    db.close();
  }
});

test('merged duplicate inserts one version and preserves every source row', async () => {
  const db = openDb();
  try {
    const [keep, other] = seedSources(db);
    const now = Date.now();
    const third = Number(db.prepare(`INSERT INTO memories (
      scope, project_key, type, content, pinned, source, trust_score, consolidation_depth,
      status, decay_status, parent_ids, last_touched_at, created_at, updated_at, tags,
      version, root_id
    ) VALUES ('project', ?, 'fact', 'third source stays byte-identical', 1, 'tool_output', 0.8, 2,
      'active', 'probation', '[6,7]', ?, ?, ?, '["third"]', 2, NULL)`).run(
      PROJECT, now - 20, now - 30, now - 30
    ).lastInsertRowid);

    db.prepare('UPDATE memories SET created_at = ?, version = 1, root_id = NULL WHERE id = ?').run(now - 20, keep);
    db.prepare('UPDATE memories SET created_at = ?, version = 4, root_id = ? WHERE id = ?').run(now - 40, other, other);
    db.prepare('UPDATE memories SET created_at = ?, root_id = ? WHERE id = ?').run(now - 30, third, third);

    const sources = [keep, other, third];
    const before = db.prepare(`SELECT id, content, type, source, trust_score, consolidation_depth,
      decay_status, parent_ids, created_at, last_touched_at, tags, version, root_id
      FROM memories WHERE id IN (?, ?, ?) ORDER BY id`).all(...sources).map((item) => ({ ...item }));
    const countBefore = db.prepare('SELECT COUNT(*) AS n FROM memories').get().n;
    const mergeContent = 'Merged summary keeps every source available for recovery.';

    await runWith(db, { merged_duplicates: [{ content: mergeContent, source_ids: sources }] });

    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memories').get().n, countBefore + 1);
    assert.deepEqual(
      db.prepare(`SELECT id, content, type, source, trust_score, consolidation_depth,
        decay_status, parent_ids, created_at, last_touched_at, tags, version, root_id
        FROM memories WHERE id IN (?, ?, ?) ORDER BY id`).all(...sources).map((item) => ({ ...item })),
      before,
      'all source contents and metadata remain byte-identical'
    );

    const merged = db.prepare(`SELECT id, content, type, source, trust_score, consolidation_depth,
      decay_status, parent_ids, tags, version, root_id, parent_id, superseded_by, status
      FROM memories WHERE id NOT IN (?, ?, ?)`).get(...sources);
    assert.equal(merged.content, mergeContent);
    assert.equal(merged.type, 'fact');
    assert.equal(merged.source, 'auto_inferred');
    assert.equal(merged.trust_score, 0.6);
    assert.equal(merged.consolidation_depth, 0);
    assert.equal(merged.decay_status, 'active');
    assert.equal(merged.parent_ids, null);
    assert.equal(merged.tags, '[]');
    assert.equal(merged.version, 5);
    assert.equal(merged.root_id, other, 'the oldest source root wins regardless of source order');
    assert.equal(merged.parent_id, keep);
    assert.equal(merged.superseded_by, null);
    assert.equal(merged.status, 'active');
    assert.deepEqual(
      db.prepare('SELECT id, status, superseded_by FROM memories WHERE id IN (?, ?, ?) ORDER BY id').all(...sources).map((item) => ({ ...item })),
      sources.map((id) => ({ id, status: 'superseded', superseded_by: merged.id })),
      'every source points at the new version'
    );
    assert.deepEqual(
      db.prepare("SELECT id FROM memories WHERE status = 'active' ORDER BY id").all().map((item) => item.id),
      [merged.id],
      'the merge alone remains visible to active-row readers'
    );
  } finally {
    db.close();
  }
});
