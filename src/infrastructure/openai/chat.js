import OpenAI from 'openai';
import { ChatError, chatDispositions, chatPresentations } from '../../domain/chat.js';
import { measureTurn, turnUsage } from '../../application/turn-metrics.js';

export function createOpenAiChat(config, { fetch } = {}) {
  if (!config.OPENAI_API_KEY) throw new ChatError('OPENAI_CONFIG', 503);
  const client = new OpenAI({
    apiKey: config.OPENAI_API_KEY, baseURL: 'https://api.openai.com/v1', fetch, logLevel: 'off',
    timeout: config.OPENAI_CHAT_TIMEOUT_MS, maxRetries: config.OPENAI_CHAT_MAX_RETRIES,
  });
  return {
    mode: 'openai',
    async respond({ instructions, input, tools, signal, outputTokens }) {
      try {
        const response = await measureTurn('responses', () => client.responses.create({
          model: config.OPENAI_CHAT_MODEL, instructions, input, tools,
          tool_choice: tools.length ? 'auto' : 'none', parallel_tool_calls: false,
          max_output_tokens: outputTokens, truncation: 'disabled', store: false,
          service_tier: 'default', reasoning: { effort: 'low' }, include: ['reasoning.encrypted_content'],
          text: { format: { type: 'json_schema', name: 'turn_disposition', strict: true, schema: {
            type: 'object', properties: {
              disposition: { type: 'string', enum: chatDispositions },
              presentation: { type: 'string', enum: chatPresentations },
            },
            required: ['disposition', 'presentation'], additionalProperties: false,
          } } },
        }, { signal }));
        turnUsage('responses', config.OPENAI_CHAT_MODEL, response.usage);
        return response;
      } catch (error) {
        if (signal.aborted || error instanceof OpenAI.APIConnectionTimeoutError) {
          throw new ChatError('AI_TIMEOUT', 504);
        }
        if (error.status === 401 || error.status === 403) throw new ChatError('OPENAI_AUTH', 503);
        throw new ChatError('OPENAI_UNAVAILABLE', 503);
      }
    },
  };
}
