import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

const path = 'tmp/openai-validation.jsonl';
const maxRequests = 100;
const maxReserved = 0.40;
const allowedTools = new Set([
  'search_knowledge', 'search_products', 'check_stock', 'get_cart', 'update_cart',
  'save_customer_data', 'get_order_summary', 'confirm_order', 'cancel_cart',
]);

function rows() {
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
}

function write(item) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(item)}\n`, { encoding: 'utf8', mode: 0o600 });
}

export function getValidationReport() {
  const history = rows();
  const attempts = history.filter(({ kind }) => kind === 'attempt');
  const results = history.filter(({ kind }) => kind === 'result');
  const billing = { attempts: attempts.length, responses: 0, embeddings: 0, input: 0, output: 0,
    cached: 0, cacheWrite: 0, embeddingTokens: 0, missingUsage: 0, estimatedUSD: 0, reservedUSD: 0 };
  billing.reservedUSD = attempts.reduce((sum, item) => sum + item.reserved, 0);
  for (const attempt of attempts) {
    const item = results.find(({ id }) => id === attempt.id);
    if (attempt.operation === 'responses') billing.responses++;
    else billing.embeddings++;
    if (!item?.usage) {
      billing.missingUsage++;
      continue;
    }
    const usage = item.usage;
    if (attempt.operation === 'embeddings') {
      billing.embeddingTokens += usage.input;
      billing.estimatedUSD += usage.input * 0.02 / 1e6;
    } else {
      billing.input += usage.input;
      billing.output += usage.output;
      billing.cached += usage.cached;
      billing.cacheWrite += usage.cacheWrite;
      billing.estimatedUSD += (
        Math.max(0, usage.input - usage.cached - usage.cacheWrite) * 0.10 + usage.cached * 0.01
        + usage.cacheWrite * 0.125 + usage.output * 0.50
      ) / 1e6;
    }
  }
  return { ...billing, estimatedUSD: Number(billing.estimatedUSD.toFixed(9)), reservedUSD: Number(billing.reservedUSD.toFixed(9)) };
}

export function createValidationFetch({ scenario, report }) {
  return async (url, init) => {
    const target = new URL(url);
    const operations = { '/v1/responses': 'responses', '/v1/embeddings': 'embeddings' };
    const operation = operations[target.pathname];
    if (target.origin !== 'https://api.openai.com' || !operation || target.search || init.method !== 'POST') {
      throw new Error('Destino de validación inválido');
    }
    const body = JSON.parse(init.body);
    const size = Buffer.byteLength(init.body, 'utf8');
    const embedding = operation === 'embeddings';
    if (embedding) {
      if (body.model !== 'text-embedding-3-small' || body.dimensions !== 1536 || size > 16000) {
        throw new Error('Parámetros de embeddings fuera de la validación');
      }
    } else if (body.model !== 'gpt-6-luna' || body.service_tier !== 'default'
      || body.max_output_tokens > 600 || size > 64000) {
      throw new Error('Parámetros de Responses fuera de la validación');
    }
    // Reserve bytes as input tokens plus overhead, charging at the highest standard input tariff.
    const reserved = ((size + 8192) * (embedding ? 0.02 : 0.125)
      + (embedding ? 0 : body.max_output_tokens * 0.50)) / 1e6;
    const spend = getValidationReport();
    if (rows().some(({ kind, status }) => kind === 'result' && [401, 403, 429].includes(status))) {
      throw new Error('Validación detenida por autenticación, permiso o cuota');
    }
    if (spend.attempts >= maxRequests || spend.reservedUSD + reserved > maxReserved) {
      throw new Error('Presupuesto reservado de validación agotado');
    }
    const id = randomUUID();
    write({ kind: 'attempt', id, operation, scenario: scenario(), reserved });
    const response = await fetch(url, { ...init, redirect: 'error' });
    const data = await response.clone().json().catch(() => ({}));
    const raw = data.usage;
    const usage = raw ? {
      input: raw.input_tokens ?? raw.prompt_tokens ?? 0,
      output: raw.output_tokens ?? 0,
      cached: raw.input_tokens_details?.cached_tokens ?? 0,
      cacheWrite: raw.input_tokens_details?.cache_write_tokens ?? 0,
      reasoning: raw.output_tokens_details?.reasoning_tokens ?? 0,
    } : null;
    const item = {
      kind: 'result', id, operation, scenario: scenario(), status: response.status, model: body.model,
      tier: data.service_tier === 'default' ? 'default' : null, usage,
      tools: (data.output ?? []).filter(({ type, name }) => type === 'function_call' && allowedTools.has(name))
        .map(({ name }) => name),
    };
    if (!response.ok) {
      const value = data.error?.code;
      item.error = ['invalid_api_key', 'insufficient_quota', 'model_not_found', 'rate_limit_exceeded'].includes(value)
        ? value : 'PROVIDER_REJECTED';
    }
    write(item);
    report(item);
    return response;
  };
}
