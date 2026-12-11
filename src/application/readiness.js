export async function checkReadiness({ mysql, qdrant }) {
  const [mysqlResult, qdrantResult] = await Promise.allSettled([
    Promise.resolve().then(() => mysql()),
    Promise.resolve().then(() => qdrant()),
  ]);
  const dependencies = {
    mysql: mysqlResult.status === 'fulfilled' ? 'up' : 'down',
    qdrant: qdrantResult.status === 'fulfilled' ? 'up' : 'down',
  };
  return {
    ready: dependencies.mysql === 'up' && dependencies.qdrant === 'up',
    dependencies,
  };
}
