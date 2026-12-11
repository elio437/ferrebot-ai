import { normalizeWords } from './chat-privacy.js';

export const unknownShippingRate = 'Por ahora no cuento con la información sobre la tarifa de envío.';
const pluralUnits = new Map([['bolsa', 'bolsas'], ['unidad', 'unidades'], ['galón', 'galones'],
  ['caja', 'cajas'], ['par', 'pares']]);

export const purchaseInterest = /\b(?:me interesa|me gustaria|estoy pensando en|estoy interesad[oa] en|puedo|podria) (?:comprar|pedir|llevar)\b/u;
export const productNotFound = 'Actualmente no tenemos ese producto en nuestro catálogo.';

export function productReply(product, presentation, request) {
  const { name, description, quantity = 1, unitPrice, unit, stock, available, total } = product;
  if (available === false) return `No tenemos stock suficiente para esa cantidad de ${name}. Quedan ${stock}.`;
  if (quantity > 1) {
    const measure = pluralUnits.get(unit);
    return `Por ${quantity}${measure ? ` ${measure}` : ''} de ${name}, el total sería S/ ${total}.`;
  }
  const price = `${name} cuesta S/ ${unitPrice} por ${unit}.`;
  if (purchaseInterest.test(request) && stock > 0) {
    return `${price} ${stock === 1 ? 'Queda una unidad disponible.' : `Hay ${stock} disponibles.`} ¿Cuántos necesitas?`;
  }
  const requestedStock = /\b(?:stock|disponib\w*|tienen|tiene|queda\w*|hay)\b/u.test(request);
  const availability = requestedStock || stock === 0 ? ` Stock: ${stock}.` : '';
  return `${price}${availability}${presentation === 'detail' && description ? ` ${description}` : ''}`;
}

export function quoteReply(quote) {
  if (quote.status !== 'quoted') {
    const problems = quote.issues.map(({ code, mention, name, quantity, stock, options }) => {
      if (code === 'not_found') return `No encontré «${mention}» en nuestro catálogo.`;
      if (code === 'ambiguous') return `Para «${mention}», ¿cuál necesitas: ${options.join(', ')}?`;
      return `Para ${name} pediste ${quantity} y ${stock === 1 ? 'queda 1' : `quedan ${stock}`}.`;
    });
    return `${problems.join(' ')} Aún no puedo darte un total para todos los productos.`;
  }
  const amounts = quote.lines.map(({ name, quantity, subtotal }) => (
    `${name} × ${quantity}: S/ ${subtotal}`
  ));
  return `🧾 Tu cotización\n\n${amounts.map((line) => `• ${line}`).join('\n')}\n\nEn total serían S/ ${quote.total}.`;
}

export function knowledgeReply({ id, answer }, request) {
  if (id === 7 && normalizeWords(answer.trim()) === 'si') return 'Sí, hacemos entregas a domicilio.';
  if (id === 8) {
    const methods = [['plin', 'Plin'], ['yape', 'Yape'], ['transferencia', 'transferencia']];
    const selected = methods.filter(([key]) => request.includes(key) && normalizeWords(answer).includes(key));
    if (selected.length) return `Sí, puedes pagar con ${selected.map(([, name]) => name).join(' y ')}.`;
    return answer.replace(/yape/iu, 'Yape').replace(/, plin/iu, ' y Plin.');
  }
  // The FAQ records the policy. The chatbot does not schedule future attention.
  if (id === 11) return 'Sí, puedes dejar tu solicitud. Se atiende en el siguiente horario hábil.';
  return answer;
}

export function catalogReply(products, filters, previous, nextAfterId, presentation, request) {
  if (!products.length) {
    if (filters.afterId) return 'No hay más productos en esta selección.';
    return filters.availableOnly ? 'No hay productos disponibles en esta selección.' : productNotFound;
  }
  const sameSelection = filters.availableOnly && previous?.query === filters.query
    && previous.afterId === filters.afterId && products.length === previous.productIds?.length
    && products.every(({ productId }, index) => productId === previous.productIds[index]);
  if (sameSelection && presentation !== 'detail') return `Los ${products.length} productos del listado anterior tienen stock.`;
  if (filters.query !== null && products.length === 1) return productReply(products[0], presentation, request);
  if (filters.query !== null && presentation === 'detail') {
    const options = products.map((product) => `• ${productReply(product, 'detail', request)}`);
    return `Para ese trabajo, te pueden servir estas opciones.\n\n${options.join('\n')}`;
  }
  const heading = filters.availableOnly ? 'Productos con stock'
    : filters.query === null ? 'Catálogo de la ferretería' : 'Estas son las opciones que encontré';
  const bullets = products.map(({ name, unitPrice, unit, stock, description }) => (
    `• ${name}: S/ ${unitPrice} por ${unit}. Stock: ${stock}.${presentation === 'detail' && description ? ` ${description}` : ''}`
  ));
  return `${heading}:\n${bullets.join('\n')}${nextAfterId ? '\nPuedo mostrarte más productos.' : ''}`;
}
