import { createChatService } from '../application/chat.js';
import { loadRagConfig } from '../config/rag.js';
import { KnowledgeError } from '../domain/knowledge-errors.js';
import { mockChat } from './agent/mock.js';
import { createOpenAiChat } from './openai/chat.js';
import { configureKnowledge } from './rag.js';

export function configureChat({ persistence, config, env = process.env, openAiFetch }) {
  let provider;
  let knowledge;
  return createChatService({
    persistence, config,
    provider: () => {
      provider ??= config.CHAT_PROVIDER === 'mock' ? mockChat : createOpenAiChat(config, { fetch: openAiFetch });
      return provider;
    },
    knowledge: {
      search(input, options) {
        const rag = loadRagConfig(env);
        if (rag.EMBEDDING_PROVIDER !== config.CHAT_PROVIDER) {
          throw new KnowledgeError('RAG_CONFIG', 'Configura el mismo modo explícito para el chat y embeddings');
        }
        knowledge ??= configureKnowledge(rag, { openAiFetch }).service();
        return knowledge.search(input, options);
      },
    },
  });
}
