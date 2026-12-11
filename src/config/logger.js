import pino from 'pino';

export function createLogger(level = 'info', destination) {
  return pino({
    level,
    base: undefined,
    redact: {
      paths: [
        'authorization',
        'cookie',
        'password',
        'token',
        'body',
        'req.headers',
        'req.body',
        'res.headers',
        'res.body',
        'err',
        'error',
      ],
      remove: true,
    },
  }, destination);
}
