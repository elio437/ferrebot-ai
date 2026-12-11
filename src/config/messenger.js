import { z } from 'zod';

const schema = z.object({
  MESSENGER_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  META_WEBHOOK_PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  META_APP_ID: z.string().trim().optional(),
  META_PAGE_ID: z.string().trim().optional(),
  META_APP_SECRET: z.string().trim().optional(),
  META_PAGE_ACCESS_TOKEN: z.string().trim().optional(),
  META_VERIFY_TOKEN: z.string().trim().optional(),
  META_GRAPH_API_VERSION: z.string().regex(/^v\d{1,2}\.\d$/u).default('v27.0'),
});

export function loadMessengerConfig(env = process.env, restPort = 3000) {
  const parsed = schema.safeParse(env);
  if (!parsed.success) throw new Error('Configuración Messenger inválida');
  const config = parsed.data;
  if (config.META_WEBHOOK_PORT === restPort) throw new Error('El webhook requiere un puerto distinto de REST');
  if (config.MESSENGER_ENABLED && (!/^\d{1,32}$/u.test(config.META_PAGE_ID ?? '')
    || !config.META_APP_SECRET || !config.META_PAGE_ACCESS_TOKEN || !config.META_VERIFY_TOKEN)) {
    throw new Error('Configuración Messenger incompleta');
  }
  return config;
}
