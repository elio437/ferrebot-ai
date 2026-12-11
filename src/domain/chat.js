import { z } from 'zod';

export const greeting = 'Hola, ¿en qué puedo ayudarte hoy?';
export const unknownAnswer = 'Por ahora no cuento con la información que solicitas.';
export const chatIdentity = z.object({
  channel: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/u),
  externalId: z.string().trim().min(1).max(191),
}).strict();
const messageId = z.string().regex(/^[A-Za-z0-9_.:@-]{1,128}$/u);
export const chatMessage = z.object({ messageId, message: z.string().trim().min(1).max(1000) }).strict();
export const chatDelivery = z.object({ messageId }).strict();

export class ChatError extends Error {
  constructor(code, status) {
    super(code);
    this.name = 'ChatError';
    this.code = code;
    this.status = status;
  }
}
export const chatDispositions = [
  'clarify_information', 'clarify_product', 'clarify_reference',
  'social_greeting', 'social_thanks', 'social_farewell', 'unknown', 'unknown_shipping_rate', 'grounded',
];
export const chatPresentations = ['direct', 'detail'];

