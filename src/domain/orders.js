import { z } from 'zod';

export const currency = 'PEN';
export const maxCartLines = 30;
export const entityId = z.number().int().min(1).max(4294967295);
const quantity = z.number().int().min(1).max(1000);
const cleanText = (value) => value.trim().replace(/\s+/gu, ' ');
const namePart = "[\\p{L}][\\p{L}\\p{M}'’.\\-]*";
const fullName = new RegExp(`^${namePart}(?: ${namePart})+$`, 'u');
export const deliveryFields = {
  fullName: z.string().max(191).transform(cleanText).refine((value) => fullName.test(value)),
  phone: z.string().max(32).transform((value) => value.trim().replace(/[ ()-]/gu, ''))
    .refine((value) => /^(?:\+51)?9\d{8}$/u.test(value))
    .transform((value) => (value.startsWith('+51') ? value : `+51${value}`)),
  address: z.string().max(512).transform(cleanText)
    .refine((value) => value.length >= 5 && /\p{L}/u.test(value)),
};

export const orderInputs = {
  scope: z.object({ userId: entityId, conversationId: entityId }).strict(),
  search: z.object({ query: z.string().trim().min(2).max(120) }).strict(),
  list: z.object({
    query: z.string().trim().min(2).max(80).nullable(),
    availableOnly: z.boolean(),
    limit: z.number().int().min(1).max(10),
    afterId: entityId.nullable(),
  }).strict(),
  stock: z.object({ productId: entityId, quantity: quantity.default(1) }).strict(),
  quote: z.object({
    items: z.array(z.object({
      query: z.string().trim().min(2).max(120).nullable(),
      productId: entityId.nullable(),
      quantity,
      mention: z.string().trim().min(2).max(120),
    }).strict().refine(({ query, productId }) => (query === null) !== (productId === null))).min(1).max(10),
  }).strict(),
  update: z.object({
    items: z.array(z.object({ productId: entityId, quantity }).strict()).max(maxCartLines).default([]),
    removeProductIds: z.array(entityId).max(maxCartLines).default([]),
  }).strict(),
  customer: z.object(deliveryFields).partial().strict()
    .refine((values) => Object.values(values).some((value) => value !== undefined)),
  presentation: z.object({
    version: z.number().int().min(0).max(4294967295), deliveredText: z.string().min(1).max(20000),
  }).strict(),
  confirmation: z.object({ summaryId: entityId, inboundMessageId: entityId }).strict(),
};

export class OrderError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'OrderError';
    this.code = code;
    if (details) this.details = details;
  }
}

export function parseOrderInput(schema, input, message = 'La petición de pedido contiene datos inválidos') {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new OrderError('INVALID_ORDER_INPUT', message, {
      fields: [...new Set(parsed.error.issues.map(({ path }) => path.join('.') || 'input'))],
    });
  }
  return parsed.data;
}

const phrases = new Set([
  'confirmo', 'si confirmo', 'confirmo el pedido', 'si confirmo el pedido',
  'confirmar pedido', 'confirmo mi pedido', 'si confirmo mi pedido',
]);

export function isExplicitConfirmation(text) {
  const normalized = text.normalize('NFD').toLowerCase().replace(/\p{M}/gu, '')
    .trim().replace(/[,!.¡]/gu, ' ').trim().replace(/\s+/gu, ' ');
  return phrases.has(normalized);
}

export function customerStatus(cart) {
  const missingFields = [];
  if (!deliveryFields.fullName.safeParse(cart.customer_name).success) missingFields.push('fullName');
  if (!deliveryFields.phone.safeParse(cart.customer_phone).success) missingFields.push('phone');
  if (!deliveryFields.address.safeParse(cart.delivery_address).success) missingFields.push('address');
  return { complete: missingFields.length === 0, missingFields };
}

function toCents(price) {
  if (typeof price !== 'string' || !/^\d+\.\d{2}$/u.test(price)) {
    throw new TypeError('Precio DECIMAL inesperado');
  }
  return BigInt(price.replace('.', ''));
}

function fromCents(amount) {
  const digits = amount.toString().padStart(3, '0');
  return `${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

export function buildQuote(items, products) {
  let cents = 0n;
  const lines = items.map(({ product_id: productId, quantity }) => {
    const product = products.get(productId);
    if (!product) throw new OrderError('PRODUCT_NOT_FOUND', 'El producto no existe en el catálogo', { productId });
    const subtotal = toCents(product.price) * BigInt(quantity);
    cents += subtotal;
    return {
      productId, quantity, name: product.name, unit: product.unit, unitPrice: product.price,
      subtotal: fromCents(subtotal), stock: product.stock,
    };
  });
  return { currency, lines, total: fromCents(cents) };
}

export function sameQuote(current, previous) {
  return current.length === previous.length && current.every((line, index) => (
    Object.entries(line).every(([field, value]) => previous[index]?.[field] === value)
  ));
}

const pluralUnit = { bolsa: 'bolsas', caja: 'cajas', galón: 'galones', unidad: 'unidades', par: 'pares' };
const productName = (name) => name.replace(/(\d)[”″"]/gu, '$1 pulgadas');
const amountText = (quantity, unit) => `${quantity}${unit ? ` ${quantity === 1 ? unit : (pluralUnit[unit] ?? unit)}` : ''}`;

export function cartText({ lines, total }, title = '🛒 Tu carrito') {
  const details = lines.map(({ name, quantity, unit, unitPrice, subtotal }) => (
    `• ${productName(name)}\n  ${amountText(quantity, unit)} × S/ ${unitPrice} = S/ ${subtotal}`
  ));
  return [title, details.join('\n\n'), `Total de productos: S/ ${total}`].join('\n\n');
}

export function missingDeliveryText({ missingFields }) {
  const labels = { fullName: 'Nombre completo', phone: 'Número de celular', address: 'Dirección de entrega' };
  return `Para continuar, necesito:\n${missingFields.map((field) => `• ${labels[field]}`).join('\n')}`;
}

export function summaryText(view) {
  const next = view.customer.complete
    ? [`📦 Datos de entrega\nNombre: ${view.delivery.fullName}\nCelular: ${view.delivery.phone}\nDirección: ${view.delivery.address}`,
    'Si estás de acuerdo, responde «Confirmo el pedido». Si necesitas corregir algún dato, dime cuál.'].join('\n\n')
    : missingDeliveryText(view.customer);
  return `${cartText(view, '🧾 Resumen del pedido')}\n\n${next}`;
}

export function confirmedOrderText(order) {
  const items = order.items.map(({ quantity, unit, product_name: name }) => `• ${amountText(quantity, unit)} · ${productName(name)}`);
  return [`✅ Tu pedido quedó registrado.\nNúmero de pedido: ${order.id}`, items.join('\n'),
    `Total de productos: S/ ${order.total}`, `📦 Dirección de entrega: ${order.delivery_address}`, 'Gracias por tu compra.'].join('\n\n');
}
