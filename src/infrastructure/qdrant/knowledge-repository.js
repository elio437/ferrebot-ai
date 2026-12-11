import { FAQ_SOURCE } from '../../domain/faq.js';
import { KnowledgeError } from '../../domain/knowledge-errors.js';

const distance = 'Cosine';
const schemaVersion = 1;

export function createKnowledgeRepository({ client, prefix, profile }) {
  const collection = `${prefix}_${profile.provider}`;
  const path = `/collections/${encodeURIComponent(collection)}`;
  const metadata = { schema: schemaVersion, ...profile };

  async function checkCompatibility({ signal } = {}) {
    const info = await client.request('GET', path, undefined, { signal });
    const config = info?.config;
    const vectors = config?.params?.vectors;
    const actualMetadata = config?.metadata?.ferrebot_faq;
    if (vectors?.size !== profile.dimensions || vectors?.distance !== distance
      || !Object.entries(metadata).every(([key, value]) => actualMetadata?.[key] === value)) {
      throw new KnowledgeError(
        'QDRANT_INCOMPATIBLE',
        `La colección ${collection} no es compatible. Configura otro RAG_COLLECTION_PREFIX`,
      );
    }
  }

  return {
    collection,
    profile,
    checkCompatibility,

    async ensureCollection() {
      try {
        await checkCompatibility();
        return { created: false };
      } catch (error) {
        if (error.code !== 'QDRANT_HTTP' || error.status !== 404) throw error;
      }
      let created;
      try {
        created = await client.request('PUT', path, {
          vectors: { size: profile.dimensions, distance },
          metadata: { ferrebot_faq: metadata },
        });
      } catch (error) {
        if (error.code !== 'QDRANT_HTTP' || error.status !== 409) throw error;
        created = false;
      }
      await checkCompatibility();
      return { created: created === true };
    },

    async getPoints(ids) {
      const points = await client.request('POST', `${path}/points`, {
        ids, with_payload: true, with_vector: true,
      });
      if (!Array.isArray(points)) {
        throw new KnowledgeError('QDRANT_RESPONSE', 'Qdrant devolvió una lista de puntos inválida');
      }
      return points;
    },

    async count() {
      const result = await client.request('POST', `${path}/points/count`, { exact: true });
      if (!Number.isSafeInteger(result?.count) || result.count < 0) {
        throw new KnowledgeError('QDRANT_RESPONSE', 'Qdrant devolvió un recuento inválido');
      }
      return result.count;
    },

    async upsert(points) {
      const result = await client.request('PUT', `${path}/points?wait=true`, { points });
      if (result?.status !== 'completed') {
        throw new KnowledgeError('QDRANT_RESPONSE', 'Qdrant no confirmó la indexación');
      }
    },

    async query(vector, { topK, threshold, category, signal }) {
      const must = [{ key: 'source', match: { value: FAQ_SOURCE } }];
      if (category) must.push({ key: 'category', match: { value: category } });
      const result = await client.request('POST', `${path}/points/query`, {
        query: vector,
        limit: topK,
        score_threshold: threshold,
        filter: { must },
        with_payload: true,
        with_vector: false,
      }, { signal });
      if (!Array.isArray(result?.points)) {
        throw new KnowledgeError('QDRANT_RESPONSE', 'Qdrant devolvió una búsqueda inválida');
      }
      return result.points;
    },
  };
}
