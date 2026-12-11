import { loadConfig } from '../src/config/env.js';
import { createMySqlPool } from '../src/infrastructure/mysql/connection.js';
import { applyMigrations } from '../src/infrastructure/mysql/migrations.js';
import { seedProducts } from '../src/infrastructure/mysql/seed.js';
import { products } from '../seeds/products.js';

let pool;
try {
  const command = process.argv[2];
  if (!['migrate', 'seed'].includes(command)) throw new Error('invalid command');
  pool = createMySqlPool(loadConfig());
  if (command === 'migrate') {
    const { applied, total } = await applyMigrations(pool);
    console.log(JSON.stringify({ total, applied }));
  } else {
    const processed = await seedProducts(pool, products);
    console.log(JSON.stringify({ processed }));
  }
} catch (error) {
  // MySQL errors can include connection data and SQL values.
  const code = typeof error.code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(error.code)
    ? ` (${error.code})` : '';
  console.error(`La operación de base de datos falló${code}`);
  process.exitCode = 1;
} finally {
  if (pool) await pool.end();
}
