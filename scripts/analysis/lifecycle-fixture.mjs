import { appendFileSync } from 'node:fs';
import { cmdTaskMemoryExport } from '../lib/cmd/export.mjs';
import { selectTaskRecall, TASK_QUERY_MAX_BYTES } from '../lib/recall-intent.mjs';
import { encodeLifecycleRecords, LifecycleFixtureError, openLifecycleReplica } from './lifecycle-replica.mjs';

export const LIFECYCLE_FIXTURE_VERSION = 'ccmem-lifecycle-fixture-v1';

function validObject(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value,key));
}

function validate(bundle) {
  if (!validObject(bundle,['version','asOf','stream','records','query','stages']) ||
      bundle.version !== LIFECYCLE_FIXTURE_VERSION || typeof bundle.query !== 'string' || !bundle.query.trim() ||
      !bundle.query.isWellFormed() || bundle.query.includes('\0') || Buffer.byteLength(bundle.query) > TASK_QUERY_MAX_BYTES ||
      !Array.isArray(bundle.stages) || bundle.stages.length === 0 || bundle.stages.length > 128) {
    throw new LifecycleFixtureError('invalid lifecycle fixture header');
  }
  const records = encodeLifecycleRecords(bundle.records);
  let last = 0;
  for (const stage of bundle.stages) {
    if (!validObject(stage,['through','expected']) || !Number.isSafeInteger(stage.through) ||
        stage.through < last || stage.through < 1 || stage.through > records.length ||
        !Array.isArray(stage.expected) || stage.expected.length > 6 || new Set(stage.expected).size !== stage.expected.length ||
        !stage.expected.every(seq => Number.isSafeInteger(seq) && seq > 0 && seq <= records.length && bundle.records[seq - 1].kind !== 'other')) {
      throw new LifecycleFixtureError('invalid lifecycle stage');
    }
    last = stage.through;
  }
  return records;
}

export function replayLifecycleFixture(bundle) {
  const records = validate(bundle);
  const {stream,asOf,query} = bundle;
  const replica = openLifecycleReplica({stream,asOf,sourceBytes:Buffer.concat(records)});
  try {
    const index = replica.db.prepare('SELECT seq FROM lifecycle_identity WHERE memory_id = ?');
    function selected(rows) {
      if (!rows) throw new LifecycleFixtureError('lifecycle read unavailable');
      return rows.map(row => index.get(row.id).seq);
    }

    let last = 0;
    let end = 0;
    let previous = null;
    const stages = [];
    const foreignProject = stream.project === 'fixture/absent' ? 'fixture/another-absent' : 'fixture/absent';
    for (const stage of bundle.stages) {
      if (stage.through !== last) {
        const delta = Buffer.concat(records.slice(last,stage.through));
        appendFileSync(replica.source,delta);
        previous = {stream,from:end,through:end + delta.length};
      }
      const receipt = replica.consume(previous,replica.credential);
      last = stage.through;
      end = receipt.end;
      const ranked = selected(cmdTaskMemoryExport(replica.db,{projectKey:stream.project,query,asOf})?.memories);
      const interactive = selected(selectTaskRecall(replica.db,query,stream.project,{replacement:true,asOf,limit:6}));
      const foreign = selected(cmdTaskMemoryExport(replica.db,{projectKey:foreignProject,query,asOf})?.memories);
      const revisions = replica.db.prepare('SELECT count(*) AS n FROM lifecycle_identity').get().n;
      const matches = actual => actual.length === stage.expected.length && actual.every((seq,i) => seq === stage.expected[i]);
      stages.push({through:last, ranked, interactive, foreign, replayed:receipt.replayed, revisions,
        passed:matches(ranked) && matches(interactive) && foreign.length === 0});
    }
    return {version:'ccmem-lifecycle-replay-v1', asOf, stages, passed:stages.every(stage => stage.passed)};
  } finally {
    replica.close();
  }
}
