const namePrefix = 'nombre(?: completo)?\\s*:|me llamo\\b|mi nombre(?: completo)? es\\b|soy\\b';
const phonePrefix = '(?:celular|tel[eé]fono|cel)\\s*:|mi (?:n[uú]mero(?: de (?:celular|tel[eé]fono))?|celular|tel[eé]fono|cel) es\\b';
const addressPrefix = 'direcci[oó]n(?: de entrega)?\\s*:|(?:mi|la) direcci[oó]n(?: de entrega)? es\\b|vivo en\\b|env[ií]alo a\\b';
const prefixes = new RegExp(`(?:^|[;\\n,]|[.!]\\s+|\\by\\s+)[\\s¡]*(?:(?<fullName>${namePrefix})|(?<phone>${phonePrefix})|(?<address>${addressPrefix}))[ \\t]*`, 'giu');
const phone = /^(?:\+51\s*)?9(?:[ ()-]*\d){8}$/u;
const streetType = String.raw`(?:av(?:enida)?\.?|calle|jir[oó]n|jr\.?|pasaje|psje\.?|urbanizaci[oó]n|urb\.?|v[ií]a)`;
const street = new RegExp(String.raw`^${streetType}\s+.+\d`, 'iu');
const streetInText = new RegExp(
  String.raw`\b${streetType}[ \t]+[\p{L}\p{N} .-]{2,65}?\d+[\p{L}\p{N}-]*`, 'giu',
);
const tidy = (value) => value.trim().replace(/[.!]+$/u, '').trim();
export const privateDeliveryMessage = '[Datos de entrega proporcionados; usar save_customer_data]';

export function normalizeWords(value) {
  return value.normalize('NFD').toLowerCase().replace(/\p{M}/gu, '');
}

export function extractDelivery(message, expectedField) {
  const matches = [...message.matchAll(prefixes)];
  if (matches.length) {
    const fields = {};
    for (const [index, entry] of matches.entries()) {
      const key = Object.keys(entry.groups).find((field) => entry.groups[field] !== undefined);
      const value = tidy(message.slice(entry.index + entry[0].length, matches[index + 1]?.index));
      if (value || fields[key] === undefined) fields[key] = value;
    }
    if (matches.length === 1 && /\bsoy\s*$/iu.test(matches[0][0])
      && !/^(?:\p{L}[\p{L}\p{M}'’.-]* ){1,4}\p{L}[\p{L}\p{M}'’.-]*$/u.test(fields.fullName)) return null;
    return fields;
  }
  const value = tidy(message);
  if (phone.test(value) || (expectedField === 'phone' && /^\+?\d[ ()\d-]{4,31}$/u.test(value))) return { phone: value };
  if (expectedField === 'address' && street.test(value)) return { address: value };
  if (expectedField === 'fullName' && /^(?:\p{Lu}[\p{L}\p{M}'’-]+ ){1,4}\p{Lu}[\p{L}\p{M}'’-]+$/u.test(value)
    && !/^(?:muchas|buen[oa]s?|hasta|quiero|mi|el|la|un[ao]?|dos|tres|cuatro|cinco|si|no|por|de)\b/u.test(normalizeWords(value))) {
    return { fullName: value };
  }
  return null;
}

export function safeModelText(text) {
  if (/^📦 (?:Datos de entrega|Dirección de entrega:)/mu.test(text)) return '[Respuesta del pedido con datos de entrega omitidos]';
  if (extractDelivery(text)) return privateDeliveryMessage;
  return text
    .replace(/\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b/gu, '[correo omitido]')
    .replace(/(?<!\d)(?:\+51[ -]*)?9(?:[ -]*\d){8}(?!\d)/gu, '[celular omitido]')
    .replace(streetInText, '[dirección omitida]');
}
