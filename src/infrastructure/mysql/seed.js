import { withTransaction } from './connection.js';
import { normalizeProductText } from './products.js';

export async function seedProducts(pool, products) {
  return withTransaction(pool, async (db) => {
    for (const { sku, name, description, unit, price, stock } of products) {
      await db.execute(`
        INSERT INTO products (sku, name, description, unit, search_name, price, stock)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE sku = products.sku
      `, [sku, name, description, unit, normalizeProductText(`${name} ${sku}`), price, stock]);
    }
    return products.length;
  });
}
