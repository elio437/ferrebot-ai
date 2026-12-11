import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createMessengerProcessor } from '../src/application/messenger.js';
import { createOrderService } from '../src/application/orders.js';
import { loadConfig } from '../src/config/env.js';
import { loadChatConfig } from '../src/config/chat.js';
import { loadMessengerConfig } from '../src/config/messenger.js';
import { loadRagConfig } from '../src/config/rag.js';
import { createLogger } from '../src/config/logger.js';
import { ChatError, greeting } from '../src/domain/chat.js';
import { MessengerError, sendWindowMs } from '../src/domain/messenger.js';
import { configureChat } from '../src/infrastructure/chat.js';
import { configureKnowledge } from '../src/infrastructure/rag.js';
import { createMySqlPool } from '../src/infrastructure/mysql/connection.js';
import { createMessengerQueue } from '../src/infrastructure/mysql/messenger.js';
import { applyMigrations } from '../src/infrastructure/mysql/migrations.js';
import { createPersistence } from '../src/infrastructure/mysql/persistence.js';
import { seedProducts } from '../src/infrastructure/mysql/seed.js';
import { createWebhookApp } from '../src/interfaces/http/webhook.js';
import { products } from '../seeds/products.js';

let pool;
let persistence;
const logger = createLogger('silent');
const config = loadChatConfig({ NODE_ENV: 'test', CHAT_PROVIDER: 'mock' });
const ragEnv = {
  NODE_ENV: 'test', EMBEDDING_PROVIDER: 'mock', RAG_COLLECTION_PREFIX: 'ferrebot_faq_test_prp003',
  QDRANT_URL: process.env.QDRANT_URL || 'http://127.0.0.1:6333',
};
const fixtureUser = '29911';

beforeAll(async () => {
  const settings = loadConfig();
  if (!/^ferrebot_test(?:_[a-z0-9]+)?$/u.test(settings.MYSQL_DATABASE)) throw new Error('Se necesita MySQL de pruebas');
  pool = createMySqlPool({ ...settings, MYSQL_DATABASE: 'ferrebot_test_messenger' });
  persistence = createPersistence(pool);
  await applyMigrations(pool);
  await seedProducts(pool, products);
  await configureKnowledge(loadRagConfig(ragEnv)).service().index();
});
afterAll(async () => pool?.end());

function fixture(options = {}) {
  const page = options.page ?? String(randomInt(100000000000, 999999999999));
  const settings = loadMessengerConfig({
    MESSENGER_ENABLED: 'true', META_PAGE_ID: page, META_APP_SECRET: 'test-messenger-hmac',
    META_VERIFY_TOKEN: 'test-messenger-verify', META_PAGE_ACCESS_TOKEN: 'test-page-access',
  });
  const queue = createMessengerQueue(pool);
  const chat = options.chat ?? configureChat({ persistence, config, env: ragEnv });
  const sender = options.sender ?? { send: vi.fn(async () => `mid.${randomUUID()}`) };
  const http = request(createWebhookApp({ config: settings, queue, logger }));
  let clock = Date.now() - 1000;
  function sign(event) {
    const raw = JSON.stringify({ object: 'page', entry: [{ id: page, messaging: [event] }] });
    const signature = createHmac('sha256', settings.META_APP_SECRET).update(raw).digest('hex');
    return http.post('/webhook').set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', `sha256=${signature}`).send(raw);
  }
  return {
    page, queue, sender, chat,
    createWorker: (workerQueue = createMessengerQueue(pool)) =>
      createMessengerProcessor({ pageId: page, queue: workerQueue, chat, sender, logger }),
    message(text, { mid = randomUUID(), psid = fixtureUser, timestamp = ++clock } = {}) {
      return sign({ sender: { id: psid }, recipient: { id: page }, timestamp, message: { mid, text } });
    },
    delivery(mids, { psid = fixtureUser, timestamp = ++clock } = {}) {
      return sign({ sender: { id: psid }, recipient: { id: page }, timestamp, delivery: { mids } });
    },
    timestamp: () => ++clock,
    async rows() {
      const [rows] = await pool.execute('SELECT * FROM messenger_events WHERE page_id = ? ORDER BY id', [page]);
      return rows;
    },
  };
}

describe('Messenger HTTP y cola MySQL real con Meta e IA simulados', () => {
  it('mantiene la cotización en los tres turnos de la revisión pública', async () => {
    const ctx = fixture();
    const worker = ctx.createWorker();
    const paint = await persistence.products.findBySku('PINTURA-LATEX-BLANCA');
    const brushes = await persistence.products.findBySku('BROCHA-2');
    const scenarios = [
      ['Estoy arreglando mi habitación y quiero pintar las paredes. ¿Qué me recomiendas?', /pintura[\s\S]*brocha/iu],
      ['¿Cuánto me sale una pintura y dos brochas?', /^(?=.*S\/ 45\.00)(?=.*S\/ 17\.00).*total serían S\/ 62\.00/isu],
      ['¿Y si mejor llevo dos pinturas y tres brochas?', /^(?=.*S\/ 90\.00)(?=.*S\/ 25\.50).*total serían S\/ 115\.50/isu],
    ];
    for (const [message, expected] of scenarios) {
      await ctx.message(message).expect(200);
      await worker.processNext();
      expect(ctx.sender.send.mock.lastCall[1]).toMatch(expected);
    }
    const scope = await persistence.resolveConversation({ channel: 'messenger', externalId: `${ctx.page}:${fixtureUser}` });
    expect(await persistence.carts.find(scope)).toBeNull();
    expect(await persistence.products.findBySku('PINTURA-LATEX-BLANCA')).toEqual(paint);
    expect(await persistence.products.findBySku('BROCHA-2')).toEqual(brushes);
  });

  it('mantiene el envío de la respuesta aunque falle el indicador de escritura', async () => {
    const chat = { send: vi.fn(async () => {
      await delay(425);
      return { reply: 'Respuesta verificada', requiresDeliveryAck: false };
    }) };
    const sender = { typing: vi.fn().mockRejectedValue(new Error('fallo simulado')),
      send: vi.fn().mockResolvedValue('m.sent_despite_typing') };
    const ctx = fixture({ chat, sender });
    await ctx.message('Consulta lenta').expect(200);
    await ctx.createWorker().processNext();
    expect(sender.typing.mock.calls.map(([, active]) => active)).toEqual([true, false]);
    expect(sender.send).toHaveBeenCalledWith(fixtureUser, 'Respuesta verificada');
    expect((await ctx.rows())[0].status).toBe('done');
  });

  it('reutiliza el agente, Qdrant y MySQL para responder FAQ y stock por el canal', async () => {
    const ctx = fixture();
    const worker = ctx.createWorker();
    await ctx.message('¿Cuál es el horario de atención?').expect(200);
    await worker.processNext();
    expect(ctx.sender.send.mock.calls[0][1]).toContain('lunes a sábado');
    await ctx.message('¿Precio del cemento?').expect(200);
    await worker.processNext();
    expect(ctx.sender.send.mock.calls[1][1]).toContain('S/ 28.50');
    expect(ctx.sender.send.mock.calls[1][1]).not.toContain(greeting);
  });

  it('persiste antes del ACK, deduplica entregas concurrentes y retoma una cola tras recrear el worker', async () => {
    const ctx = fixture();
    const mid = 'm.test-replayed';
    const accepted = await Promise.all([
      ctx.message('Hola', { mid }).expect(200),
      ctx.message('Hola', { mid }).expect(200),
      ctx.message('Hola', { mid }).expect(200),
    ]);
    expect(accepted).toHaveLength(3);
    const [pending] = await ctx.rows();
    expect(await ctx.rows()).toHaveLength(1);
    expect(pending.status).toBe('pending');
    expect(ctx.sender.send).not.toHaveBeenCalled();
    expect(await ctx.createWorker().processNext()).toBe(true);
    expect(ctx.sender.send).toHaveBeenCalledOnce();
    expect(ctx.sender.send.mock.calls[0][1]).toContain(greeting);
    expect((await ctx.rows())[0].status).toBe('done');
    await ctx.message('Contenido distinto', { mid }).expect(409);
    expect(await ctx.createWorker().processNext()).toBe(false);
  });

  it('separa el saludo de cada usuario, página y canal con workers simultáneos', async () => {
    const ctx = fixture();
    const other = fixture();
    await Promise.all([ctx.message('Hola').expect(200), ctx.message('Hola', { psid: '28822' }).expect(200),
      other.message('Hola').expect(200)]);
    await Promise.all([ctx.createWorker().processNext(), ctx.createWorker().processNext(), other.createWorker().processNext()]);
    while (await ctx.createWorker().processNext()) { /* drain pending fixtures */ }
    expect(ctx.sender.send).toHaveBeenCalledTimes(2);
    expect(other.sender.send).toHaveBeenCalledOnce();
    for (const [, text] of [...ctx.sender.send.mock.calls, ...other.sender.send.mock.calls]) expect(text).toContain(greeting);
    await ctx.message('Hola').expect(200);
    await ctx.createWorker().processNext();
    expect(ctx.sender.send.mock.calls.at(-1)[1]).not.toContain(greeting);
    const inboxUser = await persistence.resolveConversation({ channel: 'messenger', externalId: `${ctx.page}:${fixtureUser}` });
    const restUser = await persistence.resolveConversation({ channel: 'rest', externalId: `${ctx.page}:${fixtureUser}` });
    expect(restUser.userId).not.toBe(inboxUser.userId);
  });

  it('reintenta la respuesta ante un rechazo 429 sin volver a ejecutar el turno', async () => {
    const real = configureChat({ persistence, config, env: ragEnv });
    const chat = { ...real, send: vi.fn(real.send) };
    const sender = { send: vi.fn()
      .mockRejectedValueOnce(new MessengerError('META_SEND_RATE_LIMIT', 503, { retry: true }))
      .mockResolvedValueOnce('m.recovered') };
    const ctx = fixture({ chat, sender });
    await ctx.message('Hola').expect(200);
    await ctx.createWorker().processNext();
    const [pending] = await ctx.rows();
    expect(pending).toMatchObject({ status: 'pending', attempts: 1, failure_code: 'META_SEND_RATE_LIMIT' });
    await pool.execute('UPDATE messenger_events SET next_attempt_at = CURRENT_TIMESTAMP(3) WHERE id = ?', [pending.id]);
    await ctx.createWorker().processNext();
    expect((await ctx.rows())[0].status).toBe('done');
    expect(chat.send).toHaveBeenCalledOnce();
    expect(sender.send).toHaveBeenCalledTimes(2);
  });

  it('no reenvía tras un timeout ambiguo o una interrupción durante el despacho', async () => {
    const sender = { send: vi.fn().mockRejectedValue(new MessengerError('META_SEND_TIMEOUT', 503, { uncertain: true })) };
    const ctx = fixture({ sender });
    await ctx.message('Hola').expect(200);
    await ctx.createWorker().processNext();
    const [timedOut] = await ctx.rows();
    expect(timedOut.status).toBe('uncertain');
    await ctx.message('otra consulta').expect(200);
    const [crashed] = (await ctx.rows()).slice(1);
    await ctx.queue.stage(crashed.id, ['Respuesta pendiente'], false);
    await ctx.queue.startPart(crashed.id, 0);
    await ctx.createWorker().processNext();
    expect((await ctx.rows())[1].status).toBe('uncertain');
    expect(sender.send).toHaveBeenCalledOnce();
  });

  it.each(['AI_TIMEOUT', 'KNOWLEDGE_UNAVAILABLE', 'MYSQL_UNAVAILABLE'])(
    'conserva el evento pendiente y recupera el turno tras %s', async (code) => {
      const chat = { send: vi.fn().mockRejectedValueOnce(new ChatError(code, 503))
        .mockResolvedValue({ reply: 'Respuesta simulada', requiresDeliveryAck: false }) };
      const ctx = fixture({ chat });
      await ctx.message('Hola').expect(200);
      await ctx.createWorker().processNext();
      const [pending] = await ctx.rows();
      expect(pending).toMatchObject({ status: 'pending', attempts: 1, failure_code: code });
      expect(ctx.sender.send).not.toHaveBeenCalled();
      await pool.execute('UPDATE messenger_events SET next_attempt_at = CURRENT_TIMESTAMP(3) WHERE id = ?', [pending.id]);
      await ctx.createWorker().processNext();
      expect(chat.send.mock.calls[0][1].messageId).toBe(chat.send.mock.calls[1][1].messageId);
      expect(ctx.sender.send).toHaveBeenCalledOnce();
      expect((await ctx.rows())[0].status).toBe('done');
    },
  );

  it('respeta la ventana de respuesta sin consumir el turno ni enviar', async () => {
    const chat = { send: vi.fn() };
    const ctx = fixture({ chat });
    await ctx.message('Hola', { timestamp: Date.now() - sendWindowMs - 1000 }).expect(200);
    await ctx.createWorker().processNext();
    expect(chat.send).not.toHaveBeenCalled();
    expect(ctx.sender.send).not.toHaveBeenCalled();
    expect((await ctx.rows())[0]).toMatchObject({ status: 'failed', failure_code: 'META_WINDOW_EXPIRED' });
  });

  it('espera todos los fragmentos de un resumen y evita que otro PSID acredite su entrega', async () => {
    const chat = { send: vi.fn().mockResolvedValue({ reply: 'x'.repeat(3000), requiresDeliveryAck: true }),
      acknowledgeDelivery: vi.fn().mockResolvedValue({ delivered: true }) };
    const ctx = fixture({ chat });
    const worker = ctx.createWorker();
    await ctx.message('Dame el resumen').expect(200);
    await worker.processNext();
    const [first, second] = await Promise.all(ctx.sender.send.mock.results.map(({ value }) => value));
    await ctx.delivery([first, second], { psid: '39922' }).expect(200);
    await worker.processNext();
    await worker.processNext();
    await ctx.delivery([first]).expect(200);
    await worker.processNext();
    expect(chat.acknowledgeDelivery).not.toHaveBeenCalled();
    await ctx.delivery([second]).expect(200);
    await worker.processNext();
    expect(chat.acknowledgeDelivery).toHaveBeenCalledOnce();
    expect(chat.acknowledgeDelivery.mock.calls[0][0]).toEqual({ channel: 'messenger', externalId: `${ctx.page}:${fixtureUser}` });
  });

  it('guarda un único pedido tras la entrega del resumen y no descuenta dos veces', async () => {
    const cement = await persistence.products.findBySku('CEMENTO-PORTLAND-I');
    const brushes = await persistence.products.findBySku('BROCHA-2');
    const ctx = fixture();
    try {
      const worker = ctx.createWorker();
      async function turn(text, options) {
        await ctx.message(text, options).expect(200);
        await worker.processNext();
        return ctx.sender.send.mock.calls.at(-1)[1];
      }
      expect(await turn('Agrega 3 bolsas de cemento y 2 brochas de dos pulgadas a mi carrito.')).toContain('S/ 102.50');
      expect(await turn('Cambia a 4 cementos y conserva las 2 brochas.')).toContain('S/ 131.00');
      expect(await turn('Mi nombre es Cliente Sintético.')).toContain('Guardé');
      expect(await turn('Mi número de celular es 900000100.')).toContain('Guardé');
      expect(await turn('Mi dirección de entrega es Vía Ficticia 101.'))
        .toMatch(/131\.00[\s\S]*Nombre: Cliente Sintético[\s\S]*Dirección: Vía Ficticia 101/u);
      const summaryMid = await ctx.sender.send.mock.results.at(-1).value;
      expect(await turn('Confirmo el pedido.')).toContain('reconoce el resumen');
      const early = ctx.timestamp();
      await ctx.delivery([summaryMid]).expect(200);
      await worker.processNext();
      expect(await turn('Confirmo el pedido.', { timestamp: early })).toContain('reconoce el resumen');
      const mid = 'm-confirm-once';
      expect(await turn('Confirmo el pedido.', { mid })).toContain('quedó registrado');
      const sent = ctx.sender.send.mock.calls.length;
      await ctx.message('Confirmo el pedido.', { mid }).expect(200);
      expect(await worker.processNext()).toBe(false);
      expect(ctx.sender.send).toHaveBeenCalledTimes(sent);
      expect((await persistence.products.findBySku(cement.sku)).stock).toBe(cement.stock - 4);
      expect((await persistence.products.findBySku(brushes.sku)).stock).toBe(brushes.stock - 2);
      const scope = await persistence.resolveConversation({ channel: 'messenger', externalId: `${ctx.page}:${fixtureUser}` });
      const [[{ count }]] = await pool.execute('SELECT COUNT(*) AS count FROM orders WHERE user_id = ?', [scope.userId]);
      expect(count).toBe(1);
      const [[row]] = await pool.execute('SELECT id FROM orders WHERE user_id = ?', [scope.userId]);
      expect((await createOrderService(persistence).getOrder(scope, row.id)).total).toBe('131.00');
    } finally {
      await pool.execute('UPDATE products SET stock = ? WHERE id = ?', [cement.stock, cement.id]);
      await pool.execute('UPDATE products SET stock = ? WHERE id = ?', [brushes.stock, brushes.id]);
    }
  });

  it('exige el acuse del resumen modificado si el worker se interrumpe antes de fecharlo', async () => {
    const ctx = fixture();
    const other = fixture();
    const restartQueue = createMessengerQueue(pool);
    const interruptedQueue = {
      ...restartQueue,
      acknowledge: vi.fn().mockRejectedValueOnce(new Error('Interrupción al guardar el acuse de Messenger'))
        .mockImplementation(restartQueue.acknowledge),
    };
    const worker = ctx.createWorker(interruptedQueue);
    const brush = await persistence.products.findBySku('BROCHA-2');
    const scope = await persistence.resolveConversation({ channel: 'messenger', externalId: `${ctx.page}:${fixtureUser}` });
    const orders = createOrderService(persistence);
    async function turn(text, processor = worker, options) {
      await ctx.message(text, options).expect(200);
      expect(await processor.processNext()).toBe(true);
      return ctx.sender.send.mock.calls.at(-1)[1];
    }
    async function orderCount() {
      const [[{ count }]] = await pool.execute('SELECT COUNT(*) AS count FROM orders WHERE user_id = ?', [scope.userId]);
      return count;
    }

    try {
      await turn('Agrega 1 brocha de dos pulgadas a mi carrito.');
      expect(await turn('Nombre: Cliente Sintético; Celular: 900000100; Dirección: Vía Ficticia 101.'))
        .toContain('S/ 8.50');
      const originalMid = await ctx.sender.send.mock.results.at(-1).value;
      await ctx.delivery([originalMid]).expect(200);
      expect(await ctx.createWorker().processNext()).toBe(true);
      const originalSummary = await orders.getCart(scope);
      expect(originalSummary.summaryId).toBeGreaterThan(0);
      expect(await turn('Cambia a 2 brochas de dos pulgadas.')).toContain('S/ 17.00');
      expect((await orders.getCart(scope)).summaryId).toBeNull();
      const updatedMid = await ctx.sender.send.mock.results.at(-1).value;

      await ctx.delivery([updatedMid], { psid: '39922' }).expect(200);
      await other.delivery([updatedMid]).expect(200);
      expect(await worker.processNext()).toBe(true);
      expect(await other.createWorker().processNext()).toBe(true);
      expect(await turn('Confirmo el pedido.')).toContain('reconoce el resumen');

      const early = ctx.timestamp();
      const receiptTime = ctx.timestamp();
      await ctx.delivery([updatedMid], { timestamp: receiptTime }).expect(200);
      await expect(worker.processNext()).rejects.toThrow('Interrupción al guardar el acuse de Messenger');
      const updatedSummary = await orders.getCart(scope);
      expect(updatedSummary.version).toBeGreaterThan(originalSummary.version);
      expect(updatedSummary.summaryId).toBeGreaterThan(originalSummary.summaryId);
      const [receiptPending] = (await ctx.rows()).filter(({ kind, status }) => kind === 'delivery' && status === 'pending');
      expect(receiptPending).toBeDefined();

      const restarted = ctx.createWorker();
      expect(await turn('Confirmo el pedido.', restarted, { timestamp: early })).toContain('reconoce el resumen');
      expect(await orderCount()).toBe(0);
      expect((await persistence.products.findBySku(brush.sku)).stock).toBe(brush.stock);
      expect(await restarted.processNext()).toBe(true);
      expect(await turn('Confirmo el pedido.', restarted, { timestamp: receiptTime })).toContain('reconoce el resumen');
      const mid = 'm-confirm-after-recovery';
      expect(await turn('Confirmo el pedido.', restarted, { mid })).toContain('quedó registrado');
      await ctx.message('Confirmo el pedido.', { mid }).expect(200);
      expect(await restarted.processNext()).toBe(false);
      expect(await orderCount()).toBe(1);
      expect((await persistence.products.findBySku(brush.sku)).stock).toBe(brush.stock - 2);
      const [[order]] = await pool.execute('SELECT id, total FROM orders WHERE user_id = ?', [scope.userId]);
      expect(order.total).toBe('17.00');
      const [items] = await pool.execute('SELECT quantity, unit_price FROM order_items WHERE order_id = ?', [order.id]);
      expect(items).toEqual([{ quantity: 2, unit_price: '8.50' }]);
    } finally {
      await pool.execute('UPDATE products SET stock = ? WHERE id = ?', [brush.stock, brush.id]);
    }
  });
});
