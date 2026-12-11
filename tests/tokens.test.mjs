import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeTpot,
  estimateContentTokens,
  estimatePromptTokens,
  estimateTokens,
  normalizeUsage,
} from '../src/protocol/tokens.mjs';

test('中文按字估算，英文按 4 字符估算', () => {
  assert.equal(estimateTokens('你好世界'), 4);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('abcdefgh'), 2);
  assert.equal(estimateTokens(''), 0);
  assert.ok(estimateTokens('hello 你好') >= 3);
});

test('消息数组估算包含角色开销与工具描述', () => {
  const plain = estimatePromptTokens([
    { role: 'system', content: '你是助手' },
    { role: 'user', content: '你好' },
  ]);
  assert.ok(plain >= 8);

  const withTools = estimatePromptTokens(
    [{ role: 'user', content: 'hi' }],
    [{ type: 'function', function: { name: 'f', description: 'desc', parameters: { type: 'object' } } }],
  );
  assert.ok(withTools > estimatePromptTokens([{ role: 'user', content: 'hi' }]));
});

test('多模态内容估算包含图片当量', () => {
  const textOnly = estimateContentTokens([{ type: 'text', text: 'hi' }]);
  const withImage = estimateContentTokens([{ type: 'text', text: 'hi' }, { type: 'image', source: {} }]);
  assert.ok(withImage > textOnly + 500);
  assert.equal(estimateContentTokens('hello'), estimateTokens('hello'));
  assert.equal(estimateContentTokens(null), 0);
});

test('OpenAI usage 归一化（含缓存与推理 token）', () => {
  const usage = normalizeUsage({
    prompt_tokens: 120,
    completion_tokens: 40,
    prompt_tokens_details: { cached_tokens: 30 },
    completion_tokens_details: { reasoning_tokens: 12 },
    cost: 0.0012,
  }, 'openai');
  assert.equal(usage.inputTokens, 120);
  assert.equal(usage.outputTokens, 40);
  assert.equal(usage.cachedTokens, 30);
  assert.equal(usage.reasoningTokens, 12);
  assert.equal(usage.source, 'observed');
  assert.equal(usage.costUsd, 0.0012);
});

test('Anthropic usage 归一化：输入含缓存读写', () => {
  const usage = normalizeUsage({
    input_tokens: 10,
    output_tokens: 5,
    cache_read_input_tokens: 90,
    cache_creation_input_tokens: 100,
    output_tokens_details: { thinking_tokens: 3 },
  }, 'anthropic');
  assert.equal(usage.inputTokens, 10);
  assert.equal(usage.cachedTokens, 90);
  assert.equal(usage.cacheWriteTokens, 100);
  assert.equal(usage.reasoningTokens, 3);
});

test('缺少 usage 时返回 null 而不是伪造 0', () => {
  assert.equal(normalizeUsage(null, 'openai'), null);
  assert.equal(normalizeUsage({}, 'openai').inputTokens, null);
});

test('TPOT 计算：需要至少 2 个输出 token', () => {
  assert.equal(computeTpot({ latencyMs: 1000, ttftMs: 200, outputTokens: 9 }), 100);
  assert.equal(computeTpot({ latencyMs: 1000, ttftMs: 200, outputTokens: 1 }), null);
  assert.equal(computeTpot({ latencyMs: 100, ttftMs: 200, outputTokens: 5 }), null);
  assert.equal(computeTpot({ latencyMs: 1000, ttftMs: null, outputTokens: 5 }), null);
});
