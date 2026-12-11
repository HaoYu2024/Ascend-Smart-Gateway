/**
 * 流式协议转码器：把上游 SSE 事件逐条转换为客户端期望的协议。
 *
 * 同协议时原样透传（保证字节级兼容），跨协议时按事件语义重建。
 * 不做"攒完再发"：每个上游事件都会立刻产生对应的客户端事件。
 */
import { formatSse } from './sse.mjs';
import {
  anthropicStopToOpenaiFinish,
  openaiFinishToAnthropicStop,
} from './convert.mjs';

const nowSeconds = () => Math.floor(Date.now() / 1000);

function rawChunk(event) {
  const body = event.raw && event.raw.trim().length > 0
    ? event.raw
    : `${event.event ? `event: ${event.event}\n` : ''}data: ${event.data}\n`;
  return `${body}\n\n`;
}

export function createTranscoder(options) {
  const {
    from,
    to,
    model,
    includeUsage = false,
    emitReasoning = false,
    estimatedInputTokens = 0,
  } = options;

  if (from === to) {
    return {
      push: (event) => [rawChunk(event)],
      end: () => [],
    };
  }
  if (from === 'openai' && to === 'anthropic') return openaiToAnthropic({ model, estimatedInputTokens });
  if (from === 'anthropic' && to === 'openai') return anthropicToOpenai({ model, includeUsage, emitReasoning });

  return {
    push: (event) => [rawChunk(event)],
    end: () => [],
  };
}

/* --------------------------- OpenAI 上游 → Anthropic 客户端 --------------------------- */

function openaiToAnthropic({ model, estimatedInputTokens }) {
  const messageId = `msg_${Math.random().toString(36).slice(2, 14)}`;
  let started = false;
  let nextIndex = 0;
  let openBlock = null; // { index, type }
  let finished = false;
  const toolBlocks = new Map(); // openai tool index -> anthropic block index

  const out = [];
  const emit = (event, data) => {
    out.push(formatSse({ event, data }));
  };

  const startMessage = () => {
    if (started) return;
    started = true;
    emit('message_start', {
      type: 'message_start',
      message: {
        id: messageId,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: Math.max(0, estimatedInputTokens || 0),
          output_tokens: 1,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    });
  };

  const closeBlock = () => {
    if (openBlock != null) {
      emit('content_block_stop', { type: 'content_block_stop', index: openBlock.index });
      openBlock = null;
    }
  };

  const openTextBlock = () => {
    if (openBlock && openBlock.type === 'text') return openBlock.index;
    closeBlock();
    const index = nextIndex;
    nextIndex += 1;
    openBlock = { index, type: 'text' };
    emit('content_block_start', {
      type: 'content_block_start',
      index,
      content_block: { type: 'text', text: '' },
    });
    return index;
  };

  const openToolBlock = (call, toolIndex) => {
    if (openBlock && openBlock.type === 'tool_use' && openBlock.openaiIndex === toolIndex) return openBlock.index;
    closeBlock();
    const index = nextIndex;
    nextIndex += 1;
    openBlock = { index, type: 'tool_use', openaiIndex: toolIndex };
    toolBlocks.set(toolIndex, index);
    emit('content_block_start', {
      type: 'content_block_start',
      index,
      content_block: {
        type: 'tool_use',
        id: call.id || `toolu_${Math.random().toString(36).slice(2, 12)}`,
        name: call.function?.name || 'tool',
        input: {},
      },
    });
    return index;
  };

  let pendingStop = null;

  const finish = (stopReason, outputTokens) => {
    if (finished) return;
    finished = true;
    startMessage();
    closeBlock();
    emit('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: stopReason || 'end_turn', stop_sequence: null },
      usage: { output_tokens: Math.max(1, outputTokens || 1) },
    });
    emit('message_stop', { type: 'message_stop' });
  };

  return {
    push(event) {
      out.length = 0;
      if (event.data === '[DONE]') {
        // 等待 end()：OpenAI 把 usage 放在 [DONE] 之前的独立 chunk 里，
        // 这里先不结束，确保 message_delta 能带上真实 output_tokens。
        return [];
      }
      let json;
      try {
        json = JSON.parse(event.data);
      } catch {
        return [];
      }
      if (json.error) {
        const message = json.error.message || '上游返回错误';
        emit('error', { type: 'error', error: { type: 'api_error', message } });
        return out.slice();
      }
      const choice = Array.isArray(json.choices) ? json.choices[0] : null;
      if (!choice) return [];
      const delta = choice.delta || {};
      startMessage();

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        const index = openTextBlock();
        emit('content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: { type: 'text_delta', text: delta.content },
        });
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const call of delta.tool_calls) {
          const toolIndex = call.index ?? 0;
          const index = openToolBlock(call, toolIndex);
          if (call.function?.arguments) {
            emit('content_block_delta', {
              type: 'content_block_delta',
              index,
              delta: { type: 'input_json_delta', partial_json: call.function.arguments },
            });
          }
        }
      }
      if (choice.finish_reason) {
        pendingStop = choice.finish_reason;
      }
      return out.slice();
    },
    end(observer) {
      out.length = 0;
      if (!finished) {
        const result = observer ? observer.result() : {};
        const reason = pendingStop || result.finishReason;
        finish(openaiFinishToAnthropicStop(reason), result.outputTokens);
      }
      return out.slice();
    },
  };
}

/* --------------------------- Anthropic 上游 → OpenAI 客户端 --------------------------- */

function anthropicToOpenai({ model, includeUsage, emitReasoning }) {
  const id = `chatcmpl_${Math.random().toString(36).slice(2, 14)}`;
  const created = nowSeconds();
  let started = false;
  let finished = false;
  let stopReason = null;
  let toolIndex = 0;
  let errored = false;
  const blockToTool = new Map();

  const out = [];
  const emit = (data) => {
    out.push(formatSse({ data }));
  };
  const chunk = (delta, finishReason = null) => ({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });

  const start = () => {
    if (started) return;
    started = true;
    emit(chunk({ role: 'assistant', content: '' }, null));
  };

  return {
    push(event) {
      out.length = 0;
      let json;
      try {
        json = JSON.parse(event.data);
      } catch {
        return [];
      }
      const type = json.type || event.event;
      switch (type) {
        case 'message_start':
          start();
          break;
        case 'content_block_start': {
          start();
          const block = json.content_block || {};
          if (block.type === 'tool_use') {
            const index = blockToTool.get(json.index) ?? toolIndex;
            blockToTool.set(json.index, index);
            toolIndex = Math.max(toolIndex, index + 1);
            emit({
              ...chunk({
                tool_calls: [{
                  index,
                  id: block.id || `call_${Math.random().toString(36).slice(2, 10)}`,
                  type: 'function',
                  function: { name: block.name || 'tool', arguments: '' },
                }],
              }),
            });
          }
          break;
        }
        case 'content_block_delta': {
          const delta = json.delta || {};
          if (delta.type === 'text_delta' && delta.text) {
            emit(chunk({ content: delta.text }));
          } else if (delta.type === 'thinking_delta' && delta.thinking && emitReasoning) {
            emit(chunk({ reasoning_content: delta.thinking }));
          } else if (delta.type === 'input_json_delta' && delta.partial_json) {
            const index = blockToTool.get(json.index) ?? 0;
            emit(chunk({
              tool_calls: [{ index, function: { arguments: delta.partial_json } }],
            }));
          }
          break;
        }
        case 'message_delta':
          if (json.delta?.stop_reason) stopReason = json.delta.stop_reason;
          break;
        case 'message_stop':
          if (!finished) {
            finished = true;
            emit(chunk({}, anthropicStopToOpenaiFinish(stopReason)));
          }
          break;
        case 'error': {
          const message = json.error?.message || '上游返回错误';
          emit({ error: { message, type: 'upstream_error', code: 'upstream_error' } });
          emit('[DONE]');
          errored = true;
          break;
        }
        case 'ping':
        default:
          break;
      }
      return out.slice();
    },
    end(observer) {
      out.length = 0;
      const result = observer ? observer.result() : {};
      if (errored) return out.slice();
      if (!finished) {
        finished = true;
        emit(chunk({}, anthropicStopToOpenaiFinish(stopReason || result.finishReason)));
      }
      if (includeUsage && result.usageSource !== 'unknown') {
        emit({
          id,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [],
          usage: {
            prompt_tokens: result.inputTokens ?? 0,
            completion_tokens: result.outputTokens ?? 0,
            total_tokens: (result.inputTokens ?? 0) + (result.outputTokens ?? 0),
            prompt_tokens_details: { cached_tokens: result.cachedTokens ?? 0 },
          },
        });
      }
      emit('[DONE]');
      return out.slice();
    },
  };
}

/* --------------------------- 非流式响应降级为 SSE --------------------------- */

/**
 * 客户端要求流式、但上游忽略了 stream 参数直接返回 JSON 时，
 * 把完整响应拆成符合协议的事件序列，避免客户端解析失败。
 * 注意：此时 TTFT 无法真实观测，计量会记为 null。
 */
export function openaiJsonToSseChunks(json, { model, includeUsage = false }) {
  const id = json?.id || `chatcmpl_${Math.random().toString(36).slice(2, 12)}`;
  const created = json?.created || nowSeconds();
  const choice = json?.choices?.[0] || {};
  const message = choice.message || {};
  const base = (delta, finishReason = null) => ({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });
  const chunks = [formatSse({ data: base({ role: 'assistant', content: '' }) })];
  if (typeof message.content === 'string' && message.content.length > 0) {
    chunks.push(formatSse({ data: base({ content: message.content }) }));
  }
  for (const [index, call] of (message.tool_calls || []).entries()) {
    chunks.push(formatSse({
      data: base({
        tool_calls: [{
          index,
          id: call.id,
          type: 'function',
          function: { name: call.function?.name || 'tool', arguments: call.function?.arguments || '' },
        }],
      }),
    }));
  }
  chunks.push(formatSse({ data: base({}, choice.finish_reason || 'stop') }));
  if (includeUsage && json?.usage) {
    chunks.push(formatSse({
      data: { id, object: 'chat.completion.chunk', created, model, choices: [], usage: json.usage },
    }));
  }
  chunks.push(formatSse({ data: '[DONE]' }));
  return chunks;
}

export function anthropicJsonToSseChunks(json, { model }) {
  const message = json || {};
  const id = message.id || `msg_${Math.random().toString(36).slice(2, 14)}`;
  const content = Array.isArray(message.content) ? message.content : [];
  const chunks = [
    formatSse({
      event: 'message_start',
      data: {
        type: 'message_start',
        message: {
          id,
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: message.usage?.input_tokens ?? 0,
            output_tokens: 1,
            cache_read_input_tokens: message.usage?.cache_read_input_tokens ?? 0,
            cache_creation_input_tokens: message.usage?.cache_creation_input_tokens ?? 0,
          },
        },
      },
    }),
  ];
  content.forEach((block, index) => {
    if (block.type === 'text') {
      chunks.push(formatSse({
        event: 'content_block_start',
        data: { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
      }));
      chunks.push(formatSse({
        event: 'content_block_delta',
        data: { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text || '' } },
      }));
    } else if (block.type === 'tool_use') {
      chunks.push(formatSse({
        event: 'content_block_start',
        data: {
          type: 'content_block_start',
          index,
          content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
        },
      }));
      chunks.push(formatSse({
        event: 'content_block_delta',
        data: {
          type: 'content_block_delta',
          index,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input ?? {}) },
        },
      }));
    }
    chunks.push(formatSse({ event: 'content_block_stop', data: { type: 'content_block_stop', index } }));
  });
  chunks.push(formatSse({
    event: 'message_delta',
    data: {
      type: 'message_delta',
      delta: { stop_reason: message.stop_reason || 'end_turn', stop_sequence: null },
      usage: { output_tokens: message.usage?.output_tokens ?? 0 },
    },
  }));
  chunks.push(formatSse({ event: 'message_stop', data: { type: 'message_stop' } }));
  return chunks;
}
