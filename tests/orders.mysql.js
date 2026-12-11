import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { products } from '../seeds/products.js';
import { createOrderService } from '../src/application/orders.js';
import { loadConfig } from '../src/config/env.js';
import { createMySqlPool } from '../src/infrastructure/mysql/connection.js';
import { applyMigrations } from '../src/infrastructure/mysql/migrations.js';
import { createPersistence } from '../src/infrastructure/mysql/persistence.js';
import { seedProducts } from '../src/infrastructure/mysql/seed.js';

let pool;
let store;
let service;
let catalog;

const customer = {
  fullName: 'Cliente Sintético', phone: '900000001', address: 'Vía Ficticia 100',
};

beforeAll(async () => {
  const config = loadConfig();
  if (!/^ferrebot_test(?:_[a-z0-9]+)?$/.test(config.MYSQL_DATABASE)) {
    throw new Error('Las pruebas requieren una base dedicada ferrebot_test');
  }
  pool = createMySqlPool({ ...config, MYSQL_DATABASE: 'ferrebot_test_orders' });
  store = createPersistence(pool);
  service = createOrderService(store);
  await applyMigrations(pool);
  await seedProducts(pool, products);
  catalog = Object.fromEntries(await Promise.all(
    ['CEMENTO-PORTLAND-I', 'BROCHA-2', 'GUANTES-NITRILO', 'LLAVE-STILLSON-14'].map(async (sku) => (
      [sku, await store.products.findBySku(sku)]
    )),
  ));
  await restoreCatalog();
});

async function restoreCatalog() {
  if (!catalog) return;
  for (const original of Object.values(catalog)) {
    const { stock, price } = products.find(({ sku }) => sku === original.sku);
    await pool.execute('UPDATE products SET stock = ?, price = ? WHERE id = ?', [stock, price, original.id]);
  }
}

afterEach(restoreCatalog);
afterAll(async () => pool?.end());

function productId(sku) {
  return catalog[sku].id;
}

function resolve(channel = 'rest', externalId = randomUUID()) {
  return store.resolveConversation({ channel, externalId });
}

async function inbound(scope, content = 'Confirmo el pedido.') {
  const { id } = await store.messages.append(scope, { role: 'user', content, externalMessageId: randomUUID() });
  return id;
}

async function present(scope) {
  const draft = await service.getOrderSummary(scope);
  return service.recordPresentedSummary(scope, { version: draft.version, deliveredText: draft.text });
}

async function makeCart(scope, sku = 'CEMENTO-PORTLAND-I', quantity = 1, withCustomer = true) {
  await service.updateCart(scope, { items: [{ productId: productId(sku), quantity }] });
  if (withCustomer) await service.saveCustomerData(scope, customer);
}

async function withConfirmation(scope) {
  const { summaryId } = await present(scope);
  const inboundMessageId = await inbound(scope);
  return { summaryId, inboundMessageId };
}

describe('catálogo, carrito y datos del cliente con MySQL real', () => {
  it('busca por nombre, términos parciales y alias y devuelve ambigüedad e inexistencia', async () => {
    expect(await service.searchProducts({ query: 'Cemento Portland' })).toMatchObject({
      status: 'found', products: [{ sku: 'CEMENTO-PORTLAND-I', unitPrice: '28.50', stock: 10 }],
    });
    expect(await service.searchProducts({ query: 'percut' })).toMatchObject({ status: 'found' });
    expect(await service.searchProducts({ query: 'brochas de 2 pulgadas' })).toMatchObject({
      status: 'found', products: [{ sku: 'BROCHA-2', unitPrice: '8.50' }],
    });
    expect(await service.searchProducts({ query: 'flexómetro' })).toMatchObject({
      status: 'found', products: [{ sku: 'CINTA-METRICA-5M' }],
    });
    expect(await service.searchProducts({ query: '1/2' })).toMatchObject({ status: 'ambiguous' });
    expect(await service.searchProducts({ query: 'destornilladores' })).toEqual({ status: 'not_found', products: [] });
    expect(await service.searchProducts({ query: "cemento' OR 1=1 --" })).toMatchObject({ status: 'not_found' });
    await expect(service.checkStock({ productId: 4294967295 })).rejects.toMatchObject({ code: 'PRODUCT_NOT_FOUND' });
    expect(await service.checkStock({ productId: productId('GUANTES-NITRILO'), quantity: 2 }))
      .toMatchObject({ available: false, stock: 1, unitPrice: '11.50', currency: 'PEN' });
  });

  it('agrega varias líneas, modifica a 131.00, quita una línea y cancela sin mover stock', async () => {
    const scope = await resolve();
    const cement = productId('CEMENTO-PORTLAND-I');
    const brush = productId('BROCHA-2');
    const first = await service.updateCart(scope, {
      items: [{ productId: cement, quantity: 3 }, { productId: brush, quantity: 2 }],
    });
    expect(first).toMatchObject({ total: '102.50', currency: 'PEN' });
    expect((await service.getOrderSummary(scope)).text).toContain('S/ 102.50');
    const second = await service.updateCart(scope, { items: [{ productId: cement, quantity: 4 }] });
    expect(second).toMatchObject({ total: '131.00', version: first.version + 1 });
    expect(second.lines).toHaveLength(2);
    expect(await service.updateCart(scope, { items: [{ productId: cement, quantity: 4 }] }))
      .toEqual(second);
    expect(await service.updateCart(scope, { removeProductIds: [brush] })).toMatchObject({
      total: '114.00', lines: [{ productId: cement, quantity: 4 }],
    });
    const cancelled = await service.cancelCart(scope);
    expect(cancelled).toMatchObject({ status: 'cancelled' });
    expect(await service.cancelCart(scope)).toEqual(cancelled);
    expect(await service.getCart(scope)).toMatchObject({ lines: [], total: '0.00' });
    expect((await store.products.findById(cement)).stock).toBe(10);
    expect((await store.products.findById(brush)).stock).toBe(5);
  });

  it('rechaza cantidades inválidas o superiores al stock, duplicados y productos desconocidos', async () => {
    const scope = await resolve();
    const gloves = productId('GUANTES-NITRILO');
    for (const quantity of [0, -1, 1.5, 1001]) {
      await expect(service.updateCart(scope, { items: [{ productId: gloves, quantity }] }))
        .rejects.toMatchObject({ code: 'INVALID_ORDER_INPUT' });
    }
    await expect(service.updateCart(scope, { items: [{ productId: gloves, quantity: 2 }] }))
      .rejects.toMatchObject({ code: 'INSUFFICIENT_STOCK', details: { available: 1 } });
    await expect(service.updateCart(scope, {
      items: [{ productId: gloves, quantity: 1 }], removeProductIds: [gloves],
    })).rejects.toMatchObject({ code: 'DUPLICATE_CART_LINE' });
    await expect(service.updateCart(scope, { items: [{ productId: 4294967295, quantity: 1 }] }))
      .rejects.toMatchObject({ code: 'PRODUCT_NOT_FOUND' });
    expect((await service.getCart(scope)).lines).toEqual([]);
  });

  it('completa datos progresivamente e invalida un resumen al corregir la dirección', async () => {
    const scope = await resolve();
    await makeCart(scope, 'CEMENTO-PORTLAND-I', 1, false);
    expect(await service.saveCustomerData(scope, { fullName: customer.fullName })).toMatchObject({
      complete: false, missingFields: ['phone', 'address'],
    });
    const incomplete = await withConfirmation(scope);
    await expect(service.confirmOrder(scope, incomplete)).rejects.toMatchObject({ code: 'CUSTOMER_INCOMPLETE' });
    await service.saveCustomerData(scope, { phone: customer.phone });
    expect(await service.saveCustomerData(scope, { address: customer.address })).toMatchObject({ complete: true });
    const previous = await withConfirmation(scope);
    await service.saveCustomerData(scope, { address: 'Vía Ficticia 101' });
    await expect(service.confirmOrder(scope, previous)).rejects.toMatchObject({ code: 'SUMMARY_STALE' });
    expect((await service.getCart(scope)).summaryId).toBeNull();
  });
});

describe('confirmación y transacciones con MySQL real', () => {
  it('exige entrega del resumen, autor correcto y confirmación explícita posterior', async () => {
    const scope = await resolve();
    await makeCart(scope);
    const oldInbound = await inbound(scope);
    const draft = await service.getOrderSummary(scope);
    await expect(service.recordPresentedSummary(scope, { version: draft.version, deliveredText: 'Texto alterado' }))
      .rejects.toMatchObject({ code: 'SUMMARY_NOT_PRESENTED' });
    const assistant = await store.messages.append(scope, { role: 'assistant', content: draft.text });
    const beforeDelivery = await inbound(scope);
    await expect(service.confirmOrder(scope, { summaryId: assistant.id, inboundMessageId: beforeDelivery }))
      .rejects.toMatchObject({ code: 'SUMMARY_REQUIRED' });
    const receipt = { version: draft.version, deliveredText: draft.text };
    const { summaryId } = await service.recordPresentedSummary(scope, receipt);
    expect(await service.recordPresentedSummary(scope, receipt)).toMatchObject({ summaryId });
    await expect(service.confirmOrder(scope, { summaryId, inboundMessageId: beforeDelivery }))
      .rejects.toMatchObject({ code: 'EXPLICIT_CONFIRMATION_REQUIRED' });
    await expect(service.confirmOrder(scope, { summaryId, inboundMessageId: oldInbound }))
      .rejects.toMatchObject({ code: 'EXPLICIT_CONFIRMATION_REQUIRED' });
    for (const text of ['Sí', 'No confirmo', 'Confirmo el pedido pero quita una bolsa']) {
      await expect(service.confirmOrder(scope, { summaryId, inboundMessageId: await inbound(scope, text) }))
        .rejects.toMatchObject({ code: 'EXPLICIT_CONFIRMATION_REQUIRED' });
    }
    const fabricated = await store.messages.append(scope, { role: 'user', content: 'Confirmo el pedido.' });
    await expect(service.confirmOrder(scope, { summaryId, inboundMessageId: fabricated.id }))
      .rejects.toMatchObject({ code: 'EXPLICIT_CONFIRMATION_REQUIRED' });
    const earlier = await inbound(scope);
    await inbound(scope, 'Quiero consultarlo primero');
    await expect(service.confirmOrder(scope, { summaryId, inboundMessageId: earlier }))
      .rejects.toMatchObject({ code: 'EXPLICIT_CONFIRMATION_REQUIRED' });
  });

  it('rechaza el resumen obsoleto tras cambiar cantidades y después de cancelar', async () => {
    const scope = await resolve();
    await makeCart(scope);
    const previous = await withConfirmation(scope);
    await service.updateCart(scope, { items: [{ productId: productId('CEMENTO-PORTLAND-I'), quantity: 2 }] });
    await expect(service.confirmOrder(scope, previous)).rejects.toMatchObject({ code: 'SUMMARY_STALE' });
    const beforeCancel = await withConfirmation(scope);
    await service.cancelCart(scope);
    await expect(service.confirmOrder(scope, beforeCancel)).rejects.toMatchObject({ code: 'SUMMARY_STALE' });
  });

  it('descuenta cantidades exactas y recupera un único pedido en confirmaciones simultáneas y repetidas', async () => {
    const scope = await resolve();
    await makeCart(scope, 'CEMENTO-PORTLAND-I', 3);
    const brush = productId('BROCHA-2');
    await service.updateCart(scope, { items: [{ productId: brush, quantity: 2 }] });
    const input = await withConfirmation(scope);
    const results = await Promise.all([
      service.confirmOrder(scope, input), service.confirmOrder(scope, input), service.confirmOrder(scope, input),
    ]);
    expect(results[0]).toMatchObject({ status: 'confirmed', total: '102.50', currency: 'PEN' });
    expect(results.every((result) => result.orderId === results[0].orderId)).toBe(true);
    expect(await service.confirmOrder(scope, { ...input, inboundMessageId: await inbound(scope) })).toEqual(results[0]);
    const stored = await service.getOrder(scope, results[0].orderId);
    expect(stored.items).toMatchObject([
      { quantity: 3, unit_price: '28.50', line_total: '85.50' },
      { quantity: 2, unit_price: '8.50', line_total: '17.00' },
    ]);
    const [[count]] = await pool.execute('SELECT COUNT(*) AS count FROM orders WHERE user_id = ?', [scope.userId]);
    expect(count.count).toBe(1);
    expect((await store.products.findBySku('CEMENTO-PORTLAND-I')).stock).toBe(7);
    expect((await store.products.findById(brush)).stock).toBe(3);
    expect(await service.getCart(scope)).toMatchObject({ lines: [], customer: { complete: false } });
  });

  it('permite que solo un cliente compre simultáneamente la última llave Stillson', async () => {
    const left = await resolve();
    const right = await resolve();
    await Promise.all([makeCart(left, 'LLAVE-STILLSON-14'), makeCart(right, 'LLAVE-STILLSON-14')]);
    const inputs = await Promise.all([withConfirmation(left), withConfirmation(right)]);
    const results = await Promise.allSettled([
      service.confirmOrder(left, inputs[0]), service.confirmOrder(right, inputs[1]),
    ]);
    const [success] = results.filter(({ status }) => status === 'fulfilled');
    const failures = results.filter(({ status }) => status === 'rejected');
    expect(success.value).toMatchObject({ total: '46.00' });
    expect(failures).toHaveLength(1);
    expect(failures[0].reason.code).toBe('CATALOG_CHANGED');
    expect((await store.products.findBySku('LLAVE-STILLSON-14')).stock).toBe(0);
  });

  it('consolida un solo pedido cuando el mismo usuario envía dos confirmaciones distintas', async () => {
    const scope = await resolve();
    await makeCart(scope);
    const { summaryId, inboundMessageId: olderId } = await withConfirmation(scope);
    const newerId = await inbound(scope);
    const [older, newer] = await Promise.allSettled([
      service.confirmOrder(scope, { summaryId, inboundMessageId: olderId }),
      service.confirmOrder(scope, { summaryId, inboundMessageId: newerId }),
    ]);
    expect(newer.status).toBe('fulfilled');
    if (older.status === 'fulfilled') expect(older.value).toEqual(newer.value);
    else expect(older.reason.code).toBe('EXPLICIT_CONFIRMATION_REQUIRED');
    const [[row]] = await pool.execute('SELECT COUNT(*) AS count FROM orders WHERE user_id = ?', [scope.userId]);
    expect(row.count).toBe(1);
    expect((await store.products.findBySku('CEMENTO-PORTLAND-I')).stock).toBe(9);
  });

  it.each([
    ['precio', 'UPDATE products SET price = ? WHERE id = ?', '30.00', '30.00'],
    ['stock', 'UPDATE products SET stock = ? WHERE id = ?', 9, '28.50'],
  ])('detecta un cambio de %s y exige una confirmación posterior al nuevo resumen', async (_, sql, value, total) => {
    const scope = await resolve();
    await makeCart(scope);
    const input = await withConfirmation(scope);
    await pool.execute(sql, [value, productId('CEMENTO-PORTLAND-I')]);
    await expect(service.confirmOrder(scope, input)).rejects.toMatchObject({ code: 'CATALOG_CHANGED' });
    expect((await service.getCart(scope)).summaryId).toBeNull();
    await expect(service.confirmOrder(scope, input)).rejects.toMatchObject({ code: 'SUMMARY_STALE' });
    const nextDraft = await present(scope);
    await expect(service.confirmOrder(scope, { ...input, summaryId: nextDraft.summaryId }))
      .rejects.toMatchObject({ code: 'EXPLICIT_CONFIRMATION_REQUIRED' });
    const result = await service.confirmOrder(scope, {
      summaryId: nextDraft.summaryId, inboundMessageId: await inbound(scope),
    });
    expect(result.total).toBe(total);
  });

  it('revierte cabecera, detalle y stock ante un fallo MySQL posterior al descuento y permite reintentar', async () => {
    const scope = await resolve();
    await makeCart(scope);
    const input = await withConfirmation(scope);
    const failed = createOrderService({
      ...store,
      transaction(work) {
        return store.transaction((repos, db) => work({
          ...repos,
          orderSummaries: {
            ...repos.orderSummaries,
            async linkOrder() {
              await db.execute('UPDATE products SET stock = ? WHERE id = ?', [-1, productId('CEMENTO-PORTLAND-I')]);
            },
          },
        }));
      },
    });
    await expect(failed.confirmOrder(scope, input)).rejects.toMatchObject({ code: 'ORDER_STORAGE_UNAVAILABLE' });
    const [[count]] = await pool.execute('SELECT COUNT(*) AS count FROM orders WHERE user_id = ?', [scope.userId]);
    expect(count.count).toBe(0);
    expect((await store.products.findBySku('CEMENTO-PORTLAND-I')).stock).toBe(10);
    expect(await service.getCart(scope)).toMatchObject({ summaryId: input.summaryId });
    expect(await service.confirmOrder(scope, input)).toMatchObject({ total: '28.50' });
  });

  it('aísla los carritos, resúmenes y pedidos de usuarios y canales distintos', async () => {
    const sameExternalId = randomUUID();
    const mine = await resolve('rest', sameExternalId);
    const other = await resolve('messenger', sameExternalId);
    const unrelated = await resolve();
    await makeCart(mine);
    const myInput = await withConfirmation(mine);
    expect((await service.getCart(other)).lines).toEqual([]);
    await expect(service.cancelCart({ ...mine, userId: other.userId }))
      .rejects.toMatchObject({ code: 'ORDER_SCOPE_NOT_FOUND' });
    await expect(service.confirmOrder(other, myInput)).rejects.toMatchObject({ code: 'SUMMARY_REQUIRED' });
    const order = await service.confirmOrder(mine, myInput);
    await expect(service.getOrder(other, order.orderId)).rejects.toMatchObject({ code: 'ORDER_NOT_FOUND' });
    await expect(service.getOrder(unrelated, order.orderId)).rejects.toMatchObject({ code: 'ORDER_NOT_FOUND' });
  });

  it('recupera carrito y pedido desde un proceso de aplicación nuevo', async () => {
    const scope = await resolve();
    await makeCart(scope, 'BROCHA-2', 2);
    const confirmation = await withConfirmation(scope);
    const order = await service.confirmOrder(scope, confirmation);
    await makeCart(scope, 'GUANTES-NITRILO');
    const script = `
      import { createOrderService } from './src/application/orders.js';
      import { loadConfig } from './src/config/env.js';
      import { createMySqlPool } from './src/infrastructure/mysql/connection.js';
      import { createPersistence } from './src/infrastructure/mysql/persistence.js';
      const pool = createMySqlPool({ ...loadConfig(), MYSQL_DATABASE: 'ferrebot_test_orders' });
      const service = createOrderService(createPersistence(pool));
      try {
        const { scope, orderId, confirmation } = JSON.parse(process.argv[1]);
        const order = await service.getOrder(scope, orderId);
        const retry = await service.confirmOrder(scope, confirmation);
        const cart = await service.getCart(scope);
        console.log(JSON.stringify({
          orderTotal: order.total, cartTotal: cart.total, count: cart.lines.length, retryId: retry.orderId,
        }));
      } finally { await pool.end(); }
    `;
    const { stdout } = await promisify(execFile)(process.execPath, [
      '--input-type=module', '-e', script, JSON.stringify({ scope, orderId: order.orderId, confirmation }),
    ]);
    expect(JSON.parse(stdout)).toEqual({ orderTotal: '17.00', cartTotal: '11.50', count: 1, retryId: order.orderId });
  });
});
