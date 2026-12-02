export function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) {
    return 0;
  }

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }

  if (normA === 0 || normB === 0) {
    return 0;
  }

  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** Sum of squares, accumulated in the same order cosineSimilarity uses, so a cosine built from it is bit-identical. */
export function squaredNorm(v) {
  let norm = 0;
  for (let i = 0; i < v.length; i += 1) {
    norm += v[i] * v[i];
  }
  return norm;
}

/**
 * cosineSimilarity with each side's squaredNorm computed once by the caller: the O(n^2) audit scan would otherwise
 * recompute both norms on every pair. Returns exactly what cosineSimilarity(a, b) returns.
 */
export function cosineWithNorms(a, normA, b, normB) {
  if (!a || !b || a.length !== b.length || a.length === 0 || normA === 0 || normB === 0) {
    return 0;
  }
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function vecToBlob(vec) {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

export function blobToVec(buf) {
  const start = buf.byteOffset;
  const end = buf.byteOffset + buf.byteLength;
  return new Float32Array(buf.buffer.slice(start, end));
}
