import { z } from 'zod';

const port = z.coerce.number().int().min(1).max(65535);
const name = z.string().regex(/^[a-zA-Z0-9_]+$/);
const origin = z.url({ protocol: /^https?$/ }).refine(
  (value) => URL.canParse(value) && new URL(value).origin === value,
  'Use exact HTTP origins without paths or trailing slashes',
);
export const qdrantUrlSchema = z.url({ protocol: /^https?$/ }).refine((value) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return !url.username && !url.password && !url.search && !url.hash && url.pathname === '/';
}).default('http://127.0.0.1:6333');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().trim().min(1).default('127.0.0.1'),
  PORT: port.default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  CORS_ALLOWED_ORIGINS: z.string().default('')
    .transform((value) => value.trim() ? value.split(',').map((item) => item.trim()) : [])
    .pipe(z.array(origin)),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).max(3600000).default(60000),
  RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(10000).default(120),
  READINESS_TIMEOUT_MS: z.coerce.number().int().min(100).max(5000).default(2000),
  MYSQL_HOST: z.string().trim().min(1).default('127.0.0.1'),
  MYSQL_PORT: port.default(3306),
  MYSQL_DATABASE: name.default('ferrebot'),
  MYSQL_USER: name.refine((value) => value.toLowerCase() !== 'root').default('ferrebot'),
  MYSQL_PASSWORD: z.string().refine((value) => value.trim().length > 0),
  MYSQL_SERVER_PUBLIC_KEY_FILE: z.string().trim().optional(),
  QDRANT_URL: qdrantUrlSchema,
});

export function loadConfig(env = process.env) {
  const result = schema.safeParse(env);
  if (!result.success) {
    const fields = [...new Set(result.error.issues.map(({ path }) => path[0]))];
    throw new Error(`Configuración inválida en ${fields.join(', ')}`);
  }
  return result.data;
}
