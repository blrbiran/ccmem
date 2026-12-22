import { parseArgs } from 'node:util';

export class CliUsageError extends Error {}

export function parseIntent(command, args, options = {}, maxPositionals = 0) {
  let parsed;
  try {
    parsed = parseArgs({ args, options, allowPositionals: true, tokens: true });
  } catch (error) {
    throw new CliUsageError(`${command}: ${error.message}`);
  }
  const seen = new Set();
  for (const token of parsed.tokens) {
    if (token.kind !== 'option') continue;
    if (seen.has(token.name)) throw new CliUsageError(`${command}: duplicate ${token.rawName}`);
    seen.add(token.name);
  }
  if (parsed.positionals.length > maxPositionals) {
    throw new CliUsageError(`${command}: unexpected argument ${JSON.stringify(parsed.positionals[maxPositionals])}`);
  }
  return parsed;
}

export function parseInteger(value, name, minimum = 0) {
  const number = Number(value);
  if (!/^\d+$/.test(value ?? '') || !Number.isSafeInteger(number) || number < minimum) {
    throw new CliUsageError(`${name} requires a ${minimum === 0 ? 'non-negative' : 'positive'} safe integer`);
  }
  return number;
}

export function parseScope(scope, fallback) {
  if (scope === undefined) return fallback;
  if (!['all', 'global', 'project'].includes(scope)) {
    throw new CliUsageError('--scope requires all, global, or project');
  }
  return scope;
}
