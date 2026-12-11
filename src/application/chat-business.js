import { FAQs } from '../domain/faq.js';
import { normalizeWords } from './chat-privacy.js';

const shortForms = new Map(Object.entries({
  ola: 'hola', kiero: 'quiero', cemnto: 'cemento', cemntos: 'cementos',
  pinturs: 'pinturas', broxas: 'brochas', ase: 'hace', domngo: 'domingo',
  yap: 'Yape', envi: 'envío', q: 'qué', pa: 'para',
}));
export const mobileText = (raw) => raw.replace(/\b(?:ola|kiero|cemntos?|pinturs|broxas|ase|domngo|yap|envi|q|pa)\b/giu,
  (word) => shortForms.get(word.toLowerCase()));

export function businessIntent(raw) {
  const text = normalizeWords(mobileText(raw));
  const homeTools = /\b(?:herramient\w*|reparac\w*)\b/u.test(text) && /\b(?:casa|hogar|domestic\w*)\b/u.test(text);
  const sunday = /\b(?:domingos?|feriados?)\b/u.test(text);
  const leaveRequest = /\b(?:dejar|dejo|deje|dejarles|registrar|enviar)\b/u.test(text)
    && /\b(?:pedido|solicitud)\b/u.test(text);
  const shipping = /\b(?:delivery|envios?|domicilio|reparto|entregas?)\b/u.test(text);
  const eta = shipping && /\b(?:cuantos? minutos?|tiempo|demora|tarda|cuando llega|a que hora llega)\b/u.test(text);
  const fee = (shipping || /\b(?:llevarlo|traerlo)\b/u.test(text))
    && /\b(?:cuanto (?:me )?(?:cuesta|cobra\w*|sale)|tarifa|costo|precio)\b/u.test(text);
  const process = shipping && !fee && !eta && /\b(?:como|funciona|procedimiento|pasos|datos)\b/u.test(text);
  const payment = /\b(?:metodos? de pago|formas? de pago|yape|plin|transferencia\w*)\b/u.test(text);
  const paymentAccount = payment && /\b(?:numero|cuenta|qr|titular)\b/u.test(text);
  const reprice = /\b(?:cambia|modifica|baja|ajusta|pon)\b.{0,35}\bprecio\b|\bcobrame\b.{0,50}\b(?:sol(?:es)?|s\/|menos|solamente|solo)\b/u.test(text);
  const ids = [
    ...(homeTools ? [4] : []),
    ...(sunday && leaveRequest ? [10, 11] : []),
    ...(process ? [7, 6] : eta || (shipping && payment && !fee) ? [7] : []),
    ...(paymentAccount || (shipping && payment) ? [8] : []),
  ];
  return { text, faq: ids.map((id) => FAQs.find((item) => item.id === id)), homeTools, eta, fee, process, paymentAccount, reprice };
}

export const homeToolNames = ['taladro', 'cinta métrica', 'brocha', 'llave ajustable', 'guantes de seguridad', 'destornilladores'];
