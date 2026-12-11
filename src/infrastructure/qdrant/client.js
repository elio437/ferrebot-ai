import { setTimeout as delay } from 'node:timers/promises';
import { KnowledgeError } from '../../domain/knowledge-errors.js';

function isTransient(status) {
  return status === 408 || status === 429 || status >= 500;
}

export function createQdrantClient(config, fetch = globalThis.fetch) {
  const headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
  if (config.QDRANT_API_KEY) headers['api-key'] = config.QDRANT_API_KEY;

  async function send(method, path, body, signal) {
    let response;
    let result;
    try {
      const timeout = AbortSignal.timeout(config.QDRANT_TIMEOUT_MS);
      response = await fetch(new URL(path, config.QDRANT_URL), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (response.ok) result = await response.json();
      else await response.body?.cancel();
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new KnowledgeError('QDRANT_RESPONSE', 'Qdrant devolvió JSON inválido');
      }
      throw new KnowledgeError('QDRANT_UNAVAILABLE', 'No se pudo completar la conexión con Qdrant');
    }
    if (!response.ok) {
      const status = response.status;
      throw new KnowledgeError(
        isTransient(status) ? 'QDRANT_UNAVAILABLE' : 'QDRANT_HTTP',
        `Qdrant devolvió HTTP ${status}`,
        { status },
      );
    }
    if (result?.status !== 'ok' || !Object.hasOwn(result, 'result')) {
      throw new KnowledgeError('QDRANT_RESPONSE', 'Qdrant devolvió un formato inesperado');
    }
    return result.result;
  }

  return {
    async request(method, path, body, { signal } = {}) {
      for (let attempt = 0; ; attempt++) {
        try {
          signal?.throwIfAborted();
          return await send(method, path, body, signal);
        } catch (error) {
          if (signal?.aborted || attempt >= config.RAG_MAX_RETRIES || error.code !== 'QDRANT_UNAVAILABLE') throw error;
          await delay(100 * (attempt + 1), undefined, { signal });
        }
      }
    },
  };
}
