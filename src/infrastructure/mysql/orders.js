const orderFields = 'id, cart_version, confirmation_message_id, total, created_at';

export function orderRepository(db) {
  return {
    async find({ userId, conversationId }, orderId) {
      const [[order]] = await db.execute(`
        SELECT ${orderFields}, delivery_address FROM orders WHERE id = ? AND conversation_id = ? AND user_id = ?
      `, [orderId, conversationId, userId]);
      if (!order) return null;
      const [items] = await db.execute(`
        SELECT product_id, product_name, unit, quantity, unit_price, line_total
        FROM order_items WHERE order_id = ? ORDER BY product_id
      `, [order.id]);
      return { ...order, items };
    },

    async findByConfirmation({ userId, conversationId }, messageId) {
      const [[order]] = await db.execute(`
        SELECT ${orderFields} FROM orders WHERE confirmation_message_id = ? AND user_id = ? AND conversation_id = ?
      `, [messageId, userId, conversationId]);
      return order ?? null;
    },

    async insert(cart, messageId, quote) {
      const [order] = await db.execute(`
        INSERT INTO orders (conversation_id, user_id, confirmation_message_id, cart_version,
          customer_name, customer_phone, delivery_address, total) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        cart.conversation_id, cart.user_id, messageId, cart.version, cart.customer_name,
        cart.customer_phone, cart.delivery_address, quote.total,
      ]);
      for (const item of quote.lines) {
        await db.execute(`
          INSERT INTO order_items (order_id, product_id, product_name, unit, quantity, unit_price)
          VALUES (?, ?, ?, ?, ?, ?)
        `, [order.insertId, item.productId, item.name, item.unit, item.quantity, item.unitPrice]);
      }
      return order.insertId;
    },
  };
}

export function orderSummaryRepository(db) {
  return {
    async find({ userId, conversationId }, messageId) {
      const [[summary]] = await db.execute(`
        SELECT message_id, cart_version, quote, order_id FROM order_summaries
        WHERE message_id = ? AND user_id = ? AND conversation_id = ?
      `, [messageId, userId, conversationId]);
      return summary ?? null;
    },

    async insert(cart, messageId, quote) {
      await db.execute(`
        INSERT INTO order_summaries (message_id, conversation_id, user_id, cart_version, quote)
        VALUES (?, ?, ?, ?, ?)
      `, [messageId, cart.conversation_id, cart.user_id, cart.version, JSON.stringify(quote.lines)]);
    },

    async linkOrder({ userId, conversationId }, messageId, orderId) {
      const [result] = await db.execute(`
        UPDATE order_summaries SET order_id = ?
        WHERE message_id = ? AND user_id = ? AND conversation_id = ? AND order_id IS NULL
      `, [orderId, messageId, userId, conversationId]);
      return result.affectedRows === 1;
    },
  };
}
