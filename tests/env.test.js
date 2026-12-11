import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/env.js';

const valid = { MYSQL_PASSWORD: 'fixture-password' };

describe('environment validation', () => {
  it('starts with local defaults and without OpenAI or Meta credentials', () => {
    expect(loadConfig(valid)).toMatchObject({
      HOST: '127.0.0.1',
      PORT: 3000,
      MYSQL_PORT: 3306,
      QDRANT_URL: 'http://127.0.0.1:6333',
      CORS_ALLOWED_ORIGINS: [],
    });
  });

  it('parses numeric settings and an exact origin list', () => {
    const config = loadConfig({
      ...valid,
      PORT: '4000',
      RATE_LIMIT_MAX: '42',
      CORS_ALLOWED_ORIGINS: 'https://a.example, http://localhost:5173',
    });
    expect(config).toMatchObject({
      PORT: 4000,
      RATE_LIMIT_MAX: 42,
      CORS_ALLOWED_ORIGINS: ['https://a.example', 'http://localhost:5173'],
    });
  });

  it.each([
    ['PORT', '65536'],
    ['MYSQL_USER', 'root'],
    ['MYSQL_PASSWORD', ' '],
    ['CORS_ALLOWED_ORIGINS', '*'],
    ['CORS_ALLOWED_ORIGINS', 'https://a.example/path'],
    ['QDRANT_URL', 'http://user:fixture-secret@localhost:6333'],
    ['READINESS_TIMEOUT_MS', '99'],
  ])('rejects invalid %s without exposing its value', (key, value) => {
    expect(() => loadConfig({ ...valid, [key]: value })).toThrowError(
      new Error(`Configuración inválida en ${key}`),
    );
  });

  it('requires a MySQL application password', () => {
    expect(() => loadConfig({})).toThrow('MYSQL_PASSWORD');
  });
});
