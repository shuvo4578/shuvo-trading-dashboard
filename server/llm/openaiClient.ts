import { getEnvConfig, type OpenAIEndpointConfig } from '../config.ts';
import { writeLog } from '../logger.ts';

export type EndpointRole = 'assistant' | 'workers' | 'memory' | 'embedding';

export interface OpenAIChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_call_id?: string;
  name?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

export interface OpenAIToolDef {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ChatCompletionResult {
  content: string;
  toolCalls: Array<{ id: string; name: string; argumentsJson: string }>;
  rawModel: string;
}

function getEndpointConfig(role: EndpointRole): OpenAIEndpointConfig {
  const env = getEnvConfig();
  return env[role];
}

type ConfiguredCheck = (role: EndpointRole) => boolean;
type ChatCall = (
  role: Exclude<EndpointRole, 'embedding'>,
  messages: OpenAIChatMessage[],
  options?: { tools?: OpenAIToolDef[]; temperature?: number; jsonMode?: boolean; maxTokens?: number }
) => Promise<ChatCompletionResult>;

const configuredCheckState: { implementation: ConfiguredCheck | null } = { implementation: null };
const chatCallState: { implementation: ChatCall | null } = { implementation: null };

export function setOpenAIClientTestOverrides(overrides: { isConfigured?: ConfiguredCheck; chat?: ChatCall }): () => void {
  const previousConfigured = configuredCheckState.implementation;
  const previousChat = chatCallState.implementation;
  configuredCheckState.implementation = overrides.isConfigured || null;
  chatCallState.implementation = overrides.chat || null;
  return () => {
    configuredCheckState.implementation = previousConfigured;
    chatCallState.implementation = previousChat;
  };
}

export function isEndpointConfigured(role: EndpointRole): boolean {
  if (configuredCheckState.implementation) return configuredCheckState.implementation(role);
  const cfg = getEndpointConfig(role);
  return Boolean(cfg.baseUrl && cfg.apiKey && cfg.model);
}

function parseChatCompletionResponse(text: string): {
  model?: string;
  choices?: Array<{
    index?: number;
    message?: {
      content?: string | null;
      tool_calls?: Array<{
        id: string;
        type: 'function';
        function: { name: string; arguments: string };
      }>;
    };
    delta?: {
      content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: 'function';
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
} {
  const trimmed = text.trim().replace(/\s*data:\s*\[DONE\]\s*$/, '');
  try {
    return JSON.parse(trimmed) as ReturnType<typeof parseChatCompletionResponse>;
  } catch {
    // Some providers stream SSE chunks even when the request asks for JSON.
  }

  const chunks: Array<{ content: string; toolCalls: Map<number, { id: string; name: string; arguments: string }> }> = [];
  let model: string | undefined;
  for (const line of trimmed.split(/\r?\n/)) {
    const dataLine = line.trim().startsWith('data:') ? line.trim().slice(5).trim() : line.trim();
    if (!dataLine || dataLine === '[DONE]') continue;
    let event: ReturnType<typeof parseChatCompletionResponse>;
    try {
      event = JSON.parse(dataLine) as ReturnType<typeof parseChatCompletionResponse>;
    } catch {
      continue;
    }
    model = event.model || model;
    for (const choice of event.choices || []) {
      const index = choice.index ?? 0;
      while (chunks.length <= index) chunks.push({ content: '', toolCalls: new Map() });
      const target = chunks[index];
      target.content += choice.delta?.content || choice.message?.content || '';
      for (const toolCall of choice.delta?.tool_calls || []) {
        const toolIndex = toolCall.index ?? 0;
        const existing = target.toolCalls.get(toolIndex) || { id: '', name: '', arguments: '' };
        existing.id += toolCall.id || '';
        existing.name += toolCall.function?.name || '';
        existing.arguments += toolCall.function?.arguments || '';
        target.toolCalls.set(toolIndex, existing);
      }
    }
  }

  if (chunks.length === 0) throw new Error('LLM returned an empty streaming completion.');
  return {
    model,
    choices: chunks.map((chunk) => ({
      message: {
        content: chunk.content,
        tool_calls: [...chunk.toolCalls.values()].filter((call) => call.name).map((call) => ({
          id: call.id,
          type: 'function' as const,
          function: { name: call.name, arguments: call.arguments || '{}' },
        })),
      },
    })),
  };
}

export function parseOpenAIJsonContent<T>(content: string): T {
  const cleaned = content
    .replace(/<think(?:ing)?\b[^>]*>[\s\S]*?<\/think(?:ing)?>/gi, '')
    .replace(/```(?:json)?/gi, '')
    .replace(/\[DONE\]\s*$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const start = cleaned.indexOf('{');
    if (start < 0) throw new Error('LLM response did not contain a JSON object.');

    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < cleaned.length; index++) {
      const char = cleaned[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === '\\\\') escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === '{') depth++;
      else if (char === '}' && --depth === 0) {
        return JSON.parse(cleaned.slice(start, index + 1)) as T;
      }
    }
    throw new Error('LLM response contained an incomplete JSON object.');
  }
}

export async function callOpenAIChat(
  role: Exclude<EndpointRole, 'embedding'>,
  messages: OpenAIChatMessage[],
  options?: {
    tools?: OpenAIToolDef[];
    temperature?: number;
    jsonMode?: boolean;
    maxTokens?: number;
  }
): Promise<ChatCompletionResult> {
  if (chatCallState.implementation) return chatCallState.implementation(role, messages, options);
  const cfg = getEndpointConfig(role);
  if (!cfg.baseUrl || !cfg.apiKey || !cfg.model) {
    throw new Error(
      `OpenAI-compatible endpoint for "${role}" is not configured in .env (${role.toUpperCase()}_API_BASE_URL, ${role.toUpperCase()}_API_KEY, ${role.toUpperCase()}_MODEL).`
    );
  }

  const url = cfg.baseUrl.endsWith('/chat/completions')
    ? cfg.baseUrl
    : `${cfg.baseUrl}/chat/completions`;

  const body: Record<string, unknown> = {
    model: cfg.model,
    messages,
    temperature: options?.temperature ?? 0.2,
    max_tokens: options?.maxTokens ?? 1024,
    stream: false,
  };

  if (options?.tools && options.tools.length > 0) {
    body.tools = options.tools;
    body.tool_choice = 'auto';
  }
  if (options?.jsonMode) {
    body.response_format = { type: 'json_object' };
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });

  const text = await res.text();
  if (!res.ok) {
    writeLog('system', 'ERROR', `LLM ${role} HTTP ${res.status}`, { text: text.slice(0, 300) });
    const detail = text
      .slice(0, 300)
      .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]')
      .replace(/("?(?:api[_-]?key|authorization|token|secret)"?\s*[:=]\s*")[^"]+/gi, '$1[redacted]');
    throw new Error(`LLM (${role}) error ${res.status}: ${detail}`);
  }

  const data = parseChatCompletionResponse(text);

  const msg = data.choices?.[0]?.message;
  if (!msg) {
    throw new Error(`LLM (${role}) returned empty choices.`);
  }

  return {
    content: msg.content ?? '',
    toolCalls: (msg.tool_calls || []).map((tc) => ({
      id: tc.id,
      name: tc.function.name,
      argumentsJson: tc.function.arguments || '{}',
    })),
    rawModel: data.model || cfg.model,
  };
}

export async function callOpenAIJsonContent<T>(
  role: Exclude<EndpointRole, 'embedding'>,
  messages: OpenAIChatMessage[],
  options?: {
    tools?: OpenAIToolDef[];
    temperature?: number;
    jsonMode?: boolean;
    maxTokens?: number;
  }
): Promise<T> {
  const first = await callOpenAIChat(role, messages, options);
  try {
    return parseOpenAIJsonContent<T>(first.content);
  } catch (err) {
    writeLog('system', 'WARN', `LLM ${role} reply was not valid JSON; retrying once`, {
      error: (err as Error).message,
    });
    const retry = await callOpenAIChat(
      role,
      [
        ...messages,
        {
          role: 'user',
          content: 'Your previous reply was not valid JSON. Reply again with ONLY the complete JSON object, no prose and no markdown fences.',
        },
      ],
      options
    );
    return parseOpenAIJsonContent<T>(retry.content);
  }
}

export function resolveEmbeddingUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  if (base.endsWith('/embeddings')) return base;
  return base.endsWith('/v1') ? `${base}/embeddings` : `${base}/v1/embeddings`;
}

export async function callOpenAIEmbedding(text: string): Promise<number[] | null> {
  const cfg = getEndpointConfig('embedding');
  if (!cfg.baseUrl || !cfg.apiKey || !cfg.model) {
    return null;
  }

  const url = resolveEmbeddingUrl(cfg.baseUrl);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({
        model: cfg.model,
        input: text.slice(0, 4000),
      }),
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      writeLog('system', 'WARN', `Embedding API HTTP ${res.status}`);
      return null;
    }

    const data = (await res.json()) as {
      data?: Array<{ embedding?: number[] }>;
    };
    const embedding = data.data?.[0]?.embedding;
    return Array.isArray(embedding) && embedding.length > 0 && embedding.every(Number.isFinite) ? embedding : null;
  } catch (err) {
    writeLog('system', 'WARN', 'Embedding request failed; using FTS5 fallback', {
      error: (err as Error).message,
    });
    return null;
  }
}
