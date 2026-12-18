import test from 'node:test';
import assert from 'node:assert/strict';

import { QUERY_TEXT_MAX_CHARS, retrievalQueryText } from '../../scripts/lib/retrieval.mjs';

// #699: a long paste used to push the actual ask out of the 2000-char head the FTS, LIKE and embedding paths read.
// The budget is unchanged; a longer prompt keeps its head and its tail instead of the head alone.
test('a prompt within the budget is retrieved by exactly its own text', () => {
  const prompt = 'x'.repeat(QUERY_TEXT_MAX_CHARS);
  assert.equal(retrievalQueryText(prompt), prompt);
  assert.equal(retrievalQueryText(undefined), '');
});

test('a longer prompt keeps the opening request and the closing ask within the same budget', () => {
  const prompt = `please look at this log\n${'noise line\n'.repeat(500)}fix QUOKKA_RELEASE_TAG now`;
  const text = retrievalQueryText(prompt);
  assert.equal(text.length, QUERY_TEXT_MAX_CHARS);
  assert.ok(text.startsWith('please look at this log'));
  assert.ok(text.endsWith('fix QUOKKA_RELEASE_TAG now'), 'the ask after the paste is part of the query');
});

test('the cut never leaves half of a surrogate pair', () => {
  for (const shift of [0, 1]) {
    const prompt = `${'a'.repeat(999 + shift)}${'😀'.repeat(1500)}`;
    const text = retrievalQueryText(prompt);
    assert.ok(text.isWellFormed(), `shift ${shift}`);
    assert.ok(text.length <= QUERY_TEXT_MAX_CHARS);
  }
});
