import { normalizeWords, safeModelText } from './chat-privacy.js';
import { spokenQuantity } from './chat-quote.js';

const verbs = /^(?:(?:por favor|quiero|necesito|deseo) )?(agrega(?:r)?|anade|anadir|pon(?:er)?|suma|cambia(?:r)?|ajusta|modifica|quita(?:r)?|retira|elimina|saca)\b/u;
const amount = new RegExp(`^(\\d+|${Object.keys(spokenQuantity).join('|')})(?: |$)`, 'u');
const count = (word) => spokenQuantity[word] ?? Number(word);
const cartSuffix = /\s+(?:(?:a|en) (?:mi|el|al) carrito|al carrito|del carrito|de mi carrito|por favor)$/u;
const packaging = /^(?:bolsas?|unidades?|cajas?|pares?|galon(?:es)?) de /u;

export function cartRequest(raw) {
  const text = normalizeWords(raw).trim().replace(/^[¡!]+|[!.?]+$/gu, '').replace(/\s+/gu, ' ');
  const match = verbs.exec(text);
  if (!match) return null;
  const verb = match[1];
  const kind = /^(?:cambi|ajusta|modifica)/u.test(verb) ? 'set'
    : /^(?:quit|retira|elimina|saca)/u.test(verb) ? 'remove' : 'add';
  const rest = text.slice(match[0].length).trim().replace(cartSuffix, '');
  const clauses = rest.split(/\s+(?:y|e|junto con)\s+|(?<!\d),\s*|,\s+(?!\d)/u);
  if (/[¿?;]/u.test(text) || clauses.length > 10) return { invalid: true };
  const lines = [];
  for (const clause of clauses) {
    const preserve = /^conserva\s+/u.exec(clause);
    const subject = clause.replace(/^(?:(?:la cantidad de|la cantidad a|la cantidad|a|conserva) +)+/u, '')
      .replace(/^(?:las|los|la|el) /u, '');
    const stated = amount.exec(subject);
    const quantity = stated ? count(stated[1]) : null;
    const query = subject.replace(amount, '').replace(packaging, '').replace(/ (?:mas|adicional(?:es)?)$/u, '').trim();
    if ((!stated && (kind !== 'remove' || preserve)) || (stated && (quantity < 1 || quantity > 1000))
      || query.length < 2 || query.length > 120 || /^[\d.,+-]/u.test(query)
      || safeModelText(query) !== query) return { invalid: true };
    lines.push({ query, quantity, kind: preserve ? 'keep' : kind });
  }
  return { lines };
}

export function acceptsCartOffer(raw) {
  return /^(?:si(?: (?:por favor|agregalo|agregala|adelante))?|de acuerdo|acepto(?: la alternativa)?|adelante|solo eso)[.!]?$/u
    .test(normalizeWords(raw).trim().replace(/^¡/u, '').replace(/,\s*/gu, ' '));
}

export async function resolveCartRequest(request, previous, search, references = []) {
  if (request.invalid) return { message: 'Indícame el producto y la cantidad entera que deseas cambiar en tu carrito.' };
  const items = [];
  const removeProductIds = [];
  const issues = [];
  const available = [];
  const seen = new Set();
  for (const { query, quantity, kind } of request.lines) {
    const contextual = /^(?:de )?(?:esa[s]?|ese|esos|esto|eso|la misma|el mismo|las mismas|los mismos)$/u.test(query);
    const candidates = references.length ? references : previous;
    if (contextual && candidates.length !== 1) {
      return { message: '¿Qué producto de tu carrito quieres cambiar?' };
    }
    const { products, status } = await search(contextual ? candidates[0].name : query);
    if (status !== 'found') {
      issues.push(status === 'ambiguous'
        ? `Encontré varias opciones para «${query}»: ${products.slice(0, 4).map(({ name }) => name).join(', ')}. ¿Cuál buscas?`
        : `Actualmente no tenemos «${query}» en el catálogo.`);
      continue;
    }
    const [product] = products;
    const { productId, name, stock, unitPrice } = product;
    const current = previous.find((line) => line.productId === productId)?.quantity ?? 0;
    if (seen.has(productId)) return { message: 'Indícame un solo cambio por producto.' };
    seen.add(productId);
    if (kind === 'keep') {
      if (quantity !== current) return { message: `Tu carrito tiene ${current} de «${name}». ¿Qué cantidad quieres dejar?` };
      continue;
    }
    const desired = kind === 'add' ? current + quantity : kind === 'remove' ? current - (quantity ?? current) : quantity;
    if (desired < 0) return { message: `Tu carrito tiene ${current} de «${name}». Indica cuántas unidades quieres quitar.` };
    if (desired > stock) {
      issues.push(`No hay stock suficiente de «${name}». Tienes ${current} en el carrito${kind === 'add' ? ` y pediste agregar ${quantity}` : ''}. La cantidad final sería ${desired} y hay ${stock} disponibles.`);
      if (kind === 'add' && stock > current) {
        items.push({ productId, quantity: stock });
        available.push(`agregar ${stock - current} de «${name}» a S/ ${unitPrice} cada una`);
      }
      continue;
    }
    if (desired === 0) removeProductIds.push(productId);
    else items.push({ productId, quantity: desired });
    if (kind === 'add') available.push(`agregar ${quantity} de «${name}» a S/ ${unitPrice} cada una`);
  }
  const changes = { items, removeProductIds };
  if (!issues.length) return { changes };
  const mayOffer = available.length && items.length === available.length && !removeProductIds.length;
  return {
    message: [...new Set(issues), 'Tu carrito sigue igual.',
      ...(mayOffer ? [`¿Quieres ${available.join(' y ')}?`] : [])].join('\n\n'),
    ...(mayOffer ? { offer: changes } : {}),
  };
}
