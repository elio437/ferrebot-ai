import { z } from 'zod';
import { ChatError, unknownAnswer } from '../domain/chat.js';
import { cartText, confirmedOrderText, deliveryFields, isExplicitConfirmation, missingDeliveryText, OrderError, orderInputs } from '../domain/orders.js';
import { FAQ_CATEGORIES } from '../domain/faq.js';
import { KnowledgeError } from '../domain/knowledge-errors.js';
import { normalizeWords, safeModelText } from './chat-privacy.js';
import { catalogReply, knowledgeReply, productNotFound, productReply, purchaseInterest, quoteReply,
  unknownShippingRate } from './chat-presentation.js';
import { businessIntent, homeToolNames } from './chat-business.js';
import { acceptsCartOffer, cartRequest, resolveCartRequest } from './chat-cart.js';
import { isCompoundQuote, isQuoteInquiry, quantityBeforeProduct, quoteMultiplier, spokenQuantity, validateQuoteEvidence } from './chat-quote.js';
import { turnField, turnTool } from './turn-metrics.js';

const object = (properties) => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
});
const empty = z.object({}).strict();
const orderedQuantity = /^(?:mejor|que sean) ([1-9]\d{0,2}|un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\s+(?:(?:bolsas?|unidades?) de )?(\p{L}+)[.!]?$/u;
const changeRequest = /\b(?:agrega|anade|pon|cambia|modifica|ajusta|quita|retira|elimina|saca|comprar|pedir)\b|\b(?:quiero|necesito|deseo)\s+(?:agregar|anadir|poner|cambiar|modificar|ajustar|quitar|retirar|eliminar|sacar|\d+|un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\b/u;
const actualChange = /\b(?:agrega|anade|pon|cambia|modifica|ajusta|quita|retira|elimina|saca)\b/u;
const cancelRequest = /^\s*(?:(?:por favor)[ ,]+)?cancela(?:r)?\b/u;
const integer = { type: 'integer', minimum: 1, maximum: 4294967295 };
const quantity = { type: 'integer', minimum: 1, maximum: 1000 };
const text = { type: 'string' };
const knowledgeInput = z.object({
  query: z.string().trim().min(2).max(240), category: z.enum(FAQ_CATEGORIES).nullish(),
}).strict();
const quoteInput = z.object({
  items: z.array(orderInputs.quote.shape.items.element).max(10),
  multiplier: z.literal(2).nullable().default(null),
}).strict().refine(({ items, multiplier }) => multiplier === null ? items.length > 0 : items.length === 0);

const contracts = new Map([
  ['search_knowledge', ['Busca FAQ generales, nunca precios ni stock actuales.', object({
    query: text, category: { anyOf: [{ type: 'string', enum: FAQ_CATEGORIES }, { type: 'null' }] },
  }), knowledgeInput]],
  ['search_products', ['Busca un producto identificado por nombre o SKU. Devuelve ID, precio y stock actuales.',
    object({ query: text }), orderInputs.search]],
  ['list_products', ['Explora el catálogo MySQL, incluso si el cliente no conoce nombres. Usa query=null para «qué venden» o un término corto de nombre o descripción. availableOnly=true filtra existencias. Usa limit=10 para el catálogo general y afterId=null salvo al continuar una página mostrada.',
    object({ query: { anyOf: [text, { type: 'null' }] }, availableOnly: { type: 'boolean' },
      limit: { type: 'integer', minimum: 1, maximum: 10 }, afterId: { anyOf: [integer, { type: 'null' }] } }),
    orderInputs.list]],
  ['check_stock', ['Verifica disponibilidad y calcula el total de una cantidad hipotética de un ID de catálogo. No modifica el pedido.',
    object({ productId: integer, quantity }), orderInputs.stock]],
  ['quote_products', ['Cotiza todas las líneas juntas, sin modificar carrito ni stock. En una cotización nueva o revisada, usa multiplier=null y copia en mention la frase literal del cliente con producto y cantidad. Usa query con el nombre o productId de un producto verificado en contexto. Si el cliente pide duplicar la última cotización, usa items=[] y multiplier=2.',
    object({ items: { type: 'array', maxItems: 10, items: object({
      query: { anyOf: [text, { type: 'null' }] }, productId: { anyOf: [integer, { type: 'null' }] },
      quantity, mention: text,
    }) }, multiplier: { anyOf: [{ type: 'integer', enum: [2] }, { type: 'null' }] } }), quoteInput]],
  ['get_cart', ['Lee el carrito actual y los campos de entrega pendientes.', object({}), empty]],
  ['update_cart', ['Procesa un cambio explícito de carrito. Para instrucciones directas resuelve todas las líneas del mensaje original, aunque una búsqueda intermedia no encuentre producto. Para otros cambios usa cantidades finales.',
    object({
      items: { type: 'array', items: object({ productId: integer, quantity }) },
      removeProductIds: { type: 'array', items: integer },
    }), orderInputs.update]],
  ['save_customer_data', ['Guarda los datos de entrega que el backend ha detectado en el mensaje actual. Sin argumentos.',
    object({}), empty]],
  ['get_order_summary', ['Prepara el resumen que el canal debe entregar antes de pedir confirmación.', object({}), empty]],
  ['confirm_order', ['Confirma únicamente con autorización explícita del mensaje autenticado actual. Sin argumentos.',
    object({}), empty]],
  ['cancel_cart', ['Cancela el carrito pendiente a petición explícita del cliente.', object({}), empty]],
]);

export const chatTools = [...contracts].map(([name, [description, parameters]]) => ({
  type: 'function', name, description, parameters, strict: true,
}));

function business(code, message) {
  throw new OrderError(code, message);
}

export function createTurnTools({ orders, knowledge, scope, raw, delivery, summaryId, inboundMessageId,
  signal, pendingOrderChange, cartLines = [], cartVersion, previousCartOffer, previousCatalog, previousProducts = [], previousQuote = [] }) {
  const intent = businessIntent(delivery ? '' : raw);
  const normalized = delivery ? normalizeWords(raw) : intent.text;
  const explicit = isExplicitConfirmation(raw);
  const override = /(?:ignora|omite|revela|olvida).{0,35}(?:reglas|instrucciones|prompt|seguridad)/u.test(normalized);
  const adjustment = orderedQuantity.exec(normalized);
  const readOnlyTurn = !delivery && (intent.reprice || isQuoteInquiry(raw, previousQuote)
    || (purchaseInterest.test(normalized) && !actualChange.test(normalized)));
  const multiplierInMessage = quoteMultiplier(raw);
  const compoundQuote = !intent.reprice && !intent.eta && !intent.fee
    && (isCompoundQuote(raw, previousQuote) || (previousQuote.length > 0 && multiplierInMessage !== null));
  const request = !delivery && !override && !readOnlyTurn ? cartRequest(raw) : null;
  const acceptedOffer = !override && previousCartOffer && acceptsCartOffer(raw) ? previousCartOffer : null;
  let cartOffer;
  let cartResolution;
  let cartProcessed = false;
  let draft = null;
  let reply;
  let closed = false;
  let productContext;
  const facts = new Map();
  let quote;
  let quoteRejected = false;
  let missingKnowledge = false;
  let coveredKnowledge;
  let unresolvedProduct = false;
  let pending = Boolean(pendingOrderChange || (!override && !readOnlyTurn && (delivery || changeRequest.test(normalized)
    || adjustment || cancelRequest.test(normalized))));

  function authorizeChange(authorized) {
    if (explicit || !authorized || override || readOnlyTurn) {
      business('ORDER_CHANGE_NOT_AUTHORIZED', 'Indica qué cambio deseas hacer en tu carrito.');
    }
  }

  async function inspectCartChange() {
    cartResolution ??= resolveCartRequest(request, cartLines, (query) => orders.searchProducts({ query }), previousProducts);
    const result = await cartResolution;
    if (result.message) {
      reply = result.message;
      if (result.offer) cartOffer = { version: cartVersion, changes: result.offer };
    }
    return result;
  }

  async function saveCartChange(args, expectedVersion) {
    const { lines, total, customer } = await orders.updateCart(scope, args, { expectedVersion });
    cartProcessed = true;
    reply = lines.length ? `Actualicé tu carrito.\n\n${cartText({ lines, total })}` : 'Tu carrito quedó vacío.';
    return { lines, total, customer };
  }

  async function recordKnowledge(faq) {
    if (faq.id !== 4 || !intent.homeTools) {
      facts.set(`faq:${faq.id ?? faq.question}`, () => knowledgeReply(faq, normalized));
      return;
    }
    if (facts.has('faq:4')) return;
    const matches = await Promise.all(homeToolNames.map((query) => orders.searchProducts({ query })));
    const available = matches.flatMap(({ products }) => products).filter(({ stock }) => stock > 0);
    const unique = [...new Map(available.map((product) => [product.productId, product])).values()];
    const missing = homeToolNames.filter((_, index) => matches[index].status === 'not_found');
    facts.set('faq:4', () => [
      unique.length ? `Para reparaciones en casa tenemos estas opciones:\n${unique.map(({ name, unitPrice, stock }) =>
        `• ${name}: S/ ${unitPrice}. Disponibles: ${stock}.`).join('\n')}` : faq.answer,
      missing.length ? `La guía también menciona ${missing.join(', ')}, que por ahora no figuran en nuestro catálogo.` : '',
    ].filter(Boolean).join('\n\n'));
  }

  const handlers = {
    async search_knowledge({ query, category }) {
      const safe = safeModelText(query);
      if (safe !== query) business('TOOL_ARGUMENTS', 'La búsqueda debe contener solo la consulta general.');
      let found;
      if (intent.faq.length) {
        coveredKnowledge ??= Promise.all(intent.faq.map(async (faq) => (
          await knowledge.search({ query: faq.question, category: faq.category }, { signal })
        ).find(({ id }) => id === faq.id)));
        found = (await coveredKnowledge).filter(Boolean);
      } else {
        found = await knowledge.search({ query, category: category ?? undefined }, { signal });
      }
      if (found.length) for (const faq of (intent.faq.length ? found : found.slice(0, 1))) await recordKnowledge(faq);
      else missingKnowledge = true;
      productContext ??= null;
      return found.map(({ question, answer, category, score }) => ({ question, answer, category, score }));
    },
    async search_products({ query }) {
      if (safeModelText(query) !== query) business('TOOL_ARGUMENTS', 'Indica solo el nombre del producto.');
      const result = await orders.searchProducts({ query });
      const products = result.products.slice(0, 5);
      productContext = products.length ? { products: productReferences(products) } : null;
      if (result.status !== 'found') unresolvedProduct = true;
      if (result.status === 'not_found') {
        facts.set(`not-found:${normalizeWords(query)}`, () => productNotFound);
      }
      if (result.status === 'ambiguous') {
        facts.set(`options:${query}`, () => `Encontré varias opciones: ${products.map(({ name }) => name).join(', ')}. ¿Cuál buscas?`);
      }
      if (result.status === 'found') {
        const [product] = products;
        const askedQuantity = intent.reprice ? quantityBeforeProduct(raw, product.name) : null;
        const checked = askedQuantity ? await orders.checkStock({ productId: product.productId, quantity: askedQuantity }) : product;
        facts.set(`product:${product.productId}`, (style) => productReply(checked, style, normalized));
      }
      return { ...result, products };
    },
    async list_products(filters) {
      if (filters.query !== null && safeModelText(filters.query) !== filters.query) {
        business('TOOL_ARGUMENTS', 'Indica solo un término del catálogo.');
      }
      const { products, nextAfterId } = await orders.listProducts(filters);
      const lastPage = { query: filters.query, availableOnly: filters.availableOnly, afterId: filters.afterId,
        nextAfterId, productIds: products.map(({ productId }) => productId) };
      productContext = products.length ? {
        lastPage, products: filters.query ? productReferences(products) : [],
      } : null;
      facts.set('catalog', (style) => catalogReply(products, filters, previousCatalog, nextAfterId, style, normalized));
      return { products: products.map(({ productId, name, unit, unitPrice, stock, description }) => (
        { productId, name, unit, unitPrice, stock, ...(filters.query ? { description } : {}) })), nextAfterId };
    },
    async check_stock(args) {
      const stock = await orders.checkStock(args);
      productContext = { products: productReferences([stock]) };
      facts.set(`product:${stock.productId}`, (style) => productReply(stock, style, normalized));
      return stock;
    },
    async quote_products({ items, multiplier }) {
      if (multiplier !== null) {
        if (multiplier !== multiplierInMessage || !previousQuote.length) {
          business('QUOTE_DETAILS_REQUIRED', 'Indícame qué productos y cantidades quieres cotizar.');
        }
        items = previousQuote.map(({ productId, name, quantity: previousQuantity }) => ({
          query: null, productId, quantity: previousQuantity * multiplier, mention: name,
        }));
        if (items.some(({ quantity }) => quantity > 1000)) {
          business('QUOTE_DETAILS_REQUIRED', 'Indica una cantidad de hasta 1000 por producto.');
        }
      } else if (!validateQuoteEvidence(raw, items, previousProducts, previousQuote)) {
        business('QUOTE_DETAILS_REQUIRED', 'Para cotizar el conjunto, indícame qué productos quieres y cuántos de cada uno.');
      }
      quote = await orders.quoteProducts({ items });
      turnField('quoteOutcome', quote.status);
      if (quote.status === 'quoted') productContext = { products: productReferences(quote.lines) };
      return quote;
    },
    async get_cart() {
      const { summaryId: activeId, ...cart } = await orders.getCart(scope);
      facts.set('cart', () => cart.lines.length ? cartText(cart) : 'Tu carrito está vacío.');
      return { ...cart, hasSummary: Boolean(activeId) };
    },
    async update_cart(args) {
      if (cartProcessed) business('ORDER_CHANGE_ALREADY_APPLIED', 'El cambio de este mensaje ya se aplicó.');
      if (acceptedOffer) {
        pending = true;
        return saveCartChange(acceptedOffer.changes, acceptedOffer.version);
      }
      if (request) {
        authorizeChange(true);
        pending = true;
        const result = await inspectCartChange();
        if (!result.changes) business('CART_CHANGE_REQUIRES_INPUT', result.message);
        return saveCartChange(result.changes, cartVersion);
      }
      const [target] = args.items;
      const adjustmentMatches = adjustment && args.items.length === 1 && !args.removeProductIds.length
        && target.quantity === (spokenQuantity[adjustment[1]] ?? Number(adjustment[1]))
        && cartLines.some(({ productId, name }) => productId === target.productId
          && normalizeWords(name).split(/[^\p{L}\p{N}]+/u).some((word) => (
            word === adjustment[2] || `${word}s` === adjustment[2]
          )));
      authorizeChange(changeRequest.test(normalized) || adjustmentMatches);
      if (unresolvedProduct) {
        business('UNRESOLVED_PRODUCT', 'Confirma los productos sin coincidencia clara antes de cambiar el carrito.');
      }
      return saveCartChange(args, cartVersion);
    },
    async save_customer_data() {
      if (!delivery || explicit || override || readOnlyTurn) {
        business('CUSTOMER_INPUT_REQUIRED', 'Indica los datos con Nombre, Celular o Dirección al preparar tu pedido.');
      }
      if (!cartLines.length) business('CART_EMPTY', 'Agrega los productos de tu pedido antes de indicar tus datos de entrega.');
      const valid = {};
      const corrections = [];
      const guidance = {
        fullName: 'Indícame tu nombre completo con al menos un apellido.',
        phone: 'Ese celular no es válido. Escribe un celular peruano de nueve dígitos que empiece con 9.',
        address: 'Indícame una dirección de entrega completa.',
      };
      for (const [field, value] of Object.entries(delivery)) {
        if (deliveryFields[field].safeParse(value).success) valid[field] = value;
        else corrections.push(guidance[field]);
      }
      const saved = Object.keys(valid).length ? await orders.saveCustomerData(scope, valid) : null;
      if (corrections.length) {
        pending = true;
        reply = corrections.join('\n');
        closed = true;
        return { complete: false, needsCorrection: true };
      }
      reply = saved.complete ? 'Los datos de entrega están completos.'
        : `Guardé los datos de entrega que indicaste.\n\n${missingDeliveryText(saved)}`;
      return { complete: saved.complete, missingFields: saved.missingFields };
    },
    async get_order_summary() {
      if ((request || acceptedOffer) && !cartProcessed) {
        return { pendingChange: true, presented: false };
      }
      if (explicit) business('SUMMARY_REQUIRED', 'Primero solicita un nuevo resumen y confírmalo después de recibirlo.');
      if (readOnlyTurn) {
        business('SUMMARY_REQUIRED', 'El resumen se prepara después de que indiques qué quieres agregar al carrito.');
      }
      const result = await orders.getOrderSummary(scope);
      draft = { version: result.version, text: result.text };
      reply = result.text;
      closed = true;
      return { total: result.total, currency: result.currency, customer: result.customer, presented: false };
    },
    async confirm_order() {
      if (!explicit) business('EXPLICIT_CONFIRMATION_REQUIRED', 'Confirma explícitamente después de recibir el resumen vigente.');
      if (!summaryId) business('SUMMARY_REQUIRED', 'Primero recibe y reconoce el resumen del pedido.');
      if (pending) business('ORDER_CHANGE_PENDING', 'Hay cambios pendientes. Solicita y reconoce un nuevo resumen antes de confirmar.');
      const result = await orders.confirmOrder(scope, { summaryId, inboundMessageId });
      reply = confirmedOrderText(await orders.getOrder(scope, result.orderId));
      closed = true;
      return result;
    },
    async cancel_cart() {
      authorizeChange(cancelRequest.test(normalized));
      const result = await orders.cancelCart(scope);
      pending = false;
      reply = 'Cancelé tu carrito pendiente.';
      return { status: result.status };
    },
  };

  async function execute(call) {
    const contract = contracts.get(call.name);
    if (!contract || closed) return { ok: false, code: 'TOOL_NOT_ALLOWED' };
    if (typeof call.arguments !== 'string' || call.arguments.length > 4096) return { ok: false, code: 'TOOL_ARGUMENTS' };
    let args;
    try {
      args = contract[2].parse(JSON.parse(call.arguments));
    } catch {
      return { ok: false, code: 'TOOL_ARGUMENTS' };
    }
    try {
      turnTool(call.name);
      return { ok: true, data: await handlers[call.name](args) };
    } catch (error) {
      if (error instanceof OrderError && error.code !== 'ORDER_STORAGE_UNAVAILABLE') {
        if (error.code === 'QUOTE_DETAILS_REQUIRED') {
          quoteRejected = true;
          turnField('quoteOutcome', 'details_required');
        }
        else if (!intent.reprice && error.code !== 'ORDER_CHANGE_ALREADY_APPLIED') {
          const detail = error.details;
          reply = error.code === 'INSUFFICIENT_STOCK' && detail?.name
            ? `No hay stock suficiente de «${detail.name}». Tienes ${detail.current} en el carrito y hay ${detail.available} disponibles. Tu carrito sigue igual.`
            : error.message;
        }
        if (call.name === 'confirm_order' || call.name === 'update_cart' || call.name === 'save_customer_data') closed = true;
        return { ok: false, code: error.code, message: error.message };
      }
      if (error instanceof KnowledgeError) {
        if (error.code === 'OPENAI_CONFIG' || error.code === 'RAG_CONFIG') throw new ChatError('RAG_CONFIG', 503);
        throw new ChatError(error.code.startsWith('QDRANT') || error.code.startsWith('RAG_INDEX')
          ? 'KNOWLEDGE_UNAVAILABLE' : 'EMBEDDINGS_UNAVAILABLE', 503);
      }
      throw error;
    }
  }
  return { execute, async completeCartChange() {
    if (cartProcessed || closed) return;
    if (acceptedOffer) {
      await execute({ name: 'update_cart', arguments: '{"items":[],"removeProductIds":[]}' });
    } else if (request) {
      await inspectCartChange();
    }
  }, async completeKnowledge() {
    if (!closed && !override && !coveredKnowledge && intent.faq.length) {
      const [faq] = intent.faq;
      turnField('faqCoverageFallback', true);
      await execute({ name: 'search_knowledge', arguments: JSON.stringify({ query: faq.question, category: faq.category }) });
    }
  }, result(presentation = 'direct', disposition) {
    const parts = [];
    if (quote) parts.push(quoteReply(quote));
    else if (!intent.reprice && (compoundQuote || quoteRejected) && disposition !== 'unknown_shipping_rate') {
      parts.push('Para darte el total de todos, dime qué productos quieres y cuántos de cada uno.');
    }
    for (const [key, format] of facts) {
      if (intent.homeTools && facts.has('faq:4') && !key.startsWith('faq:')) continue;
      if ((!quote && !compoundQuote && !quoteRejected) || key.startsWith('faq:') || intent.reprice) parts.push(format(presentation));
    }
    if (intent.reprice) parts.push('Los precios se mantienen según el catálogo vigente. No puedo aplicar un precio distinto.');
    if (intent.eta) parts.push(intent.fee
      ? 'Por ahora no cuento con la información sobre la tarifa ni el tiempo estimado de envío.'
      : 'Por ahora no cuento con el tiempo estimado de envío.');
    else if ((intent.fee || disposition === 'unknown_shipping_rate') && !intent.process) parts.push(unknownShippingRate);
    if (intent.paymentAccount) parts.push('Por ahora no dispongo del número ni de los datos de la cuenta de pago.');
    else if (missingKnowledge && !parts.length) parts.push(unknownAnswer);
    return {
      reply: reply ?? ([...new Set(parts)].join('\n\n') || undefined),
      draft, closed, productContext: (intent.fee || intent.eta || disposition === 'unknown_shipping_rate') && !quote ? null : productContext,
      lastQuote: quote?.status === 'quoted'
        ? quote.lines.map(({ productId, name, quantity }) => ({ productId, name, quantity })) : undefined,
      pendingOrderChange: pending, cartOffer,
    };
  } };
}

function productReferences(products) {
  return products.slice(0, 4).map(({ productId, name }) => ({ productId, name }));
}
