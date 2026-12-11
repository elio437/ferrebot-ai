import { Writable } from 'node:stream';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { createLogger } from '../src/config/logger.js';

function fixture({ env, checks, logger = createLogger('silent') } = {}) {
  const probes = { mysql: vi.fn(), qdrant: vi.fn(), ...checks };
  const config = loadConfig({ MYSQL_PASSWORD: 'fixture-password', ...env });
  return { probes, http: request(createApp({ config, logger, checks: probes })) };
}

describe('health endpoints', () => {
  it('returns liveness without touching dependencies', async () => {
    const { http, probes } = fixture();
    const response = await http.get('/health').expect(200, { status: 'ok' });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['x-request-id']).toMatch(/^[a-f0-9-]{36}$/);
    expect(probes.mysql).not.toHaveBeenCalled();
    expect(probes.qdrant).not.toHaveBeenCalled();
  });

  it('calls both probes and returns 200 when both are ready', async () => {
    const { http, probes } = fixture();
    await http.get('/ready').expect(200, {
      status: 'ready',
      dependencies: { mysql: 'up', qdrant: 'up' },
    });
    expect(probes.mysql).toHaveBeenCalledOnce();
    expect(probes.qdrant).toHaveBeenCalledOnce();
  });

  it.each(['mysql', 'qdrant'])('returns 503 if %s fails and keeps liveness', async (dependency) => {
    const { http } = fixture({ checks: {
      [dependency]: () => { throw new Error('private connection details'); },
    } });
    await http.get('/ready').expect(503, {
      status: 'not_ready',
      dependencies: { mysql: 'up', qdrant: 'up', [dependency]: 'down' },
    });
    await http.get('/health').expect(200);
  });
});

describe('HTTP security and errors', () => {
  it('sets Helmet headers and allows requests without an Origin header', async () => {
    const { http } = fixture();
    const response = await http.get('/health').expect(200);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['x-powered-by']).toBeUndefined();
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('permits preflight for a configured origin and rejects a different origin', async () => {
    const allowed = 'https://allowed.example';
    const { http } = fixture({ env: { CORS_ALLOWED_ORIGINS: allowed } });
    const preflight = await http.options('/health')
      .set('Origin', allowed)
      .set('Access-Control-Request-Method', 'GET')
      .expect(204);
    expect(preflight.headers['access-control-allow-origin']).toBe(allowed);

    const denied = await http.get('/health')
      .set('Origin', 'https://allowed.example.evil.example').expect(403);
    expect(denied.body.error.code).toBe('ORIGIN_NOT_ALLOWED');
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('rejects browser origins by default', async () => {
    await fixture().http.get('/health').set('Origin', 'http://localhost:5173').expect(403);
  });

  it('returns 429 after the rate limit with an opaque request ID', async () => {
    const { http } = fixture({ env: { RATE_LIMIT_MAX: '1' } });
    await http.get('/health').expect(200);
    const response = await http.get('/health').expect(429);
    expect(response.body).toEqual({
      error: { code: 'RATE_LIMITED', requestId: response.headers['x-request-id'] },
    });
    expect(response.headers['retry-after']).toBeDefined();
  });

  it('returns 404 for an unknown route', async () => {
    const response = await fixture().http.get('/missing').expect(404);
    expect(response.body.error.code).toBe('NOT_FOUND');
  });

  it('handles malformed JSON without logging fields, query strings or headers', async () => {
    const lines = [];
    const destination = new Writable({
      write(chunk, encoding, done) {
        lines.push(chunk.toString());
        done();
      },
    });
    const { http } = fixture({ logger: createLogger('info', destination) });
    const response = await http.post('/missing?token=fixture-query')
      .set('Authorization', 'Bearer fixture-header')
      .set('Content-Type', 'application/json')
      .send('{"name":"fixture-body",').expect(400);
    expect(response.body).toEqual({
      error: { code: 'INVALID_JSON', requestId: response.headers['x-request-id'] },
    });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ method: 'POST', statusCode: 400 });
    expect(lines[0]).not.toContain('fixture-');
  });

  it('returns 413 for oversized JSON', async () => {
    const response = await fixture().http.post('/missing').send({ message: 'a'.repeat(17000) })
      .expect(413);
    expect(response.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });
});
