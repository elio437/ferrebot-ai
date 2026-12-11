export async function checkQdrant(config) {
  const response = await fetch(new URL('/readyz', config.QDRANT_URL), {
    redirect: 'error',
    signal: AbortSignal.timeout(config.READINESS_TIMEOUT_MS),
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error('Qdrant is not ready');
}
