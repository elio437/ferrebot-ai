import { createHash } from 'node:crypto';
import { z } from 'zod';

const identifier = z.string().regex(/^\d{1,32}$/u);
const mid = z.string().min(1).max(512).regex(/^[!-~]+$/u);
const timestamp = z.number().int().positive();
const envelope = z.object({
  object: z.literal('page'),
  entry: z.array(z.object({
    id: identifier,
    messaging: z.array(z.record(z.string(), z.unknown())).max(100).optional(),
  })).min(1).max(30),
});
const base = z.object({ sender: z.object({ id: identifier }), recipient: z.object({ id: identifier }) });
const messageSchema = base.extend({
  timestamp,
  message: z.object({ mid, text: z.string().trim().min(1).max(1000) }),
});
const deliverySchema = base.extend({
  timestamp: timestamp.optional(),
  delivery: z.object({ mids: z.array(mid).max(100).optional(), watermark: timestamp.optional() }),
});

export class MessengerError extends Error {
  constructor(code, status = 400, { retry = false, uncertain = false } = {}) {
    super(code);
    this.name = 'MessengerError';
    this.code = code;
    this.status = status;
    this.retry = retry;
    this.uncertain = uncertain;
  }
}

const hash = (value) => createHash('sha256').update(value).digest('hex');

export function parseMessengerEvents(payload, pageId, onDelivery = () => {}) {
  const parsed = envelope.safeParse(payload);
  if (!parsed.success) throw new MessengerError('META_EVENT_INVALID');
  const events = [];
  for (const entry of parsed.data.entry) {
    if (entry.id !== pageId) throw new MessengerError('META_PAGE_FORBIDDEN', 403);
    for (const raw of entry.messaging ?? []) {
      if (raw.message?.is_echo === true || (!raw.message && !raw.delivery)) continue;
      const route = base.safeParse(raw);
      if (!route.success) throw new MessengerError('META_EVENT_INVALID');
      if (route.data.recipient.id !== pageId) throw new MessengerError('META_PAGE_FORBIDDEN', 403);
      const psid = route.data.sender.id;
      if (raw.message) {
        if (typeof raw.message.text !== 'string' || !raw.message.text.trim() || raw.message.text.trim().length > 1000) continue;
        const event = messageSchema.safeParse(raw);
        if (!event.success) throw new MessengerError('META_EVENT_INVALID');
        const { timestamp: occurred, message } = event.data;
        if (occurred > Date.now() + 5 * 60_000) throw new MessengerError('META_EVENT_INVALID');
        events.push({
          pageId, psid, kind: 'message', key: hash(`message:${message.mid}`),
          timestamp: occurred, text: message.text,
          fingerprint: hash(JSON.stringify([psid, message.text])),
        });
      } else {
        const event = deliverySchema.safeParse(raw);
        if (!event.success) throw new MessengerError('META_EVENT_INVALID');
        const { timestamp: occurred, delivery } = event.data;
        const at = occurred ?? Date.now();
        if (at > Date.now() + 5 * 60_000) continue;
        onDelivery(Boolean(delivery.mids?.length), delivery.watermark !== undefined);
        for (const messageId of new Set(delivery.mids ?? [])) {
          events.push({
            pageId, psid, kind: 'delivery', key: hash(JSON.stringify(['delivery', psid, messageId])),
            timestamp: at, deliveryMid: messageId, fingerprint: hash(psid),
          });
        }
      }
    }
  }
  if (events.length > 300) throw new MessengerError('META_BATCH_LIMIT', 413);
  return events;
}

export const messengerIdentity = ({ page_id, psid }) => ({ channel: 'messenger', externalId: `${page_id}:${psid}` });
export const chatMessageId = (key) => `mid:${key}`;

export const sendWindowMs = 24 * 60 * 60_000;
export const maxMetaText = 2000;

export function splitMessengerText(text) {
  const parts = [];
  let remaining = text;
  while (remaining.length > maxMetaText) {
    const candidate = remaining.slice(0, maxMetaText);
    const blank = Math.max(candidate.lastIndexOf('\n'), candidate.lastIndexOf(' '));
    const limit = blank >= maxMetaText / 2 ? blank + 1 : maxMetaText;
    const last = candidate.charCodeAt(limit - 1);
    const offset = last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit;
    parts.push(remaining.slice(0, offset));
    remaining = remaining.slice(offset);
  }
  if (remaining.length) parts.push(remaining);
  return parts;
}
