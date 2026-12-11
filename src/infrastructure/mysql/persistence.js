import { cartRepository } from './carts.js';
import { withTransaction } from './connection.js';
import { conversationRepository, messageRepository, userRepository } from './conversations.js';
import { eventRepository } from './events.js';
import { messengerReceiptRepository } from './messenger.js';
import { orderRepository, orderSummaryRepository } from './orders.js';
import { productRepository } from './products.js';
import { measureTurn } from '../../application/turn-metrics.js';

function repositories(db) {
  const sql = { execute: (...args) => measureTurn('mysql', () => db.execute(...args)) };
  return {
    users: userRepository(sql),
    conversations: conversationRepository(sql),
    messages: messageRepository(sql),
    carts: cartRepository(sql),
    orders: orderRepository(sql),
    orderSummaries: orderSummaryRepository(sql),
    events: eventRepository(sql),
    messengerReceipts: messengerReceiptRepository(sql),
    products: productRepository(sql),
  };
}

export function createPersistence(pool) {
  const transact = (work) => withTransaction(pool, (connection) => work(repositories(connection), connection));
  async function resolve(repos, identity) {
    const user = await repos.users.getOrCreate(identity);
    const conversation = await repos.conversations.getOrCreate(user.id);
    return { userId: user.id, conversationId: conversation.id };
  }
  return {
    ...repositories(pool),
    transaction: transact,
    resolveConversation(identity) {
      return transact((repos) => resolve(repos, identity));
    },
    conversationTurn(identity, timeoutMs, work) {
      return withTransaction(pool, async (connection) => {
        const repos = repositories(connection);
        const scope = await resolve(repos, identity);
        const session = {
          ...repos,
          async transaction(operation) {
            await connection.query('SAVEPOINT chat_order_work');
            try {
              const result = await operation(repos);
              await connection.query('RELEASE SAVEPOINT chat_order_work');
              return result;
            } catch (error) {
              await connection.query('ROLLBACK TO SAVEPOINT chat_order_work');
              await connection.query('RELEASE SAVEPOINT chat_order_work');
              throw error;
            }
          },
        };
        return work(session, scope);
      }, { lockWaitSeconds: Math.max(1, Math.ceil(timeoutMs / 1000)) });
    },
  };
}
