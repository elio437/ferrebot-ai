import { ChatError } from '../domain/chat.js';
import { chatMessageId, MessengerError, messengerIdentity, sendWindowMs, splitMessengerText } from '../domain/messenger.js';
import { measureTurn, observeTurn, turnField } from './turn-metrics.js';

const retries = 2;
const temporaryChatErrors = new Set([
  'MYSQL_UNAVAILABLE', 'KNOWLEDGE_UNAVAILABLE', 'EMBEDDINGS_UNAVAILABLE',
  'OPENAI_UNAVAILABLE', 'AI_TIMEOUT', 'CHAT_TIMEOUT', 'MESSAGE_PENDING',
]);

export function createMessengerProcessor({ pageId, queue, chat, sender, logger, now = Date.now }) {
  const expired = (event) => now() - Number(event.meta_timestamp) >= sendWindowMs;

  async function failure(event, code, { retry = false, uncertain = false, part = null } = {}) {
    logger.warn({ code }, 'messenger job could not complete');
    if (retry && event.attempts < retries) {
      await queue.retry(event.id, code, 1000 * (2 ** event.attempts), part);
    } else {
      await queue.settle(event.id, uncertain ? 'uncertain' : 'failed', code);
    }
  }

  async function processDelivery(event) {
    const summary = await measureTurn('mysqlQueue', () => queue.registerReceipt(event));
    if (summary) {
      try {
        await chat.acknowledgeDelivery(messengerIdentity(event), { messageId: chatMessageId(summary.key) });
      } catch (error) {
        if (!(error instanceof ChatError)) throw error;
        await failure(event, error.code, { retry: temporaryChatErrors.has(error.code) });
        return;
      }
      await queue.acknowledge(summary.id, summary.deliveredMs);
    }
    await queue.settle(event.id, 'done');
  }

  async function stageReply(event) {
    let result;
    try {
      result = await measureTurn('chat', () => chat.send(messengerIdentity(event), {
        messageId: chatMessageId(event.event_key), message: event.message_text,
      }));
    } catch (error) {
      if (!(error instanceof ChatError)) throw error;
      await failure(event, error.code, { retry: temporaryChatErrors.has(error.code) });
      return false;
    }
    await measureTurn('mysqlQueue', () => queue.stage(event.id, splitMessengerText(result.reply), result.requiresDeliveryAck));
    return true;
  }

  async function processMessage(event) {
    if (event.requires_ack === null && expired(event)) {
      await failure(event, 'META_WINDOW_EXPIRED');
      return;
    }
    if (event.requires_ack === null && !await stageReply(event)) return;

    const parts = await measureTurn('mysqlQueue', () => queue.parts(event.id));
    for (const part of parts) {
      if (part.status === 'accepted') continue;
      if (part.status === 'dispatching') {
        await failure(event, 'META_SEND_UNCERTAIN', { uncertain: true });
        return;
      }
      if (expired(event)) {
        await failure(event, 'META_WINDOW_EXPIRED');
        return;
      }
      if (!await measureTurn('mysqlQueue', () => queue.startPart(event.id, part.part_number))) return;
      let mid;
      try {
        mid = await measureTurn('metaSend', () => sender.send(event.psid, part.reply_text));
      } catch (error) {
        if (!(error instanceof MessengerError)) throw error;
        await failure(event, error.code, { retry: error.retry, uncertain: error.uncertain, part: part.part_number });
        return;
      }
      if (!await measureTurn('mysqlQueue', () => queue.acceptPart(event.id, part.part_number, mid))) {
        throw new Error('META_OUTBOX_STATE');
      }
      turnField('acceptedElapsedMs', Math.max(0, now() - Number(event.meta_timestamp)));
    }
    await queue.settle(event.id, 'done');
  }

  async function withTyping(event, work) {
    if (!sender.typing || event.requires_ack !== null || expired(event)) return work();
    async function setTyping(active) {
      try {
        if (await measureTurn('metaTyping', () => sender.typing(event.psid, active))) return;
      } catch {
        // A best-effort indicator cannot affect the reply.
      }
      logger.warn({ code: 'META_TYPING_UNAVAILABLE' }, 'messenger typing indicator unavailable');
    }
    let started;
    const timer = setTimeout(() => { started = setTyping(true); }, 350);
    try {
      return await work();
    } finally {
      clearTimeout(timer);
      if (started) {
        await started;
        await setTyping(false);
      }
    }
  }

  return {
    processNext() {
      return queue.withPageLock(pageId, async () => {
        const event = await queue.next(pageId);
        if (!event) return false;
        await observeTurn(async () => {
          const eligible = new Date(event.next_attempt_at).getTime();
          if (Number.isFinite(eligible)) turnField('queueWaitMs', Math.max(0, now() - eligible));
          turnField('kind', event.kind);
          turnField('attempt', event.attempts + 1);
          if (event.kind === 'delivery') await processDelivery(event);
          else await withTyping(event, () => processMessage(event));
        }, (metrics) => logger.info?.(metrics, 'messenger processing metrics'));
        return true;
      });
    },
  };
}

export function startMessengerWorker(processor, logger) {
  let stopped = false;
  let timer;
  let active = Promise.resolve();

  function schedule(ms) {
    if (stopped) return;
    timer = setTimeout(() => {
      active = processor.processNext()
        .then((worked) => schedule(worked ? 20 : 500))
        .catch(() => {
          logger.warn({ code: 'META_WORKER_STORAGE' }, 'messenger worker waiting for storage');
          schedule(1500);
        });
    }, ms);
    timer.unref();
  }

  schedule(0);
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await active;
  };
}
