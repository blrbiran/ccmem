import { commandsUnder } from './registry.mjs';

const verbsUnder = (group) => [...new Set(commandsUnder(group).map((entry) => entry.path[group.length]))];

const placeholder = (spec) => (spec.choices ? `<${spec.choices.join('|')}>` : spec.value);

function positionalText({ name, required, rest, choices }) {
  const text = `${choices ? choices.join('|') : name}${rest ? '...' : ''}`;
  return required ? `<${text}>` : `[${text}]`;
}

function optionText([name, spec]) {
  const value = spec.type === 'boolean' ? '' : ` ${spec.optionalValue === undefined ? placeholder(spec) : `[${placeholder(spec)}]`}`;
  return `--${name}${value}`;
}

/** The shortest call the command accepts. */
const callText = ({ path, positionals = [], options = {} }) =>
  [...path, ...positionals.map(positionalText), ...Object.entries(options).filter(([, spec]) => spec.required).map(optionText)].join(' ');

/** What one call of the command looks like, from its entry. */
export function usageLine(entry) {
  if (entry.usage) return entry.usage;
  // `ccmem install` runs by itself and is also the group of `ccmem install codex`.
  const verbs = verbsUnder(entry.path);
  const optional = Object.entries(entry.options ?? {}).filter(([, spec]) => !spec.required).map((option) => `[${optionText(option)}]`);
  return ['ccmem', callText(entry), ...(verbs.length ? [`[${verbs.join('|')}]`] : []), ...optional].join(' ');
}

export function groupUsageLine(group) {
  if (group.length === 0) return 'ccmem <command> [options]';
  return `ccmem ${group.join(' ')} <${verbsUnder(group).join('|')}>`;
}

function columns(rows) {
  const width = Math.max(...rows.map(([left]) => left.length));
  return rows.map(([left, right]) => `  ${left.padEnd(width)}   ${right}`.trimEnd() + '\n').join('');
}

export function commandPage(entry) {
  const options = Object.entries(entry.options ?? {}).map((option) => [optionText(option), option[1].help ?? '']);
  return `Usage: ${usageLine(entry)}\n\n${entry.summary}\n${options.length ? `\nOptions:\n${columns(options)}` : ''}${commandList(entry.path)}`;
}

function commandList(group) {
  const commands = commandsUnder(group).map((entry) => [callText(entry), entry.summary]);
  return commands.length ? `\nCommands:\n${columns(commands)}` : '';
}

/** The commands of a group, or all of them. Orca reads the top page to learn whether `orca-outcome` exists (spec R6). */
export function groupPage(group) {
  return `Usage: ${groupUsageLine(group)}\n${commandList(group)}`
    + '\nRun `ccmem <command> --help` for its options.\n'
    + (group.length ? '' : '\nSomething not working? Run `ccmem admin diagnose` first: it checks the database, the daemon, the agent installs and hook coverage.\n');
}
