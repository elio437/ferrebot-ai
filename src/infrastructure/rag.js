import { embeddingProfile } from '../application/embeddings.js';
import { createKnowledgeService } from '../application/knowledge.js';
import { createMockEmbeddings } from './embeddings/mock.js';
import { createOpenAiEmbeddings } from './openai/embeddings.js';
import { createQdrantClient } from './qdrant/client.js';
import { createKnowledgeRepository } from './qdrant/knowledge-repository.js';

export function configureKnowledge(config, { openAiFetch } = {}) {
  const profile = embeddingProfile(config);
  const repository = createKnowledgeRepository({
    client: createQdrantClient(config),
    prefix: config.RAG_COLLECTION_PREFIX,
    profile,
  });
  return {
    repository,
    service() {
      const embeddings = profile.provider === 'openai'
        ? createOpenAiEmbeddings(config, profile, { fetch: openAiFetch })
        : createMockEmbeddings(profile);
      return createKnowledgeService({
        embeddings, repository, topK: config.RAG_TOP_K, threshold: config.RAG_SCORE_THRESHOLD,
      });
    },
  };
}
