/**
 * 上游流式响应观察器：只读取、不修改数据，用于采集
 *  * 首 Token 时延（TTFT，从网关收到请求到首个有效生成内容）
 *  * 输出 Token / 缓存 Token / 推理 Token
 *  * 结束原因、上游错误
 *
 * 这些是"网关侧观测值"，与推理引擎内部指标不是同一口径，文档中已说明。
 */
import { estimateTokens } from './tokens.mjs';
import { createIntervalTracker } from '../observability/timings.mjs';

export function createOpenAIObserver({ startMs, estimate = true }) {
  let firstContentMs = null;
  let outputText = '';
  let toolArgumentText = '';
  let usage = null;
  let finishReason = null;
  let upstreamError = null;
  let sawDone = false;
  let sawAnyChoice = false;
  const intervals = createIntervalTracker();
  let chunkCount = 0;

  return {
    protocol: 'openai',
    observe(event, atMs) {
      if (event.data === '[DONE]') {
        sawDone = true;
        return;
      }
      let json;
      try {
        json = JSON.parse(event.data);
      } catch {
        return;
      }
      if (json.error) {
        upstreamError = json.error;
        return;
      }
      const choice = Array.isArray(json.choices) ? json.choices[0] : null;
      if (choice) {
        sawAnyChoice = true;
        const delta = choice.delta || {};
        const hasText = typeof delta.content === 'string' && delta.content.length > 0;
        const hasReasoning = typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0;
        const hasTools = Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0;
        if (hasText || hasReasoning || hasTools) {
          if (firstContentMs === null) firstContentMs = atMs;
          chunkCount += 1;
          intervals.mark(atMs);
        }
        if (hasText) outputText += delta.content;
        if (hasReasoning) outputText += delta.reasoning_content;
        if (hasTools) {
          for (const call of delta.tool_calls) {
            if (call.function?.arguments) toolArgumentText += call.function.arguments;
          }
        }
        if (choice.finish_reason) finishReason = choice.finish_reason;
      }
      // 非流式兼容：responses 也可能带 message 字段
      if (json.usage) usage = json.usage;
    },
    result() {
      const observed = usage
        ? {
            inputTokens: numberOrNull(usage.prompt_tokens),
            outputTokens: numberOrNull(usage.completion_tokens),
            cachedTokens: numberOrNull(usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens),
            reasoningTokens: numberOrNull(usage.completion_tokens_details?.reasoning_tokens),
            usageSource: 'observed',
            costUsd: numberOrNull(usage.cost),
          }
        : {
            inputTokens: null,
            outputTokens: null,
            cachedTokens: null,
            reasoningTokens: null,
            usageSource: 'unknown',
            costUsd: null,
          };
      const text = outputText + toolArgumentText;
      const estimatedOutput = estimate && text.length > 0 ? estimateTokens(text) : null;
      return {
        ...observed,
        outputTokens: observed.outputTokens ?? estimatedOutput,
        usageSource: observed.outputTokens != null ? 'observed' : estimatedOutput != null ? 'estimated' : 'unknown',
        firstContentMs,
        ttftMs: firstContentMs == null ? null : Math.max(0, firstContentMs - startMs),
        finishReason,
        error: upstreamError,
        completed: sawDone || finishReason != null,
        sawChoice: sawAnyChoice,
        chunkCount,
        itl: intervals.result(),
      };
    },
  };
}

export function createAnthropicObserver({ startMs, estimate = true }) {
  let firstContentMs = null;
  let outputText = '';
  let reasoningText = '';
  let inputTokens = null;
  let outputTokens = null;
  let cachedTokens = null;
  let cacheWriteTokens = null;
  let reasoningTokens = null;
  let stopReason = null;
  let upstreamError = null;
  let sawStop = false;
  const intervals = createIntervalTracker();
  let chunkCount = 0;

  return {
    protocol: 'anthropic',
    observe(event, atMs) {
      let json;
      try {
        json = JSON.parse(event.data);
      } catch {
        return;
      }
      const type = json.type || event.event;
      switch (type) {
        case 'message_start': {
          const usage = json.message?.usage || {};
          inputTokens = numberOrNull(usage.input_tokens);
          cachedTokens = numberOrNull(usage.cache_read_input_tokens);
          cacheWriteTokens = numberOrNull(usage.cache_creation_input_tokens);
          break;
        }
        case 'content_block_start': {
          const block = json.content_block || {};
          if (block.type === 'tool_use') {
            if (firstContentMs === null) firstContentMs = atMs;
            chunkCount += 1;
            intervals.mark(atMs);
          }
          break;
        }
        case 'content_block_delta': {
          const delta = json.delta || {};
          const hasPayload = (delta.type === 'text_delta' && delta.text)
            || (delta.type === 'thinking_delta' && delta.thinking)
            || (delta.type === 'input_json_delta' && delta.partial_json);
          if (hasPayload) {
            if (firstContentMs === null) firstContentMs = atMs;
            chunkCount += 1;
            intervals.mark(atMs);
          }
          if (delta.type === 'text_delta' && delta.text) outputText += delta.text;
          else if (delta.type === 'thinking_delta' && delta.thinking) reasoningText += delta.thinking;
          else if (delta.type === 'input_json_delta' && delta.partial_json) outputText += delta.partial_json;
          break;
        }
        case 'message_delta': {
          const usage = json.usage || {};
          if (usage.output_tokens != null) outputTokens = numberOrNull(usage.output_tokens);
          if (json.delta?.stop_reason) stopReason = json.delta.stop_reason;
          break;
        }
        case 'message_stop':
          sawStop = true;
          break;
        case 'error':
          upstreamError = json.error || { message: '上游返回错误事件' };
          break;
        default:
          break;
      }
      if (reasoningText && reasoningTokens === null && estimate) {
        reasoningTokens = estimateTokens(reasoningText);
      }
    },
    result() {
      const totalInput = inputTokens == null
        ? null
        : inputTokens + (cachedTokens || 0) + (cacheWriteTokens || 0);
      const estimatedOutput = estimate && outputText.length > 0 ? estimateTokens(outputText) : null;
      const finalOutput = outputTokens ?? estimatedOutput;
      return {
        inputTokens: totalInput,
        outputTokens: finalOutput,
        cachedTokens,
        reasoningTokens,
        usageSource: outputTokens != null || inputTokens != null
          ? (outputTokens != null ? 'observed' : 'partial')
          : estimatedOutput != null ? 'estimated' : 'unknown',
        firstContentMs,
        ttftMs: firstContentMs == null ? null : Math.max(0, firstContentMs - startMs),
        finishReason: stopReason,
        error: upstreamError,
        completed: sawStop || stopReason != null,
        chunkCount,
        itl: intervals.result(),
      };
    },
  };
}

/** 非流式响应里提取 usage（OpenAI / Anthropic） */
export function usageFromJson(json, protocol) {
  if (!json || typeof json !== 'object') return null;
  if (protocol === 'anthropic') {
    const usage = json.usage;
    if (!usage) return null;
    const input = numberOrNull(usage.input_tokens) || 0;
    const cacheRead = numberOrNull(usage.cache_read_input_tokens) || 0;
    const cacheCreate = numberOrNull(usage.cache_creation_input_tokens) || 0;
    return {
      inputTokens: input + cacheRead + cacheCreate,
      outputTokens: numberOrNull(usage.output_tokens),
      cachedTokens: numberOrNull(usage.cache_read_input_tokens),
      reasoningTokens: numberOrNull(usage.output_tokens_details?.thinking_tokens),
      usageSource: 'observed',
    };
  }
  const usage = json.usage;
  if (!usage) return null;
  return {
    inputTokens: numberOrNull(usage.prompt_tokens),
    outputTokens: numberOrNull(usage.completion_tokens),
    cachedTokens: numberOrNull(usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens),
    reasoningTokens: numberOrNull(usage.completion_tokens_details?.reasoning_tokens),
    usageSource: 'observed',
    costUsd: numberOrNull(usage.cost),
  };
}

function numberOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
