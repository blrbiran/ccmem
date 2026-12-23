import { cmdAdminReleaseBuild, cmdAdminReleaseList, cmdAdminReleaseRollback, cmdAdminReleaseShow, cmdAdminReleaseStatus, cmdAdminReleaseUse, cmdAdminStoreBackup, formatReleaseStatus, isCanonicalReleaseId } from '../../admin/release.mjs';
import { CliUsageError } from '../../cli-intent.mjs';
import { getDbPath, MIGRATION_REMEDY } from '../../db.mjs';
import { getCurrentLink } from '../../paths.mjs';

function assertReleaseId(verb, id) {
  if (!isCanonicalReleaseId(id)) throw new CliUsageError(`release ${verb} requires a valid release id`);
}

export async function build({ label }, { invokedRoot }) {
  const result = await cmdAdminReleaseBuild({ ...(invokedRoot ? { repoRoot: invokedRoot } : {}), label });
  process.stdout.write(`ccmem: release ${result.id} built at ${result.dir} (${result.files} files)\n`);
  if (result.cleanupWarning) process.stderr.write(`ccmem: ${result.cleanupWarning}\n`);
}

export async function list({ json }) {
  const rows = await cmdAdminReleaseList();
  if (json) process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
  else if (rows.length === 0) process.stdout.write('ccmem: no releases; run `ccmem admin release build`\n');
  else for (const row of rows) process.stdout.write(`ccmem: ${row.id}  ${row.builtAt ?? '?'}  ${row.commit ?? '?'}  ${row.files} files\n`);
}

export async function show({ id, verify, json }) {
  assertReleaseId('show', id);
  const result = await cmdAdminReleaseShow(id, { verify });
  if (json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else {
    process.stdout.write(`ccmem: release ${result.id} at ${result.dir} (${result.files} files, built ${result.builtAt}, commit ${result.commit})\n`);
    if (result.mismatched !== undefined) process.stdout.write(result.mismatched.length === 0 ? 'ccmem: manifest verified\n' : `ccmem: MISMATCHED ${result.mismatched.join(', ')}\n`);
  }
  return result.mismatched?.length ? 1 : 0;
}

export async function status({ json }) {
  const report = await cmdAdminReleaseStatus();
  process.stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : formatReleaseStatus(report));
}

export async function use({ id, restart, json }) {
  assertReleaseId('use', id);
  const result = await cmdAdminReleaseUse(id, { restart });
  if (json) return printJson(result);
  process.stdout.write(result.alreadySelected ? `ccmem: release ${result.id} is already current; rollback edge unchanged\n`
    : `ccmem: ${result.current} -> release ${result.id} (rollback returns to ${result.previous})\n`);
  printWhatLoaded(result);
}

export async function rollback({ restart, json }) {
  const result = await cmdAdminReleaseRollback({ restart });
  if (json) return printJson(result);
  process.stdout.write(`ccmem: ${getCurrentLink()} -> ${result.restored} (rollback again returns to ${result.previous})\n`);
  printWhatLoaded(result);
}

function printJson(result) {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

function printWhatLoaded(result) {
  if (result.restarted) process.stdout.write(`ccmem: daemon pid ${result.pid} loaded it${result.migrationPending ? ` after applying ${result.migrationPending} migration(s)` : ''}\n`);
  else if (result.migrationPending) process.stdout.write(`ccmem: this code needs ${result.migrationPending} migration(s); ${MIGRATION_REMEDY}\n`);
  else process.stdout.write('ccmem: new hook and CLI processes use it now; the daemon restarts onto it by itself (or pass --restart to wait for it)\n');
}

export async function storeBackup(_intent, { openStore }) {
  const result = await cmdAdminStoreBackup(openStore(), { dbPath: getDbPath() });
  process.stdout.write(`ccmem: store backup ${result.path} (${result.bytes} bytes)\n`);
}
