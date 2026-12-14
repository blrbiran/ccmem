import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { ensureSchema } from '../../scripts/lib/db.mjs';
import { getContextFilePath } from '../../scripts/lib/context-file.mjs';

const hook = fileURLToPath(new URL('../../scripts/hook.mjs', import.meta.url));
const longPrompt = `${'ordinary noise '.repeat(200)}\nPlease investigate RAIL_SYNC_104`;

test('the real prompt hook can recover a late identifier without sending it to the embedding path', () => {
  const dir = mkdtempSync(join(tmpdir(),'ccmem-intent-hook-'));
  try {
    const config = join(dir,'config.json');
    const db = new DatabaseSync(join(dir,'global.db'));
    ensureSchema(db);
    db.exec(`INSERT INTO memories (scope,type,content,source,last_touched_at,created_at,updated_at,tags)
      VALUES ('global','rule','Use the replay lock for RAIL_SYNC_104','user_explicit',1,1,1,'["retrieval_only"]')`);
    const distractor = db.prepare(`INSERT INTO memories (scope,type,content,source,pinned,last_touched_at,created_at,updated_at,tags)
      VALUES ('global','rule',?,'user_explicit',1,2,2,2,'["retrieval_only"]')`);
    for (let i = 0; i < 24; i++) distractor.run(`Irrelevant extended identifier RAIL_SYNC_104_SUFFIX_${i}`);
    distractor.run('Established fallback for MINT_ROUTE_205');
    db.close();
    const run = (idx, prompt, enabled, mode = 'and', checkProvider = enabled) => {
      // An invalid provider is a canary: a tail hit must return before trying to resolve it.
      writeFileSync(config, JSON.stringify({hook_service:{enabled:false}, retrieval:{intent:{enabled},fts:{mode}},
        embedding:checkProvider ? {enabled:true,provider:'eval-must-not-resolve'} : {enabled:false}}));
      const session_id = `intent-test-${idx}`;
      const result = spawnSync(process.execPath,['--no-warnings',hook,'prompt-submit'], {
        cwd:dir, encoding:'utf8', timeout:8_000,
        env:{...process.env,CCMEM_DATA_ROOT:dir,CCMEM_CONFIG_PATH:config},
        input:JSON.stringify({cwd:dir, session_id, prompt})
      });
      assert.equal(result.status,0,result.stderr);
      try { return readFileSync(getContextFilePath(dir,session_id),'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; return ''; }
    };
    assert.doesNotMatch(run(1,longPrompt,false),/Use the replay lock/);
    assert.match(run(2,longPrompt,true),/Use the replay lock/);
    assert.match(run(3,longPrompt,true,'or'),/Use the replay lock/);
    const unknown = `${'MINT_ROUTE_205 '.repeat(180)}\nPlease investigate UNKNOWN_ID_410`;
    assert.match(run(4,unknown,true,'and',false),/Established fallback/);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
