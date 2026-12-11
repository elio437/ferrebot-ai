import { createHash } from 'node:crypto';

function hashToken(token) {
  return createHash('sha256').update(token).digest().readUInt32LE();
}

function vectorize(text, dimensions) {
  const words = text.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '')
    .match(/[\p{L}\p{N}]+/gu) ?? [text];
  const vector = Array(dimensions).fill(0);
  for (const word of new Set(words)) {
    const hash = hashToken(word);
    vector[hash % dimensions] += hash & 0x80000000 ? -1 : 1;
  }
  const magnitude = Math.hypot(...vector);
  if (magnitude) return vector.map((value) => value / magnitude);
  vector[hashToken(text) % dimensions] = 1;
  return vector;
}

export function createMockEmbeddings(profile) {
  return {
    profile,
    async embed(texts) {
      return texts.map((text) => vectorize(text, profile.dimensions));
    },
  };
}
