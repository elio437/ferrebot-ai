import { once } from 'node:events';
import { createServer } from 'node:net';
import { beforeAll, describe, expect, it } from 'vitest';
import { embeddingProfile } from '../src/application/embeddings.js';
import { validateKnowledge } from '../src/application/knowledge.js';
import { loadRagConfig } from '../src/config/rag.js';
import { FAQ_SOURCE, FAQs } from '../src/domain/faq.js';
import { createQdrantClient } from '../src/infrastructure/qdrant/client.js';
import { createKnowledgeRepository } from '../src/infrastructure/qdrant/knowledge-repository.js';
import { configureKnowledge } from '../src/infrastructure/rag.js';

const config = loadRagConfig({
  ...process.env,
  NODE_ENV: 'test',
  EMBEDDING_PROVIDER: 'mock',
  RAG_COLLECTION_PREFIX: 'ferrebot_faq_test_prp003',
  RAG_TOP_K: '3',
  RAG_SCORE_THRESHOLD: '0.35',
});
const runtime = configureKnowledge(config);
const service = runtime.service();
const repository = runtime.repository;
const openAi = configureKnowledge(loadRagConfig({
  ...config, EMBEDDING_PROVIDER: 'openai', OPENAI_API_KEY: '',
  OPENAI_EMBEDDING_MODEL: 'text-embedding-3-small', OPENAI_EMBEDDING_DIMENSIONS: '1536',
})).repository;

beforeAll(async () => {
  await service.index();
  await openAi.ensureCollection();
});

describe('Qdrant real con vectores simulados', () => {
  it('almacena 11 vectores, recupera el contenido por ID y valida el catálogo', async () => {
    const included = await repository.getPoints([1, 8, 11]);
    expect(included.map(({ id }) => id).sort((a, b) => a - b)).toEqual([1, 8, 11]);
    for (const { id, payload, vector } of included) {
      const { category, question, answer } = FAQs[id - 1];
      expect(payload).toMatchObject({ category, question, answer, source: FAQ_SOURCE });
      expect(vector).toHaveLength(256);
      expect(Math.hypot(...vector)).toBeCloseTo(1);
    }
    const validation = await validateKnowledge(repository);
    expect(validation).toEqual({ count: 11, ids: FAQs.map(({ id }) => id) });
  });

  it('repite la indexación conservando IDs, contenido, vectores y recuento', async () => {
    const ids = FAQs.map(({ id }) => id);
    const before = await repository.getPoints(ids);
    expect(await service.index()).toEqual({ indexed: 0, unchanged: 11 });
    expect(await repository.getPoints(ids)).toEqual(before);
    expect(await repository.count()).toBe(11);
  });

  it('respeta top-k, orden de similitud y filtrado por categoría y fuente', async () => {
    const query = '¿Cuál es el horario de atención?';
    const results = await service.search({ query, topK: 2, threshold: 0 });
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ id: 9, source: FAQ_SOURCE });
    expect(results[0].score).toBeGreaterThanOrEqual(results[1].score);

    const filtered = await service.search({ query, category: 'horarios', topK: 3, threshold: 0 });
    expect(filtered[0].id).toBe(9);
    expect(filtered.every(({ category, source }) => category === 'horarios' && source === FAQ_SOURCE))
      .toBe(true);
  });

  it('devuelve vacío por umbral, pregunta fuera del catálogo o filtro sin coincidencia', async () => {
    const query = '¿Qué métodos de pago aceptan?';
    expect((await service.search({ query, category: 'servicios', threshold: 0.6 }))[0].id).toBe(8);
    expect(await service.search({ query, category: 'servicios', threshold: 0.99 })).toEqual([]);
    expect(await service.search({ query, category: 'horarios', threshold: 0.6 })).toEqual([]);
    expect(await service.search({ query: 'xilófono mitocondria nebulosa', threshold: 0.65 })).toEqual([]);
  });

  it('aísla los perfiles e impide reutilizar una colección con otro modelo o dimensión', async () => {
    expect(await repository.count()).toBe(11);
    expect(await openAi.count()).toBe(0);
    expect(openAi.collection).not.toBe(repository.collection);
    expect(await openAi.getPoints([1])).toEqual([]);
    await expect(validateKnowledge(openAi)).rejects.toMatchObject({ code: 'RAG_INDEX_INCOMPLETE' });

    const openAiProfile = embeddingProfile(loadRagConfig({}));
    for (const profile of [
      { ...openAiProfile, dimensions: 256 },
      { ...openAiProfile, model: 'text-embedding-3-large' },
    ]) {
      const incompatible = createKnowledgeRepository({
        client: createQdrantClient(config), prefix: config.RAG_COLLECTION_PREFIX, profile,
      });
      await expect(incompatible.ensureCollection()).rejects.toMatchObject({ code: 'QDRANT_INCOMPATIBLE' });
    }
  });

  it('distingue una conexión real fallida de una búsqueda sin resultados', async () => {
    const socket = createServer().listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const { port } = socket.address();
    await new Promise((resolve) => socket.close(resolve));
    const isolated = configureKnowledge({
      ...config, QDRANT_URL: `http://127.0.0.1:${port}`, RAG_MAX_RETRIES: 0,
    }).service();
    await expect(isolated.search({ query: 'horarios' })).rejects.toMatchObject({ code: 'QDRANT_UNAVAILABLE' });
  });
});
