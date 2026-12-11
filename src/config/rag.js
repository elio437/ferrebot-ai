import { z } from 'zod';
import { KnowledgeError } from '../domain/knowledge-errors.js';
import { qdrantUrlSchema } from './env.js';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  EMBEDDING_PROVIDER: z.enum(['openai', 'mock']).default('openai'),
  OPENAI_API_KEY: z.string().trim().optional(),
  OPENAI_EMBEDDING_MODEL: z.enum(['text-embedding-3-small', 'text-embedding-3-large'])
    .default('text-embedding-3-small'),
  OPENAI_EMBEDDING_DIMENSIONS: z.coerce.number().int().min(1).max(3072).default(1536),
  OPENAI_EMBEDDING_TIMEOUT_MS: z.coerce.number().int().min(100).max(60000).default(10000),
  QDRANT_URL: qdrantUrlSchema,
  QDRANT_API_KEY: z.string().trim().optional(),
  QDRANT_TIMEOUT_MS: z.coerce.number().int().min(100).max(30000).default(2500),
  RAG_COLLECTION_PREFIX: z.string().regex(/^[a-z][a-z0-9_]{0,47}$/).default('ferrebot_faq'),
  RAG_TOP_K: z.coerce.number().int().min(1).max(20).default(3),
  RAG_SCORE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.35),
  RAG_MAX_RETRIES: z.coerce.number().int().min(0).max(2).default(1),
});

export function loadRagConfig(env = process.env) {
  const result = schema.safeParse(env);
  if (!result.success) {
    const fields = [...new Set(result.error.issues.map(({ path }) => path[0]))];
    throw new KnowledgeError('RAG_CONFIG', `Configuración RAG inválida en ${fields.join(', ')}`);
  }
  const config = result.data;
  if (config.EMBEDDING_PROVIDER === 'mock' && config.NODE_ENV === 'production') {
    throw new KnowledgeError('RAG_CONFIG', 'El proveedor mock requiere un entorno de desarrollo o pruebas');
  }
  if (config.OPENAI_EMBEDDING_MODEL === 'text-embedding-3-small'
      && config.OPENAI_EMBEDDING_DIMENSIONS > 1536) {
    throw new KnowledgeError('RAG_CONFIG', 'text-embedding-3-small admite como máximo 1536 dimensiones');
  }
  return config;
}
