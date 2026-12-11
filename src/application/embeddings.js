import { KnowledgeError } from '../domain/knowledge-errors.js';

// Contrato de un proveedor: { profile: { provider, model, dimensions }, embed(texts) }.
// embed devuelve un vector por texto, en el orden de entrada.
export function embeddingProfile(config) {
  if (config.EMBEDDING_PROVIDER === 'mock') {
    return { provider: 'mock', model: 'lexical-hash-v1', dimensions: 256 };
  }
  return {
    provider: 'openai',
    model: config.OPENAI_EMBEDDING_MODEL,
    dimensions: config.OPENAI_EMBEDDING_DIMENSIONS,
  };
}

export function isDenseVector(vector, dimensions) {
  return Array.isArray(vector) && vector.length === dimensions
    && vector.every(Number.isFinite) && vector.some((value) => value !== 0);
}

export function validateVectors(vectors, count, dimensions) {
  const valid = Array.isArray(vectors) && vectors.length === count
    && vectors.every((vector) => isDenseVector(vector, dimensions));
  if (!valid) throw new KnowledgeError('EMBEDDING_RESPONSE', 'Los vectores no cumplen el contrato');
  return vectors;
}
