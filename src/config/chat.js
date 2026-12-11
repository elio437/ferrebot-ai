import { z } from 'zod';
import { ChatError } from '../domain/chat.js';

const integer = (min, max, value) => z.coerce.number().int().min(min).max(max).default(value);
const tokens = z.record(
  z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u),
  z.string().regex(/^[a-fA-F0-9]{64}$/u),
);
const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  CHAT_PROVIDER: z.enum(['openai', 'mock']).default('openai'),
  OPENAI_API_KEY: z.string().trim().optional(),
  OPENAI_CHAT_MODEL: z.string().regex(/^gpt-[56][\w.-]*$/u).default('gpt-6-luna'),
  CHAT_MAX_OUTPUT_TOKENS: integer(128, 1000, 300),
  CHAT_MAX_ITERATIONS: integer(2, 12, 8),
  CHAT_MAX_TOOL_CALLS: integer(1, 16, 8),
  CHAT_HISTORY_MESSAGES: integer(1, 20, 8),
  CHAT_TURN_TIMEOUT_MS: integer(100, 60000, 18000),
  OPENAI_CHAT_TIMEOUT_MS: integer(100, 30000, 6000),
  OPENAI_CHAT_MAX_RETRIES: integer(0, 1, 1),
  CHAT_REST_TOKENS: z.string().default('{}'),
});

export function loadChatConfig(env = process.env) {
  const result = schema.safeParse(env);
  if (!result.success) throw new ChatError('CHAT_CONFIG', 503);
  const config = result.data;
  if (config.NODE_ENV === 'production' && config.CHAT_PROVIDER === 'mock') throw new ChatError('CHAT_CONFIG', 503);
  let parsed;
  try {
    parsed = tokens.parse(JSON.parse(config.CHAT_REST_TOKENS || '{}'));
  } catch {
    throw new ChatError('CHAT_AUTH_CONFIG', 503);
  }
  const entries = Object.entries(parsed).map(([principal, token]) => [principal, token.toLowerCase()]);
  if (new Set(entries.map(([, token]) => token)).size !== entries.length) throw new ChatError('CHAT_AUTH_CONFIG', 503);
  return { ...config, CHAT_REST_TOKENS: Object.fromEntries(entries) };
}
