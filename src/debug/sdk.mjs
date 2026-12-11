/**
 * 调测客户端（HTTP）：让"代码调测"不需要手拼 curl。
 *
 * 零依赖，只用全局 fetch。既可以在 Node 脚本/CI 里用，也可以在浏览器控制台里用
 * （浏览器直连时需要把网关的 CORS 白名单配上）。
 *
 * 用法：
 *   const client = createDebugClient({ baseUrl: 'http://127.0.0.1:3333', token });
 *   const catalog = await client.catalog();
 *   const result = await client.run({
 *     scenarioId: 'chat',
 *     identity: { tenantId: 't001', userId: 'u003', businessId: 'b007' },
 *     modelId: 'qwen-general',
 *     params: { prompt: '你好', stream: false },
 *   });
 *   console.log(result.result.output.content, result.result.perf.ttftMs);
 *
 *   流式：
 *   for await (const event of client.stream({ scenarioId: 'chat', params: { prompt: '写首诗' } })) {
 *     if (event.event === 'delta') process.stdout.write(event.data.text);
 *   }
 */

function trimBase(baseUrl) {
  return String(baseUrl || '').replace(/\/+$/, '');
}

function buildQuery(query = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

/** 解析一个 SSE 块：event / data（多行 data 合并） */
function parseSseBlock(block) {
  let event = null;
  const dataLines = [];
  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    const index = line.indexOf(':');
    const field = index < 0 ? line : line.slice(0, index);
    let value = index < 0 ? '' : line.slice(index + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') dataLines.push(value);
  }
  if (dataLines.length === 0 && !event) return null;
  const text = dataLines.join('\n');
  let data = text;
  try {
    data = JSON.parse(text);
  } catch {
    /* 保留原始文本 */
  }
  return { event, data };
}

export function createDebugClient({ baseUrl, token, adminPath = '/admin', headers = {}, fetchImpl = null } = {}) {
  if (!baseUrl) throw new Error('createDebugClient 需要 baseUrl');
  if (!token) throw new Error('createDebugClient 需要管理令牌或被授权的 API Key');
  const endpoint = `${trimBase(baseUrl)}${adminPath.replace(/\/+$/, '')}/api/debug`;
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') throw new Error('当前运行环境没有 fetch');

  const authHeaders = {
    'x-admin-token': token,
    authorization: `Bearer ${token}`,
    ...headers,
  };

  async function request(path, { method = 'GET', body } = {}) {
    const response = await doFetch(`${endpoint}${path}`, {
      method,
      headers: {
        ...authHeaders,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = text;
    }
    if (!response.ok) {
      const message = payload?.error?.message || payload?.message || `HTTP ${response.status}`;
      const error = new Error(message);
      error.status = response.status;
      error.code = payload?.error?.code || '';
      error.body = payload;
      throw error;
    }
    return payload;
  }

  return {
    /** 场景目录 + 可模拟的身份/模型/端点 + 限额 */
    catalog: () => request('/catalog'),
    /** 通用执行：{ scenarioId, params, identity, modelId, endpointId, stream } */
    run: (payload) => request('/run', { method: 'POST', body: payload }),
    /** 常用快捷方式 */
    runChat: (params = {}, extra = {}) => request('/run', {
      method: 'POST',
      body: { scenarioId: 'chat', ...extra, params },
    }),
    runBatch: (params = {}, extra = {}) => request('/run', {
      method: 'POST',
      body: { scenarioId: 'batch', ...extra, params },
    }),
    previewRoute: (params = {}, extra = {}) => request('/run', {
      method: 'POST',
      body: { scenarioId: 'route-preview', ...extra, params },
    }),
    /** 历史 */
    runs: (query = {}) => request(`/runs${buildQuery(query)}`),
    runDetail: (id) => request(`/runs/${encodeURIComponent(id)}`),
    deleteRun: (id) => request(`/runs/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    clearRuns: (query = {}) => request(`/runs${buildQuery(query)}`, { method: 'DELETE' }),
    stats: () => request('/stats'),
    /** 授权用户 */
    authorizations: () => request('/authorizations'),
    grant: (keyId, enabled = true) => request('/authorizations', {
      method: 'POST',
      body: { keyId, enabled },
    }),
    /**
     * 流式执行：异步迭代 SSE 事件 { event, data }。
     * 事件类型：run / stage / delta / first-token / note / result / error / done
     */
    async *stream(payload) {
      const response = await doFetch(`${endpoint}/run/stream`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        const text = await response.text();
        let parsed = null;
        try {
          parsed = JSON.parse(text);
        } catch {
          /* ignore */
        }
        const error = new Error(parsed?.error?.message || `HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let index = buffer.indexOf('\n\n');
          while (index >= 0) {
            const block = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            const event = parseSseBlock(block);
            if (event) yield event;
            index = buffer.indexOf('\n\n');
          }
        }
        if (buffer.trim()) {
          const event = parseSseBlock(buffer);
          if (event) yield event;
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          /* ignore */
        }
      }
    },
  };
}
