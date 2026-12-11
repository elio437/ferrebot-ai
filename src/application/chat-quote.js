import { normalizeWords, safeModelText } from './chat-privacy.js';
import { mobileText } from './chat-business.js';

export const spokenQuantity = { un: 1, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5,
  seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10, once: 11, doce: 12,
  trece: 13, catorce: 14, quince: 15, veinte: 20 };
const amount = `(?:\\d{1,4}|${Object.keys(spokenQuantity).join('|')})`;
const leadingAmount = new RegExp(`^(?:(?:las|los) )?(${amount})(?: |$)`, 'u');
const units = 'bolsas?|unidades?|cajas?|par(?:es)?|galon(?:es)?';
const trailingAmount = new RegExp(`(?:^| )(${amount})(?: (?:${units})(?: de)?)?$`, 'u');
const unitWords = new RegExp(`^(?:${units}) de `, 'u');
const reference = /^(?:(?:de|del) )?(?:esa|ese|esto|eso|estas|estos|la misma|el mismo|las mismas|los mismos)?$/u;
const quoteLanguage = /\b(?:cuanto|precio|cuesta\w*|costari\w*|sal(e|en|dria\w*)|cotiz\w*|si (?:mejor )?(?:me )?(?:llevo|compro|pido|fueran))\b/u;
const quotedContext = /\b(?:si (?:mejor )?(?:me )?(?:llevo|fueran|compro)|cuanto)\b/u;
const quoteRevision = /^(?:y )?(?:mejor|(?:cambia|ajusta) (?:la |las )?cotizacion|en (?:esa|la) cotizacion)\b/u;
const orderChange = /\b(?:carrito|pedido|agrega|anade|registra|confirma|finaliza)\b/u;
const unsupportedAmount = /\b(?:veinti\w+|treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa|cien(?:to)?|doscientos|trescientos|cuatrocientos|quinientos|mil)\b/u;
const plusAmount = new RegExp(`^(?:y )?(?:si (?:me )?llevo )?(${amount}) mas(?: por favor)?$`, 'u');

function words(text) {
  return normalizeWords(mobileText(text)).replace(/[^\p{L}\p{N}., ]/gu, ' ').replace(/\s+/gu, ' ').trim();
}

function clean(text) {
  return words(text).replace(/[.,]/gu, ' ').replace(/\s+/gu, ' ').trim();
}

function productClauses(message) {
  return words(message).split(/\b(?:junto con|ademas de|y|e|con|mas|pero)\b|(?<!\d),|,(?!\d)/u)
    .map(clean).filter((clause) => clause && !/^(?:por favor|en total|gracias)$/u.test(clause)
      && !/^(?:si )?(?:aceptan|puedo pagar|hacen (?:delivery|envios|entregas)|atienden)\b/u.test(clause));
}

const singular = (word) => word.length > 3 ? word.replace(/([aeiou])s$/u, '$1') : word;
const tokenSet = (text) => new Set(clean(text).split(' ').map(singular));

export function isCompoundQuote(message, previousQuote) {
  return isQuoteInquiry(message, previousQuote) && productClauses(message).length > 1;
}

export function quoteMultiplier(message) {
  const text = clean(message);
  if (orderChange.test(text)) return null;
  return /^(?:por favor )?(?:duplica(?: (?:(?:las )?cantidades|todo|la cotizacion))?|(?:quiero |cotiza )?el doble(?: de todo)?|(?:sube|cambia) las cantidades al doble)(?: por favor)?$/u
    .test(text) ? 2 : null;
}

export function isQuoteInquiry(message, previousQuote) {
  const text = clean(message);
  const informalMulti = /^\s*kiero\b/iu.test(message) && productClauses(message).length > 1 && !orderChange.test(text);
  return informalMulti || quoteLanguage.test(text) || (Boolean(previousQuote?.length) && !orderChange.test(text)
    && (quoteRevision.test(text) || plusAmount.test(text) || quoteMultiplier(message) !== null));
}

export function quantityBeforeProduct(message, name) {
  const names = tokenSet(name);
  const tokens = clean(message).split(' ');
  for (const [index, word] of tokens.entries()) {
    const count = leadingAmount.exec(word)?.[1];
    if (!count) continue;
    const next = tokens.slice(index + 1, index + 5).join(' ').replace(unitWords, '').split(' ')[0];
    const quantity = spokenQuantity[count] ?? Number(count);
    if (next && names.has(singular(next)) && quantity > 0 && quantity <= 1000) return quantity;
  }
  return null;
}

export function validateQuoteEvidence(message, items, references, previousQuote) {
  // Reject fractional quantities before normalizing punctuation in the evidence.
  if (/(?:^|\s)\d+[.,]\d+\s+(?!(?:kg|mm|cm|m|w)\b)\p{L}/iu.test(message)
    || /(?:^|\s)-\s*\d/u.test(message)) return false;
  const additional = plusAmount.exec(clean(message))?.[1];
  if (additional && previousQuote?.length) {
    const [previous] = previousQuote;
    const [item] = items;
    const increment = spokenQuantity[additional] ?? Number(additional);
    return previousQuote.length === 1 && items.length === 1 && item.productId === previous.productId
      && increment > 0 && item.quantity === previous.quantity + increment
      && ` ${clean(message)} `.includes(` ${clean(item.mention)} `);
  }
  const clauses = productClauses(message);
  if (!isQuoteInquiry(message, previousQuote) || clauses.length !== items.length) return false;
  const remaining = new Set(clauses.keys());
  for (const item of items) {
    const mention = clean(item.mention);
    if (mention.length < 2 || safeModelText(item.mention) !== item.mention) return false;
    const index = [...remaining].find((key) => ` ${clauses[key]} `.includes(` ${mention} `));
    if (index === undefined) return false;
    remaining.delete(index);
    const clause = clauses[index];
    const offset = ` ${clause} `.indexOf(` ${mention} `);
    const prefix = clause.slice(0, offset).trim();
    if (unsupportedAmount.test(`${prefix} ${mention}`)) return false;
    const leading = leadingAmount.exec(mention);
    const before = trailingAmount.exec(prefix);
    const stated = leading?.[1] ?? before?.[1];
    const subject = mention.replace(leadingAmount, '').trim().replace(unitWords, '').replace(/^(?:la|el|las|los) /u, '');
    if (!stated && /s$/u.test(subject.split(' ')[0])) return false;
    const expected = stated ? spokenQuantity[stated] ?? Number(stated) : 1;
    if (expected !== item.quantity) return false;
    if (item.query !== null) {
      const [head] = subject.split(' ');
      if (!head || safeModelText(item.query) !== item.query || !tokenSet(item.query).has(singular(head))) return false;
    } else {
      const product = references.find(({ productId }) => productId === item.productId);
      if (!product) return false;
      const contextual = reference.test(subject) && references.length === 1
        && (quotedContext.test(normalizeWords(message)) || (previousQuote?.length === 1 && quoteRevision.test(clean(message))));
      if (!contextual && !tokenSet(product.name).has(singular(subject.split(' ')[0]))) return false;
    }
  }
  return true;
}
