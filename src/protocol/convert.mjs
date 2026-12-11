/**
 * OpenAI 与 Anthropic 协议之间的双向转换。
 *
 * 明确的能力边界（与设计文档一致，不做"完整兼容"的虚假承诺）：
 *  支持：文本、system、多模态图片（URL / base64）、tools / tool_use / tool_result、
 *        temperature / top_p / max_tokens、stop 序列、流式与非流式。
 *  不支持：thinking / reasoning 块跨协议保真（会丢弃并记录告警）、
 *        Anthropic 的 citations / document 块、OpenAI 的 logprobs / n>1 / response_format。
 *  遇到不支持特性时抛出 unsupported_feature，由上层返回 400 并说明原因。
 */
import { GatewayError } from '../util.mjs';

const DEFAULT_ANTHROPIC_MAX_TOKENS = 4096;

/* ----------------------------- 通用小工具 ----------------------------- */

export function textOfContent(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === 'string') return block;
        if (block && block.type === 'text') return block.text || '';
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return String(content);
}

function safeParseJson(text, fallback = {}) {
  if (typeof text !== 'string' || text.trim() === '') return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function unsupported(feature, detail) {
  return new GatewayError(
    'unsupported_feature',
    `${feature} 在跨协议转换时不支持${detail ? `：${detail}` : ''}。请改用与后端协议一致的接口，或移除该参数。`,
    400,
    { feature },
  );
}

/* ----------------------------- 图片转换 ----------------------------- */

export function openaiImageUrlToAnthropicSource(imageUrl) {
  const url = typeof imageUrl === 'string' ? imageUrl : imageUrl?.url;
  if (!url || typeof url !== 'string') return null;
  if (url.startsWith('data:')) {
    const m = /^data:([^;,]+);base64,(.*)$/s.exec(url);
    if (!m) return null;
    return { type: 'base64', media_type: m[1], data: m[2] };
  }
  return { type: 'url', url };
}

export function anthropicImageSourceToOpenAIUrl(source) {
  if (!source || typeof source !== 'object') return null;
  if (source.type === 'base64' && source.data) {
    return `data:${source.media_type || 'image/png'};base64,${source.data}`;
  }
  if (source.type === 'url' && source.url) return source.url;
  return null;
}

/* ----------------------------- 停止原因映射 ----------------------------- */

export function openaiFinishToAnthropicStop(finishReason) {
  switch (finishReason) {
    case 'length':
      return 'max_tokens';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'content_filter':
      return 'refusal';
    case 'stop':
      return 'end_turn';
    case null:
    case undefined:
      return null;
    default:
      return 'end_turn';
  }
}

export function anthropicStopToOpenaiFinish(stopReason) {
  switch (stopReason) {
    case 'max_tokens':
      return 'length';
    case 'tool_use':
      return 'tool_calls';
    case 'refusal':
      return 'content_filter';
    case 'stop_sequence':
    case 'end_turn':
    case null:
    case undefined:
      return 'stop';
    default:
      return 'stop';
  }
}

/* ----------------------------- 请求转换 ----------------------------- */

/**
 * Anthropic /v1/messages 请求 → OpenAI /v1/chat/completions 请求
 */
export function anthropicRequestToOpenAI(body, { backendModel }) {
  if (!body || typeof body !== 'object') throw new GatewayError('invalid_request', '请求体必须是 JSON 对象', 400);
  if (!Array.isArray(body.messages)) throw new GatewayError('invalid_request', 'messages 必须是数组', 400);

  const messages = [];
  if (body.system) messages.push({ role: 'system', content: textOfContent(body.system) });

  for (const message of body.messages) {
    const role = message.role === 'assistant' ? 'assistant' : 'user';
    if (typeof message.content === 'string') {
      messages.push({ role, content: message.content });
      continue;
    }
    if (!Array.isArray(message.content)) {
      throw new GatewayError('invalid_request', 'message.content 必须是字符串或内容块数组', 400);
    }

    if (role === 'assistant') {
      const texts = [];
      const toolCalls = [];
      for (const block of message.content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text') texts.push(block.text || '');
        else if (block.type === 'tool_use') {
          toolCalls.push({
            id: block.id,
            type: 'function',
            function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
          });
        } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
          // 跨厂商 thinking 不可保真，丢弃（已在文档中说明）
        } else if (block.type === 'image') {
          throw unsupported('assistant 图片块');
        }
      }
      const entry = { role: 'assistant', content: texts.length ? texts.join('\n') : null };
      if (toolCalls.length) entry.tool_calls = toolCalls;
      messages.push(entry);
      continue;
    }

    // user 消息：tool_result 必须作为独立的 tool 消息插在普通内容之前
    const blocks = [];
    const toolMessages = [];
    for (const block of message.content) {
      if (!block || typeof block !== 'object') continue;
      switch (block.type) {
        case 'text':
          blocks.push({ type: 'text', text: block.text || '' });
          break;
        case 'image': {
          const url = anthropicImageSourceToOpenAIUrl(block.source);
          if (url) blocks.push({ type: 'image_url', image_url: { url } });
          break;
        }
        case 'tool_result': {
          const content = typeof block.content === 'string'
            ? block.content
            : Array.isArray(block.content)
              ? block.content.map((c) => (c.type === 'text' ? c.text : JSON.stringify(c))).join('\n')
              : block.content == null
                ? ''
                : JSON.stringify(block.content);
          toolMessages.push({
            role: 'tool',
            tool_call_id: block.tool_use_id,
            content,
          });
          break;
        }
        case 'document':
          throw unsupported('Anthropic document 内容块');
        case 'thinking':
        case 'redacted_thinking':
          break;
        default:
          throw unsupported(`Anthropic 内容块 ${block.type}`);
      }
    }
    messages.push(...toolMessages);
    if (blocks.length === 1 && blocks[0].type === 'text') {
      messages.push({ role: 'user', content: blocks[0].text });
    } else if (blocks.length > 0) {
      messages.push({ role: 'user', content: blocks });
    } else if (toolMessages.length === 0) {
      messages.push({ role: 'user', content: '' });
    }
  }

  const out = { model: backendModel, messages };
  if (body.max_tokens != null) out.max_tokens = body.max_tokens;
  if (body.temperature != null) out.temperature = body.temperature;
  if (body.top_p != null) out.top_p = body.top_p;
  if (body.top_k != null) out.top_k = body.top_k;
  if (Array.isArray(body.stop_sequences)) out.stop = body.stop_sequences;
  if (body.stream) out.stream = true;
  if (body.metadata?.user_id) out.user = String(body.metadata.user_id);
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    out.tools = body.tools
      .filter((tool) => tool && tool.name)
      .map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description || undefined,
          parameters: tool.input_schema || { type: 'object', properties: {} },
        },
      }));
  }
  if (body.tool_choice) {
    const tc = body.tool_choice;
    if (tc.type === 'auto') out.tool_choice = 'auto';
    else if (tc.type === 'any') out.tool_choice = 'required';
    else if (tc.type === 'none') out.tool_choice = 'none';
    else if (tc.type === 'tool' && tc.name) out.tool_choice = { type: 'function', function: { name: tc.name } };
  }
  return out;
}

/**
 * OpenAI /v1/chat/completions 请求 → Anthropic /v1/messages 请求
 */
export function openaiRequestToAnthropic(body, { backendModel, defaultMaxTokens = DEFAULT_ANTHROPIC_MAX_TOKENS }) {
  if (!body || typeof body !== 'object') throw new GatewayError('invalid_request', '请求体必须是 JSON 对象', 400);
  if (!Array.isArray(body.messages)) throw new GatewayError('invalid_request', 'messages 必须是数组', 400);
  if (body.n != null && body.n > 1) throw unsupported('n > 1');
  if (body.logprobs || body.top_logprobs) throw unsupported('logprobs');
  if (body.response_format && body.response_format.type && body.response_format.type !== 'text') {
    throw unsupported(`response_format=${body.response_format.type}`);
  }

  const systemParts = [];
  const messages = [];

  for (const message of body.messages) {
    const role = message?.role;
    if (role === 'system' || role === 'developer') {
      systemParts.push(textOfContent(message.content));
      continue;
    }
    if (role === 'tool' || role === 'function') {
      const resultBlock = {
        type: 'tool_result',
        tool_use_id: message.tool_call_id || message.name || 'unknown',
        content: textOfContent(message.content),
      };
      pushAnthropicMessage(messages, 'user', [resultBlock]);
      continue;
    }
    if (role === 'assistant') {
      const blocks = [];
      const text = textOfContent(message.content);
      if (text) blocks.push({ type: 'text', text });
      for (const call of message.tool_calls || []) {
        blocks.push({
          type: 'tool_use',
          id: call.id || `toolu_${Math.random().toString(36).slice(2, 10)}`,
          name: call.function?.name || call.name || 'tool',
          input: safeParseJson(call.function?.arguments ?? call.arguments, {}),
        });
      }
      if (message.function_call) {
        blocks.push({
          type: 'tool_use',
          id: `toolu_${Math.random().toString(36).slice(2, 10)}`,
          name: message.function_call.name,
          input: safeParseJson(message.function_call.arguments, {}),
        });
      }
      pushAnthropicMessage(messages, 'assistant', blocks.length ? blocks : [{ type: 'text', text: '' }]);
      continue;
    }

    // user
    if (typeof message.content === 'string') {
      pushAnthropicMessage(messages, 'user', [{ type: 'text', text: message.content }]);
      continue;
    }
    if (Array.isArray(message.content)) {
      const blocks = [];
      for (const part of message.content) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'text') blocks.push({ type: 'text', text: part.text || '' });
        else if (part.type === 'image_url') {
          const source = openaiImageUrlToAnthropicSource(part.image_url);
          if (source) blocks.push({ type: 'image', source });
        } else if (part.type === 'input_text') blocks.push({ type: 'text', text: part.text || '' });
        else if (part.type === 'input_image') {
          const source = openaiImageUrlToAnthropicSource(part.image_url || part.image_url?.url);
          if (source) blocks.push({ type: 'image', source });
        } else {
          throw unsupported(`OpenAI 内容块 ${part.type}`);
        }
      }
      pushAnthropicMessage(messages, 'user', blocks.length ? blocks : [{ type: 'text', text: '' }]);
      continue;
    }
    pushAnthropicMessage(messages, 'user', [{ type: 'text', text: textOfContent(message.content) }]);
  }

  const out = {
    model: backendModel,
    max_tokens: body.max_completion_tokens ?? body.max_tokens ?? defaultMaxTokens,
    messages,
  };
  if (systemParts.length) out.system = systemParts.filter(Boolean).join('\n\n');
  if (body.temperature != null) out.temperature = Math.min(1, Math.max(0, Number(body.temperature)));
  if (body.top_p != null) out.top_p = body.top_p;
  if (body.stop != null) out.stop_sequences = Array.isArray(body.stop) ? body.stop : [body.stop];
  if (body.stream) out.stream = true;
  if (body.user) out.metadata = { user_id: String(body.user) };
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    out.tools = body.tools
      .filter((tool) => tool && (tool.function?.name || tool.name))
      .map((tool) => {
        const fn = tool.function || tool;
        return {
          name: fn.name,
          description: fn.description || undefined,
          input_schema: fn.parameters || { type: 'object', properties: {} },
        };
      });
  }
  if (body.tool_choice) {
    const tc = body.tool_choice;
    if (tc === 'auto') out.tool_choice = { type: 'auto' };
    else if (tc === 'required') out.tool_choice = { type: 'any' };
    else if (tc === 'none') out.tool_choice = { type: 'none' };
    else if (tc?.type === 'function' && tc.function?.name) {
      out.tool_choice = { type: 'tool', name: tc.function.name };
    }
  }
  return out;
}

function pushAnthropicMessage(messages, role, blocks) {
  const last = messages[messages.length - 1];
  if (last && last.role === role && Array.isArray(last.content)) {
    last.content.push(...blocks);
    return;
  }
  messages.push({ role, content: blocks });
}

/* ----------------------------- 非流式响应转换 ----------------------------- */

/** OpenAI chat.completion → Anthropic message */
export function openaiResponseToAnthropic(json, { model }) {
  const choice = json?.choices?.[0] || {};
  const message = choice.message || {};
  const content = [];
  const text = textOfContent(message.content);
  if (text) content.push({ type: 'text', text });
  for (const call of message.tool_calls || []) {
    content.push({
      type: 'tool_use',
      id: call.id || `toolu_${Math.random().toString(36).slice(2, 10)}`,
      name: call.function?.name || 'tool',
      input: safeParseJson(call.function?.arguments, {}),
    });
  }
  if (content.length === 0) content.push({ type: 'text', text: '' });

  const usage = json?.usage || {};
  const promptTokens = Number(usage.prompt_tokens || 0);
  const cachedTokens = Number(usage.prompt_tokens_details?.cached_tokens || 0);

  return {
    id: json?.id || `msg_${Math.random().toString(36).slice(2, 12)}`,
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: openaiFinishToAnthropicStop(choice.finish_reason),
    stop_sequence: null,
    usage: {
      input_tokens: Math.max(0, promptTokens - cachedTokens),
      output_tokens: Number(usage.completion_tokens || 0),
      cache_read_input_tokens: cachedTokens,
      cache_creation_input_tokens: 0,
    },
  };
}

/** Anthropic message → OpenAI chat.completion */
export function anthropicResponseToOpenAI(json, { model }) {
  const blocks = Array.isArray(json?.content) ? json.content : [];
  const texts = [];
  const toolCalls = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text') texts.push(block.text || '');
    else if (block.type === 'tool_use') {
      toolCalls.push({
        id: block.id,
        type: 'function',
        function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
      });
    }
  }
  const usage = json?.usage || {};
  const inputTokens = Number(usage.input_tokens || 0);
  const cacheRead = Number(usage.cache_read_input_tokens || 0);
  const cacheCreate = Number(usage.cache_creation_input_tokens || 0);
  const outputTokens = Number(usage.output_tokens || 0);

  const message = { role: 'assistant', content: texts.length ? texts.join('') : (toolCalls.length ? null : '') };
  if (toolCalls.length) message.tool_calls = toolCalls;

  return {
    id: json?.id || `chatcmpl_${Math.random().toString(36).slice(2, 12)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: anthropicStopToOpenaiFinish(json?.stop_reason),
      },
    ],
    usage: {
      prompt_tokens: inputTokens + cacheRead + cacheCreate,
      completion_tokens: outputTokens,
      total_tokens: inputTokens + cacheRead + cacheCreate + outputTokens,
      prompt_tokens_details: { cached_tokens: cacheRead },
    },
  };
}

/** 生成 OpenAI 风格错误体 */
export function openaiErrorBody(code, message, type = 'invalid_request_error') {
  return { error: { message, type, param: null, code } };
}

/** 生成 Anthropic 风格错误体 */
export function anthropicErrorBody(code, message, type = 'invalid_request_error') {
  return { type: 'error', error: { type, message }, code };
}
