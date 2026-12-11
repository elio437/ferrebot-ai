const conversationFields = 'id, user_id, state, greeted_at, created_at, updated_at';
const messageFields = 'id, conversation_id, user_id, role, content, external_message_id, created_at';

export function userRepository(db) {
  return {
    async getOrCreate({ channel, externalId }) {
      await db.execute(`
        INSERT INTO users (channel, external_id) VALUES (?, ?)
        ON DUPLICATE KEY UPDATE id = users.id
      `, [channel, externalId]);
      const [[user]] = await db.execute(
        'SELECT id, channel, external_id FROM users WHERE channel = ? AND external_id = ? FOR UPDATE',
        [channel, externalId],
      );
      return user;
    },
  };
}

export function conversationRepository(db) {
  return {
    async lock({ userId, conversationId }) {
      const [[found]] = await db.execute(
        'SELECT id FROM conversations WHERE id = ? AND user_id = ? FOR UPDATE',
        [conversationId, userId],
      );
      return Boolean(found);
    },

    async getOrCreate(userId) {
      await db.execute(`
        INSERT INTO conversations (user_id, state) VALUES (?, JSON_OBJECT())
        ON DUPLICATE KEY UPDATE id = conversations.id
      `, [userId]);
      const [[conversation]] = await db.execute(
        `SELECT ${conversationFields} FROM conversations WHERE user_id = ? FOR UPDATE`,
        [userId],
      );
      return conversation;
    },

    async find({ userId, conversationId }) {
      const [[conversation]] = await db.execute(
        `SELECT ${conversationFields} FROM conversations WHERE id = ? AND user_id = ?`,
        [conversationId, userId],
      );
      return conversation ?? null;
    },

    async updateState({ userId, conversationId }, state) {
      const [result] = await db.execute(
        'UPDATE conversations SET state = ? WHERE id = ? AND user_id = ?',
        [JSON.stringify(state), conversationId, userId],
      );
      return result.affectedRows === 1;
    },

    async markGreeted({ userId, conversationId }) {
      const [result] = await db.execute(`
        UPDATE conversations SET greeted_at = CURRENT_TIMESTAMP(6)
        WHERE id = ? AND user_id = ? AND greeted_at IS NULL
      `, [conversationId, userId]);
      return result.affectedRows === 1;
    },
  };
}

export function messageRepository(db) {
  return {
    async find({ userId, conversationId }, messageId) {
      const [[message]] = await db.execute(
        `SELECT ${messageFields} FROM messages WHERE id = ? AND conversation_id = ? AND user_id = ?`,
        [messageId, conversationId, userId],
      );
      return message ?? null;
    },

    async latestInboundId({ userId, conversationId }) {
      const [[message]] = await db.execute(`
        SELECT id FROM messages
        WHERE conversation_id = ? AND user_id = ? AND role = 'user' AND external_message_id IS NOT NULL
        ORDER BY id DESC LIMIT 1 FOR SHARE
      `, [conversationId, userId]);
      return message?.id ?? null;
    },

    async append({ userId, conversationId }, { role, content, externalMessageId = null }) {
      try {
        const [result] = await db.execute(`
          INSERT INTO messages (conversation_id, user_id, role, content, external_message_id)
          VALUES (?, ?, ?, ?, ?)
        `, [conversationId, userId, role, content, externalMessageId]);
        return { status: 'created', id: result.insertId };
      } catch (error) {
        if (error.code !== 'ER_DUP_ENTRY' || externalMessageId === null) throw error;
        const [[existing]] = await db.execute(`
          SELECT id, role, content FROM messages
          WHERE conversation_id = ? AND user_id = ? AND external_message_id = ? FOR SHARE
        `, [conversationId, userId, externalMessageId]);
        if (existing?.role === role && existing.content === content) {
          return { status: 'duplicate', id: existing.id };
        }
        return { status: 'conflict', id: null };
      }
    },

    async recent({ userId, conversationId }, { limit = 20, beforeId = null, forAgent = false } = {}) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new RangeError('El historial acepta entre 1 y 100 mensajes');
      }
      const cursor = beforeId === null ? [] : [beforeId];
      const [messages] = await db.execute(`
        SELECT ${messageFields} FROM messages
        WHERE conversation_id = ? AND user_id = ?
        ${cursor.length ? 'AND id < ?' : ''}
        ${forAgent ? "AND role IN ('user', 'assistant') AND NOT EXISTS (SELECT 1 FROM order_summaries WHERE message_id = messages.id)" : ''}
        ORDER BY id DESC LIMIT ?
      `, [conversationId, userId, ...cursor, limit]);
      return messages.reverse();
    },
  };
}
