import { createHash, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { ChatError } from '../../domain/chat.js';
import { sendError } from './errors.js';

const digest = (token) => createHash('sha256').update(token.toLowerCase()).digest();

export function createChatRouter({ service, tokens }) {
  const router = Router();
  const principals = Object.entries(tokens).map(([id, token]) => [id, digest(token)]);

  function requirePrincipal(req, res, next) {
    res.set('Cache-Control', 'no-store');
    if (!principals.length) return sendError(res, 503, 'CHAT_AUTH_CONFIG');
    const token = /^Bearer ([a-f0-9]{64})$/iu.exec(req.get('authorization') ?? '')?.[1];
    const match = token && principals.find(([, configured]) => timingSafeEqual(digest(token), configured));
    if (!match) {
      res.set('WWW-Authenticate', 'Bearer');
      return sendError(res, 401, 'CHAT_UNAUTHORIZED');
    }
    res.locals.chatPrincipal = { channel: 'rest', externalId: match[0] };
    next();
  }

  function action(operation) {
    return async (req, res, next) => {
      try {
        const result = await operation(res.locals.chatPrincipal, req.body);
        res.json({ requestId: res.locals.requestId, ...result });
      } catch (error) {
        if (error instanceof ChatError) sendError(res, error.status, error.code);
        else next(error);
      }
    };
  }
  router.post('/messages', requirePrincipal, action(service.send));
  router.post('/deliveries', requirePrincipal, action(service.acknowledgeDelivery));
  return router;
}
