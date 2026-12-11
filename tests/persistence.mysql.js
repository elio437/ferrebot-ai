import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { products } from '../seeds/products.js';
import { loadConfig } from '../src/config/env.js';
import { createMySqlPool } from '../src/infrastructure/mysql/connection.js';
import { applyMigrations } from '../src/infrastructure/mysql/migrations.js';
import { createPersistence } from '../src/infrastructure/mysql/persistence.js';
import { seedProducts } from '../src/infrastructure/mysql/seed.js';

let pool;
let store;

beforeAll(async () => {
  const config = loadConfig();
  if (!/^ferrebot_test(?:_[a-z0-9]+)?$/.test(config.MYSQL_DATABASE)) {
    throw new Error('Las pruebas requieren una base dedicada ferrebot_test');
  }
  pool = createMySqlPool(config);
  store = createPersistence(pool);
  await applyMigrations(pool);
  await seedProducts(pool, products);
});

afterAll(async () => {
  await pool?.end();
});

function identity(channel = 'rest', externalId = randomUUID()) {
  return { channel, externalId };
}

const userMessage = (content, externalMessageId) => ({ role: 'user', content, externalMessageId });

describe('migraciones e inventario con MySQL', () => {
  it('conserva las versiones y su historial al ejecutar dos veces en paralelo', async () => {
    const [before] = await pool.execute('SELECT * FROM schema_migrations ORDER BY version');
    expect(before.length).toBeGreaterThanOrEqual(9);
    expect(before.map(({ version }) => version)).toEqual(before.map((_, index) => index + 1));
    const repeats = await Promise.all([applyMigrations(pool), applyMigrations(pool)]);
    expect(repeats).toEqual([{ applied: [], total: before.length }, { applied: [], total: before.length }]);
    const [after] = await pool.execute('SELECT * FROM schema_migrations ORDER BY version');
    expect(after).toEqual(before);
  });

  it('devuelve los diez productos con sus unidades, descripciones y precios decimales exactos', async () => {
    const [rows] = await pool.execute(
      'SELECT sku, name, description, unit, price, stock FROM products ORDER BY id',
    );
    expect(rows).toEqual(products);
    expect(rows.every(({ price }) => typeof price === 'string')).toBe(true);
  });

  it('conserva stock y precio modificados incluso si la semilla se vuelve a ejecutar', async () => {
    const sku = products[0].sku;
    const before = await store.products.findBySku(sku);
    try {
      await pool.execute('UPDATE products SET stock = ?, price = ? WHERE sku = ?', [7, '29.25', sku]);
      await seedProducts(pool, products);
      await seedProducts(pool, products);
      const after = await store.products.findBySku(sku);
      expect(after).toMatchObject({ id: before.id, stock: 7, price: '29.25' });
      const [[{ count }]] = await pool.execute('SELECT COUNT(*) AS count FROM products');
      expect(count).toBe(10);
    } finally {
      await pool.execute('UPDATE products SET stock = ?, price = ? WHERE sku = ?',
        [before.stock, before.price, sku]);
    }
  });

  it('normaliza acentos y conserva varias coincidencias de búsqueda', async () => {
    expect(await store.products.search('LATEX 1 GALON')).toMatchObject([
      { sku: 'PINTURA-LATEX-BLANCA', price: '45.00' },
    ]);
    expect(await store.products.search('acero')).toHaveLength(1);
    expect(await store.products.search('brochas')).toMatchObject([{ sku: 'BROCHA-2' }]);
    expect((await store.products.search('de')).length).toBeGreaterThan(1);
    expect(await store.products.search('%%% ___')).toEqual([]);
    expect(await store.products.search('destornilladores')).toEqual([]);
    expect(await store.products.findBySku("'; DROP TABLE products; --")).toBeNull();
  });
});

describe('identidad, historial e idempotencia', () => {
  it('resuelve una sola identidad y conversación bajo concurrencia y distingue canal y mayúsculas', async () => {
    const person = identity();
    const [first, repeated, third] = await Promise.all([
      store.resolveConversation(person),
      store.resolveConversation(person),
      store.resolveConversation(person),
    ]);
    expect(first).toEqual(repeated);
    expect(first).toEqual(third);
    const otherChannel = await store.resolveConversation({ ...person, channel: 'messenger' });
    expect(otherChannel.userId).not.toBe(first.userId);
    expect(otherChannel.conversationId).not.toBe(first.conversationId);
    const changedCase = await store.resolveConversation({ ...person, externalId: person.externalId.toUpperCase() });
    expect(changedCase.userId).not.toBe(first.userId);
  });

  it('persiste estado, saludo e historial paginado sin cruzar usuarios', async () => {
    const mine = await store.resolveConversation(identity());
    const other = await store.resolveConversation(identity());
    const spoofed = { ...mine, userId: other.userId };
    expect(await store.conversations.updateState(mine, { topic: 'cemento', version: 1 })).toBe(true);
    expect(await store.conversations.updateState(spoofed, { topic: 'other' })).toBe(false);
    expect(await store.conversations.find(mine)).toMatchObject({ state: { topic: 'cemento', version: 1 } });
    expect(await store.conversations.find(spoofed)).toBeNull();

    expect(await store.conversations.markGreeted(spoofed)).toBe(false);
    expect(await store.conversations.markGreeted(mine)).toBe(true);
    expect(await store.conversations.markGreeted(mine)).toBe(false);
    expect((await store.conversations.find(mine)).greeted_at).toBeInstanceOf(Date);

    const first = await store.messages.append(mine, userMessage('Primero', 'msg-1'));
    await store.messages.append(mine, { role: 'assistant', content: 'Segundo' });
    const third = await store.messages.append(mine, userMessage('Tercero', 'msg-3'));
    await store.messages.append(other, userMessage('Otro usuario', 'msg-1'));
    expect((await store.messages.recent(mine, { limit: 2 })).map(({ content }) => content))
      .toEqual(['Segundo', 'Tercero']);
    expect((await store.messages.recent(mine, { beforeId: third.id })).map(({ id }) => id))
      .toEqual([first.id, expect.any(Number)]);
    expect(await store.messages.recent(spoofed)).toEqual([]);
    expect((await store.messages.recent(other)).map(({ content }) => content)).toEqual(['Otro usuario']);
  });

  it('distingue mensaje repetido y conflicto y devuelve un solo historial', async () => {
    const scope = await store.resolveConversation(identity());
    const message = userMessage('Texto original', 'message-01');
    const results = await Promise.all([
      store.transaction(({ messages }) => messages.append(scope, message)),
      store.transaction(({ messages }) => messages.append(scope, message)),
      store.transaction(({ messages }) => messages.append(scope, message)),
    ]);
    expect(results.map(({ status }) => status).sort()).toEqual(['created', 'duplicate', 'duplicate']);
    expect(new Set(results.map(({ id }) => id)).size).toBe(1);
    expect(await store.messages.append(scope, { ...message, content: 'Otro texto' }))
      .toEqual({ status: 'conflict', id: null });
    expect(await store.messages.recent(scope)).toHaveLength(1);
  });

  it('registra eventos por usuario, devuelve el resultado y detecta el uso de otro hash', async () => {
    const account = identity();
    const mine = await store.resolveConversation(account);
    const other = await store.resolveConversation({ ...account, channel: 'messenger' });
    const payloadHash = createHash('sha256').update('entrada sintética').digest('hex');
    const event = { userId: mine.userId, externalEventId: 'event-01', payloadHash };
    const competing = await Promise.all([
      store.transaction(({ events }) => events.register(event)),
      store.transaction(({ events }) => events.register(event)),
      store.transaction(({ events }) => events.register(event)),
    ]);
    expect(competing.map(({ status }) => status).sort()).toEqual(['created', 'duplicate', 'duplicate']);
    const id = competing[0].id;
    expect(competing.every((item) => item.id === id)).toBe(true);
    expect(await store.events.markProcessed(event, { status: 'ok' })).toBe(true);
    expect(await store.events.markProcessed(event, { status: 'override' })).toBe(false);
    expect(await store.events.register(event)).toEqual({
      status: 'duplicate', id, state: 'processed', result: { status: 'ok' },
    });
    expect(await store.events.register({ ...event, payloadHash: '0'.repeat(64) }))
      .toEqual({ status: 'conflict', id: null });
    expect(await store.events.register({ ...event, userId: other.userId }))
      .toMatchObject({ status: 'created' });
  });
});

describe('integridad y transacciones con MySQL', () => {
  it('rechaza relaciones a productos inexistentes y conversaciones de otro usuario', async () => {
    const mine = await store.resolveConversation(identity());
    const other = await store.resolveConversation(identity());
    const cart = await store.carts.getOrCreate(mine);
    await expect(store.messages.append({ ...mine, userId: other.userId }, userMessage('Cruce', 'intruso')))
      .rejects.toMatchObject({ code: 'ER_NO_REFERENCED_ROW_2' });
    await expect(pool.execute('INSERT INTO cart_items VALUES (?, ?, ?)', [cart.id, 0, 1]))
      .rejects.toMatchObject({ code: 'ER_NO_REFERENCED_ROW_2' });
    expect(await store.carts.getOrCreate({ ...mine, userId: other.userId })).toBeNull();
    expect(await store.carts.getOrCreate(mine)).toEqual(cart);
  });

  it('impide stock, precio, cantidades y subtotales inválidos y conserva precisión monetaria', async () => {
    const scope = await store.resolveConversation(identity());
    const other = await store.resolveConversation(identity());
    const cart = await store.carts.getOrCreate(scope);
    const product = await store.products.findBySku('BROCHA-2');
    const checkError = { code: 'ER_CHECK_CONSTRAINT_VIOLATED' };
    await expect(pool.execute('UPDATE products SET stock = ? WHERE id = ?', [-1, product.id]))
      .rejects.toMatchObject(checkError);
    await expect(pool.execute('UPDATE products SET price = ? WHERE id = ?', ['-0.01', product.id]))
      .rejects.toMatchObject(checkError);
    const rollback = new Error('deshacer pedido sintético');
    let orderId;

    await expect(store.transaction(async (repositories, db) => {
      await expect(db.execute('INSERT INTO cart_items VALUES (?, ?, ?)', [cart.id, product.id, 0]))
        .rejects.toMatchObject(checkError);
      await db.execute('INSERT INTO cart_items VALUES (?, ?, ?)', [cart.id, product.id, 3]);
      expect(await repositories.carts.listItems(scope)).toEqual([{ product_id: product.id, quantity: 3 }]);
      expect(await repositories.carts.listItems({ ...scope, userId: other.userId })).toEqual([]);

      const confirmation = await repositories.messages.append(scope, userMessage('Confirmación sintética', 'ok'));
      const orderSql = `
        INSERT INTO orders (conversation_id, user_id, confirmation_message_id, cart_version,
          customer_name, customer_phone, delivery_address, total) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `;
      const orderArgs = [scope.conversationId, scope.userId, confirmation.id, 0, 'Cliente de prueba', '000', 'Dirección ficticia'];
      await expect(db.execute(orderSql, [...orderArgs, '-0.01'])).rejects.toMatchObject(checkError);
      const [order] = await db.execute(orderSql, [...orderArgs, '25.50']);
      orderId = order.insertId;
      await expect(db.execute(orderSql, [...orderArgs, '25.50']))
        .rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
      const orderItemSql = `
        INSERT INTO order_items (order_id, product_id, product_name, unit, quantity, unit_price)
        VALUES (?, ?, ?, ?, ?, ?)
      `;
      const itemArgs = [order.insertId, product.id, product.name, product.unit];
      await expect(db.execute(orderItemSql, [...itemArgs, -1, product.price])).rejects.toMatchObject(checkError);
      await expect(db.execute(orderItemSql, [...itemArgs, 3, '-0.01'])).rejects.toMatchObject(checkError);
      await db.execute(orderItemSql, [...itemArgs, 3, product.price]);
      await db.execute('UPDATE products SET stock = stock - ? WHERE id = ?', [3, product.id]);
      expect(await repositories.orders.find(scope, order.insertId)).toMatchObject({
        total: '25.50', items: [{ unit_price: '8.50', line_total: '25.50', quantity: 3 }],
      });
      expect(await repositories.orders.find({ ...scope, userId: other.userId }, order.insertId)).toBeNull();
      throw rollback;
    })).rejects.toBe(rollback);
    expect(await store.carts.listItems(scope)).toEqual([]);
    expect(await store.messages.recent(scope)).toEqual([]);
    expect(await store.orders.find(scope, orderId)).toBeNull();
    expect(await store.products.findBySku(product.sku)).toMatchObject({ stock: product.stock });
  });

  it('revierte todas las operaciones de un turno que falla y permite reintentar', async () => {
    const scope = await store.resolveConversation(identity());
    const failure = new Error('cancelación sintética');
    const message = userMessage('Turno de prueba', 'turn-1');
    await expect(store.transaction(async ({ conversations, messages }) => {
      await conversations.updateState(scope, { partial: true });
      await messages.append(scope, message);
      throw failure;
    })).rejects.toBe(failure);
    expect(await store.conversations.find(scope)).toMatchObject({ state: {} });
    expect(await store.messages.recent(scope)).toEqual([]);
    expect(await store.messages.append(scope, message)).toMatchObject({ status: 'created' });
  });
});
