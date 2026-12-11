const publicErrors = new Map([
  ['cors.origin_denied', [403, 'ORIGIN_NOT_ALLOWED']],
  ['entity.parse.failed', [400, 'INVALID_JSON']],
  ['request.aborted', [400, 'INVALID_REQUEST']],
  ['request.size.invalid', [400, 'INVALID_REQUEST']],
  ['entity.too.large', [413, 'PAYLOAD_TOO_LARGE']],
  ['charset.unsupported', [415, 'UNSUPPORTED_ENCODING']],
  ['encoding.unsupported', [415, 'UNSUPPORTED_ENCODING']],
]);

export function sendError(res, status, code) {
  return res.status(status).json({ error: { code, requestId: res.locals.requestId } });
}

export function handleError(logger) {
  return (error, _req, res, _next) => {
    if (res.headersSent) {
      res.destroy();
      return;
    }

    const [status, code] = publicErrors.get(error.type) ?? [500, 'INTERNAL_ERROR'];
    if (status === 500) logger.error({ requestId: res.locals.requestId, code }, 'request failed');
    sendError(res, status, code);
  };
}
