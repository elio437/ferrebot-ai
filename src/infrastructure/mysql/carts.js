export function cartRepository(db) {
  async function invalidate(cart, { fullName, phone, address } = {}) {
    await db.execute(`
      UPDATE carts SET version = version + 1, summary_version = NULL, summary_message_id = NULL,
        customer_name = ?, customer_phone = ?, delivery_address = ?
      WHERE id = ? AND user_id = ? AND conversation_id = ?
    `, [
      fullName === undefined ? cart.customer_name : fullName,
      phone === undefined ? cart.customer_phone : phone,
      address === undefined ? cart.delivery_address : address,
      cart.id, cart.user_id, cart.conversation_id,
    ]);
  }

  return {
    invalidate,
    async find({ userId, conversationId }) {
      const [[cart]] = await db.execute(`
        SELECT id, conversation_id, user_id, version, summary_version, summary_message_id,
          customer_name, customer_phone, delivery_address
        FROM carts WHERE conversation_id = ? AND user_id = ?
      `, [conversationId, userId]);
      return cart ?? null;
    },
    async getOrCreate({ userId, conversationId }) {
      await db.execute(`
        INSERT INTO carts (conversation_id, user_id) VALUES (?, ?)
        ON DUPLICATE KEY UPDATE id = carts.id
      `, [conversationId, userId]);
      const [[cart]] = await db.execute(`
        SELECT id, conversation_id, user_id, version, summary_version, summary_message_id,
          customer_name, customer_phone, delivery_address
        FROM carts WHERE conversation_id = ? AND user_id = ? FOR UPDATE
      `, [conversationId, userId]);
      return cart ?? null;
    },

    async listItems({ userId, conversationId }) {
      const [items] = await db.execute(`
        SELECT item.product_id, item.quantity
        FROM carts AS cart JOIN cart_items AS item ON item.cart_id = cart.id
        WHERE cart.conversation_id = ? AND cart.user_id = ?
        ORDER BY item.product_id
      `, [conversationId, userId]);
      return items;
    },

    async setItem(cartId, productId, quantity) {
      await db.execute(`
        INSERT INTO cart_items (cart_id, product_id, quantity) VALUES (?, ?, ?) AS incoming
        ON DUPLICATE KEY UPDATE quantity = incoming.quantity
      `, [cartId, productId, quantity]);
    },

    async removeItem(cartId, productId) {
      await db.execute('DELETE FROM cart_items WHERE cart_id = ? AND product_id = ?', [cartId, productId]);
    },

    async clear(cart) {
      await db.execute('DELETE FROM cart_items WHERE cart_id = ?', [cart.id]);
      await invalidate(cart, { fullName: null, phone: null, address: null });
    },

    async setSummary(cart, messageId) {
      await db.execute(`
        UPDATE carts SET summary_version = version, summary_message_id = ?
        WHERE id = ? AND user_id = ? AND conversation_id = ?
      `, [messageId, cart.id, cart.user_id, cart.conversation_id]);
    },
  };
}
