import { parseArgs } from 'node:util';

/** A refusal or an expected failure: its exit code, and the one JSON shape `--json` prints for it ({status, error, ...}). */
export class CliError extends Error {
  constructor(message, { exitCode = 1, status = 'failed', ...details } = {}) {
    super(message);
    this.exitCode = exitCode;
    this.report = { status, error: message, ...details };
  }
}

/** The arguments themselves are wrong: 64, and the dispatcher adds the command's usage line. */
export class CliUsageError extends CliError {
  constructor(message) {
    super(message, { exitCode: 64, status: 'invalid_arguments' });
  }
}

/** The arguments before `--`; after it everything is the user's own text. */
export function beforeSeparator(args) {
  const end = args.indexOf('--');
  return end < 0 ? args : args.slice(0, end);
}

function readValue(spec, raw, name) {
  if (spec.choices && !spec.choices.includes(raw)) {
    throw new CliUsageError(`${name} must be one of ${spec.choices.join('|')}, got ${JSON.stringify(raw)}`);
  }
  return spec.parse ? spec.parse(raw, name) : raw;
}

/** Reads `args` as the table entry declares them, into one object keyed by argument name. Anything undeclared is refused. */
export function parseIntent({ path, positionals = [], options = {} }, args) {
  const command = path.join(' ');
  const flags = beforeSeparator(args).length;
  const spelled = args.map((arg, i) => {
    const bare = i < flags && arg.startsWith('--') ? options[arg.slice(2)]?.optionalValue : undefined;
    return bare !== undefined && (args[i + 1] === undefined || args[i + 1].startsWith('-')) ? `${arg}=${bare}` : arg;
  });
  let parsed;
  try {
    parsed = parseArgs({ args: spelled, options, allowPositionals: true, tokens: true });
  } catch (error) {
    // Node appends advice to its first sentence; the usage line follows, so that sentence is enough.
    throw new CliUsageError(`${command}: ${error.message.split(/\. To specify|\n/)[0]}`);
  }

  const intent = {};
  for (const { kind, name, rawName, value } of parsed.tokens) {
    if (kind !== 'option') continue;
    const spec = options[name];
    if (name in intent && !spec.multiple) throw new CliUsageError(`${command}: duplicate ${rawName}`);
    const read = value === undefined ? true : readValue(spec, value, `${command}: ${rawName}`);
    intent[name] = spec.multiple ? [...(intent[name] ?? []), read] : read;
  }
  for (const [name, spec] of Object.entries(options)) {
    if (spec.required && intent[name] === undefined) throw new CliUsageError(`${command}: --${name} is required`);
  }

  const words = parsed.positionals;
  if (words.length > positionals.length && !positionals.at(-1)?.rest) {
    throw new CliUsageError(`${command}: unexpected argument ${JSON.stringify(words[positionals.length])}`);
  }
  positionals.forEach((spec, i) => {
    const given = spec.rest && words.length > i ? words.slice(i).join(' ') : words[i];
    if (given !== undefined) intent[spec.name] = readValue(spec, given, `${command}: ${spec.name}`);
    else if (spec.required) throw new CliUsageError(`${command}: missing <${spec.name}>`);
  });
  return intent;
}

function parseInteger(value, name, minimum) {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < minimum) {
    throw new CliUsageError(`${name} requires a ${minimum === 0 ? 'non-negative' : 'positive'} safe integer`);
  }
  return number;
}

export const nonNegativeInteger = (value, name) => parseInteger(value, name, 0);
export const positiveInteger = (value, name) => parseInteger(value, name, 1);
