import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = mkdtempSync(path.join(tmpdir(), 'ccmem-mode-'));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { setMode } = await import('../../scripts/lib/mode.mjs');
const { cmdMode } = await import('../../scripts/lib/cmd/mode.mjs');

test('cmdMode returns current mode and updates mode', async () => {
  const db = openDb();

  const initial = await cmdMode(db, {});
  assert.equal(initial.mode, 'active');

  const updated = await cmdMode(db, { mode: 'shadow' });
  assert.equal(updated.mode, 'shadow');

  const current = await cmdMode(db, {});
  assert.equal(current.mode, 'shadow');

  db.close();
});

test('library mode setter and command refuse invalid values before writing', async () => {
  const db = openDb();
  try {
    setMode(db, 'shadow');
    const before = db.prepare("SELECT * FROM config_kv WHERE key = 'mode'").get();
    for (const value of ['', 'on', 'SHADOW', null]) {
      assert.throws(() => setMode(db, value), /mode.*active.*shadow.*off/);
    }
    await assert.rejects(() => cmdMode(db, { mode: '' }), /mode.*active.*shadow.*off/);
    assert.deepEqual(db.prepare("SELECT * FROM config_kv WHERE key = 'mode'").get(), before);
  } finally {
    db.close();
  }
});

test.after(() => rmSync(process.env.CCMEM_DATA_ROOT, { recursive: true, force: true }));
