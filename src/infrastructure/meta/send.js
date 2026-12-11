import { maxMetaText, MessengerError } from '../../domain/messenger.js';

export function createMetaSender(config, transport = globalThis.fetch) {
  const endpoint = `https://graph.facebook.com/${config.META_GRAPH_API_VERSION}/${config.META_PAGE_ID}/messages`;
  const request = (body, timeout) => transport(endpoint, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.META_PAGE_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(timeout),
  });
  return {
    async typing(psid, active) {
      if (typeof psid !== 'string' || !/^\d{1,32}$/u.test(psid)) return false;
      try {
        const response = await request({ recipient: { id: psid }, sender_action: active ? 'typing_on' : 'typing_off' }, 1000);
        const payload = await response.json();
        return response.ok && !payload?.error;
      } catch {
        return false;
      }
    },
    async send(psid, text) {
      if (typeof text !== 'string' || !text.length || text.length > maxMetaText
        || typeof psid !== 'string' || !/^\d{1,32}$/u.test(psid)) {
        throw new MessengerError('META_SEND_INPUT');
      }
      let response;
      let data;
      try {
        response = await request({ recipient: { id: psid }, messaging_type: 'RESPONSE', message: { text } }, 8000);
        data = await response.json();
      } catch (error) {
        throw new MessengerError(
          error.name === 'TimeoutError' ? 'META_SEND_TIMEOUT' : 'META_SEND_UNCERTAIN', 503, { uncertain: true },
        );
      }
      if (response.status === 429 && data?.error) {
        throw new MessengerError('META_SEND_RATE_LIMIT', 503, { retry: true });
      }
      if (response.status >= 500) throw new MessengerError('META_SEND_UNCERTAIN', 503, { uncertain: true });
      if (!response.ok || data?.error) {
        const code = data?.error?.code;
        const label = (response.status === 401 || code === 190) ? 'META_SEND_TOKEN'
          : (response.status === 403 || [10, 200].includes(code)) ? 'META_SEND_PERMISSION' : 'META_SEND_REJECTED';
        throw new MessengerError(label, 503);
      }
      if (data?.recipient_id !== psid || typeof data.message_id !== 'string' || data.message_id.length > 512
        || !/^[!-~]+$/u.test(data.message_id)) {
        throw new MessengerError('META_SEND_UNCERTAIN', 503, { uncertain: true });
      }
      return data.message_id;
    },
  };
}
