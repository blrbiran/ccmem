function stripFences(raw) {
  return String(raw ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
}

function tryParseJson(raw) {
  try {
    return JSON.parse(stripFences(raw));
  } catch {
    return null;
  }
}

// Only claude -p wraps its answer in a result envelope. Codex and OMP backends
// hand back the model's own text (claude-p.mjs readResult), which passes through
// here unchanged, so this stays safe to apply to every backend's output.
function unwrapClaudeEnvelope(parsed) {
  let value = parsed;

  if (value && typeof value === 'object' && value.structured_output != null) {
    value = value.structured_output;
  }

  if (value && typeof value === 'object' && value.type === 'result') {
    if (value.structured_output != null) {
      return value.structured_output;
    }
    if (typeof value.result === 'string') {
      return tryParseJson(value.result);
    }
    return value.result ?? null;
  }

  return value;
}

// Models sometimes return an item's content as the JSON text of an object,
// e.g. '{"content":"Only clean up X"}'. Storing that shape verbatim puts raw
// JSON into memory (spec A5), so take the inner string instead. Every path that takes a memory's text from a model uses it.
export function unwrapJsonStringContent(value) {
  const text = String(value ?? '');
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) {
    return text;
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.content === 'string') {
      return parsed.content;
    }
  } catch {}
  return text;
}

// A memory id as a model writes it: 123 or "m123"/"123". Anything else is no id.
function memoryIdOf(value) {
  if (Number.isSafeInteger(value) && value > 0) {
    return value;
  }
  const match = typeof value === 'string' ? /^\s*m?(\d+)\s*$/i.exec(value) : null;
  const id = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function normalizeSynthesizedArray(parsed, { skipTruncate = false, maxContentChars = 500 } = {}) {
  const normalized = Array.isArray(parsed)
    ? parsed
    : (parsed && typeof parsed === 'object' && Array.isArray(parsed.synthesized) ? parsed.synthesized : []);

  return normalized
    .map((item) => {
      const temporalType = ['permanent', 'temporary', 'time-bound'].includes(item?.temporal_type)
        ? item.temporal_type
        : null;
      // Summary fields are kept whole: a silent cut here would store a fragment
      // nobody can tell was cut (spec A2).
      const investigated = item?.investigated == null ? null : String(item.investigated).trim();
      const learned = item?.learned == null ? null : String(item.learned).trim();
      const completed = item?.completed == null ? null : String(item.completed).trim();
      const nextSteps = item?.next_steps == null ? null : String(item.next_steps).trim();
      const content = unwrapJsonStringContent(item?.content);
      // Write-time convergence (spec 2026-12-18 §3.1): the model may name a shown memory this item restates or replaces.
      // Only well-formed ids are kept; whether the id was shown is the caller's check.
      const sameAs = memoryIdOf(item?.same_as);
      const replaces = memoryIdOf(item?.replaces);
      const kind = ['refine', 'contradict'].includes(item?.kind) ? item.kind : null;

      return {
        content: skipTruncate ? content : content.slice(0, maxContentChars),
        type: ['rule', 'fact', 'episode'].includes(item?.type) ? item.type : 'fact',
        scope: item?.scope === 'global' ? 'global' : 'project',
        tags: Array.isArray(item?.tags) ? item.tags.slice(0, 10).map((tag) => String(tag)) : [],
        source_ids: Array.isArray(item?.source_ids) ? item.source_ids.filter(Number.isInteger) : [],
        output_type: ['rule', 'consolidated'].includes(item?.output_type) ? item.output_type : 'consolidated',
        ...(investigated ? { investigated } : {}),
        ...(learned ? { learned } : {}),
        ...(completed ? { completed } : {}),
        ...(nextSteps ? { next_steps: nextSteps } : {}),
        ...(temporalType ? { temporal_type: temporalType } : {}),
        // #568: the model's day count for a time-bound item; summarize-pending passes it on and insertMemory clamps it.
        ...(Number.isInteger(item?.expires_in_days) ? { expires_in_days: item.expires_in_days } : {}),
        ...(sameAs !== null ? { same_as: sameAs } : {}),
        ...(replaces !== null ? { replaces } : {}),
        ...(kind ? { kind } : {})
      };
    })
    .map((item) => ({ ...item, content: item.content.trim() }))
    .filter((item) => item.content.length > 0);
}

export function parseRawLlmOutput(raw) {
  const parsed = tryParseJson(raw);
  if (parsed == null) {
    return null;
  }
  return unwrapClaudeEnvelope(parsed);
}

export function parseLlmJson(raw, options = {}) {
  const parsed = parseRawLlmOutput(raw);
  if (parsed == null) {
    return [];
  }
  return normalizeSynthesizedArray(parsed, options);
}
