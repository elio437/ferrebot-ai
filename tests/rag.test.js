import { describe, expect, it, vi } from 'vitest';
import { embeddingProfile } from '../src/application/embeddings.js';
import { createKnowledgeService } from '../src/application/knowledge.js';
import { loadRagConfig } from '../src/config/rag.js';
import { FAQ_SOURCE, FAQs } from '../src/domain/faq.js';
import { createMockEmbeddings } from '../src/infrastructure/embeddings/mock.js';
import { createOpenAiEmbeddings } from '../src/infrastructure/openai/embeddings.js';
import { createQdrantClient } from '../src/infrastructure/qdrant/client.js';
import { configureKnowledge } from '../src/infrastructure/rag.js';

const mockProfile = embeddingProfile(loadRagConfig({ EMBEDDING_PROVIDER: 'mock' }));
const configOpenAi = {
  OPENAI_API_KEY: 'test-key-not-used-over-network',
  OPENAI_EMBEDDING_DIMENSIONS: '2',
  RAG_MAX_RETRIES: '0',
};

function sdkWithTransport(fetch, overrides = {}) {
  const config = loadRagConfig({ ...configOpenAi, ...overrides });
  return createOpenAiEmbeddings(config, embeddingProfile(config), { fetch });
}

describe('proveedores de embeddings', () => {
  it('identifica el mock explícito y genera los mismos vectores normalizados localmente', async () => {
    const embeddings = createMockEmbeddings(mockProfile);
    const [first, normalized, other] = await embeddings.embed(['Látex frío', 'latex frio', 'tubería']);
    expect(first).toEqual(normalized);
    expect(first).not.toEqual(other);
    expect(first).toHaveLength(256);
    expect(Math.hypot(...first)).toBeCloseTo(1);
  });

  it('rechaza mock en producción y una dimensión fuera del rango configurado', () => {
    expect(() => loadRagConfig({ NODE_ENV: 'production', EMBEDDING_PROVIDER: 'mock' }))
      .toThrowError(expect.objectContaining({ code: 'RAG_CONFIG' }));
    expect(() => loadRagConfig({ OPENAI_EMBEDDING_DIMENSIONS: '1537' }))
      .toThrow('1536');
  });

  it('presenta un error de configuración de OpenAI sin clave y sin fallback', () => {
    const config = loadRagConfig({ EMBEDDING_PROVIDER: 'openai', OPENAI_API_KEY: '' });
    const runtime = configureKnowledge(config);
    expect(runtime.repository.collection).toBe('ferrebot_faq_openai');
    expect(() => runtime.service()).toThrowError(expect.objectContaining({
      code: 'OPENAI_CONFIG', message: expect.stringContaining('OPENAI_API_KEY'),
    }));
  });

  it('verifica el contrato del SDK oficial con un transporte simulado', async () => {
    const transport = vi.fn(async (url, init) => {
      expect(String(url)).toBe('https://api.openai.com/v1/embeddings');
      expect(init.method).toBe('POST');
      expect(new Headers(init.headers).get('Authorization')).toBe(`Bearer ${configOpenAi.OPENAI_API_KEY}`);
      expect(JSON.parse(init.body)).toEqual({
        model: 'text-embedding-3-small', input: ['uno', 'dos'], dimensions: 2, encoding_format: 'float',
      });
      return Response.json({
        model: 'text-embedding-3-small',
        data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }],
      });
    });
    expect(await sdkWithTransport(transport).embed(['uno', 'dos'])).toEqual([[1, 0], [0, 1]]);
    expect(transport).toHaveBeenCalledOnce();
  });

  it.each([
    ['modelo inesperado', { model: 'otro', data: [{ index: 0, embedding: [1, 0] }] }],
    ['dimensión inesperada', { model: 'text-embedding-3-small', data: [{ index: 0, embedding: [1] }] }],
    ['índice inesperado', { model: 'text-embedding-3-small', data: [{ index: 2, embedding: [1, 0] }] }],
    ['vector nulo', { model: 'text-embedding-3-small', data: [{ index: 0, embedding: [0, 0] }] }],
  ])('rechaza una respuesta simulada de OpenAI con %s', async (_, body) => {
    const transport = vi.fn(async () => Response.json(body));
    await expect(sdkWithTransport(transport).embed(['uno'])).rejects.toMatchObject({ code: 'EMBEDDING_RESPONSE' });
    expect(transport).toHaveBeenCalledOnce();
  });

  it('propaga rechazo de autenticación simulado sin reintento ni cuerpo externo', async () => {
    const transport = vi.fn(async () => Response.json({ error: { message: 'detalle privado' } }, { status: 401 }));
    const adapter = sdkWithTransport(transport, { RAG_MAX_RETRIES: '1' });
    await expect(adapter.embed(['uno'])).rejects.toMatchObject({
      code: 'OPENAI_AUTH', status: 401, message: 'OpenAI rechazó las credenciales o permisos',
    });
    expect(transport).toHaveBeenCalledOnce();
  });

  it('limita los reintentos del SDK ante un fallo transitorio simulado', async () => {
    const transport = vi.fn(async () => Response.json({ error: { message: 'transitorio' } }, {
      status: 503, headers: { 'retry-after-ms': '10' },
    }));
    const adapter = sdkWithTransport(transport, { RAG_MAX_RETRIES: '1' });
    await expect(adapter.embed(['uno'])).rejects.toMatchObject({ code: 'OPENAI_REQUEST', status: 503 });
    expect(transport).toHaveBeenCalledTimes(2);
  });
});

describe('cliente Qdrant', () => {
  it('reintenta un fallo HTTP transitorio con señal de timeout en cada intento', async () => {
    const transport = vi.fn()
      .mockResolvedValueOnce(Response.json({ status: 'backend error' }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ status: 'ok', result: ['dato'] }));
    const client = createQdrantClient(loadRagConfig({ RAG_MAX_RETRIES: '1' }), transport);
    expect(await client.request('GET', '/collections')).toEqual(['dato']);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(transport.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    expect(transport.mock.calls[1][1].signal).not.toBe(transport.mock.calls[0][1].signal);
  });

  it('reporta timeout y no reintenta indiscriminadamente', async () => {
    const transport = vi.fn((url, { signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    const client = createQdrantClient(loadRagConfig({ QDRANT_TIMEOUT_MS: '100', RAG_MAX_RETRIES: '0' }), transport);
    await expect(client.request('GET', '/collections')).rejects.toMatchObject({ code: 'QDRANT_UNAVAILABLE' });
    expect(transport).toHaveBeenCalledOnce();
  });

  it('rechaza 403 sin reintento y JSON inválido sin tratarlo como resultado vacío', async () => {
    const transport = vi.fn().mockResolvedValueOnce(new Response('no', { status: 403 }))
      .mockResolvedValueOnce(new Response('no es JSON'));
    const client = createQdrantClient(loadRagConfig({}), transport);
    await expect(client.request('GET', '/collections')).rejects.toMatchObject({ code: 'QDRANT_HTTP', status: 403 });
    await expect(client.request('GET', '/collections')).rejects.toMatchObject({ code: 'QDRANT_RESPONSE' });
    expect(transport).toHaveBeenCalledTimes(2);
  });
});

describe('servicio de conocimiento', () => {
  function fixture() {
    const embeddings = createMockEmbeddings(mockProfile);
    vi.spyOn(embeddings, 'embed');
    const repository = {
      profile: mockProfile,
      ensureCollection: vi.fn(),
      getPoints: vi.fn().mockResolvedValue([]),
      upsert: vi.fn(),
      checkCompatibility: vi.fn(),
      query: vi.fn().mockResolvedValue([]),
    };
    const service = createKnowledgeService({ embeddings, repository, topK: 3, threshold: 0.35 });
    return { service, embeddings, repository };
  }

  it('genera solo vectores faltantes o con un contenido que haya cambiado', async () => {
    const { service, embeddings, repository } = fixture();
    expect(await service.index()).toEqual({ indexed: 11, unchanged: 0 });
    const [firstBatch] = repository.upsert.mock.calls[0];
    expect(firstBatch.map(({ id }) => id)).toEqual(FAQs.map(({ id }) => id));
    repository.getPoints.mockResolvedValue(firstBatch);
    expect(await service.index()).toEqual({ indexed: 0, unchanged: 11 });
    expect(embeddings.embed).toHaveBeenCalledOnce();

    const [stale, ...unchanged] = firstBatch;
    repository.getPoints.mockResolvedValue([
      { ...stale, payload: { ...stale.payload, fingerprint: 'desactualizada' } }, ...unchanged,
    ]);
    expect(await service.index()).toEqual({ indexed: 1, unchanged: 10 });
    expect(repository.upsert).toHaveBeenLastCalledWith([stale]);
  });

  it('protege puntos con el mismo ID y otro origen', async () => {
    const { service, embeddings, repository } = fixture();
    repository.getPoints.mockResolvedValue([{ id: 1, payload: { source: 'otro origen' } }]);
    await expect(service.index()).rejects.toMatchObject({ code: 'RAG_INDEX_CONFLICT' });
    expect(embeddings.embed).not.toHaveBeenCalled();
    expect(repository.upsert).not.toHaveBeenCalled();
  });

  it('devuelve resultados vacíos solo tras ejecutar la búsqueda y valida sus argumentos', async () => {
    const { service, repository } = fixture();
    expect(await service.search({ query: 'sin coincidencias', category: 'productos' })).toEqual([]);
    expect(repository.query).toHaveBeenCalledWith(expect.any(Array), {
      topK: 3, threshold: 0.35, category: 'productos',
    });
    await expect(service.search({ query: 'sin coincidencias', category: 'otro' }))
      .rejects.toMatchObject({ code: 'RAG_QUERY_INVALID' });
    expect(repository.query).toHaveBeenCalledOnce();
  });

  it('no combina perfiles y no genera embeddings si el repositorio falla', async () => {
    const { service, embeddings, repository } = fixture();
    const misconfigured = { ...repository, profile: embeddingProfile(loadRagConfig({})) };
    expect(() => createKnowledgeService({ embeddings, repository: misconfigured, topK: 3, threshold: 0.35 }))
      .toThrowError(expect.objectContaining({ code: 'RAG_CONFIG' }));
    repository.checkCompatibility.mockRejectedValue(new Error('repositorio caído'));
    await expect(service.search({ query: 'horarios' })).rejects.toThrow('repositorio caído');
    expect(embeddings.embed).not.toHaveBeenCalled();
  });

  it('preserva el origen y la puntuación de las FAQ encontradas', async () => {
    const { service, repository } = fixture();
    await service.index();
    const [[firstBatch]] = repository.upsert.mock.calls;
    repository.query.mockResolvedValue([{ ...firstBatch[0], score: 0.75 }]);
    expect(await service.search({ query: 'fierro' })).toEqual([{ ...FAQs[0], source: FAQ_SOURCE, score: 0.75 }]);
  });
});
