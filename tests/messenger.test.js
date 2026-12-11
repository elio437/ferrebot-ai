import { createHmac } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { loadMessengerConfig } from '../src/config/messenger.js';
import { splitMessengerText } from '../src/domain/messenger.js';
import { createMetaSender } from '../src/infrastructure/meta/send.js';
import { createWebhookApp } from '../src/interfaces/http/webhook.js';

const logger = { warn: vi.fn(), info: vi.fn() };
const config = loadMessengerConfig({
  MESSENGER_ENABLED: 'true', META_PAGE_ID: '101', META_APP_SECRET: 'synthetic-hmac',
  META_VERIFY_TOKEN: 'synthetic-verify', META_PAGE_ACCESS_TOKEN: 'synthetic-page',
});

function sign(raw) {
  return `sha256=${createHmac('sha256', config.META_APP_SECRET).update(raw).digest('hex')}`;
}

function notification(overrides = {}) {
  return {
    object: 'page', entry: [{ id: '101', messaging: [{
      sender: { id: '201' }, recipient: { id: '101' }, timestamp: Date.now(),
      message: { mid: 'm_mock.1', text: 'Hola' }, ...overrides,
    }] }],
  };
}

function fixture(enqueue = vi.fn().mockResolvedValue(undefined), settings = config) {
  const client = request(createWebhookApp({ config: settings, logger, queue: { enqueue } }));
  return {
    client, enqueue,
    post(raw, signature = sign(raw)) {
      const req = client.post('/webhook').set('Content-Type', 'application/json').send(raw);
      return signature ? req.set('X-Hub-Signature-256', signature) : req;
    },
  };
}

describe('webhook de Messenger', () => {
  it('responde solo al desafío válido y no refleja el Verify Token', async () => {
    const { client } = fixture();
    const result = await client.get('/webhook').query({
      'hub.mode': 'subscribe', 'hub.verify_token': 'synthetic-verify', 'hub.challenge': '48152',
    }).expect(200, '48152');
    expect(result.text).not.toContain('synthetic');
    for (const fields of [
      { 'hub.verify_token': 'incorrecto' }, { 'hub.mode': 'unknown' }, { 'hub.challenge': 'texto' },
    ]) {
      await client.get('/webhook').query({
        'hub.mode': 'subscribe', 'hub.verify_token': 'synthetic-verify', 'hub.challenge': '48152', ...fields,
      }).expect(403);
    }
  });

  it('valida bytes originales y espera la persistencia antes de responder 200', async () => {
    let flush;
    let observed;
    const entered = new Promise((resolve) => { observed = resolve; });
    const enqueue = vi.fn(() => new Promise((resolve) => { flush = resolve; observed(); }));
    const { post } = fixture(enqueue);
    const raw = JSON.stringify(notification(), null, 2);
    let complete = false;
    const accepted = post(raw).expect(200).then(() => { complete = true; });
    await entered;
    expect(complete).toBe(false);
    expect(enqueue).toHaveBeenCalledWith([expect.objectContaining({ psid: '201', text: 'Hola', kind: 'message' })]);
    flush();
    await accepted;
  });

  it('rechaza firma alterada, incorrecta, ausente y JSON inválido antes de encolar', async () => {
    const { post, enqueue } = fixture();
    const raw = JSON.stringify(notification());
    await post(raw, '').expect(403);
    await post(raw, `sha256=${'1'.repeat(64)}`).expect(403);
    await post(raw.replace('Hola', 'Alterado'), sign(raw)).expect(403);
    await post('{"no":"cerrado"').expect(400);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('limita bytes y admite únicamente JSON no comprimido', async () => {
    const { post, client } = fixture();
    await post(JSON.stringify({ data: 'a'.repeat(66000) })).expect(413);
    await client.post('/webhook').set('Content-Type', 'text/plain').send('x').expect(415);
    await client.post('/webhook').set('Content-Type', 'application/json').set('Content-Encoding', 'gzip')
      .send('{}').expect(415);
  });

  it('rechaza otra página o destinatario en un mensaje firmado', async () => {
    const { post, enqueue } = fixture();
    const payload = notification();
    payload.entry[0].id = '999';
    await post(JSON.stringify(payload)).expect(403);
    await post(JSON.stringify(notification({ recipient: { id: '999' } }))).expect(403);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('ignora ecos, adjuntos, postbacks y watermarks sin identificadores', async () => {
    const { post, enqueue } = fixture();
    for (const event of [
      { message: { mid: 'echo', is_echo: true, text: 'Echo' }, recipient: { id: '201' } },
      { message: { mid: 'attachment', attachments: [{ type: 'image' }] } },
      { message: undefined, postback: { payload: 'MENU' } },
      { message: undefined, delivery: { watermark: Date.now() } },
    ]) {
      await post(JSON.stringify(notification(event))).expect(200);
    }
    expect(enqueue.mock.calls.every(([events]) => events.length === 0)).toBe(true);
    expect(logger.info).toHaveBeenLastCalledWith(expect.objectContaining({
      deliveries: { midsOnly: 0, watermarkOnly: 1, both: 0, neither: 0 },
    }), 'messenger webhook accepted');
    const receipt = notification({ message: undefined, delivery: { mids: ['private-mid-fixture'], watermark: Date.now() } });
    await post(JSON.stringify(receipt)).expect(200);
    expect(enqueue).toHaveBeenLastCalledWith([expect.objectContaining({ kind: 'delivery' })]);
    expect(logger.info).toHaveBeenLastCalledWith(expect.objectContaining({
      deliveries: { midsOnly: 0, watermarkOnly: 0, both: 1, neither: 0 },
    }), 'messenger webhook accepted');
    expect(JSON.stringify(logger.info.mock.lastCall)).not.toMatch(/private-mid-fixture|psid|signature|secret/iu);
  });

  it('bloquea REST, OpenAPI, sondas, otras rutas y métodos no admitidos', async () => {
    const { client } = fixture();
    for (const path of ['/api/v1/chat/messages', '/openapi.json', '/health', '/ready', '/webhook/', '/Webhook']) {
      await client.get(path).expect(404);
    }
    for (const method of ['put', 'head', 'options', 'delete', 'patch']) await client[method]('/webhook').expect(405);
    await fixture(undefined, { ...config, MESSENGER_ENABLED: false }).client.get('/webhook').expect(503);
    expect(() => loadMessengerConfig({ MESSENGER_ENABLED: 'true' })).toThrow('incompleta');
    expect(() => loadMessengerConfig({ META_WEBHOOK_PORT: '3000' }, 3000)).toThrow('puerto distinto');
  });

  it('responde 503 si falla MySQL sin incluir la excepción en logs ni respuesta', async () => {
    logger.warn.mockClear();
    const { post } = fixture(vi.fn().mockRejectedValue(new Error('secret-synthetic')));
    const res = await post(JSON.stringify(notification())).expect(503);
    expect(res.text).not.toContain('secret-synthetic');
    expect(logger.warn.mock.calls.flat().join(' ')).not.toContain('secret-synthetic');
    expect(logger.warn).toHaveBeenCalledWith({ code: 'META_INBOX_UNAVAILABLE' }, expect.any(String));
  });
});

describe('contrato Send API', () => {
  it('envía acciones de escritura separadas y tolera que Meta las rechace', async () => {
    const transport = vi.fn().mockResolvedValueOnce(Response.json({ recipient_id: '201' }))
      .mockResolvedValueOnce(Response.json({ error: { message: 'detalle privado' } }, { status: 403 }));
    const sender = createMetaSender(config, transport);
    await expect(sender.typing('201', true)).resolves.toBe(true);
    await expect(sender.typing('201', false)).resolves.toBe(false);
    expect(transport.mock.calls.map(([, options]) => JSON.parse(options.body))).toEqual([
      { recipient: { id: '201' }, sender_action: 'typing_on' },
      { recipient: { id: '201' }, sender_action: 'typing_off' },
    ]);
  });

  it('envía RESPONSE con token en cabecera y valida PSID e ID devueltos', async () => {
    const transport = vi.fn(async () => Response.json({ recipient_id: '201', message_id: 'm_sent' }));
    const sender = createMetaSender(config, transport);
    await expect(sender.send('201', 'Hola')).resolves.toBe('m_sent');
    const [[url, options]] = transport.mock.calls;
    expect(url).toBe('https://graph.facebook.com/v27.0/101/messages');
    expect(options.headers.Authorization).toBe('Bearer synthetic-page');
    expect(JSON.parse(options.body)).toEqual({
      recipient: { id: '201' }, messaging_type: 'RESPONSE', message: { text: 'Hola' },
    });
    expect(options.redirect).toBe('error');
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it('clasifica 429, credencial inválida, 5xx y timeout sin propagar detalles de Meta', async () => {
    for (const [status, raw, expected] of [
      [429, 4, { code: 'META_SEND_RATE_LIMIT', retry: true }],
      [401, 190, { code: 'META_SEND_TOKEN', retry: false }],
      [403, 200, { code: 'META_SEND_PERMISSION', retry: false }],
      [500, 2, { code: 'META_SEND_UNCERTAIN', uncertain: true }],
    ]) {
      const sender = createMetaSender(config, async () => Response.json({ error: { code: raw, message: 'secreto' } }, { status }));
      await expect(sender.send('201', 'Hola')).rejects.toMatchObject(expected);
    }
    const timeout = createMetaSender(config, async () => { throw new DOMException('secreto', 'TimeoutError'); });
    await expect(timeout.send('201', 'Hola')).rejects.toMatchObject({
      code: 'META_SEND_TIMEOUT', uncertain: true, message: 'META_SEND_TIMEOUT',
    });
  });

  it('fragmenta sin perder texto ni cortar un carácter suplementario', () => {
    const text = `${'a'.repeat(1999)}🙂${' línea con espacios '.repeat(300)}`;
    const parts = splitMessengerText(text);
    expect(parts.join('')).toBe(text);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(2000);
      expect(part.isWellFormed()).toBe(true);
    }
  });
});
