/**
 * Token 计量辅助。
 *
 * 原则（与设计文档一致）：
 *  * 后端返回 usage 时以 usage 为准（observed）
 *  * 只有拿不到 usage 时才估算，并显式标记为 estimated
 *  * 估算值不得冒充精确值，数据库里 usage_source 字段会保留真实来源
 */

const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g;

/**
 * 粗略估算 token 数：中日韩字符约 1 token/字，其它约 4 字符/token。
 * 这不是分词器，只用于缺失 usage 时的兜底与成本量级判断。
 */
export function estimateTokens(text) {
  if (!text) return 0;
  const s = String(text);
  const cjkCount = (s.match(CJK) || []).length;
  const rest = s.replace(CJK, '');
  return cjkCount + Math.ceil(rest.length / 4);
}

/** 从 OpenAI / Anthropic 消息数组里估算输入 token */
export function estimatePromptTokens(messages, tools) {
  if (!Array.isArray(messages)) return 0;
  let total = 0;
  for (const m of messages) {
    total += 4; // 角色与分隔符的固定开销
    total += estimateContentTokens(m?.content);
    if (m?.tool_calls) {
      for (const tc of m.tool_calls) {
        total += estimateTokens(tc?.function?.name || '');
        total += estimateTokens(tc?.function?.arguments || '');
      }
    }
  }
  if (Array.isArray(tools) && tools.length > 0) {
    total += estimateTokens(JSON.stringify(tools));
  }
  return total;
}

export function estimateContentTokens(content) {
  if (content == null) return 0;
  if (typeof content === 'string') return estimateTokens(content);
  if (Array.isArray(content)) {
    let total = 0;
    for (const block of content) {
      if (typeof block === 'string') {
        total += estimateTokens(block);
        continue;
      }
      if (!block || typeof block !== 'object') continue;
      switch (block.type) {
        case 'text':
          total += estimateTokens(block.text || '');
          break;
        case 'thinking':
          total += estimateTokens(block.thinking || '');
          break;
        case 'image':
        case 'image_url':
        case 'input_image':
          total += 765; // 一张图片的粗略 token 当量
          break;
        case 'tool_use':
          total += estimateTokens(block.name || '') + estimateTokens(JSON.stringify(block.input ?? {}));
          break;
        case 'tool_result':
          total += estimateContentTokens(block.content);
          break;
        default:
          total += estimateTokens(JSON.stringify(block));
          break;
      }
    }
    return total;
  }
  if (typeof content === 'object') return estimateTokens(JSON.stringify(content));
  return 0;
}

/** 从上游响应里提取统一口径的 usage */
export function normalizeUsage(rawUsage, protocol, { streamed = false } = {}) {
  if (!rawUsage || typeof rawUsage !== 'object') return null;
  if (protocol === 'anthropic') {
    const inputTokens = numberOrNull(rawUsage.input_tokens);
    const outputTokens = numberOrNull(rawUsage.output_tokens);
    const cachedTokens = numberOrNull(rawUsage.cache_read_input_tokens);
    const cacheWrite = numberOrNull(rawUsage.cache_creation_input_tokens);
    const thinking = numberOrNull(rawUsage.output_tokens_details?.thinking_tokens);
    return {
      inputTokens,
      outputTokens,
      cachedTokens: cachedTokens ?? null,
      cacheWriteTokens: cacheWrite ?? null,
      reasoningTokens: thinking ?? null,
      source: 'observed',
      streamed,
    };
  }
  // OpenAI
  const inputTokens = numberOrNull(rawUsage.prompt_tokens);
  const outputTokens = numberOrNull(rawUsage.completion_tokens);
  const cachedTokens = numberOrNull(
    rawUsage.prompt_tokens_details?.cached_tokens ?? rawUsage.cached_tokens,
  );
  const reasoning = numberOrNull(rawUsage.completion_tokens_details?.reasoning_tokens);
  return {
    inputTokens,
    outputTokens,
    cachedTokens,
    reasoningTokens: reasoning,
    source: 'observed',
    streamed,
    costUsd: numberOrNull(rawUsage.cost),
  };
}

function numberOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * 计算 TPOT（Time Per Output Token）。
 * 注意：这是网关外部观察值，(latency - ttft) / (output_tokens - 1)，
 * 与推理引擎内部的 TPOT 定义不同，不能直接对比。
 */
export function computeTpot({ latencyMs, ttftMs, outputTokens }) {
  if (latencyMs == null || ttftMs == null || !outputTokens || outputTokens < 2) return null;
  const span = latencyMs - ttftMs;
  if (!Number.isFinite(span) || span <= 0) return null;
  return Math.round((span / (outputTokens - 1)) * 100) / 100;
}
