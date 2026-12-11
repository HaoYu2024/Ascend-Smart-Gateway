import test from 'node:test';
import assert from 'node:assert/strict';
import {
  anthropicRequestToOpenAI,
  anthropicResponseToOpenAI,
  anthropicStopToOpenaiFinish,
  openaiRequestToAnthropic,
  openaiResponseToAnthropic,
  openaiFinishToAnthropicStop,
  textOfContent,
} from '../src/protocol/convert.mjs';
import { GatewayError } from '../src/util.mjs';

test('Anthropic → OpenAI：system、文本与参数', () => {
  const out = anthropicRequestToOpenAI({
    model: 'qwen-general',
    system: '你是一个严谨的助手。',
    max_tokens: 1024,
    temperature: 0.3,
    stop_sequences: ['END'],
    messages: [
      { role: 'user', content: '你好' },
      { role: 'assistant', content: [{ type: 'text', text: '你好，有什么可以帮你？' }] },
      { role: 'user', content: [{ type: 'text', text: '介绍一下昇腾' }] },
    ],
  }, { backendModel: 'Qwen-27B' });

  assert.equal(out.model, 'Qwen-27B');
  assert.equal(out.messages[0].role, 'system');
  assert.equal(out.messages[0].content, '你是一个严谨的助手。');
  assert.equal(out.messages[1].content, '你好');
  assert.equal(out.messages[2].content, '你好，有什么可以帮你？');
  assert.equal(out.max_tokens, 1024);
  assert.deepEqual(out.stop, ['END']);
  assert.equal(out.temperature, 0.3);
});

test('Anthropic → OpenAI：tool_use 与 tool_result 双向映射', () => {
  const out = anthropicRequestToOpenAI({
    model: 'm',
    max_tokens: 256,
    tools: [{
      name: 'get_weather',
      description: '查询天气',
      input_schema: { type: 'object', properties: { city: { type: 'string' } } },
    }],
    tool_choice: { type: 'tool', name: 'get_weather' },
    messages: [
      { role: 'user', content: '北京天气如何' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '我来查一下' },
          { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: '北京' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: '晴，26 度' },
          { type: 'text', text: '谢谢' },
        ],
      },
    ],
  }, { backendModel: 'backend-m' });

  assert.equal(out.tools[0].function.name, 'get_weather');
  assert.deepEqual(out.tool_choice, { type: 'function', function: { name: 'get_weather' } });
  const assistant = out.messages.find((m) => m.role === 'assistant');
  assert.equal(assistant.tool_calls.length, 1);
  assert.equal(assistant.tool_calls[0].id, 'toolu_1');
  assert.deepEqual(JSON.parse(assistant.tool_calls[0].function.arguments), { city: '北京' });
  const toolMessage = out.messages.find((m) => m.role === 'tool');
  assert.equal(toolMessage.tool_call_id, 'toolu_1');
  assert.equal(toolMessage.content, '晴，26 度');
});

test('Anthropic → OpenAI：图片 base64 与 URL', () => {
  const out = anthropicRequestToOpenAI({
    model: 'm',
    max_tokens: 64,
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } },
        { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } },
        { type: 'text', text: '描述图片' },
      ],
    }],
  }, { backendModel: 'b' });
  const blocks = out.messages[0].content;
  assert.equal(blocks[0].type, 'image_url');
  assert.match(blocks[0].image_url.url, /^data:image\/png;base64,AAA$/);
  assert.equal(blocks[1].image_url.url, 'https://example.com/a.png');
  assert.equal(blocks[2].text, '描述图片');
});

test('OpenAI → Anthropic：system 合并与 tool 消息', () => {
  const out = openaiRequestToAnthropic({
    model: 'gpt-x',
    messages: [
      { role: 'system', content: '规则一' },
      { role: 'system', content: '规则二' },
      { role: 'user', content: '问题' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }],
      },
      { role: 'tool', tool_call_id: 'call_1', content: '结果' },
      { role: 'user', content: '继续' },
    ],
  }, { backendModel: 'claude-x' });

  assert.equal(out.system, '规则一\n\n规则二');
  assert.equal(out.model, 'claude-x');
  const assistant = out.messages.find((m) => m.role === 'assistant');
  assert.equal(assistant.content[0].type, 'tool_use');
  assert.deepEqual(assistant.content[0].input, { q: 'x' });
  const toolResult = out.messages.find((m) => m.role === 'user' && Array.isArray(m.content) && m.content[0].type === 'tool_result');
  assert.equal(toolResult.content[0].tool_use_id, 'call_1');
  // max_tokens 必须存在
  assert.ok(out.max_tokens > 0);
});

test('OpenAI → Anthropic：不支持的参数显式报错', () => {
  const base = { model: 'm', messages: [{ role: 'user', content: 'hi' }] };
  assert.throws(() => openaiRequestToAnthropic({ ...base, n: 2 }, { backendModel: 'b' }), (e) => e.code === 'unsupported_feature');
  assert.throws(() => openaiRequestToAnthropic({ ...base, logprobs: true }, { backendModel: 'b' }), (e) => e.code === 'unsupported_feature');
  assert.throws(
    () => openaiRequestToAnthropic({ ...base, response_format: { type: 'json_object' } }, { backendModel: 'b' }),
    (e) => e.code === 'unsupported_feature',
  );
});

test('响应转换：OpenAI → Anthropic 含 usage 与工具', () => {
  const anth = openaiResponseToAnthropic({
    id: 'chatcmpl-1',
    model: 'backend',
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: '好的',
        tool_calls: [{ id: 'call_9', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }],
      },
      finish_reason: 'tool_calls',
    }],
    usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 40 } },
  }, { model: 'qwen-general' });

  assert.equal(anth.type, 'message');
  assert.equal(anth.model, 'qwen-general');
  assert.equal(anth.stop_reason, 'tool_use');
  assert.equal(anth.usage.input_tokens, 60);
  assert.equal(anth.usage.cache_read_input_tokens, 40);
  assert.equal(anth.usage.output_tokens, 20);
  assert.equal(anth.content[1].type, 'tool_use');
});

test('响应转换：Anthropic → OpenAI 含缓存 token', () => {
  const openai = anthropicResponseToOpenAI({
    id: 'msg_1',
    content: [{ type: 'text', text: '你好' }],
    stop_reason: 'max_tokens',
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 90, cache_creation_input_tokens: 0 },
  }, { model: 'claude-haiku' });

  assert.equal(openai.object, 'chat.completion');
  assert.equal(openai.choices[0].finish_reason, 'length');
  assert.equal(openai.choices[0].message.content, '你好');
  assert.equal(openai.usage.prompt_tokens, 100);
  assert.equal(openai.usage.prompt_tokens_details.cached_tokens, 90);
  assert.equal(openai.usage.total_tokens, 105);
});

test('停止原因映射是双向一致的', () => {
  assert.equal(openaiFinishToAnthropicStop('stop'), 'end_turn');
  assert.equal(openaiFinishToAnthropicStop('length'), 'max_tokens');
  assert.equal(openaiFinishToAnthropicStop('tool_calls'), 'tool_use');
  assert.equal(anthropicStopToOpenaiFinish('end_turn'), 'stop');
  assert.equal(anthropicStopToOpenaiFinish('tool_use'), 'tool_calls');
});

test('textOfContent 处理字符串与块数组', () => {
  assert.equal(textOfContent('abc'), 'abc');
  assert.equal(textOfContent([{ type: 'text', text: 'a' }, { type: 'image', source: {} }, { type: 'text', text: 'b' }]), 'a\nb');
  assert.equal(textOfContent(null), '');
});
