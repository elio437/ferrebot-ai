import OpenAI from 'openai';
import { validateVectors } from '../../application/embeddings.js';
import { measureTurn, turnUsage } from '../../application/turn-metrics.js';
import { KnowledgeError } from '../../domain/knowledge-errors.js';

export function createOpenAiEmbeddings(config, profile, { fetch } = {}) {
  if (!config.OPENAI_API_KEY) {
    throw new KnowledgeError('OPENAI_CONFIG', 'Configura OPENAI_API_KEY para usar embeddings de OpenAI');
  }
  const client = new OpenAI({
    apiKey: config.OPENAI_API_KEY,
    baseURL: 'https://api.openai.com/v1',
    maxRetries: config.RAG_MAX_RETRIES,
    timeout: config.OPENAI_EMBEDDING_TIMEOUT_MS,
    logLevel: 'off',
    fetch,
  });
  return {
    profile,
    async embed(texts, { signal } = {}) {
      let response;
      try {
        response = await measureTurn('embeddings', () => client.embeddings.create({
          model: profile.model,
          input: texts,
          dimensions: profile.dimensions,
          encoding_format: 'float',
        }, { signal }));
        turnUsage('embeddings', profile.model, response.usage);
      } catch (error) {
        const status = error.status;
        if (status === 401 || status === 403) {
          throw new KnowledgeError('OPENAI_AUTH', 'OpenAI rechazó las credenciales o permisos', { status });
        }
        throw new KnowledgeError('OPENAI_REQUEST', 'Falló la solicitud de embeddings de OpenAI', { status });
      }
      if (response?.model !== profile.model || !Array.isArray(response.data)) {
        throw new KnowledgeError('EMBEDDING_RESPONSE', 'OpenAI devolvió un modelo o formato inesperado');
      }
      const sorted = [...response.data].sort((a, b) => a?.index - b?.index);
      if (sorted.some((row, index) => row?.index !== index)) {
        throw new KnowledgeError('EMBEDDING_RESPONSE', 'OpenAI devolvió índices de embeddings inválidos');
      }
      return validateVectors(sorted.map(({ embedding }) => embedding), texts.length, profile.dimensions);
    },
  };
}
