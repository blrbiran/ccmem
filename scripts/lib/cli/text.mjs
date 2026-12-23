import { readFileSync } from 'node:fs';

/** Answers to the prompts of `promote`, `alias` and `resurrect`: stdin is read once, on the first question. */
export function createStdinLineReader() {
  let lines = null;
  let index = 0;

  return () => {
    if (!lines) {
      lines = readFileSync(0, 'utf8').split(/\r?\n/);
    }

    return (lines[index++] ?? '').trim();
  };
}

export function formatAgeDays(ts) {
  if (!ts) {
    return 'unknown';
  }

  const days = Math.max(0, Math.floor((Date.now() - ts) / 86400000));
  return `${days}d ago`;
}

export function formatLocalTimestamp(ts) {
  if (!ts) {
    return 'unknown';
  }

  const date = new Date(ts);
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');
  const sec = String(date.getSeconds()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${min}:${sec}`;
}

export function formatDurationSeconds(startedAt, completedAt) {
  if (!startedAt || !completedAt || completedAt < startedAt) {
    return 'unknown';
  }

  return String(Math.round((completedAt - startedAt) / 1000));
}
