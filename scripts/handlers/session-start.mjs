import { proposalNotice } from '../daemon/backend-state.mjs';
import { attributionOf, storableAgent } from '../lib/agents.mjs';
import { loadConfig } from '../lib/config.mjs';
import { openDb } from '../lib/db.mjs';
import { DELIVERY_MAX_BYTES, hasStartText, lastDelivered, recordStart, renderDelivery } from '../lib/delivery.mjs';
import { frozenError, frozenMetricFields, frozenNotice } from '../lib/hook-safety.mjs';
import { getMode } from '../lib/mode.mjs';
import { removeStaleContextFiles } from '../lib/old-context-files.mjs';
import { resolveProjectKey } from '../lib/project-key.mjs';
import { promptLimit } from '../lib/retrieval.mjs';
import { registerSession, sessionOf } from '../lib/session-context.mjs';
import { buildStableSection, selectStableRows } from '../lib/stable-section.mjs';
import { runSessionStartMiniPrelude } from '../lib/tier15.mjs';

const SHADOW_NOTICE = 'ccmem: mode=shadow (read-only diagnostic — no writes, no inject)\n';
const SCOPE_ISOLATION_NOTICE =
  'ccmem: WARNING — eval.disable_scope_isolation is ON. Cross-project memory isolation is DISABLED;\n'
  + 'ccmem: memories from every project on this machine are visible. Do not use on a real data root.\n';

/** The starts after which the host's conversation no longer holds what was sent into it. */
const HISTORY_DROPPED = new Set(['compact', 'clear']);

function backendNotice(db, frozen) {
  try {
    return proposalNotice(db);
  } catch (error) {
    // While frozen a SQLite error is the pending migration's, not a lookup to shrug off (spec 2026-12-03 §2.2).
    if (frozen && error?.errcode !== undefined) throw error;
    process.stderr.write(`ccmem: llm proposal lookup failed (${error.message})\n`);
    return null;
  }
}

/**
 * Sends a conversation its stable rules, once: a start that continues a conversation which already holds them (a resume, an
 * extension reloading) gets only a waiting backend notice. After a compaction the rows last delivered go along.
 */
export async function handleSessionStart(hookData, { live = () => true } = {}) {
  // With only additive migrations pending the store is read as it is, on a read-only connection ("frozen"): every write
  // below is skipped and the person is told (spec 2026-12-03-read-on-pending-migration-design.md §3.2).
  const db = openDb({ readStale: true });
  const frozen = db.pendingMigration !== undefined;

  try {
    const mode = getMode(db);
    if (mode === 'off') return { additionalContext: '' };

    const config = loadConfig();
    const disableScopeIsolation = config?.eval?.disable_scope_isolation === true;
    if (disableScopeIsolation) process.stderr.write(SCOPE_ISOLATION_NOTICE);
    if (mode === 'shadow') {
      process.stderr.write(SHADOW_NOTICE);
      return { additionalContext: '' };
    }

    const projectKey = resolveProjectKey(hookData.cwd);
    const sessionId = hookData.session_id;
    const attribution = attributionOf(hookData);
    if (!frozen) registerSession(db, sessionOf(hookData, projectKey, attribution));
    removeStaleContextFiles(hookData.cwd);

    const sections = [backendNotice(db, frozen)];
    let deliveryError = null;
    if (HISTORY_DROPPED.has(hookData.source) || !hasStartText(db, sessionId)) {
      const stable = buildStableSection(projectKey, selectStableRows(db, projectKey, { disableScopeIsolation }));
      const again = hookData.source === 'compact'
        ? renderDelivery(lastDelivered(db, sessionId, { projectKey, limit: promptLimit(config), exclude: stable.ids }),
          DELIVERY_MAX_BYTES - Buffer.byteLength(stable.text))
        : { text: '', rows: [] };
      sections.unshift(stable.text, again.text);
      if (sessionId && !frozen && !disableScopeIsolation && live()) {
        const ids = [...stable.ids, ...again.rows.map((row) => row.id)];
        deliveryError = recordStart(db, sessionId, ids, storableAgent(attribution));
      }
    }
    if (!frozen) {
      try {
        runSessionStartMiniPrelude(db);
      } catch {}
    }

    return {
      additionalContext: sections.filter(Boolean).join('\n\n'),
      ...(deliveryError === null ? {} : { _metricFields: { delivery_error: deliveryError } }),
      ...(frozen ? { _systemMessage: frozenNotice(db.pendingMigration), _metricFields: frozenMetricFields(db) } : {})
    };
  } catch (error) {
    throw await frozenError(db, error);
  } finally {
    db.close();
  }
}
