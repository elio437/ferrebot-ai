import { createHash } from 'node:crypto';
import { z } from 'zod';
import { FAQ_CATEGORIES, FAQ_SOURCE, FAQs } from '../domain/faq.js';
import { KnowledgeError } from '../domain/knowledge-errors.js';
import { isDenseVector, validateVectors } from './embeddings.js';
import { measureTurn } from './turn-metrics.js';

const catalog = FAQs.map(({ id, ...faq }) => {
  const content = { ...faq, source: FAQ_SOURCE };
  const fingerprint = createHash('sha256').update(JSON.stringify(content)).digest('hex');
  return { id, payload: { ...content, fingerprint } };
});
const byId = new Map(catalog.map((entry) => [entry.id, entry]));
const ids = [...byId.keys()];
const searchSchema = z.object({
  query: z.string().trim().min(2).max(1000),
  category: z.enum(FAQ_CATEGORIES).optional(),
  topK: z.number().int().min(1).max(20).optional(),
  threshold: z.number().min(0).max(1).optional(),
}).strict();

function matchPayload(point, expected) {
  return Object.entries(expected.payload).every(([key, value]) => point?.payload?.[key] === value);
}

function matchEntry(point, expected, dimensions) {
  return matchPayload(point, expected) && isDenseVector(point.vector, dimensions);
}

export async function validateKnowledge(repository) {
  await repository.checkCompatibility();
  const [points, count] = await Promise.all([repository.getPoints(ids), repository.count()]);
  const current = new Map(points.map((point) => [point.id, point]));
  if (count !== catalog.length || catalog.some((entry) => (
    !matchEntry(current.get(entry.id), entry, repository.profile.dimensions)
  ))) {
    throw new KnowledgeError('RAG_INDEX_INCOMPLETE', 'La colección no coincide con el catálogo de FAQ');
  }
  return { count, ids };
}

export function createKnowledgeService({ embeddings, repository, topK, threshold }) {
  const { profile } = repository;
  if (!Object.entries(profile).every(([key, value]) => embeddings.profile?.[key] === value)) {
    throw new KnowledgeError('RAG_CONFIG', 'El perfil de embeddings no coincide con la colección');
  }
  return {
    async index() {
      await repository.ensureCollection();
      const points = await repository.getPoints(ids);
      if (points.some(({ payload }) => payload?.source !== FAQ_SOURCE)) {
        throw new KnowledgeError('RAG_INDEX_CONFLICT', 'Existen IDs reservados con un origen distinto');
      }
      const current = new Map(points.map((point) => [point.id, point]));
      const changed = catalog.filter((entry) => (
        !matchEntry(current.get(entry.id), entry, profile.dimensions)
      ));
      if (changed.length) {
        const texts = changed.map(({ payload }) => `${payload.question}\n${payload.answer}`);
        const vectors = validateVectors(await embeddings.embed(texts), texts.length, profile.dimensions);
        await repository.upsert(changed.map((entry, index) => ({ ...entry, vector: vectors[index] })));
      }
      return { indexed: changed.length, unchanged: catalog.length - changed.length };
    },

    async search(input, { signal } = {}) {
      const parsed = searchSchema.safeParse(input);
      if (!parsed.success) throw new KnowledgeError('RAG_QUERY_INVALID', 'Consulta de conocimiento inválida');
      const { query, category, topK: limit = topK, threshold: minimum = threshold } = parsed.data;
      await measureTurn('qdrant', () => repository.checkCompatibility({ signal }));
      const [vector] = validateVectors(await embeddings.embed([query], { signal }), 1, profile.dimensions);
      const points = await measureTurn('qdrant', () => repository.query(vector, {
        category, topK: limit, threshold: minimum, ...(signal ? { signal } : {}),
      }));
      return points.map((point) => {
        const expected = byId.get(point.id);
        if (!expected || !matchPayload(point, expected) || !Number.isFinite(point.score)) {
          throw new KnowledgeError('RAG_INDEX_INCOMPLETE', 'Qdrant devolvió una FAQ incompatible');
        }
        const { category, question, answer, source } = point.payload;
        return { id: point.id, category, question, answer, source, score: point.score };
      });
    },
  };
}
