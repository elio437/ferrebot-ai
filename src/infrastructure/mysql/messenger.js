import { createHash } from 'node:crypto';
import { MessengerError } from '../../domain/messenger.js';
import { withTransaction } from './connection.js';
import { turnField } from '../../application/turn-metrics.js';

export function messengerReceiptRepository(db) {
  return {
    async precedesConfirmation({ userId, conversationId }, { summaryId, version }, messageId) {
      const [[proof]] = await db.execute(`
        SELECT 1 AS verified
        FROM order_summaries AS summary
        JOIN users AS owner ON owner.id = summary.user_id AND owner.channel = 'messenger'
        JOIN messenger_events AS incoming
          ON incoming.page_id = SUBSTRING_INDEX(owner.external_id, ':', 1)
          AND incoming.psid = SUBSTRING_INDEX(owner.external_id, ':', -1)
          AND CONCAT(incoming.page_id, ':', incoming.psid) = owner.external_id
          AND incoming.kind = 'message' AND incoming.status = 'pending'
          AND CONCAT('mid:', incoming.event_key) = ?
        JOIN messenger_events AS delivered
          ON delivered.page_id = incoming.page_id AND delivered.psid = incoming.psid
          AND delivered.kind = 'message' AND delivered.requires_ack = 1
          AND delivered.summary_ack_ms < incoming.meta_timestamp
        JOIN inbox_events AS ack
          ON ack.user_id = summary.user_id AND ack.status = 'processed'
          AND ack.external_event_id = CONCAT('chat:mid:', delivered.event_key)
          AND ack.result->'$.ackSummaryId' = summary.message_id
          AND ack.result->'$.draft.version' = summary.cart_version
        WHERE summary.message_id = ? AND summary.cart_version = ?
          AND summary.user_id = ? AND summary.conversation_id = ?
          AND (
            SELECT MAX(p.delivered_ms) FROM messenger_parts AS p
            WHERE p.event_id = delivered.id
            HAVING COUNT(*) = COUNT(CASE WHEN p.status = 'accepted' AND p.meta_mid IS NOT NULL THEN p.delivered_ms END)
          ) = delivered.summary_ack_ms
        LIMIT 1
      `, [messageId, summaryId, version, userId, conversationId]);
      return Boolean(proof);
    },
  };
}

export function createMessengerQueue(pool) {
  async function transition(sql, values) {
    const [result] = await pool.execute(sql, values);
    return result.affectedRows === 1;
  }

  return {
    async enqueue(events) {
      if (!events.length) return;
      await withTransaction(pool, async (connection) => {
        for (const event of events) {
          await connection.execute(`
            INSERT INTO messenger_events
              (page_id, psid, kind, event_key, fingerprint, meta_timestamp, message_text, delivery_mid)
            VALUES (?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE id = id
          `, [event.pageId, event.psid, event.kind, event.key, event.fingerprint, event.timestamp,
            event.text ?? null, event.deliveryMid ?? null]);
          const [[row]] = await connection.execute(
            'SELECT fingerprint FROM messenger_events WHERE page_id = ? AND event_key = ? FOR UPDATE',
            [event.pageId, event.key],
          );
          if (row.fingerprint !== event.fingerprint) throw new MessengerError('META_EVENT_CONFLICT', 409);
        }
      });
    },

    async withPageLock(pageId, work) {
      const key = createHash('sha256').update(`ferrebot:messenger:${pageId}`).digest('hex');
      const connection = await pool.getConnection();
      let acquired;
      try {
        [[{ acquired }]] = await connection.execute('SELECT GET_LOCK(?, 0) AS acquired', [key]);
        return acquired === 1 ? await work() : false;
      } finally {
        try {
          if (acquired === 1) await connection.execute('SELECT RELEASE_LOCK(?)', [key]);
          connection.release();
        } catch {
          connection.destroy();
        }
      }
    },

    async next(pageId) {
      const [[row]] = await pool.execute(`
        SELECT e.* FROM messenger_events AS e
        WHERE e.page_id = ? AND e.status = 'pending' AND e.next_attempt_at <= CURRENT_TIMESTAMP(3)
          AND (e.kind = 'delivery' OR NOT EXISTS (
            SELECT 1 FROM messenger_events AS prior
            WHERE prior.page_id = e.page_id AND prior.psid = e.psid AND prior.kind = 'message'
              AND prior.status = 'pending'
              AND (prior.meta_timestamp, prior.id) < (e.meta_timestamp, e.id)
          ))
        ORDER BY e.meta_timestamp, e.id LIMIT 1
      `, [pageId]);
      return row;
    },

    async parts(eventId) {
      const [parts] = await pool.execute(
        'SELECT * FROM messenger_parts WHERE event_id = ? ORDER BY part_number', [eventId],
      );
      return parts;
    },

    async stage(eventId, texts, requiresAck) {
      await withTransaction(pool, async (connection) => {
        const [result] = await connection.execute(`
          UPDATE messenger_events SET requires_ack = ?, message_text = NULL
          WHERE id = ? AND status = 'pending' AND requires_ack IS NULL
        `, [requiresAck ? 1 : 0, eventId]);
        if (result.affectedRows !== 1) return;
        for (const [index, text] of texts.entries()) {
          await connection.execute(
            'INSERT INTO messenger_parts (event_id, part_number, reply_text) VALUES (?,?,?)', [eventId, index, text],
          );
        }
      });
    },

    startPart(eventId, part) {
      return transition(`
        UPDATE messenger_parts SET status = 'dispatching'
        WHERE event_id = ? AND part_number = ? AND status = 'pending'
      `, [eventId, part]);
    },

    acceptPart(eventId, part, mid) {
      return transition(`
        UPDATE messenger_parts SET status = 'accepted', meta_mid = ?, reply_text = NULL
        WHERE event_id = ? AND part_number = ? AND status = 'dispatching'
      `, [mid, eventId, part]);
    },

    async settle(eventId, status, failure = null) {
      await withTransaction(pool, async (connection) => {
        await connection.execute(`
          UPDATE messenger_events SET status = ?, failure_code = ?, message_text = NULL
          WHERE id = ? AND status = 'pending'
        `, [status, failure, eventId]);
        await connection.execute('UPDATE messenger_parts SET reply_text = NULL WHERE event_id = ?', [eventId]);
      });
    },

    async retry(eventId, code, delayMs, part = null) {
      await withTransaction(pool, async (connection) => {
        if (part !== null) {
          await connection.execute(`
            UPDATE messenger_parts SET status = 'pending'
            WHERE event_id = ? AND part_number = ? AND status = 'dispatching'
          `, [eventId, part]);
        }
        await connection.execute(`
          UPDATE messenger_events SET attempts = attempts + 1, failure_code = ?,
            next_attempt_at = TIMESTAMPADD(MICROSECOND, ?, CURRENT_TIMESTAMP(3))
          WHERE id = ? AND status = 'pending'
        `, [code, delayMs * 1000, eventId]);
      });
    },

    async registerReceipt(event) {
      return withTransaction(pool, async (connection) => {
        const [matched] = await connection.execute(`
          SELECT p.event_id, p.part_number, e.event_key, e.requires_ack, e.summary_ack_ms, e.meta_timestamp
          FROM messenger_parts AS p JOIN messenger_events AS e ON e.id = p.event_id
          WHERE p.meta_mid = ? AND p.status = 'accepted' AND e.page_id = ? AND e.psid = ?
            AND e.meta_timestamp <= ? FOR UPDATE
        `, [event.delivery_mid, event.page_id, event.psid, event.meta_timestamp]);
        if (matched.length !== 1) return null;
        const [part] = matched;
        turnField('observedDeliveryMs', Math.max(0, Number(event.meta_timestamp) - Number(part.meta_timestamp)));
        await connection.execute(`
          UPDATE messenger_parts SET delivered_ms = COALESCE(delivered_ms, ?)
          WHERE event_id = ? AND part_number = ?
        `, [event.meta_timestamp, part.event_id, part.part_number]);
        if (!part.requires_ack || part.summary_ack_ms !== null) return null;
        const [[summary]] = await connection.execute(`
          SELECT MAX(delivered_ms) AS delivered_ms,
            COUNT(*) - COUNT(delivered_ms) AS remaining
          FROM messenger_parts WHERE event_id = ?
        `, [part.event_id]);
        return Number(summary.remaining) === 0
          ? { id: part.event_id, key: part.event_key, deliveredMs: summary.delivered_ms } : null;
      });
    },

    async acknowledge(eventId, timestamp) {
      await pool.execute(`
        UPDATE messenger_events SET summary_ack_ms = ?
        WHERE id = ? AND summary_ack_ms IS NULL
      `, [timestamp, eventId]);
    },
  };
}
