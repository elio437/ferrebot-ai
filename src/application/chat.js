import { createHash } from 'node:crypto';
import { ChatError, chatDelivery, chatDispositions, chatIdentity, chatMessage, chatPresentations, greeting, unknownAnswer } from '../domain/chat.js';
import { isExplicitConfirmation, missingDeliveryText, OrderError } from '../domain/orders.js';
import { promptVersion, systemPrompt } from '../prompts/ferrebot-v1.5.js';
import { buildChatInput } from './chat-context.js';
import { extractDelivery, normalizeWords, privateDeliveryMessage } from './chat-privacy.js';
import { unknownShippingRate } from './chat-presentation.js';
import { mobileText } from './chat-business.js';
import { chatTools, createTurnTools } from './chat-tools.js';
import { createOrderService } from './orders.js';
import { measureTurn, turnField } from './turn-metrics.js';

function validate(schema, value) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ChatError('CHAT_INPUT', 400);
  return parsed.data;
}

function checkDeadline(signal) {
  if (signal.aborted) throw new ChatError('CHAT_TIMEOUT', 504);
}

async function withDeadline(signal, operation) {
  checkDeadline(signal);
  let abort;
  try {
    return await Promise.race([
      new Promise((_, reject) => {
        abort = () => reject(new ChatError('CHAT_TIMEOUT', 504));
        signal.addEventListener('abort', abort, { once: true });
      }),
      operation(),
    ]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

const conversationalReplies = new Map([
  ['clarify_information', 'Puedo orientarte sobre productos, horarios y servicios. ¿Qué te gustaría saber?'],
  ['clarify_product', 'Con gusto te ayudo. ¿Qué productos necesitas?'],
  ['clarify_reference', '¿De qué producto quieres conocer el precio o los detalles?'],
  ['social_greeting', '¿Qué producto o información buscas?'],
  ['social_thanks', 'Con gusto.'],
  ['social_farewell', 'Hasta luego. ¡Que tengas un buen día!'],
  ['unknown_shipping_rate', unknownShippingRate],
]);

function finalChoice(item) {
  const fallback = { disposition: 'unknown', presentation: 'direct' };
  if (item.type !== 'output_text') return fallback;
  try {
    const { disposition, presentation } = JSON.parse(item.text);
    if (!chatDispositions.includes(disposition)) return fallback;
    return { disposition, presentation: chatPresentations.includes(presentation) ? presentation : 'direct' };
  } catch {
    return fallback;
  }
}

function isGreetingOnly(raw) {
  return /^(?:hola+|buen(?: dia|os dias|as tardes|as noches)|buenas)$/u
    .test(normalizeWords(raw).trim().replace(/^[¡!¿?]+|[¡!¿?.]+$/gu, '').trim());
}

function normalizedRequest(text) {
  return normalizeWords(text).replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/gu, ' ').trim();
}

function isUnspecifiedInformation(text) {
  return /^(?:(?:si|hola) )?(?:informacion|(?:quiero|busco|necesito|quisiera|quisiera recibir|me gustaria recibir) (?:algo de |un poco de )?informacion|(?:me dan|me pueden dar|pueden darme|podrian darme) (?:mas )?informacion)(?: por favor)?$/u.test(normalizedRequest(text));
}

function explicitCatalogFollowup(text) {
  const request = normalizedRequest(text);
  return /^(?:(?:por favor )?(?:dime|muestra(?:me)?|ensena(?:me)?|lista(?:me)?|quiero (?:ver|conocer)) (?:todos )?(?:(?:los|sus|el|su) )?(?:productos|catalogo)(?: que venden)?(?: por favor)?|que (?:es lo que )?(?:venden|productos (?:venden|tienen)))$/u.test(request);
}

export async function runChatLoop({ provider, tools, input, config, signal, dialogue }) {
  const seen = new Set();
  for (let round = 0; round < config.CHAT_MAX_ITERATIONS; round++) {
    checkDeadline(signal);
    turnField('rounds', round + 1);
    if (JSON.stringify(input).length > 64000) throw new ChatError('CHAT_LIMIT', 503);
    let response;
    try {
      response = await withDeadline(signal, () => provider.respond({
        instructions: systemPrompt, input: [...input],
        tools: tools.result().closed ? [] : chatTools, signal,
        outputTokens: config.CHAT_MAX_OUTPUT_TOKENS,
      }));
    } catch (error) {
      if (error instanceof ChatError) throw error;
      throw new ChatError('AI_PROVIDER_FAILURE', 503);
    }
    if (!Array.isArray(response?.output) || response.output.some((item) => typeof item?.type !== 'string')
      || (response.status && response.status !== 'completed')) {
      throw new ChatError(response?.incomplete_details?.reason === 'max_output_tokens'
        ? 'CHAT_LIMIT' : 'AI_RESPONSE_INVALID', 503);
    }
    const calls = response.output.filter((item) => item.type === 'function_call');
    if (!calls.length) {
      const final = response.output.filter((item) => item.type === 'message' && item.role === 'assistant')
        .flatMap(({ content }) => Array.isArray(content) ? content : [])
        .find(({ type }) => type === 'output_text' || type === 'refusal');
      if (!final) {
        throw new ChatError('AI_RESPONSE_INVALID', 503);
      }
      const { disposition, presentation } = finalChoice(final);
      turnField('disposition', disposition);
      if (tools.completeCartChange) await tools.completeCartChange();
      if (tools.completeKnowledge) await tools.completeKnowledge();
      const result = tools.result(disposition === 'grounded' ? presentation : 'direct', disposition);
      if (result.reply) return result;
      const repeated = disposition === 'clarify_information' && dialogue?.lastAssistant?.endsWith('¿Qué te gustaría saber?');
      if (repeated && explicitCatalogFollowup(dialogue.message)) {
        turnField('catalogFallback', true);
        await tools.execute({ name: 'list_products',
          arguments: JSON.stringify({ query: null, availableOnly: false, limit: 10, afterId: null }) });
        return tools.result();
      }
      const candidates = dialogue?.productContext?.products ?? [];
      const clarifiesChoice = disposition === 'clarify_reference' && candidates.length > 1;
      const reply = clarifiesChoice
        ? `¿Cuál de estos productos te interesa: ${candidates.map(({ name }) => name).join(', ')}?`
        : conversationalReplies.get(disposition) ?? unknownAnswer;
      const resetTopic = ['unknown', 'unknown_shipping_rate', 'social_farewell', 'clarify_information'].includes(disposition);
      return { ...result, reply, ...(resetTopic ? { productContext: null } : {}) };
    }
    if (round + 1 === config.CHAT_MAX_ITERATIONS || seen.size + calls.length > config.CHAT_MAX_TOOL_CALLS) {
      throw new ChatError('CHAT_LIMIT', 503);
    }
    input.push(...response.output);
    for (const call of calls) {
      checkDeadline(signal);
      if (typeof call.call_id !== 'string' || !call.call_id || call.call_id.length > 191 || seen.has(call.call_id)) {
        throw new ChatError('AI_RESPONSE_INVALID', 503);
      }
      seen.add(call.call_id);
      const output = await tools.execute(call);
      input.push({ type: 'function_call_output', call_id: call.call_id, output: JSON.stringify(output) });
    }
  }
  throw new ChatError('CHAT_LIMIT', 503);
}

const eventId = (id) => `chat:${id}`;

function publicReply(messageId, stored, duplicate) {
  const { reply, mode, prompt, draft, ackSummaryId } = stored;
  return { messageId, reply, mode, prompt, duplicate, requiresDeliveryAck: Boolean(draft && !ackSummaryId) };
}

export function createChatService({ persistence, provider, knowledge, config }) {
  async function serialized(identity, work) {
    const principal = validate(chatIdentity, identity);
    const signal = AbortSignal.timeout(config.CHAT_TURN_TIMEOUT_MS);
    try {
      return await persistence.conversationTurn(principal, config.CHAT_TURN_TIMEOUT_MS, async (db, scope) => {
        checkDeadline(signal);
        const value = await work(db, scope, signal);
        checkDeadline(signal);
        return value;
      });
    } catch (error) {
      checkDeadline(signal);
      if (error instanceof ChatError) throw error;
      if (error instanceof OrderError && error.code !== 'ORDER_STORAGE_UNAVAILABLE') {
        throw new ChatError(error.code, 409);
      }
      throw new ChatError('MYSQL_UNAVAILABLE', 503);
    }
  }

  return {
    async send(identity, input) {
      const { messageId, message } = validate(chatMessage, input);
      return serialized(identity, async (db, scope, signal) => {
        const event = {
          userId: scope.userId, externalEventId: eventId(messageId),
          payloadHash: createHash('sha256').update(message).digest('hex'),
        };
        const claim = await db.events.register(event);
        if (claim.status === 'conflict') throw new ChatError('MESSAGE_ID_CONFLICT', 409);
        if (claim.status === 'duplicate') {
          if (claim.state === 'processed' && claim.result) return publicReply(messageId, claim.result, true);
          throw new ChatError('MESSAGE_PENDING', 409);
        }
        const conversation = await db.conversations.find(scope);
        const localGreeting = isGreetingOnly(mobileText(message));
        const localClarification = isUnspecifiedInformation(mobileText(message).replace(/\binfo\b/iu, 'información'));
        const previous = localGreeting || localClarification ? [] : await measureTurn('history', () =>
          db.messages.recent(scope, { limit: config.CHAT_HISTORY_MESSAGES, forAgent: true }));
        const orders = createOrderService(db);
        const cart = localGreeting || localClarification ? null : await orders.getCart(scope);
        const lastAssistant = previous.at(-1)?.role === 'assistant' ? previous.at(-1).content : '';
        const missing = cart?.customer.missingFields;
        const expected = cart?.lines.length && missing.length === 1
          && lastAssistant.endsWith(missingDeliveryText(cart.customer)) ? missing[0] : undefined;
        const delivery = cart && extractDelivery(message, expected);
        const inbound = await db.messages.append(scope, {
          role: 'user', content: delivery ? privateDeliveryMessage : message, externalMessageId: eventId(messageId),
        });
        if (inbound.status !== 'created') throw new ChatError('MESSAGE_ID_CONFLICT', 409);
        let result = { reply: conversationalReplies.get('social_greeting'), draft: null,
          pendingOrderChange: Boolean(conversation.state.pendingOrderChange) };
        let mode = config.CHAT_PROVIDER;
        if (localGreeting || localClarification) {
          turnField('rounds', 0);
          if (localClarification) {
            turnField('localClarification', true);
            result = { ...result, reply: conversationalReplies.get('clarify_information'), productContext: null };
          }
        } else {
          let permittedSummaryId = cart.summaryId;
          if (identity.channel === 'messenger' && cart.summaryId && isExplicitConfirmation(message)
            && !await db.messengerReceipts.precedesConfirmation(scope, cart, messageId)) {
            permittedSummaryId = null;
          }
          const tools = createTurnTools({
            orders, knowledge, scope, raw: message, delivery, summaryId: permittedSummaryId,
            inboundMessageId: inbound.id, signal, pendingOrderChange: conversation.state.pendingOrderChange,
            cartLines: cart.lines, cartVersion: cart.version, previousCartOffer: conversation.state.cartOffer,
            previousCatalog: conversation.state.productContext?.lastPage,
            previousProducts: conversation.state.productContext?.products,
            previousQuote: conversation.state.lastQuote,
          });
          if (delivery) {
            turnField('rounds', 0);
            const captured = await tools.execute({ name: 'save_customer_data', arguments: '{}' });
            if (captured.data?.complete) await tools.execute({ name: 'get_order_summary', arguments: '{}' });
            result = tools.result();
          } else {
            const active = provider();
            mode = active.mode;
            const items = buildChatInput({ previous, message, cart, state: conversation.state, permittedSummaryId });
            const dialogue = { message, lastAssistant: previous.findLast(({ role }) => role === 'assistant')?.content,
              productContext: conversation.state.productContext };
            result = await measureTurn('agent', () => runChatLoop({ provider: active, tools, input: items, config, signal, dialogue }));
          }
        }
        const { reply, draft, pendingOrderChange, productContext, lastQuote, cartOffer } = result;
        const first = !conversation.greeted_at;
        const text = first && localGreeting ? greeting : `${first ? `${greeting}\n\n` : ''}${reply}`;
        await db.messages.append(scope, { role: 'assistant', content: text });
        if (first) await db.conversations.markGreeted(scope);
        if (Boolean(conversation.state.pendingOrderChange) !== pendingOrderChange || productContext !== undefined
          || lastQuote || conversation.state.lastQuote || cartOffer || conversation.state.cartOffer) {
          const state = { ...conversation.state, pendingOrderChange };
          if (productContext === null) {
            delete state.productContext;
            state.topicStartId = inbound.id;
          }
          else if (productContext !== undefined) state.productContext = productContext;
          if (lastQuote) state.lastQuote = lastQuote;
          else delete state.lastQuote;
          if (cartOffer) state.cartOffer = cartOffer;
          else delete state.cartOffer;
          await db.conversations.updateState(scope, state);
        }
        const stored = { reply: text, mode, prompt: promptVersion, draft };
        if (!await db.events.markProcessed(event, stored)) throw new Error('El turno no fue persistido');
        return publicReply(messageId, stored, false);
      });
    },

    async acknowledgeDelivery(identity, input) {
      const { messageId } = validate(chatDelivery, input);
      return serialized(identity, async (db, scope) => {
        const id = eventId(messageId);
        const result = await db.events.findProcessed(scope.userId, id);
        if (!result?.draft) throw new ChatError('DELIVERY_NOT_FOUND', 404);
        if (!result.ackSummaryId) {
          const receipt = await createOrderService(db).recordPresentedSummary(scope, {
            version: result.draft.version, deliveredText: result.draft.text,
          });
          if (!await db.events.markDelivered(scope.userId, id, receipt.summaryId)) {
            throw new Error('El acuse no fue persistido');
          }
          const { state } = await db.conversations.find(scope);
          if (state.pendingOrderChange) await db.conversations.updateState(scope, { ...state, pendingOrderChange: false });
        }
        return { messageId, delivered: true };
      });
    },
  };
}
