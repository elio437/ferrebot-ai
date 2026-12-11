import { AsyncLocalStorage } from 'node:async_hooks';

const current = new AsyncLocalStorage();

export function observeTurn(work, report) {
  return current.run({ timings: {}, fields: {}, tools: [], usage: {} }, async () => {
    const started = performance.now();
    try {
      return await work();
    } finally {
      const { timings, fields, tools, usage } = current.getStore();
      report({ processingMs: Math.round(performance.now() - started), timings, tools, usage, ...fields });
    }
  });
}

export async function measureTurn(name, work) {
  const trace = current.getStore();
  if (!trace) return work();
  const started = performance.now();
  try {
    return await work();
  } finally {
    const stage = trace.timings[name] ??= { calls: 0, ms: 0 };
    stage.calls++;
    stage.ms += Math.round(performance.now() - started);
  }
}

export function turnField(name, value) {
  const trace = current.getStore();
  if (trace) trace.fields[name] = value;
}

export function turnTool(name) {
  current.getStore()?.tools.push(name);
}

export function turnUsage(kind, model, usage) {
  const trace = current.getStore();
  if (!trace || !usage) return;
  const entry = trace.usage[kind] ??= { calls: 0, input: 0, output: 0, cached: 0, cacheWrite: 0, reasoning: 0 };
  entry.calls++;
  entry.input += usage.input_tokens ?? usage.prompt_tokens ?? 0;
  entry.output += usage.output_tokens ?? 0;
  entry.cached += usage.input_tokens_details?.cached_tokens ?? 0;
  entry.cacheWrite += usage.input_tokens_details?.cache_write_tokens ?? 0;
  entry.reasoning += usage.output_tokens_details?.reasoning_tokens ?? 0;
  if (model === 'gpt-6-luna' || model === 'text-embedding-3-small') {
    entry.estimatedUsd = model === 'gpt-6-luna'
      ? (Math.max(0, entry.input - entry.cached - entry.cacheWrite) * .10 + entry.cached * .01
        + entry.cacheWrite * .125 + entry.output * .50) / 1e6
      : entry.input * .02 / 1e6;
  }
}
