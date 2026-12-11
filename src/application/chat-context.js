import { safeModelText } from './chat-privacy.js';
import { mobileText } from './chat-business.js';
import { isCompoundQuote } from './chat-quote.js';

export function buildChatInput({ previous, message, cart, state, permittedSummaryId }) {
  const product = state.productContext;
  const page = product?.lastPage;
  const context = {
    cart: cart.lines.map(({ productId, name, quantity }) => ({ productId, name, quantity })),
    missingFields: cart.customer.missingFields,
    hasPresentedSummary: Boolean(permittedSummaryId),
    ...(state.cartOffer ? { hasCartAlternative: true } : {}),
    ...(state.lastQuote?.length ? { lastQuote: state.lastQuote } : {}),
    ...(/^\s*kiero\b/iu.test(message) && isCompoundQuote(message) ? { readOnlyQuote: true } : {}),
    ...(product ? { productContext: { products: product.products,
      ...(page ? { lastPage: { query: page.query, afterId: page.afterId, nextAfterId: page.nextAfterId } } : {}) } } : {}),
  };
  return [
    { role: 'developer', content: `Estado del backend: ${JSON.stringify(context)}` },
    ...previous.filter(({ id }) => !state.topicStartId || id >= state.topicStartId).map(({ role, content }) => ({
      role,
      content: role === 'assistant' && /(?:^|\n)(?:Catálogo de la ferretería|Productos con stock):\n•/u.test(content)
        ? '[Se mostró un listado verificado del catálogo]'
        : Array.from(safeModelText(content)).slice(0, 640).join(''),
    })),
    { role: 'user', content: mobileText(safeModelText(message)) },
  ];
}
