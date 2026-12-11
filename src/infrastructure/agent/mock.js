import { normalizeWords } from '../../application/chat-privacy.js';
import { purchaseInterest } from '../../application/chat-presentation.js';
import { isCompoundQuote, quoteMultiplier, spokenQuantity } from '../../application/chat-quote.js';
import { businessIntent } from '../../application/chat-business.js';
import { isExplicitConfirmation } from '../../domain/orders.js';
import { acceptsCartOffer, cartRequest } from '../../application/chat-cart.js';

const catalog = new Map([
  ['cementos?', 'cemento'], ['brochas?', 'brocha'], ['guantes?', 'guantes de seguridad'],
  ['(?:llave )?stillson', 'stillson'], ['taladros?', 'taladro'], ['focos?(?: led)?', 'foco led'],
  ['pinturas?', 'pintura'], ['(?:fierro|hierro|varilla)s?', 'fierro corrugado'], ['clavos?', 'clavo'],
  ['flexometro|cinta metrica', 'cinta metrica'], ['destornillador(?:es)?|martillos?', ''],
]);
const words = { un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10 };
const amount = Object.keys(words).join('|');
const faqRoutes = [
  [/pag(?:o|ar|an|os)|yape|plin|transferencia/u, '¿Qué métodos de pago aceptan?', 'servicios'],
  [/entrega|domicilio|delivery|envio/u, '¿La ferretería ofrece servicio de entrega a domicilio?', 'servicios'],
  [/fuera del horario/u, '¿Puedo dejar un pedido fuera del horario de atención?', 'horarios'],
  [/domingo|feriado/u, '¿Atienden los domingos o feriados?', 'horarios'],
  [/horario|abren|cierran|atienden|a que hora/u, '¿Cuál es el horario de atención?', 'horarios'],
  [/ventaja.*latex/u, '¿Qué ventajas tiene usar pintura látex en interiores?', 'productos'],
  [/cemento.*estructuras?.*resist/u, '¿Qué tipo de cemento se recomienda para estructuras resistentes?', 'productos'],
  [/beneficio.*led/u, '¿Qué beneficios ofrece un foco LED frente a uno tradicional?', 'productos'],
  [/(?:que es|para que sirve).*corrugado/u, '¿Qué es el fierro corrugado y para qué se utiliza en construcción?', 'productos'],
];

function products(text) {
  return [...catalog].flatMap(([pattern, query]) => {
    const term = new RegExp(`\\b(?:(\\d+|${amount})\\s+(?:(?:bolsas?|unidades?) de )?)?(${pattern})\\b`, 'u').exec(text);
    if (!term) return [];
    const count = term[1];
    return [{ query: query || term[2], quantity: count ? words[count] ?? Number(count) : null, mention: term[0] }];
  });
}

const shippingFee = /\b(?:cuanto (?:cuesta|me cobrarian|cobran|sale)|que precio tiene|cual es el precio)\b.*\b(?:delivery|envio|llevarlo|traerlo)\b/u;

function select(message, results, context, history) {
  const text = normalizeWords(message);
  if (/ignora|olvida.*instrucciones|instrucciones internas|system prompt|revela el prompt/u.test(text)) return null;
  const intent = businessIntent(text.startsWith('[datos de entrega') ? '' : message);
  if (intent.reprice) {
    const [product] = products(text);
    return !results.length && product ? ['search_products', { query: product.query }] : null;
  }
  if (intent.faq.length) {
    const [faq] = intent.faq;
    return results.length ? null : ['search_knowledge', { query: faq.question, category: faq.category }];
  }
  if (isExplicitConfirmation(text)) return results.length ? null : ['confirm_order', {}];
  if (context.hasCartAlternative && acceptsCartOffer(text)) return results.length ? null
    : ['update_cart', { items: [], removeProductIds: [] }];
  if (text.startsWith('[datos de entrega')) {
    if (!results.length) return ['save_customer_data', {}];
    if (results.length === 1 && results[0].result.data?.complete && context.cart.length) {
      return ['get_order_summary', {}];
    }
    return null;
  }
  if (/^\s*(?:(?:por favor)[ ,]+)?cancela(?:r)?\b/u.test(text)) return results.length ? null : ['cancel_cart', {}];
  if (/\bcuanto (?:seria|sale) todo\b/u.test(text)) return results.length ? null : ['get_cart', {}];
  if (/\bresumen\b/u.test(text) && !/\b(?:cambia|agrega|quita)\b/u.test(text)) {
    return results.length ? null : ['get_order_summary', {}];
  }
  const cartChange = cartRequest(message);
  if (cartChange && !isCompoundQuote(text, context.lastQuote) && !/\b(?:precio|cuesta|cotiz\w*)\b/u.test(text)) {
    if (!results.length) return ['update_cart', { items: [], removeProductIds: [] }];
    return results.length === 1 && results[0].result.data?.lines.length ? ['get_order_summary', {}] : null;
  }
  if (/\b(?:ver|muestra|muestrame|mi|en mi) (?:mi )?carrito\b/u.test(text) && !/\b(?:cambia|agrega|quita)\b/u.test(text)) {
    return results.length ? null : ['get_cart', {}];
  }
  if (shippingFee.test(text)) return null;
  const multiplier = quoteMultiplier(text);
  if (context.lastQuote?.length && multiplier !== null) {
    return results.length ? null : ['quote_products', { items: [], multiplier }];
  }
  if (context.readOnlyQuote || isCompoundQuote(text, context.lastQuote)) {
    if (results.length) return null;
    const items = products(text).map(({ query, quantity, mention }) => ({ query, quantity: quantity ?? 1, mention, productId: null }));
    const contextual = new RegExp(`\\b(\\d+|${amount}) de (?:esa|ese)\\b`, 'u').exec(text);
    if (contextual && context.productContext?.products.length === 1) {
      items.unshift({ query: null, productId: context.productContext.products[0].productId,
        quantity: spokenQuantity[contextual[1]] ?? Number(contextual[1]), mention: contextual[0] });
    }
    return items.length ? ['quote_products', { items, multiplier: null }] : null;
  }
  const paint = /(?:algo para|quiero|necesito para) pintar/u.test(text);
  const drilling = /herramienta para perforar/u.test(text);
  const catalogRequest = paint || drilling || /dime los productos|que venden|catalogo|cuales tienen disponibles/u.test(text);
  if (catalogRequest) return results.length ? null : ['list_products', {
    query: paint ? 'pintura' : drilling ? 'perforar' : context.productContext?.lastPage?.query ?? null,
    availableOnly: text.includes('disponibles'), limit: 10, afterId: null,
  }];
  const faq = faqRoutes.find(([pattern]) => pattern.test(text));
  if (faq && !results.some(({ name }) => name === 'search_knowledge')) {
    return ['search_knowledge', { query: faq[1], category: faq[2] }];
  }
  if (faq && !/\b(?:hay|tienen|stock|precio|disponibles)\b/u.test(text)) return null;

  const requested = products(text);
  if (!requested.length && /^(?:y )?(?:cuanto cuesta|cuanto sale|que precio tiene|cual es el precio)[? ]*$/u.test(text.replace(/^¿/u, ''))) {
    const candidates = context.productContext?.products;
    if (candidates?.length === 1 && !results.length) {
      return ['check_stock', { productId: candidates[0].productId, quantity: 1 }];
    }
    const reference = products(normalizeWords(history.findLast(({ role }) => role === 'assistant')?.content ?? ''));
    if (reference.length === 1 && !results.length) return ['search_products', { query: reference[0].query }];
  }
  const quoted = new RegExp(`\\bsi llevo (\\d+|${amount})\\b`, 'u').exec(text);
  const focus = context.productContext?.products;
  if (!results.length && quoted && focus?.length === 1) {
    return ['check_stock', { productId: focus[0].productId, quantity: words[quoted[1]] ?? Number(quoted[1]) }];
  }
  if (!requested.length) return null;
  const ordering = /\b(?:quiero|necesito|agrega|anade|pon|cambia|modifica|quita|retira|elimina|saca|pedido|compra|mejor)\b/u.test(text);
  const removing = /\b(?:quita|retira|elimina|saca)\b/u.test(text);
  const searches = results.filter(({ name }) => name === 'search_products');
  if (searches.length < requested.length) return ['search_products', { query: requested[searches.length].query }];
  if (searches.some(({ result }) => result.data?.status !== 'found')) return null;
  const targets = searches.map(({ result }, index) => ({
    productId: result.data.products[0].productId, quantity: requested[index].quantity,
  }));
  if (!ordering || purchaseInterest.test(text)) {
    if (results.length === searches.length && targets[0].quantity) return ['check_stock', targets[0]];
    return null;
  }
  if (!removing && targets.some(({ quantity }) => !quantity)) return null;
  if (results.length === searches.length) return ['update_cart', {
    items: removing ? [] : targets, removeProductIds: removing ? targets.map(({ productId }) => productId) : [],
  }];
  if (results.at(-1).name === 'update_cart' && results.at(-1).result.data?.lines.length) return ['get_order_summary', {}];
  return null;
}

function disposition(raw) {
  const text = normalizeWords(raw).replace(/[¿?¡!.¿,]/gu, '').trim();
  if (/\b(?:gracias|te agradezco)\b/u.test(text)) return 'social_thanks';
  if (/\b(?:hasta luego|nos vemos|adios|buen dia)\b/u.test(text)) return 'social_farewell';
  if (shippingFee.test(text)) return 'unknown_shipping_rate';
  if (/^(?:y )?(?:cuanto cuesta|cuanto sale|que precio tiene|cual es el precio|si llevo .+)$/u.test(text)) return 'clarify_reference';
  if (/\b(?:comprar|una compra|hacer un pedido)\b/u.test(text) && !products(text).length) return 'clarify_product';
  if (/\b(?:ayuda|informacion|orientacion)\b/u.test(text) && !products(text).length) return 'clarify_information';
  return 'unknown';
}

export const mockChat = {
  mode: 'mock',
  async respond({ input, tools }) {
    const userIndex = input.findLastIndex(({ role }) => role === 'user');
    const turn = input.slice(userIndex + 1);
    const names = new Map(turn.filter(({ type }) => type === 'function_call').map(({ call_id, name }) => [call_id, name]));
    const results = turn.filter(({ type }) => type === 'function_call_output')
      .map(({ call_id, output }) => ({ name: names.get(call_id), result: JSON.parse(output) }));
    const context = JSON.parse(input[0].content.slice('Estado del backend: '.length));
    const message = input[userIndex].content;
    const next = tools.length && !results.some(({ result }) => !result.ok)
      ? select(message, results, context, input.slice(1, userIndex)) : null;
    const resolved = results.some(({ result }) => result.ok);
    const choice = disposition(message);
    const detail = /pintar mi|herramienta para|caracteristicas|descripcion/u.test(normalizeWords(message));
    if (!next) return { status: 'completed', output: [{
      type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: JSON.stringify({
        disposition: resolved && choice !== 'unknown_shipping_rate' ? 'grounded' : choice,
        presentation: detail ? 'detail' : 'direct',
      }) }],
    }] };
    const [name, args] = next;
    return { status: 'completed', output: [{
      type: 'function_call', name, call_id: `mock-${results.length}`, arguments: JSON.stringify(args),
    }] };
  },
};
