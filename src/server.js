import { createApp } from './app.js';
import { loadConfig } from './config/env.js';
import { loadChatConfig } from './config/chat.js';
import { loadMessengerConfig } from './config/messenger.js';
import { createLogger } from './config/logger.js';
import { createMessengerProcessor, startMessengerWorker } from './application/messenger.js';
import { configureChat } from './infrastructure/chat.js';
import { createMySqlPool } from './infrastructure/mysql/connection.js';
import { createPersistence } from './infrastructure/mysql/persistence.js';
import { createMessengerQueue } from './infrastructure/mysql/messenger.js';
import { checkMySql } from './infrastructure/mysql/readiness.js';
import { checkQdrant } from './infrastructure/qdrant/readiness.js';
import { createMetaSender } from './infrastructure/meta/send.js';
import { createWebhookApp } from './interfaces/http/webhook.js';

function start() {
  let config;
  let chatConfig;
  let messengerConfig;
  try {
    config = loadConfig();
    chatConfig = loadChatConfig();
    messengerConfig = loadMessengerConfig(process.env, config.PORT);
  } catch (error) {
    createLogger().fatal({ reason: error.message }, 'startup configuration rejected');
    process.exitCode = 1;
    return;
  }

  const logger = createLogger(config.LOG_LEVEL);
  const pool = createMySqlPool(config);
  const chat = configureChat({ persistence: createPersistence(pool), config: chatConfig });
  const app = createApp({
    config,
    logger,
    chat: { service: chat, tokens: chatConfig.CHAT_REST_TOKENS },
    checks: {
      mysql: () => checkMySql(config),
      qdrant: () => checkQdrant(config),
    },
  });
  const server = app.listen(config.PORT, config.HOST, () => {
    logger.info({ port: config.PORT }, 'API listening');
  });
  const queue = createMessengerQueue(pool);
  const webhook = createWebhookApp({ config: messengerConfig, queue, logger })
    .listen(messengerConfig.META_WEBHOOK_PORT, config.HOST, () => {
      logger.info({ port: messengerConfig.META_WEBHOOK_PORT, enabled: messengerConfig.MESSENGER_ENABLED },
        'Messenger webhook listener started');
    });
  const stopWorker = messengerConfig.MESSENGER_ENABLED ? startMessengerWorker(createMessengerProcessor({
    pageId: messengerConfig.META_PAGE_ID, queue, chat, sender: createMetaSender(messengerConfig), logger,
  }), logger) : async () => {};

  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    const closed = [server, webhook].map((listener) => new Promise((resolve) => listener.close(resolve)));
    void Promise.all([...closed, stopWorker()]).then(() => pool.end()).catch(() => { process.exitCode = 1; });
  }
  for (const listener of [server, webhook]) {
    listener.on('error', (error) => {
      logger.fatal({ code: error.code }, 'HTTP server failed');
      process.exitCode = 1;
      stop();
    });
  }
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, stop);
  }
}

start();
