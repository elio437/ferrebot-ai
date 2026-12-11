import { randomUUID } from 'node:crypto';
import cors from 'cors';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { checkReadiness } from './application/readiness.js';
import { createChatRouter } from './interfaces/http/chat.js';
import { handleError, sendError } from './interfaces/http/errors.js';
import openapi from './interfaces/http/openapi.json' with { type: 'json' };

export function createApp({ config, logger, checks, chat }) {
  const app = express();
  const origins = new Set(config.CORS_ALLOWED_ORIGINS);
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    const requestId = randomUUID();
    const started = performance.now();
    res.locals.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    res.once('finish', () => {
      logger.info({
        requestId,
        method: req.method,
        statusCode: res.statusCode,
        durationMs: Math.round(performance.now() - started),
      }, 'request completed');
    });
    next();
  });

  app.use(helmet());
  app.use(rateLimit({
    windowMs: config.RATE_LIMIT_WINDOW_MS,
    limit: config.RATE_LIMIT_MAX,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (req, res) => sendError(res, 429, 'RATE_LIMITED'),
  }));
  app.use(cors({
    origin(origin, callback) {
      if (!origin || origins.has(origin)) return callback(null, Boolean(origin));
      callback(Object.assign(new Error('CORS origin denied'), { type: 'cors.origin_denied' }));
    },
    methods: ['GET', 'HEAD', 'OPTIONS', 'POST'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  }));
  app.use(express.json({ limit: '16kb' }));

  app.get('/health', (req, res) => res.set('Cache-Control', 'no-store').json({ status: 'ok' }));
  app.get('/ready', async (req, res) => {
    const { ready, dependencies } = await checkReadiness(checks);
    res.set('Cache-Control', 'no-store').status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'not_ready',
      dependencies,
    });
  });
  if (chat) {
    app.use('/api/v1/chat', createChatRouter(chat));
    app.get('/openapi.json', (req, res) => res.json(openapi));
  }

  app.use((req, res) => sendError(res, 404, 'NOT_FOUND'));
  app.use(handleError(logger));
  return app;
}
