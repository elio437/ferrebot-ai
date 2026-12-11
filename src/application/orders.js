import {
  buildQuote, currency, customerStatus, entityId, isExplicitConfirmation, maxCartLines,
  OrderError, orderInputs, parseOrderInput, sameQuote, summaryText,
} from '../domain/orders.js';

const aliases = new Map([
  ['varilla', 'FIERRO-CORRUGADO'],
  ['varilla corrugada', 'FIERRO-CORRUGADO'],
  ['flexometro', 'CINTA-METRICA-5M'],
  ['llave para tubos', 'LLAVE-STILLSON-14'],
  ['bombilla led', 'FOCO-LED-E27'],
]);

function asProduct(row) {
  return {
    productId: row.id, sku: row.sku, name: row.name, description: row.description,
    unit: row.unit, unitPrice: row.price, stock: row.stock, currency,
  };
}

function insufficientStock(row, quantity) {
  return new OrderError('INSUFFICIENT_STOCK', 'No hay stock suficiente para la cantidad solicitada', {
    productId: row.productId, quantity, available: row.stock,
  });
}

function missingProduct(productId) {
  return new OrderError('PRODUCT_NOT_FOUND', 'El producto no existe en el catálogo', { productId });
}

function staleSummary() {
  return new OrderError('SUMMARY_STALE', 'El resumen ya no está vigente. Solicita uno nuevo');
}

function requireStock(quote) {
  const short = quote.lines.find((line) => line.stock < line.quantity);
  if (short) throw insufficientStock(short, short.quantity);
}

async function storage(work) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof OrderError) throw error;
    throw new OrderError('ORDER_STORAGE_UNAVAILABLE', 'No se pudo completar la operación en MySQL. Intenta nuevamente');
  }
}

async function readQuote(repos, scope, lockStock = false) {
  const items = await repos.carts.listItems(scope);
  const ids = items.map(({ product_id }) => product_id);
  const rows = lockStock ? await repos.products.lockByIds(ids) : await repos.products.findByIds(ids);
  return buildQuote(items, new Map(rows.map((row) => [row.id, row])));
}

async function findProducts(products, query) {
  const alias = aliases.get(query.normalize('NFD').toLowerCase().replace(/\p{M}/gu, '').replace(/\s+/gu, ' '));
  const exact = await products.findBySku(alias ?? query.toUpperCase());
  return exact ? [exact] : products.search(query);
}

function viewCart(cart, quote) {
  return { version: cart.version, summaryId: cart.summary_message_id, customer: customerStatus(cart), ...quote };
}

async function prepareSummary(repos, scope, cart) {
  const quote = await readQuote(repos, scope);
  if (!quote.lines.length) throw new OrderError('CART_EMPTY', 'Agrega productos antes de solicitar un resumen');
  requireStock(quote);
  const view = { version: cart.version, customer: customerStatus(cart), ...quote };
  const delivery = { fullName: cart.customer_name, phone: cart.customer_phone, address: cart.delivery_address };
  return { ...view, text: summaryText({ ...view, delivery }) };
}

function deliveryChanged(cart, input) {
  return (input.fullName !== undefined && input.fullName !== cart.customer_name)
    || (input.phone !== undefined && input.phone !== cart.customer_phone)
    || (input.address !== undefined && input.address !== cart.delivery_address);
}

function checkoutResult(orderId, total) {
  return { status: 'confirmed', orderId, total, currency };
}

export function createOrderService(persistence) {
  function inCart(scope, work) {
    const owner = parseOrderInput(orderInputs.scope, scope);
    return storage(() => persistence.transaction(async (repos) => {
      if (!await repos.conversations.lock(owner)) {
        throw new OrderError('ORDER_SCOPE_NOT_FOUND', 'No se encontró una conversación para este usuario');
      }
      const cart = await repos.carts.getOrCreate(owner);
      return work(repos, owner, cart);
    }));
  }

  return {
    async searchProducts(input) {
      const { query } = parseOrderInput(orderInputs.search, input);
      return storage(async () => {
        const rows = await findProducts(persistence.products, query);
        const status = rows.length === 0 ? 'not_found' : (rows.length === 1 ? 'found' : 'ambiguous');
        return { status, products: rows.map(asProduct) };
      });
    },

    async quoteProducts(input) {
      const { items } = parseOrderInput(orderInputs.quote, input, 'Indica los productos y cantidades que deseas cotizar');
      return storage(async () => {
        const repo = persistence.products;
        const issues = [];
        const resolved = new Map();
        const catalog = new Map();
        for (const { query, productId, quantity, mention } of items) {
          const rows = query !== null ? await findProducts(repo, query) : await repo.findByIds([productId]);
          if (!rows.length) issues.push({ code: 'not_found', mention });
          else if (rows.length > 1) {
            issues.push({ code: 'ambiguous', mention, options: rows.slice(0, 5).map(({ name }) => name) });
          } else {
            const [row] = rows;
            resolved.set(row.id, (resolved.get(row.id) ?? 0) + quantity);
            catalog.set(row.id, row);
          }
        }
        for (const [id, quantity] of resolved) {
          const { name, stock } = catalog.get(id);
          if (quantity > stock) issues.push({ code: 'insufficient_stock', name, quantity, stock });
        }
        if (issues.length) return { status: 'incomplete', currency, issues, lines: [], total: null };
        const quote = buildQuote([...resolved].map(([product_id, quantity]) => ({ product_id, quantity })), catalog);
        return { status: 'quoted', ...quote };
      });
    },

    async listProducts(input) {
      const filters = parseOrderInput(orderInputs.list, input);
      return storage(async () => {
        const rows = await persistence.products.list(filters);
        const products = rows.slice(0, filters.limit).map(asProduct);
        return { products, nextAfterId: rows.length > filters.limit ? products.at(-1).productId : null };
      });
    },

    async checkStock(input) {
      const { productId, quantity } = parseOrderInput(orderInputs.stock, input);
      return storage(async () => {
        const row = await persistence.products.findById(productId);
        if (!row) throw missingProduct(productId);
        const { total } = buildQuote([{ product_id: productId, quantity }], new Map([[productId, row]]));
        return { ...asProduct(row), quantity, total, available: row.stock >= quantity };
      });
    },

    async getCart(scope) {
      const owner = parseOrderInput(orderInputs.scope, scope);
      return storage(() => persistence.transaction(async (repos) => {
        const cart = await repos.carts.find(owner);
        if (cart) return viewCart(cart, await readQuote(repos, owner));
        if (!await repos.conversations.find(owner)) {
          throw new OrderError('ORDER_SCOPE_NOT_FOUND', 'No se encontró una conversación para este usuario');
        }
        return viewCart({ version: 0, summary_message_id: null }, buildQuote([], new Map()));
      }));
    },

    async updateCart(scope, input, { expectedVersion } = {}) {
      const { items, removeProductIds } = parseOrderInput(orderInputs.update, input,
        'Indica cantidades enteras entre 1 y 1000 y usa la eliminación para quitar productos');
      const modified = [...items.map(({ productId }) => productId), ...removeProductIds];
      if (new Set(modified).size !== modified.length) {
        throw new OrderError('DUPLICATE_CART_LINE', 'Envía una sola operación por producto');
      }
      return inCart(scope, async (repos, owner, cart) => {
        if (expectedVersion !== undefined && cart.version !== expectedVersion) {
          throw new OrderError('CART_CHANGED', 'El carrito cambió. Indícame qué quieres agregar ahora.');
        }
        const previous = new Map((await repos.carts.listItems(owner))
          .map(({ product_id, quantity }) => [product_id, quantity]));
        const desired = new Map(previous);
        for (const { productId, quantity } of items) desired.set(productId, quantity);
        for (const id of removeProductIds) desired.delete(id);
        if (desired.size > maxCartLines) throw new OrderError('CART_LIMIT', 'El carrito admite hasta 30 productos distintos');

        const products = new Map((await repos.products.lockByIds(items.map(({ productId }) => productId)))
          .map((product) => [product.id, product]));
        for (const { productId, quantity } of items) {
          const product = products.get(productId);
          if (!product) throw missingProduct(productId);
          if (quantity > product.stock) {
            const error = insufficientStock({ ...product, productId }, quantity);
            error.details = { ...error.details, name: product.name, current: previous.get(productId) ?? 0 };
            throw error;
          }
        }

        const changes = modified.filter((id) => previous.get(id) !== desired.get(id)).sort((a, b) => a - b);
        for (const id of changes) {
          if (desired.has(id)) await repos.carts.setItem(cart.id, id, desired.get(id));
          else await repos.carts.removeItem(cart.id, id);
        }
        if (changes.length) await repos.carts.invalidate(cart);
        const saved = changes.length ? await repos.carts.getOrCreate(owner) : cart;
        return viewCart(saved, await readQuote(repos, owner));
      });
    },

    async saveCustomerData(scope, input) {
      const data = parseOrderInput(orderInputs.customer, input,
        'Indica un nombre completo, un celular peruano o una dirección de entrega válidos');
      return inCart(scope, async ({ carts }, owner, cart) => {
        if (!deliveryChanged(cart, data)) return { version: cart.version, ...customerStatus(cart) };
        await carts.invalidate(cart, data);
        const saved = await carts.getOrCreate(owner);
        return { version: saved.version, ...customerStatus(saved) };
      });
    },

    async cancelCart(scope) {
      return inCart(scope, async ({ carts }, owner, cart) => {
        const items = await carts.listItems(owner);
        if (!items.length && !cart.summary_message_id
          && !cart.customer_name && !cart.customer_phone && !cart.delivery_address) {
          return { status: 'cancelled', version: cart.version };
        }
        await carts.clear(cart);
        return { status: 'cancelled', version: cart.version + 1 };
      });
    },

    async getOrderSummary(scope) {
      return inCart(scope, prepareSummary);
    },

    async recordPresentedSummary(scope, input) {
      const { version, deliveredText } = parseOrderInput(orderInputs.presentation, input);
      return inCart(scope, async (repos, owner, cart) => {
        if (cart.version !== version) throw staleSummary();
        const summary = await prepareSummary(repos, owner, cart);
        if (deliveredText !== summary.text) {
          throw new OrderError('SUMMARY_NOT_PRESENTED', 'No se pudo acreditar la entrega del resumen vigente');
        }
        if (cart.summary_message_id) {
          const previous = await repos.messages.find(owner, cart.summary_message_id);
          if (previous?.content === deliveredText) {
            return { summaryId: previous.id, version, readyToConfirm: summary.customer.complete };
          }
        }
        const { id } = await repos.messages.append(owner, { role: 'assistant', content: deliveredText });
        await repos.orderSummaries.insert(cart, id, summary);
        await repos.carts.setSummary(cart, id);
        return { summaryId: id, version, readyToConfirm: summary.customer.complete };
      });
    },

    async confirmOrder(scope, input) {
      const { summaryId, inboundMessageId } = parseOrderInput(orderInputs.confirmation, input);
      const result = await inCart(scope, async (repos, owner, cart) => {
        const summary = await repos.orderSummaries.find(owner, summaryId);
        if (!summary) throw new OrderError('SUMMARY_REQUIRED', 'Primero se debe presentar un resumen del pedido');
        const inbound = await repos.messages.find(owner, inboundMessageId);
        if (inbound?.role !== 'user' || !inbound.external_message_id
          || inbound.id <= summaryId || !isExplicitConfirmation(inbound.content)) {
          throw new OrderError('EXPLICIT_CONFIRMATION_REQUIRED', 'El cliente debe confirmar explícitamente después del resumen');
        }
        const byMessage = await repos.orders.findByConfirmation(owner, inboundMessageId);
        if (byMessage && byMessage.id !== summary.order_id) {
          throw new OrderError('CONFIRMATION_ALREADY_USED', 'El mensaje ya se utilizó para confirmar otro pedido');
        }
        if (summary.order_id) {
          const order = byMessage ?? await repos.orders.find(owner, summary.order_id);
          if (!order) throw new Error('Resumen vinculado sin pedido');
          return checkoutResult(order.id, order.total);
        }
        if (cart.summary_message_id !== summaryId || cart.version !== summary.cart_version) throw staleSummary();
        if (await repos.messages.latestInboundId(owner) !== inboundMessageId) {
          throw new OrderError('EXPLICIT_CONFIRMATION_REQUIRED', 'Se necesita confirmar en el mensaje entrante actual');
        }
        const customer = customerStatus(cart);
        if (!customer.complete) {
          throw new OrderError('CUSTOMER_INCOMPLETE', 'Completa los datos de entrega antes de confirmar', customer);
        }

        const quote = await readQuote(repos, owner, true);
        if (!sameQuote(quote.lines, summary.quote)) {
          await repos.carts.invalidate(cart);
          return { error: new OrderError(
            'CATALOG_CHANGED', 'El precio o la disponibilidad cambió. Revisa un nuevo resumen y vuelve a confirmar',
          ) };
        }
        requireStock(quote);
        const orderId = await repos.orders.insert(cart, inboundMessageId, quote);
        for (const { productId, quantity } of quote.lines) {
          if (!await repos.products.deductStock(productId, quantity)) throw new Error('Descuento de stock inconsistente');
        }
        if (!await repos.orderSummaries.linkOrder(owner, summaryId, orderId)) throw new Error('Confirmación inconsistente');
        await repos.carts.clear(cart);
        return checkoutResult(orderId, quote.total);
      });
      if (result.error) throw result.error;
      return result;
    },

    async getOrder(scope, orderId) {
      const owner = parseOrderInput(orderInputs.scope, scope);
      const id = parseOrderInput(entityId, orderId);
      return storage(async () => {
        const order = await persistence.orders.find(owner, id);
        if (!order) throw new OrderError('ORDER_NOT_FOUND', 'No se encontró el pedido');
        return { ...order, currency };
      });
    },
  };
}
