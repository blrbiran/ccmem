import { cmdAdminLlm, formatLlmStatus } from '../../admin/llm.mjs';
import { CliError } from '../../cli-intent.mjs';

/** `ccmem admin llm <status|use|order|approve|reject>`. */
export function llm({ backend, order, yes }, { openStore, verb }) {
  // Approving may move background work onto a paid backend. The notice that asks for it is read by agents with a shell, so
  // a non-interactive run (an agent's tool call, a script) must say --yes to mean it.
  if (verb === 'approve' && !process.stdin.isTTY && !yes) {
    throw new CliError('refusing to approve a backend switch without a terminal; the user runs `ccmem admin llm approve` themselves (a script may pass --yes)', { exitCode: 77 });
  }
  const db = openStore();
  let result;
  try {
    result = cmdAdminLlm(db, { verb, value: backend ?? order });
  } catch (error) {
    throw new CliError(error.message);
  }
  if (verb === 'status') {
    process.stdout.write(`${formatLlmStatus(result.state)}\n`);
    if (result.state.proposal) {
      process.stdout.write(`ccmem: proposal #${result.state.proposal.id}: ${result.state.proposal.reason}; \`ccmem admin llm approve\` switches to ${result.state.proposal.to_backend}, \`ccmem admin llm reject\` keeps waiting\n`);
    }
  } else if (result.status === 'set') {
    const what = verb === 'use' ? `llm.backend=${result.backend}` : `llm.backend_order=${result.order.join(',')}`;
    const backup = result.backup_path ? ` (backup ${result.backup_path})` : '';
    process.stdout.write(`ccmem: ${what} written to ${result.config_path}${backup}\n`);
  } else if (result.status === 'no_proposal') {
    process.stdout.write('ccmem: no open llm switch proposal\n');
    return 1;
  } else if (result.status === 'stale') {
    process.stdout.write(`ccmem: ${result.proposal.from_backend} is no longer exhausted; the switch to ${result.proposal.to_backend} was dropped, not approved\n`);
    return 1;
  } else {
    const { from_backend: from, to_backend: to } = result.proposal;
    process.stdout.write(result.status === 'approved'
      ? `ccmem: approved switch ${from} -> ${to}; background work runs on ${to} until ${from} resets` +
        (result.proposal.rescheduled ? ` (${result.proposal.rescheduled} waiting task(s) run now)` : '') + '\n'
      : `ccmem: rejected switch ${from} -> ${to}; tasks wait for ${from} to reset\n`);
  }
}
