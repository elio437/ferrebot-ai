import { validateKnowledge } from '../src/application/knowledge.js';
import { loadRagConfig } from '../src/config/rag.js';
import { KnowledgeError } from '../src/domain/knowledge-errors.js';
import { configureKnowledge } from '../src/infrastructure/rag.js';

try {
  const [command, ...args] = process.argv.slice(2);
  const { repository, service } = configureKnowledge(loadRagConfig());
  const operations = new Map([
    ['prepare', () => repository.ensureCollection()],
    ['validate', () => validateKnowledge(repository)],
    ['index', () => service().index()],
    ['search', async () => ({ results: await service().search({ query: args.join(' ') }) })],
  ]);
  if (!operations.has(command)) {
    throw new KnowledgeError('RAG_COMMAND', 'Comando de conocimiento inválido');
  }
  const result = await operations.get(command)();
  console.log(JSON.stringify({ collection: repository.collection, ...repository.profile, ...result }));
} catch (error) {
  console.error(error instanceof KnowledgeError ? `${error.code}: ${error.message}` : 'Falló la operación RAG');
  process.exitCode = 1;
}
