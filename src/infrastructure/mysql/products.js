const productFields = 'id, sku, name, description, unit, price, stock';

export function normalizeProductText(value) {
  return value.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

const singularTerm = (word) => word.length > 3 ? word.replace(/([aeiou])s$/u, '$1') : word;
const measureWords = { una: 1, un: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7,
  ocho: 8, nueve: 9, diez: 10, doce: 12, catorce: 14 };

export function productRepository(db) {
  return {
    async findById(id) {
      const [[product]] = await db.execute(`SELECT ${productFields} FROM products WHERE id = ?`, [id]);
      return product ?? null;
    },

    async findByIds(ids) {
      if (!ids.length) return [];
      const [rows] = await db.execute(
        `SELECT ${productFields} FROM products WHERE id IN (${ids.map(() => '?').join(', ')})`,
        ids,
      );
      return rows;
    },

    async lockByIds(ids) {
      const products = [];
      for (const id of [...new Set(ids)].sort((a, b) => a - b)) {
        const [[product]] = await db.execute(`SELECT ${productFields} FROM products WHERE id = ? FOR UPDATE`, [id]);
        if (product) products.push(product);
      }
      return products;
    },

    async deductStock(productId, quantity) {
      const [result] = await db.execute(
        'UPDATE products SET stock = stock - ? WHERE id = ? AND stock >= ?',
        [quantity, productId, quantity],
      );
      return result.affectedRows === 1;
    },

    async findBySku(sku) {
      const [rows] = await db.execute(
        `SELECT ${productFields} FROM products WHERE sku = ?`,
        [sku],
      );
      return rows[0] ?? null;
    },

    async list({ query, availableOnly, limit, afterId }) {
      const term = query === null ? null : normalizeProductText(query).split(' ').map(singularTerm).join(' ');
      if (query !== null && !term) return [];
      const [rows] = await db.execute(`
        SELECT ${productFields} FROM products
        WHERE id > ? AND (? = 0 OR stock > 0)
        AND (? IS NULL OR LOCATE(?, search_name) > 0 OR LOCATE(?, description) > 0)
        ORDER BY id LIMIT ?
      `, [afterId ?? 0, Number(availableOnly), term, term, term, limit + 1]);
      return rows;
    },

    async search(text) {
      if (typeof text !== 'string' || text.length > 191) {
        throw new TypeError('La consulta de producto debe ser un texto de hasta 191 caracteres');
      }
      const normalized = normalizeProductText(text.replace(
        /\b(una?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|doce|catorce)\s*[”″"]/giu,
        (_, word) => `${measureWords[word.toLowerCase()]} pulgadas`,
      )).replace(/\b(\p{L}+|\d+) (?:pulgadas?|pulg|inches?)\b/gu, (_, size) => String(measureWords[size] ?? size));
      if (!normalized) return [];
      const tokens = [...new Set(normalized.split(' ').map(singularTerm))];
      const terms = tokens.length > 1 ? tokens.filter((word) => word !== 'de') : tokens;
      const where = terms.map((token) => /^\d+$/u.test(token)
        ? "LOCATE(?, CONCAT(' ', search_name, ' ')) > 0" : 'search_name LIKE ?').join(' AND ');
      const [rows] = await db.execute(
        `SELECT ${productFields} FROM products WHERE ${where} ORDER BY id LIMIT 20`,
        terms.map((token) => /^\d+$/u.test(token) ? ` ${token} ` : `%${token}%`),
      );
      return rows;
    },
  };
}
