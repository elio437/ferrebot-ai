import { randomUUID } from 'node:crypto';
import { observeTurn } from '../src/application/turn-metrics.js';
import { createOrderService } from '../src/application/orders.js';
import { loadChatConfig } from '../src/config/chat.js';
import { loadConfig } from '../src/config/env.js';
import { configureChat } from '../src/infrastructure/chat.js';
import { createMySqlPool } from '../src/infrastructure/mysql/connection.js';
import { createPersistence } from '../src/infrastructure/mysql/persistence.js';
import { conversations } from '../tests/fixtures/conversation-evaluations.js';

const followUpOnly = process.argv[2] === '--follow-up-only';
const quality = process.argv[2] === '--quality';
const resumeQuotes = process.argv[2] === '--quotes-follow-up';
const quotes = process.argv[2] === '--quotes' || resumeQuotes;
const quoteRegression = process.argv[2] === '--quote-regression';
const messengerFinal = process.argv[2] === '--messenger-final';
const cartRegression = process.argv[2] === '--cart-regression';
const maxRequests = followUpOnly ? 2 : (cartRegression || quoteRegression ? 8 : quotes ? 10 : 11);
const maxSpend = followUpOnly ? 0.004 : (cartRegression ? 0.012 : resumeQuotes ? 0.015 : messengerFinal ? 0.018 : 0.02);
const env = { ...process.env, MYSQL_DATABASE: 'ferrebot_test_chat', NODE_ENV: 'test',
  CHAT_PROVIDER: 'openai', EMBEDDING_PROVIDER: 'openai', CHAT_MAX_ITERATIONS: '3', CHAT_MAX_TOOL_CALLS: '2',
  CHAT_MAX_OUTPUT_TOKENS: '250', CHAT_HISTORY_MESSAGES: '6', CHAT_TURN_TIMEOUT_MS: '25000',
  OPENAI_CHAT_TIMEOUT_MS: '12000', OPENAI_CHAT_MAX_RETRIES: '0', RAG_MAX_RETRIES: '0' };
const db = loadConfig(env);
if (!['127.0.0.1', 'localhost'].includes(db.MYSQL_HOST) || db.MYSQL_PORT !== 33306
  || env.OPENAI_CHAT_MODEL !== 'gpt-6-luna' || env.OPENAI_EMBEDDING_MODEL !== 'text-embedding-3-small'
  || !env.OPENAI_API_KEY) {
  throw new Error('La evaluación requiere MySQL de pruebas local y el perfil OpenAI previsto');
}

let requests = 0;
let reserved = 0;
let estimated = 0;
async function openAiFetch(url, options) {
  const target = new URL(url);
  if (target.origin !== 'https://api.openai.com' || target.search || options.method !== 'POST'
    || !['/v1/responses', '/v1/embeddings'].includes(target.pathname)) {
    throw new Error('Destino de evaluación inválido');
  }
  const payload = JSON.parse(options.body);
  const embedding = target.pathname === '/v1/embeddings';
  if (embedding ? payload.model !== 'text-embedding-3-small' : (
    payload.model !== 'gpt-6-luna' || payload.service_tier !== 'default' || payload.max_output_tokens > 250
  )) throw new Error('Perfil de evaluación inválido');
  const maximum = ((Buffer.byteLength(options.body) + 4096) * (embedding ? 0.02 : 0.125)
    + (embedding ? 0 : payload.max_output_tokens * 0.50)) / 1e6;
  if (requests >= maxRequests || reserved + maximum > maxSpend) throw new Error('Límite de evaluación alcanzado');
  requests++;
  reserved += maximum;
  return fetch(url, { ...options, redirect: 'error' });
}

const pool = createMySqlPool(db);
const persistence = createPersistence(pool);
const chat = configureChat({ persistence, config: loadChatConfig(env), env, openAiFetch });
const identity = { channel: 'rest', externalId: `prp06-${randomUUID()}` };
try {
  if (cartRegression) {
    const [[{ activeSchema }]] = await pool.query('SELECT DATABASE() AS activeSchema');
    if (db.MYSQL_PORT !== 33306 || activeSchema !== 'ferrebot_test_chat') {
      throw new Error('Se requiere el esquema aislado ferrebot_test_chat');
    }
  }
  const qualityTurns = [
    ['¿Podrían darme más información?', /productos.*horarios.*servicios.*qué/iu],
    ['¿Qué venden?', /cemento[\s\S]*brocha[\s\S]*foco/iu, 'list_products'],
    ['De esos productos, ¿cuáles están disponibles?', /^Los 10 productos.*stock\.$/iu, 'list_products'],
    ['¿Ofrecen reparto a domicilio?', /sí.*entregas a domicilio/iu, 'search_knowledge'],
    ['Busco una herramienta para hacer perforaciones.', /taladro.*perforar/iu, ['list_products', 'search_products']],
  ];
  const quoteTurns = [
    ['¿Cuánto me sale una pintura con dos brochas?', /^(?=.*45\.00)(?=.*17\.00).*total.*62\.00/isu, 'quote_products'],
    ['¿Y si llevo dos de esa y tres brochas?', /^(?=.*90\.00)(?=.*25\.50).*total.*115\.50/isu, 'quote_products', '¿Cuánto cuesta la pintura?'],
    ['¿Y cuánto me cobrarían por llevarlo?', /^(?![\s\S]*no cuento[\s\S]*no cuento)[\s\S]*no cuento.*tarifa de envío/iu],
    ['Me interesa comprar un taladro', /taladro.*189\.00.*hay 3.*cuántos/iu, ['search_products', 'list_products']],
  ];
  const quoteRegressionTurns = [
    ['Estoy arreglando mi habitación y quiero pintar las paredes. ¿Qué me recomiendas?', /pintura[\s\S]*brocha|brocha[\s\S]*pintura/iu, 'list_products'],
    ['¿Cuánto me sale una pintura y dos brochas?', /^(?=.*45\.00)(?=.*17\.00).*total.*62\.00/isu, 'quote_products'],
    ['¿Y si mejor llevo dos pinturas y tres brochas?', /^(?=.*90\.00)(?=.*25\.50).*total.*115\.50/isu, 'quote_products'],
  ];
  const finalTurns = [
    ['¿Qué herramientas básicas recomiendas para reparar cosas en casa y cuáles vendes?', /taladro.*189\.00[\s\S]*destornilladores.*no figuran/iu, 'search_knowledge'],
    ['Si voy el domingo, ¿atienden? ¿Igual puedo dejar mi solicitud?', /no atendemos domingos[\s\S]*dejar tu solicitud.*siguiente horario hábil/iu, 'search_knowledge'],
    ['¿Cuánto cuesta el envío y en cuántos minutos llega?', /entregas a domicilio[\s\S]*tarifa ni el tiempo/iu, 'search_knowledge'],
  ];
  const cartTurns = [
    ['Agrega dos brochas de dos pulgadas a mi carrito.', /2 unidades × S\/ 8\.50 = S\/ 17\.00/u, 'update_cart'],
    ['Agrega tres destornilladores y una brocha más.', /destornilladores[\s\S]*carrito sigue igual[\s\S]*brocha/iu,
      ['search_products', 'list_products', 'update_cart']],
    ['Sí, por favor.', /S\/ 25\.50/u],
  ];
  const turns = cartRegression ? cartTurns : messengerFinal ? finalTurns : quoteRegression ? quoteRegressionTurns : quotes ? quoteTurns.slice(resumeQuotes ? 1 : 0)
    : quality ? qualityTurns : (followUpOnly ? conversations.catalog.slice(-1) : conversations.catalog);
  const mockEnv = { ...env, CHAT_PROVIDER: 'mock', EMBEDDING_PROVIDER: 'mock' };
  if (followUpOnly) {
    const mock = configureChat({ persistence, config: loadChatConfig(mockEnv), env: mockEnv });
    for (const [message] of conversations.catalog.slice(0, -1)) {
      await mock.send(identity, { messageId: randomUUID(), message });
    }
  }
  for (const [index, [message, meaning, requiredTool, previous]] of turns.entries()) {
    if (previous) {
      const mock = configureChat({ persistence, config: loadChatConfig(mockEnv), env: mockEnv });
      await mock.send(identity, { messageId: randomUUID(), message: previous });
    }
    let trace;
    const result = await observeTurn(
      () => chat.send(identity, { messageId: randomUUID(), message }),
      (value) => {
        trace = value;
        estimated += Object.values(value.usage).reduce((sum, entry) => sum + (entry.estimatedUsd ?? 0), 0);
      },
    );
    const selectedByModel = !requiredTool || (trace.catalogFallback !== true
      && [requiredTool].flat().some((name) => trace.tools.includes(name)));
    let cartVerified = true;
    if (cartRegression) {
      const scope = await persistence.resolveConversation(identity);
      const { lines, total } = await createOrderService(persistence).getCart(scope);
      const expectedQuantity = index < 2 ? 2 : 3;
      cartVerified = lines.length === 1 && lines[0].quantity === expectedQuantity && lines[0].stock === 5
        && total === (index < 2 ? '17.00' : '25.50') && (result.reply.match(/destornilladores/giu)?.length ?? 0) <= 1;
    }
    const matches = meaning.test(result.reply) && selectedByModel && cartVerified
      && (cartRegression || Boolean(requiredTool) || trace.tools.length === 0);
    console.log(JSON.stringify({ message, reply: result.reply, matches, ...trace }));
    if (!matches) {
      process.exitCode = 1;
      break;
    }
  }
  if (quotes || quoteRegression) {
    const scope = await persistence.resolveConversation(identity);
    const hasCart = Boolean(await persistence.carts.find(scope));
    console.log(JSON.stringify({ hasCart }));
    if (hasCart) process.exitCode = 1;
  }
} catch (error) {
  console.error(JSON.stringify({ error: error.code ?? 'EVALUATION_ABORTED' }));
  process.exitCode = 1;
} finally {
  await pool.end();
  console.log(JSON.stringify({ requests, reservedUSD: +reserved.toFixed(9), estimatedUSD: +estimated.toFixed(9) }));
}
