function hashBytes(hash) {
  if (typeof hash !== 'string' || !/^[a-fA-F0-9]{64}$/.test(hash)) {
    throw new TypeError('El evento requiere un SHA-256 hexadecimal');
  }
  return Buffer.from(hash, 'hex');
}

export function eventRepository(db) {
  return {
    async register({ userId, externalEventId, payloadHash }) {
      const hash = hashBytes(payloadHash);
      try {
        const [result] = await db.execute(`
          INSERT INTO inbox_events (user_id, external_event_id, payload_hash) VALUES (?, ?, ?)
        `, [userId, externalEventId, hash]);
        return { status: 'created', id: result.insertId };
      } catch (error) {
        if (error.code !== 'ER_DUP_ENTRY') throw error;
        const [[event]] = await db.execute(`
          SELECT id, payload_hash, status, result FROM inbox_events
          WHERE user_id = ? AND external_event_id = ? FOR SHARE
        `, [userId, externalEventId]);
        if (!event?.payload_hash.equals(hash)) return { status: 'conflict', id: null };
        return { status: 'duplicate', id: event.id, state: event.status, result: event.result };
      }
    },

    async markProcessed({ userId, externalEventId, payloadHash }, result) {
      const [update] = await db.execute(`
        UPDATE inbox_events SET status = 'processed', result = ?
        WHERE user_id = ? AND external_event_id = ? AND payload_hash = ? AND status = 'pending'
      `, [JSON.stringify(result), userId, externalEventId, hashBytes(payloadHash)]);
      return update.affectedRows === 1;
    },

    async findProcessed(userId, externalEventId) {
      const [[event]] = await db.execute(`
        SELECT result FROM inbox_events WHERE user_id = ? AND external_event_id = ? AND status = 'processed'
      `, [userId, externalEventId]);
      return event?.result ?? null;
    },

    async markDelivered(userId, externalEventId, summaryId) {
      const [update] = await db.execute(`
        UPDATE inbox_events SET result = JSON_SET(result, '$.ackSummaryId', CAST(? AS UNSIGNED))
        WHERE user_id = ? AND external_event_id = ? AND status = 'processed'
      `, [summaryId, userId, externalEventId]);
      return update.affectedRows === 1;
    },
  };
}
