import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { MessengerError, parseMessengerEvents } from '../../domain/messenger.js';

const fingerprint = (value) => createHash('sha256').update(value).digest();

function verifySignature(raw, header, secret) {
  if (typeof header !== 'string' || !/^sha256=[a-f0-9]{64}$/iu.test(header)) return false;
  const actual = Buffer.from(header.slice(7), 'hex');
  const expected = createHmac('sha256', secret).update(raw).digest();
  return timingSafeEqual(actual, expected);
}

export function createWebhookApp({ config, queue, logger }) {
  const app = express();
  app.disable('x-powered-by');
  const body = express.raw({ type: 'application/json', limit: '64kb', inflate: false });

  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.path !== '/webhook') return res.sendStatus(404);
    if (req.method !== 'GET' && req.method !== 'POST') return res.set('Allow', 'GET, POST').sendStatus(405);
    if (!config.MESSENGER_ENABLED) return res.sendStatus(503);
    res.locals.receivedAt = performance.now();
    next();
  });
  app.get('/webhook', (req, res) => {
    const { 'hub.mode': mode, 'hub.verify_token': token, 'hub.challenge': challenge } = req.query;
    if (mode !== 'subscribe' || typeof token !== 'string' || typeof challenge !== 'string'
      || !/^\d{1,64}$/u.test(challenge)
      || !timingSafeEqual(fingerprint(token), fingerprint(config.META_VERIFY_TOKEN))) {
      return res.sendStatus(403);
    }
    res.type('text/plain').send(challenge);
  });
  app.post('/webhook', body, async (req, res) => {
    if (!Buffer.isBuffer(req.body)) return res.sendStatus(415);
    if (!verifySignature(req.body, req.get('x-hub-signature-256'), config.META_APP_SECRET)) return res.sendStatus(403);
    let payload;
    try {
      payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(req.body));
    } catch {
      return res.sendStatus(400);
    }
    const deliveries = { midsOnly: 0, watermarkOnly: 0, both: 0, neither: 0 };
    const events = parseMessengerEvents(payload, config.META_PAGE_ID, (mids, watermark) => {
      const format = mids ? (watermark ? 'both' : 'midsOnly') : (watermark ? 'watermarkOnly' : 'neither');
      deliveries[format]++;
    });
    const persistStarted = performance.now();
    await queue.enqueue(events);
    const persistenceMs = Math.round(performance.now() - persistStarted);
    res.once('finish', () => {
      logger.info?.({ ackMs: Math.round(performance.now() - res.locals.receivedAt), persistenceMs,
        messages: events.filter(({ kind }) => kind === 'message').length, deliveries }, 'messenger webhook accepted');
    });
    res.sendStatus(200);
  });
  app.use((error, _req, res, _next) => {
    if (error instanceof MessengerError) return res.sendStatus(error.status);
    if (error.type === 'entity.too.large') return res.sendStatus(413);
    if (error.type === 'encoding.unsupported') return res.sendStatus(415);
    if (error.type === 'request.aborted' || error.type === 'request.size.invalid') return res.sendStatus(400);
    logger.warn({ code: 'META_INBOX_UNAVAILABLE' }, 'messenger webhook rejected');
    res.sendStatus(503);
  });
  return app;
}
